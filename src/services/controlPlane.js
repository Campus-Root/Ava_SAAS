import { Business, User } from "@avakado.ai/schemas";
import {
    backfillFromMongo,
    migrateControlPlane,
    postgresConfigured,
    upsertMember,
    upsertTenant,
    workosConfigured,
    workosCreateOrganization,
    workosCreateUser,
    workosEnsureMembership,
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
            const org = await workosCreateOrganization(business.name || String(business._id));
            workosOrgId = org?.id || null;
            if (user?.email) {
                const created = await workosCreateUser({
                    email: user.email,
                    password: user.passwordPlain || undefined,
                    firstName: user.name,
                });
                workosUserId = created?.id || null;
                if (workosUserId && workosOrgId) {
                    await workosEnsureMembership({ userId: workosUserId, organizationId: workosOrgId });
                }
            }
        } catch (error) {
            console.error("[workos] tenant sync failed", error.message);
        }
    }
    if (!postgresConfigured()) return;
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
