import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import 'dotenv/config'
import { User } from '@avakado.ai/schemas';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import { GraphQLError } from 'graphql';
import { Log } from '@avakado.ai/schemas';
import { Business } from "@avakado.ai/schemas";
import { fireAndForgetAxios } from "../utils/fireAndForget.js";
import { clearRefreshCookie, clearSsoCookie } from "../utils/authCookies.js";
import { requestPasswordReset as issuePasswordReset, resetPassword as consumePasswordReset } from "./passwordReset.js";
import {
    authenticatePassword,
    verifyAccessJwt,
    decodeExpiredAccessJwt,
    revokeRefreshFamily,
} from "./oauthService.js";

class AuthService {
    async verifyAccessToken(accessToken) {
        return verifyAccessJwt(accessToken);
    }
    async verifyTokens(accessToken) {
        try {
            return await verifyAccessJwt(accessToken);
        } catch (error) {
            console.error('Token verification error:', error);
            return { success: false, message: 'Error verifying tokens', data: { decoded: null } };
        }
    }
    /** New access token when the bearer is expired and the dashboard refresh cookie is still valid. The presented token is then revoked. */
    async renewExpiredDashboardAccess(accessToken, refreshToken) {
        const decoded = await decodeExpiredAccessJwt(accessToken);
        if (!decoded?.id) return null;
        const { workosAuthenticateRefresh } = await import("@avakado.ai/persistence");
        try {
            const refreshed = await workosAuthenticateRefresh(refreshToken);
            if (!refreshed?.access_token) return null;
            const payload = jwt.decode(refreshed.access_token);
            const expiresIn = payload?.exp ? Math.max(1, payload.exp - Math.floor(Date.now() / 1000)) : 300;
            return {
                accessToken: refreshed.access_token,
                refreshToken: refreshed.refresh_token || refreshToken,
                expiresIn,
                decoded: { id: decoded.id },
            };
        } catch (error) {
            console.warn("[auth] WorkOS refresh failed", error.message);
            return null;
        }
    }
    async verifyDecodedToken(decoded) {
        if (!decoded || !decoded.id) throw new GraphQLError('Invalid decoded token payload', { extensions: { code: 'UNAUTHENTICATED' } });
        const user = await User.findById(decoded.id).select("-password");
        if (!user || !user._id) throw new GraphQLError('Invalid decoded token payload', { extensions: { code: 'UNAUTHENTICATED' } });
        return { success: true, message: "Valid Decoded Token", data: user };
    }
    async login(email, password, ipAddress, userAgent) {
        const { user, userResponse, workosSession } = await authenticatePassword(email, password);
        if (!workosSession?.access_token || !workosSession?.refresh_token) {
            throw new GraphQLError("Authentication is unavailable", { extensions: { code: "UNAUTHENTICATED" } });
        }
        const payload = jwt.decode(workosSession.access_token);
        const expiresIn = payload?.exp ? Math.max(1, payload.exp - Math.floor(Date.now() / 1000)) : 300;
        await Log.create({ user: user._id, business: user.business, level: 'info', event: 'login', category: 'AUTHENTICATION', status: 'SUCCESS', message: 'Login successful', service: 'auth', meta: { ipAddress, userAgent, source: 'workos' } });
        return { accessToken: workosSession.access_token, refreshToken: workosSession.refresh_token, expiresIn, user: userResponse };
    }

    async register(user, ipAddress, userAgent) {
        const { name, email, password, BusinessName, logoURL="" } = user;
        if (!name || !email || !password || !BusinessName) {
            throw new GraphQLError("Missing required fields", { extensions: { code: "MISSING_FIELDS" } });
        }

        const hashedPassword = await bcrypt.hash(password, 12);
        const emailToken = crypto.randomBytes(7).toString("hex");
        let userDoc;

        await mongoose.connection.transaction(async (session) => {
            const existingBusiness = await Business.findOne({ name: BusinessName }).session(session);
            if (existingBusiness) {
                throw new GraphQLError("Business already exists", { extensions: { code: "BUSINESS_ALREADY_EXISTS" } });
            }

            const existingUser = await User.findOne({ email }).session(session);
            if (existingUser) {
                throw new GraphQLError("Email already exists", { extensions: { code: "EMAIL_ALREADY_EXISTS" } });
            }

            const [business] = await Business.create([{ name: BusinessName, logoURL }], { session });
            const [createdUser] = await User.create([{
                name,
                email,
                password: hashedPassword,
                role: "admin",
                isVerified: false,
                emailToken,
            }], { session });

            business.createdBy = createdUser._id;
            createdUser.business = business._id;

            await business.save({ session });
            await createdUser.save({ session });
            await Log.create([{
                user: createdUser._id,
                business: business._id,
                level: "info",
                event: "email verification",
                category: "AUTHENTICATION",
                status: "SUCCESS",
                message: "Email verification sent",
                service: "auth",
                meta: { ipAddress, userAgent },
            }], { session });

            userDoc = createdUser;
        });

        this.sendRegistrationEmails(userDoc);
        try {
            const { syncTenant } = await import("./controlPlane.js");
            const business = await Business.findById(userDoc.business);
            const synced = await syncTenant({
                business,
                user: { ...userDoc.toObject(), passwordPlain: password, isVerified: false },
            });
            if (synced?.workosUserId) {
                await User.updateOne({ _id: userDoc._id }, { $unset: { password: "" } });
            }
        } catch (error) {
            console.error("[control-plane] registration dual-write failed", error.message);
        }
        return { success: true, message: "Registration successful. Verification email sent." };
    }

    sendRegistrationEmails(user) {
        fireAndForgetAxios("POST", `${process.env.WEBHOOKS_URL}aux/trigger-email`, {
            mode: "SYSTEM",
            config: { to: user.email },
            body: {
                template: "emailVerification",
                data: {
                    subject: "[AVA] Click this link to confirm your email address",
                    url: `${process.env.WEBHOOKS_URL}aux/verification?service=email&code=${user.emailToken}&email=${user.email}`,
                    name: user.name
                }
            }
        });
    }

    async issueAccessForUser(user, refreshToken) {
        const { workosAuthenticateRefresh } = await import("@avakado.ai/persistence");
        const refreshed = await workosAuthenticateRefresh(refreshToken);
        if (!refreshed?.access_token) {
            throw new GraphQLError("Authentication required", { extensions: { code: "UNAUTHENTICATED" } });
        }
        return {
            access_token: refreshed.access_token,
            refresh_token: refreshed.refresh_token || refreshToken,
        };
    }

    async logout(res, user) {
        if (user?._id) {
            await revokeRefreshFamily({ userId: user._id });
            try {
                const { workosConfigured, workosRevokeUserSessions } = await import("@avakado.ai/persistence");
                if (workosConfigured()) {
                    await workosRevokeUserSessions({ externalId: String(user._id), email: user.email });
                }
            } catch (error) {
                console.warn("[auth] WorkOS session revoke failed", error.message);
            }
        }
        clearRefreshCookie(res);
        clearSsoCookie(res);
        return true;
    }
    requestPasswordReset(email) {
        return issuePasswordReset(User, email);
    }
    async resetPassword({ token, email, password }) {
        const result = await consumePasswordReset(User, { token, email, password });
        const user = await User.findOne({ email });
        if (user) {
            await revokeRefreshFamily({ userId: user._id });
            try {
                const { workosConfigured, workosRevokeUserSessions } = await import("@avakado.ai/persistence");
                if (workosConfigured()) {
                    await workosRevokeUserSessions({ externalId: String(user._id), email: user.email });
                }
            } catch (error) {
                console.warn("[auth] WorkOS session revoke failed", error.message);
            }
        }
        return result;
    }
    verifyEmail(user) { }
    verifyPhone(user) { }
    verifyOTP(user) { }
    verifyEmailOTP(user) { }
    verifyPhoneOTP(user) { }
}
export default new AuthService();
