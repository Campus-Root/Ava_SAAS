import crypto from "crypto";
import { cacheDel, cacheGet, cacheSet, getJson, setJson } from "@avakado.ai/persistence";

/** Long enough for one dashboard's parallel queries. Short enough that a revoked token dies quickly. */
export const SESSION_CACHE_MS = 5_000;
const sessions = new Map();

function keyFor(token) {
    return crypto.createHash("sha256").update(String(token)).digest("hex");
}

function redisKey(token) {
    return `session:${keyFor(token)}`;
}

/** The user already verified for this exact token, or null. */
export async function readSession(token) {
    if (!token) return null;
    const key = keyFor(token);
    const hit = sessions.get(key);
    if (hit && hit.expiresAt > Date.now()) return hit.user;
    if (hit) sessions.delete(key);
    const remote = await getJson(redisKey(token));
    if (!remote?.user) return null;
    sessions.set(key, { expiresAt: Date.now() + SESSION_CACHE_MS, user: remote.user, jti: remote.jti, cid: remote.cid });
    return remote.user;
}

export async function rememberSession(token, user, { jti, cid } = {}) {
    if (!token || !user?._id) return;
    const entry = {
        expiresAt: Date.now() + SESSION_CACHE_MS,
        user,
        jti: jti || null,
        cid: cid || null,
    };
    sessions.set(keyFor(token), entry);
    await setJson(redisKey(token), { user, jti: entry.jti, cid: entry.cid }, Math.ceil(SESSION_CACHE_MS / 1000));
    if (jti) await cacheSet(`session:jti:${jti}`, keyFor(token), 60 * 60);
    if (cid) await cacheSet(`session:cid:${cid}:${keyFor(token)}`, "1", 60 * 60);
    if (sessions.size <= 1000) return;
    const now = Date.now();
    for (const [key, cached] of sessions) {
        if (cached.expiresAt <= now) sessions.delete(key);
    }
}

export async function forgetSessionByJti(jti) {
    if (!jti) return;
    for (const [key, entry] of sessions) {
        if (entry.jti === jti) sessions.delete(key);
    }
    const tokenKey = await cacheGet(`session:jti:${jti}`);
    if (tokenKey) {
        await cacheDel(`session:${tokenKey}`);
        await cacheDel(`session:jti:${jti}`);
    }
}

export async function forgetSessionsForClient(clientId) {
    if (!clientId) return;
    for (const [key, entry] of sessions) {
        if (entry.cid === clientId) sessions.delete(key);
    }
}
