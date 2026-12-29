import { CallSession, Lead, Message, Conversation } from "@avakado.ai/schemas";
import { cloudflareIntegration } from "./cloudflare.js";
import { resolveTenantStore, tenantObjectPrefix } from "@avakado.ai/persistence";
import { publishWalletIntent } from "./wallet.js";

export async function measureTenantStorage(businessId) {
    const tenantId = String(businessId);
    const store = await resolveTenantStore(tenantId);
    const prefix = store.r2_prefix || tenantObjectPrefix(tenantId);
    const [leads, conversations, messages, calls, objects] = await Promise.all([
        Lead.countDocuments({ business: businessId }),
        Conversation.countDocuments({ business: businessId }),
        Message.countDocuments({ business: businessId }),
        CallSession.countDocuments({ business: businessId }),
        cloudflareIntegration.getBucketSize({ Bucket: "ava-client-documents", Prefix: prefix }).catch(() => ({ bytes: 0 })),
    ]);
    return {
        tenantId,
        store,
        documents: { leads, conversations, messages, calls },
        objectBytes: objects.bytes || 0,
        vectorNamespace: store.vector_namespace,
    };
}

export async function meterStorageUsage(businessId) {
    const usage = await measureTenantStorage(businessId);
    const credits = Math.ceil((usage.objectBytes || 0) / (1024 * 1024 * 1024));
    if (credits > 0) {
        await publishWalletIntent({
            businessId,
            direction: "debit",
            credits,
            idempotencyKey: `storage:${businessId}:${new Date().toISOString().slice(0, 10)}`,
            note: "platform.storage",
            meta: { category: "platform.storage", objectBytes: usage.objectBytes },
        });
    }
    return usage;
}
