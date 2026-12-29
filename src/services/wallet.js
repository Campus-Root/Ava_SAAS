import { Business } from "@avakado.ai/schemas";
import { walletConfigured, walletGetBalance, walletPostLedger, walletSetActive, walletTrialGrant } from "@avakado.ai/persistence";
import { sendKafkaMessage } from "../utils/kafka.js";

export async function readBusinessCredits(businessId) {
    if (walletConfigured()) {
        try {
            const result = await walletGetBalance(businessId);
            return result.data;
        } catch (error) {
            console.error("[wallet] balance read failed, falling back to projection", error.message);
        }
    }
    const business = await Business.findById(businessId).select("credits");
    return business?.credits || null;
}

export async function grantTrialCredits({ businessId, credits, freeTrailExpiry }) {
    if (walletConfigured()) {
        return walletTrialGrant({
            businessId,
            credits,
            freeTrailExpiry,
            idempotencyKey: `trial:${businessId}`,
        });
    }
    return Business.findByIdAndUpdate(
        businessId,
        {
            $set: {
                "credits.freeTrailClaimed": true,
                "credits.active": true,
                "credits.balance": credits,
                "credits.lastUpdated": new Date(),
                "credits.freeTrailExpiry": freeTrailExpiry,
            },
        },
        { new: true, select: "credits" },
    );
}

export async function setCreditsActive(businessId, active) {
    if (walletConfigured()) return walletSetActive(businessId, active);
    return Business.findByIdAndUpdate(
        businessId,
        { $set: { "credits.active": Boolean(active), "credits.lastUpdated": new Date() } },
        { new: true, select: "credits" },
    );
}

export async function publishWalletIntent(entry) {
    if (walletConfigured() && entry?.direction) {
        return walletPostLedger(entry);
    }
    return sendKafkaMessage({
        topic: "credit-ledger",
        messages: [{ key: String(entry.businessId), value: JSON.stringify(entry) }],
        acks: -1,
        throwOnError: true,
    });
}
