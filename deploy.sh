#!/bin/bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
KEY="$(cd "$ROOT/.." && pwd)/Avakado_Setup.pem"
HOST="ec2-15-207-71-192.ap-south-1.compute.amazonaws.com"
ENV_SRC="$ROOT/.env.production"
REMOTE="ubuntu@${HOST}"
HUB_FILE="$ROOT/../.docker-hub-user"
HUB_USER="${DOCKER_HUB_USER:-}"
if [ -z "$HUB_USER" ] && [ -f "$HUB_FILE" ]; then
  HUB_USER="$(tr -d '[:space:]' < "$HUB_FILE")"
fi
if [ -z "$HUB_USER" ]; then
  echo "Set DOCKER_HUB_USER or write your Docker Hub username to $HUB_FILE" >&2
  exit 1
fi

if [ ! -f "$ENV_SRC" ]; then
  echo "Missing $ENV_SRC" >&2
  exit 1
fi

ensure_docker() {
  ping_docker() {
    python3 - <<'PY'
import os, socket, sys
candidates = []
host = os.environ.get("DOCKER_HOST", "")
if host.startswith("unix://"):
    candidates.append(host[len("unix://"):])
candidates.extend([
    os.path.expanduser("~/.docker/run/docker.sock"),
    "/var/run/docker.sock",
])
seen = set()
for path in candidates:
    if not path or path in seen or not os.path.exists(path):
        continue
    seen.add(path)
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    sock.settimeout(3)
    try:
        sock.connect(path)
        sock.sendall(b"GET /_ping HTTP/1.1\r\nHost: localhost\r\n\r\n")
        if b"OK" in sock.recv(64):
            sys.exit(0)
    except Exception:
        pass
    finally:
        sock.close()
sys.exit(1)
PY
  }

  if ping_docker; then
    return 0
  fi

  echo "Docker engine is not responding. Starting Docker Desktop..." >&2
  open -a Docker >/dev/null 2>&1 || true
  for _ in $(seq 1 40); do
    if ping_docker; then
      echo "Docker engine is ready"
      return 0
    fi
    sleep 3
  done
  echo "Docker engine did not become ready. Restart Docker Desktop and rerun deploy.sh." >&2
  exit 1
}

ensure_docker

cd "$ROOT"
git add -A
if ! git diff --cached --quiet; then
  git commit -m "in prod"
fi
git push origin HEAD

SHA="$(git rev-parse --short HEAD)"
IMAGE="$HUB_USER/ava-saas:$SHA"
docker build --platform linux/amd64 -t "$IMAGE" -t "$HUB_USER/ava-saas:prod" .
docker push "$IMAGE"
docker push "$HUB_USER/ava-saas:prod"

scp -i "$KEY" -o IdentitiesOnly=yes "$ROOT/docker-compose.yml" "${REMOTE}:~/Ava_SAAS/docker-compose.yml"
scp -i "$KEY" -o IdentitiesOnly=yes "$ENV_SRC" "${REMOTE}:~/Ava_SAAS/.env"

ssh -i "$KEY" -o IdentitiesOnly=yes "$REMOTE" "AVA_IMAGE='$IMAGE' bash -s" <<'EOF'
set -euo pipefail
chmod 600 ~/Ava_SAAS/.env
cd ~/Ava_SAAS
docker compose pull
docker compose up -d --no-build --force-recreate --pull always
for _ in $(seq 1 20); do
  if curl -fsS --max-time 5 http://127.0.0.1:3000/ >/dev/null && curl -fsS --max-time 5 http://127.0.0.1:3002/ >/dev/null; then
    echo "healthy"
    exit 0
  fi
  sleep 3
done
echo "health check failed" >&2
docker compose logs --tail 50
exit 1
EOF
