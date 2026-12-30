import { Business, User } from "@avakado.ai/schemas";
import {
    backfillFromMongo,
    migrateControlPlane,
    postgresConfigured,
    upsertMember,
    upsertTenant,
    workosConfigured,
    workosEnsureMembership,
    workosEnsureOrganization,
    workosEnsureUser,
} from "@avakado.ai/persistence";

export async function initializeControlPlane() {
    if (!postgresConfigured()) return { skipped: true };
    await migrateControlPlane();
    const [businesses, users] = await Promise.all([
        Business.find({}).select("_id name").lean(),
        User.find({}).select("_id email role scopes business").lean(),
    ]);
    return backfillFromMongo({ businesses, users });
}

export async function syncTenant({ business, user }) {
    if (!business?._id) return;
    let workosOrgId = null;
    let workosUserId = null;
    if (workosConfigured()) {
        try {
            const org = await workosEnsureOrganization({
                name: business.name || String(business._id),
                externalId: String(business._id),
            });
            workosOrgId = org?.id || null;
            if (user?.email) {
                const created = await workosEnsureUser({
                    email: user.email,
                    password: user.passwordPlain || undefined,
                    passwordHash: user.passwordPlain ? undefined : user.passwordHash,
                    name: user.name,
                    emailVerified: Boolean(user.isVerified),
                    externalId: user._id ? String(user._id) : undefined,
                });
                workosUserId = created?.id || null;
                if (workosUserId && workosOrgId) {
                    await workosEnsureMembership({
                        userId: workosUserId,
                        organizationId: workosOrgId,
                        roleSlug: user.role === "manager" ? "member" : "admin",
                    });
                }
            }
        } catch (error) {
            console.error("[workos] tenant sync failed", error.message);
        }
    }
    if (postgresConfigured()) {
        await upsertTenant({ id: business._id, name: business.name, workosOrgId });
        if (user?._id) {
            await upsertMember({
                tenantId: business._id,
                userId: user._id,
                email: user.email,
                role: user.role,
                scopes: user.scopes || [],
                workosUserId,
            });
        }
    }
    return { workosOrgId, workosUserId };
}
