import crypto from "crypto";
import jwt from "jsonwebtoken";
import { GraphQLError } from "graphql";
import {
    OAuthClient,
    OAuthAuthorizationCode,
    OAuthRefreshToken,
    OAuthRevokedJti,
    User,
} from "@avakado.ai/schemas";
import { dashboardOrigin } from "./passwordReset.js";
import { forgetSessionByJti, forgetSessionsForClient } from "./sessionCache.js";

export const DASHBOARD_CLIENT_ID = process.env.AVA_DASHBOARD_CLIENT_ID || "ava_dashboard";
export const OAUTH_ISSUER = process.env.OAUTH_ISSUER || "https://app.avakado.ai";
export const OAUTH_AUDIENCE = "ava";

export const ACCESS_TTL = process.env.OAUTH_ACCESS_TTL || "1h";
export const ACCESS_TTL_SECONDS = 60 * 60;
export const PERMANENT_TTL = process.env.OAUTH_PERMANENT_TTL || "3650d";
export const CODE_TTL_MS = 2 * 60 * 1000;
export const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const SSO_TTL = "8h";

export class OAuthError extends Error {
    constructor(error, description, status = 400) {
        super(description || error);
        this.error = error;
        this.error_description = description;
        this.status = status;
    }
}

export function sha256Hex(value) {
    return crypto.createHash("sha256").update(String(value)).digest("hex");
}

function hashesEqual(a, b) {
    if (!a || !b) return false;
    const left = Buffer.from(String(a));
    const right = Buffer.from(String(b));
    if (left.length !== right.length) return false;
    return crypto.timingSafeEqual(left, right);
}

export function clientIdFromUserId(userId) {
    return `ava_${userId}`;
}

export function generateClientSecret() {
    return `ava_sk_${crypto.randomBytes(32).toString("hex")}`;
}

function opaqueToken() {
    return crypto.randomBytes(32).toString("base64url");
}

function verifyPkce(verifier, challenge, method = "S256") {
    if (!challenge) return !verifier;
    if (!verifier) return false;
    if (method === "plain") return hashesEqual(verifier, challenge);
    const digest = crypto.createHash("sha256").update(verifier).digest("base64url");
    return hashesEqual(digest, challenge);
}

export function firstPartyOrigins() {
    const origin = dashboardOrigin();
    return [
        origin,
        "https://app.avakado.ai",
        "https://www.avakado.ai",
        "https://avakado.ai",
        "http://localhost:5173",
        "http://localhost:5174",
        "http://127.0.0.1:5174",
        "http://localhost:3000",
    ];
}

/** Pages on these hosts call app.avakado.ai with credentials, so either scheme is allowed. */
export function isCredentialExemptOrigin(origin) {
    if (!origin) return false;
    try {
        const url = new URL(origin);
        const host = url.hostname.toLowerCase();
        if (host === "www.avakado.ai" || host === "avakado.ai") return true;
        if ((host === "localhost" || host === "127.0.0.1") && url.port === "5174") return true;
    } catch {
        return false;
    }
    return false;
}

export function firstPartyRedirects() {
    const origin = dashboardOrigin();
    return [
        `${origin}/oauth/callback`,
        "https://app.avakado.ai/oauth/callback",
        "http://localhost:5173/oauth/callback",
        "http://localhost:5174/oauth/callback",
        "http://localhost:3000/oauth/callback",
    ];
}

export async function ensureDashboardClient() {
    const clientId = DASHBOARD_CLIENT_ID;
    const existing = await OAuthClient.findOne({ clientId });
    if (existing) return existing;
    try {
        return await OAuthClient.findOneAndUpdate(
            { clientId },
            {
                $setOnInsert: {
                    clientId,
                    name: "Ava Dashboard",
                    secretHash: null,
                    secretVersion: 1,
                    redirectUris: firstPartyRedirects(),
                    allowedOrigins: firstPartyOrigins(),
                    grantMode: "access_refresh",
                    isFirstParty: true,
                    revokedAt: null,
                },
            },
            { upsert: true, new: true }
        );
    } catch (error) {
        // Two PM2 workers can both miss findOne and then hit clientId_1.
        if (error?.code === 11000) {
            const raced = await OAuthClient.findOne({ clientId });
            if (raced) return raced;
        }
        throw error;
    }
}

const CLIENT_CACHE_MS = 60_000;
const clientCache = new Map();

export function forgetOauthClient(clientId) {
    if (clientId) clientCache.delete(clientId);
    forgetSessionsForClient(clientId);
}

export async function findActiveClient(clientId) {
    if (!clientId) return null;
    const cached = clientCache.get(clientId);
    if (cached && cached.expiresAt > Date.now()) return cached.client;
    const client = await OAuthClient.findOne({ clientId });
    const active = client && !client.revokedAt ? client : null;
    clientCache.set(clientId, { expiresAt: Date.now() + CLIENT_CACHE_MS, client: active });
    return active;
}

export function assertRedirectUri(client, redirectUri) {
    if (!redirectUri || !client.redirectUris?.includes(redirectUri)) {
        throw new OAuthError("invalid_request", "redirect_uri is not registered for this client");
    }
}

export function originAllowedForClient(client, origin) {
    if (!origin) return true;
    return Array.isArray(client.allowedOrigins) && client.allowedOrigins.includes(origin);
}

export async function originAllowed(origin) {
    if (!origin) return true;
    if (firstPartyOrigins().includes(origin) || isCredentialExemptOrigin(origin)) return true;
    const hit = await OAuthClient.exists({ allowedOrigins: origin, revokedAt: null });
    return Boolean(hit);
}

export function verifyClientSecret(client, secret) {
    if (!client.secretHash) return !secret;
    if (!secret) return false;
    return hashesEqual(client.secretHash, sha256Hex(secret));
}

function scopeString(user) {
    return Array.isArray(user.scopes) ? user.scopes.join(" ") : "";
}

function workosExpiresIn(accessToken) {
    const payload = jwt.decode(accessToken);
    return payload?.exp ? Math.max(1, payload.exp - Math.floor(Date.now() / 1000)) : 300;
}

export function workosOauthTokens(session, user) {
    if (!session?.access_token || !session?.refresh_token) {
        throw new OAuthError("invalid_grant", "WorkOS did not return a token pair");
    }
    return {
        token_type: "Bearer",
        access_token: session.access_token,
        refresh_token: session.refresh_token,
        expires_in: workosExpiresIn(session.access_token),
        scope: scopeString(user),
    };
}

async function saveWorkosCodeTokens(codeHash, session) {
    await OAuthAuthorizationCode.collection.updateOne(
        { codeHash },
        { $set: { workosAccessToken: session.access_token, workosRefreshToken: session.refresh_token } },
    );
}

async function takeWorkosCodeTokens(codeHash) {
    const doc = await OAuthAuthorizationCode.collection.findOne({ codeHash });
    await OAuthAuthorizationCode.collection.updateOne(
        { codeHash },
        { $unset: { workosAccessToken: "", workosRefreshToken: "" } },
    );
    return {
        access_token: doc?.workosAccessToken || null,
        refresh_token: doc?.workosRefreshToken || null,
    };
}

export async function readSsoSession(token) {
    if (!token) return null;
    const { workosConfigured, workosAuthenticateRefresh, workosResolveMongoUserId } = await import("@avakado.ai/persistence");
    if (!workosConfigured()) return null;
    try {
        const session = await workosAuthenticateRefresh(token);
        if (!session?.access_token) return null;
        const payload = jwt.decode(session.access_token);
        let mongoId = await workosResolveMongoUserId(payload);
        if (!mongoId && session.user?.external_id) mongoId = session.user.external_id;
        const user = mongoId
            ? await User.findById(mongoId).select("-password")
            : (session.user?.email ? await User.findOne({ email: session.user.email }).select("-password") : null);
        if (!user) return null;
        return { user, session };
    } catch {
        return null;
    }
}

export async function issueAuthorizationCode({ client, user, redirectUri, scope, codeChallenge, codeChallengeMethod, workosSession }) {
    assertRedirectUri(client, redirectUri);
    if (client.isFirstParty && !codeChallenge) {
        throw new OAuthError("invalid_request", "PKCE code_challenge is required for this client");
    }
    if (!workosSession?.access_token || !workosSession?.refresh_token) {
        throw new OAuthError("invalid_grant", "WorkOS session is required");
    }
    const code = opaqueToken();
    const codeHash = sha256Hex(code);
    await OAuthAuthorizationCode.create({
        codeHash,
        clientId: client.clientId,
        user: user._id,
        redirectUri,
        scope: scope || scopeString(user),
        codeChallenge: codeChallenge || null,
        codeChallengeMethod: codeChallenge ? (codeChallengeMethod || "S256") : null,
        expiresAt: new Date(Date.now() + CODE_TTL_MS),
    });
    await saveWorkosCodeTokens(codeHash, workosSession);
    return code;
}

export async function consumeAuthorizationCode({ code, client, redirectUri, codeVerifier }) {
    if (!code) throw new OAuthError("invalid_request", "code is required");
    const record = await OAuthAuthorizationCode.findOne({ codeHash: sha256Hex(code) });
    if (!record || record.clientId !== client.clientId) {
        throw new OAuthError("invalid_grant", "Authorization code is invalid");
    }
    if (record.consumedAt) throw new OAuthError("invalid_grant", "Authorization code has already been used");
    if (record.expiresAt.getTime() < Date.now()) throw new OAuthError("invalid_grant", "Authorization code expired");
    if (record.redirectUri !== redirectUri) throw new OAuthError("invalid_grant", "redirect_uri does not match");
    if (record.codeChallenge && !verifyPkce(codeVerifier, record.codeChallenge, record.codeChallengeMethod || "S256")) {
        throw new OAuthError("invalid_grant", "PKCE verification failed");
    }
    record.consumedAt = new Date();
    await record.save();
    const user = await User.findById(record.user).select("-password");
    if (!user) throw new OAuthError("invalid_grant", "User no longer exists");
    const workosSession = await takeWorkosCodeTokens(record.codeHash);
    if (!workosSession.access_token || !workosSession.refresh_token) {
        throw new OAuthError("invalid_grant", "Authorization code is invalid");
    }
    return { user, record, workosSession };
}

export async function authenticateClient({ clientId, clientSecret, codeVerifier }) {
    const client = await findActiveClient(clientId);
    if (!client) throw new OAuthError("invalid_client", "Unknown or revoked client", 401);
    if (client.secretHash) {
        if (!verifyClientSecret(client, clientSecret)) {
            throw new OAuthError("invalid_client", "Invalid client secret", 401);
        }
    } else if (!codeVerifier && !client.isFirstParty) {
        throw new OAuthError("invalid_client", "Client authentication failed", 401);
    }
    return client;
}

export async function exchangeAuthorizationCode(params) {
    const client = await authenticateClient({
        clientId: params.clientId || params.client_id,
        clientSecret: params.clientSecret || params.client_secret,
        codeVerifier: params.codeVerifier || params.code_verifier,
    });
    const { user, workosSession } = await consumeAuthorizationCode({
        code: params.code,
        client,
        redirectUri: params.redirect_uri,
        codeVerifier: params.code_verifier,
    });
    return workosOauthTokens(workosSession, user);
}

export async function revokeRefreshFamily({ familyId, userId, clientId }) {
    const filter = { revokedAt: null };
    if (familyId) filter.familyId = familyId;
    if (clientId) filter.clientId = clientId;
    if (userId) filter.user = userId;
    if (!familyId && !clientId && !userId) return 0;
    const result = await OAuthRefreshToken.updateMany(filter, { $set: { revokedAt: new Date() } });
    return result.modifiedCount || 0;
}

export async function rotateRefreshToken({ refreshToken, clientId, clientSecret }) {
    if (!refreshToken) throw new OAuthError("invalid_request", "refresh_token is required");
    if (clientId) await authenticateClient({ clientId, clientSecret });
    const { workosConfigured, workosAuthenticateRefresh, workosResolveMongoUserId } = await import("@avakado.ai/persistence");
    if (!workosConfigured()) throw new OAuthError("temporarily_unavailable", "WorkOS is not configured", 503);
    let session;
    try {
        session = await workosAuthenticateRefresh(refreshToken);
    } catch (error) {
        throw new OAuthError("invalid_grant", error.message || "Invalid refresh token");
    }
    const payload = jwt.decode(session?.access_token);
    let mongoId = await workosResolveMongoUserId(payload);
    if (!mongoId && session?.user?.external_id) mongoId = session.user.external_id;
    const user = mongoId
        ? await User.findById(mongoId).select("-password")
        : (session?.user?.email ? await User.findOne({ email: session.user.email }).select("-password") : null);
    if (!user) throw new OAuthError("invalid_grant", "User no longer exists");
    return workosOauthTokens({
        access_token: session.access_token,
        refresh_token: session.refresh_token || refreshToken,
    }, user);
}

export async function revokeAccessJti(jti, exp) {
    if (!jti) return;
    forgetSessionByJti(jti);
    const expiresAt = exp ? new Date(exp * 1000) : new Date(Date.now() + ACCESS_TTL_SECONDS * 1000);
    await OAuthRevokedJti.updateOne({ jti }, { $set: { jti, expiresAt } }, { upsert: true });
}

export async function isJtiRevoked(jti) {
    if (!jti) return false;
    return Boolean(await OAuthRevokedJti.exists({ jti }));
}

export async function revokeToken({ token, tokenTypeHint, clientId, clientSecret }) {
    if (!token) return;
    if (clientId) {
        try {
            await authenticateClient({ clientId, clientSecret });
        } catch {
            return;
        }
    }
    const { workosLooksLikeAccessToken, workosVerifyAccessToken, workosRevokeSession, workosAuthenticateRefresh } = await import("@avakado.ai/persistence");
    try {
        if (workosLooksLikeAccessToken(token)) {
            const verified = await workosVerifyAccessToken(token, { ignoreExpiration: true });
            if (verified.payload?.sid) await workosRevokeSession(verified.payload.sid);
            return;
        }
        if (tokenTypeHint !== "access_token") {
            const session = await workosAuthenticateRefresh(token);
            const payload = jwt.decode(session?.access_token);
            if (payload?.sid) await workosRevokeSession(payload.sid);
        }
    } catch {
        // RFC 7009: invalid tokens still 200
    }
}

async function workosDecodedAccess(accessToken, { ignoreExpiration = false } = {}) {
    const {
        workosTokensConfigured,
        workosLooksLikeAccessToken,
        workosVerifyAccessToken,
        workosResolveMongoUserId,
        workosResolveMongoEmail,
    } = await import("@avakado.ai/persistence");
    if (!workosTokensConfigured() || !workosLooksLikeAccessToken(accessToken)) return null;
    const verified = await workosVerifyAccessToken(accessToken, { ignoreExpiration });
    if (!verified.payload?.sub) {
        return { success: false, expired: verified.expired, message: verified.message, decoded: null };
    }
    if (!verified.success && !(ignoreExpiration && verified.expired)) {
        return { success: false, expired: verified.expired, message: verified.message, decoded: null };
    }
    let mongoId = await workosResolveMongoUserId(verified.payload);
    if (!mongoId) {
        const email = await workosResolveMongoEmail(verified.payload);
        const user = email ? await User.findOne({ email }).select("_id") : null;
        mongoId = user?._id ? String(user._id) : null;
    }
    if (!mongoId) {
        return { success: false, expired: verified.expired, message: "Invalid decoded token payload", decoded: null };
    }
    return {
        success: verified.success || ignoreExpiration,
        expired: verified.expired,
        message: verified.message,
        decoded: {
            id: String(mongoId),
            sub: verified.payload.sub,
            sid: verified.payload.sid || null,
            jti: verified.payload.sid || verified.payload.sub,
            exp: verified.payload.exp,
            token_use: "workos",
        },
    };
}

/** A signature-valid access token whose exp has passed. Null for any other failure. */
export async function decodeExpiredAccessJwt(accessToken) {
    if (!accessToken) return null;
    const workos = await workosDecodedAccess(accessToken, { ignoreExpiration: true });
    if (!workos?.decoded?.id || !workos.expired) return null;
    return workos.decoded;
}

export async function verifyAccessJwt(accessToken) {
    if (!accessToken) return { success: false, message: "No access token provided", data: { decoded: null } };
    const workos = await workosDecodedAccess(accessToken);
    if (!workos?.success || !workos.decoded?.id) {
        return { success: false, message: workos?.message || "Invalid access token", data: { decoded: null } };
    }
    return { success: true, message: "Valid Access Token", data: { decoded: workos.decoded } };
}

export async function authenticatePassword(email, password) {
    const user = await User.findOne({ email });
    if (!user || !user._id) throw new GraphQLError("Invalid email", { extensions: { code: "UNAUTHENTICATED" } });
    const { workosConfigured, workosAuthenticatePassword } = await import("@avakado.ai/persistence");
    if (!workosConfigured()) {
        throw new GraphQLError("Authentication is unavailable", { extensions: { code: "UNAUTHENTICATED" } });
    }
    let workosSession = null;
    try {
        workosSession = await workosAuthenticatePassword(email, password);
        console.log("[auth] login source=workos", {
            userId: String(user._id),
            workosUserId: workosSession?.user?.id || null,
        });
    } catch (error) {
        const reason = error.message || "WorkOS authentication failed";
        console.warn("[auth] WorkOS password auth failed", {
            userId: String(user._id),
            reason,
        });
        if (/verif/i.test(reason)) {
            throw new GraphQLError("Email not verified", { extensions: { code: "UNAUTHENTICATED" } });
        }
        throw new GraphQLError("Invalid password", { extensions: { code: "UNAUTHENTICATED" } });
    }
    if (workosSession?.user && workosSession.user.email_verified === false) {
        throw new GraphQLError("Email not verified", { extensions: { code: "UNAUTHENTICATED" } });
    }
    const safe = user.toObject();
    delete safe.password;
    return { user, userResponse: safe, workosSession };
}

export async function createUserOauthClient({ user, name, redirectUris, allowedOrigins }) {
    const existing = await OAuthClient.findOne({ createdBy: user._id });
    if (existing) {
        throw new GraphQLError("You already have an OAuth client. Rotate the secret instead.", { extensions: { code: "CLIENT_EXISTS" } });
    }
    if (!Array.isArray(redirectUris) || redirectUris.length === 0) {
        throw new GraphQLError("At least one redirect URI is required", { extensions: { code: "BAD_USER_INPUT" } });
    }
    const secret = generateClientSecret();
    const client = await OAuthClient.create({
        clientId: clientIdFromUserId(user._id),
        name: name || `${user.name || "Ava"} API`,
        business: user.business,
        createdBy: user._id,
        secretHash: sha256Hex(secret),
        secretVersion: 1,
        redirectUris: redirectUris || [],
        allowedOrigins: allowedOrigins || [],
        grantMode: "access_refresh",
        isFirstParty: false,
    });
    return { client, clientSecret: secret };
}

export async function findMutableOauthClient(user) {
    if (!user?._id) return null;
    const mine = await OAuthClient.findOne({ createdBy: user._id, isFirstParty: { $ne: true } });
    if (mine) return mine;
    const isAdmin = user.role === "admin" || user.role === "superAdmin";
    if (!isAdmin) return null;
    return OAuthClient.findOne({ business: user.business, isFirstParty: { $ne: true } });
}

export function assertCanManageOauthClient(user, client) {
    if (!client) {
        throw new GraphQLError("OAuth client not found", { extensions: { code: "NOT_FOUND" } });
    }
    const isCreator = String(client.createdBy) === String(user._id);
    const isAdmin = user.role === "admin" || user.role === "superAdmin";
    if (!isCreator && !isAdmin) {
        throw new GraphQLError("Only the creator or an admin can manage this client", { extensions: { code: "FORBIDDEN" } });
    }
    return client;
}

export async function rotateOauthClientSecret(client) {
    const secret = generateClientSecret();
    client.secretHash = sha256Hex(secret);
    client.secretVersion = (client.secretVersion || 1) + 1;
    await client.save();
    forgetOauthClient(client.clientId);
    await revokeRefreshFamily({ clientId: client.clientId });
    return { client, clientSecret: secret };
}

export async function publicClientView(client) {
    if (!client) return null;
    return {
        clientId: client.clientId,
        name: client.name,
        redirectUris: client.redirectUris || [],
        allowedOrigins: client.allowedOrigins || [],
        grantMode: "access_refresh",
        secretVersion: client.secretVersion,
        revokedAt: client.revokedAt,
        createdAt: client.createdAt,
        isFirstParty: client.isFirstParty,
    };
}
