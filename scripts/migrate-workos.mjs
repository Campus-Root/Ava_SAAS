import dotenv from "dotenv";
import mongoose from "mongoose";
import pg from "pg";
import {
    workosConfigured,
    workosEnsureMembership,
    workosEnsureOrganization,
    workosEnsureUser,
} from "@avakado.ai/persistence";

dotenv.config();

if (!workosConfigured()) {
    console.error("WORKOS_API_KEY and WORKOS_CLIENT_ID are required");
    process.exit(1);
}
if (!process.env.MONGO_URI) {
    console.error("MONGO_URI is required");
    process.exit(1);
}

await mongoose.connect(process.env.MONGO_URI);
const db = mongoose.connection.db;
const businesses = await db.collection("Businesses").find({}).toArray();
const users = await db.collection("Users").find({}).toArray();
const pool = process.env.POSTGRES_URI
    ? new pg.Pool({ connectionString: process.env.POSTGRES_URI })
    : null;

const summary = {
    businesses: businesses.length,
    users: users.length,
    orgs: 0,
    migratedUsers: 0,
    memberships: 0,
    skippedUsers: 0,
    errors: [],
};

const orgByBusiness = new Map();

for (const business of businesses) {
    try {
        const org = await workosEnsureOrganization({
            name: business.name || String(business._id),
            externalId: String(business._id),
        });
        orgByBusiness.set(String(business._id), org);
        summary.orgs += 1;
        if (pool) {
            await pool.query(
                `INSERT INTO tenants (id, name, workos_org_id, status, updated_at)
                 VALUES ($1, $2, $3, 'active', now())
                 ON CONFLICT (id) DO UPDATE SET
                   name = COALESCE(EXCLUDED.name, tenants.name),
                   workos_org_id = COALESCE(EXCLUDED.workos_org_id, tenants.workos_org_id),
                   updated_at = now()`,
                [String(business._id), business.name || null, org?.id || null],
            );
        }
        console.log(`[org] ${business.name || business._id} -> ${org?.id}`);
    } catch (error) {
        summary.errors.push({ type: "org", id: String(business._id), message: error.message });
        console.error(`[org] failed ${business._id}: ${error.message}`);
    }
}

for (const user of users) {
    if (!user.email) {
        summary.skippedUsers += 1;
        continue;
    }
    try {
        const workosUser = await workosEnsureUser({
            email: user.email,
            passwordHash: user.password || undefined,
            name: user.name,
            emailVerified: Boolean(user.isVerified),
            externalId: String(user._id),
        });
        summary.migratedUsers += 1;
        const org = user.business ? orgByBusiness.get(String(user.business)) : null;
        if (workosUser?.id && org?.id) {
            await workosEnsureMembership({
                userId: workosUser.id,
                organizationId: org.id,
                roleSlug: user.role === "manager" ? "member" : "admin",
            });
            summary.memberships += 1;
        }
        if (pool && user.business) {
            await pool.query(
                `INSERT INTO tenant_members (tenant_id, user_id, email, role, scopes, workos_user_id, updated_at)
                 VALUES ($1, $2, $3, $4, $5, $6, now())
                 ON CONFLICT (tenant_id, user_id) DO UPDATE SET
                   email = COALESCE(EXCLUDED.email, tenant_members.email),
                   role = COALESCE(EXCLUDED.role, tenant_members.role),
                   scopes = EXCLUDED.scopes,
                   workos_user_id = COALESCE(EXCLUDED.workos_user_id, tenant_members.workos_user_id),
                   updated_at = now()`,
                [
                    String(user.business),
                    String(user._id),
                    user.email,
                    user.role || null,
                    user.scopes || [],
                    workosUser?.id || null,
                ],
            );
        }
        console.log(`[user] ${user.email} verified=${Boolean(user.isVerified)} -> ${workosUser?.id}`);
    } catch (error) {
        summary.errors.push({ type: "user", email: user.email, message: error.message });
        console.error(`[user] failed ${user.email}: ${error.message}`);
    }
}

console.log(JSON.stringify(summary, null, 2));
if (pool) await pool.end();
await mongoose.disconnect();
if (summary.errors.length) process.exit(1);
