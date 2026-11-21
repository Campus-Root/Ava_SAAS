import { CURRENT_SUBSCRIPTION_STATUSES, Subscription } from "@avakado.ai/schemas";
import { Plan } from "@avakado.ai/schemas";
import { Business } from "@avakado.ai/schemas";
import { GraphQLError } from "graphql";
import { RazorPayService } from "./razorPayService.js";

const MS_PER_DAY = 24 * 60 * 60 * 1000;


export const razorpayPlanId = (plan) => plan?.paymentGateWay?.razorpay?.plan_id;

const toUnixDate = (unix) => (unix ? new Date(Number(unix) * 1000) : null);

export const checkoutSubscription = (rzpSub, amount, currency = "INR") => ({
    keyId: RazorPayService.getPublicKey(),
    mode: "subscription",
    subscriptionId: rzpSub?.id || null,
    orderId: null,
    amount: amount?.value ?? 0,
    amountPaise: Math.round((amount?.value ?? 0) * 100),
    currency: amount?.currency || currency,
    shortUrl: rzpSub?.short_url || null
});

export const checkoutOrder = (order, amountRupees, currency = "INR") => ({
    keyId: RazorPayService.getPublicKey(),
    mode: "order",
    subscriptionId: null,
    orderId: order?.id || null,
    amount: amountRupees,
    amountPaise: Math.round(amountRupees * 100),
    currency: order?.currency || currency,
    shortUrl: null
});

export const supersedeCurrent = async (businessId, { reason, exceptId } = {}) => {
    const filter = {
        business: businessId,
        status: { $in: CURRENT_SUBSCRIPTION_STATUSES }
    };
    if (exceptId) filter._id = { $ne: exceptId };
    const current = await Subscription.findOne(filter);
    if (!current) return null;
    if (current.gateway === "razorpay" && current.gatewaySubscriptionId) {
        try {
            await RazorPayService.cancelSubscription(current.gatewaySubscriptionId);
        } catch (error) {
            console.error("Failed to cancel previous Razorpay subscription", error);
        }
    }
    current.status = "cancelled";
    current.cancelAtPeriodEnd = false;
    current.cancelledAt = new Date();
    current.cancelReason = reason || "Replaced by a new subscription";
    current.endedAt = new Date();
    current.set("pendingChange", undefined);
    await current.save();
    return current;
}

export function calculateUpgradeProration(currentPlan, targetPlan, subscription, now = new Date()) {
    const currentAmount = currentPlan?.amount?.value || 0;
    const targetAmount = targetPlan?.amount?.value || 0;
    const periodStart = subscription?.billing?.periodStart;
    const periodEnd = subscription?.billing?.periodEnd;
    const creditDelta = Math.max(0, (targetPlan.credits || 0) - (currentPlan.credits || 0));
    if (!periodStart || !periodEnd) {
        return {
            remainingDays: targetPlan.validity || 0,
            unusedAmount: 0,
            chargeAmount: Math.max(0, targetAmount - currentAmount),
            creditDelta
        };
    }
    const periodMs = Math.max(1, new Date(periodEnd) - new Date(periodStart));
    const remainingMs = Math.max(0, new Date(periodEnd) - now);
    const remainingRatio = Math.min(1, remainingMs / periodMs);
    const unusedAmount = Math.round(currentAmount * remainingRatio);
    const chargeAmount = Math.max(0, Math.round((targetAmount - currentAmount) * remainingRatio));
    return {
        remainingDays: Math.ceil(remainingMs / MS_PER_DAY),
        unusedAmount,
        chargeAmount,
        creditDelta
    };
}

export const applyGatewayBilling = (subscription, rzpSub) => {
    if (!rzpSub) return subscription;
    subscription.gatewayPayload = rzpSub;
    if (rzpSub.id) subscription.gatewaySubscriptionId = rzpSub.id;
    if (rzpSub.short_url) subscription.shortUrl = rzpSub.short_url;
    subscription.billing = {
        ...(subscription.billing || {}),
        periodStart: toUnixDate(rzpSub.current_start) || subscription.billing?.periodStart,
        periodEnd: toUnixDate(rzpSub.current_end) || subscription.billing?.periodEnd,
        nextChargeAt: toUnixDate(rzpSub.charge_at) || subscription.billing?.nextChargeAt,
        paidCount: rzpSub.paid_count ?? subscription.billing?.paidCount ?? 0,
        totalCount: rzpSub.total_count ?? subscription.billing?.totalCount
    };
    return subscription;
}

export function gql(message, code = "BAD_USER_INPUT") {
    return new GraphQLError(message, { extensions: { code } });
}

export async function loadPublicPlanByCode(code) {
    const plan = await Plan.findOne({ code, public: true, status: "active" });
    if (!plan) throw gql("Plan not found", "NOT_FOUND");
    return plan;
}

export async function populateSubscription(subscription) {
    await subscription.populate(["plan", "pendingChange.targetPlan"]);
    return subscription;
}

export async function setActiveSubscription(businessId, subscription, _plan, { planActive = true } = {}) {
    await Business.findByIdAndUpdate(businessId, {
        $set: {
            "credits.currentSubscription": subscription._id,
            "credits.active": planActive,
            "credits.carryForward": 0,
            "credits.lastUpdated": new Date(),
        },
    });
}

export function applyPlanFields(subscription, target) {
    subscription.plan = target._id;
    subscription.planCode = target.code;
    subscription.amount = target.amount;
    subscription.creditsPerCycle = target.credits;
    subscription.spendRatio = target.spendRatio;
    subscription.status = "active";
    subscription.cancelAtPeriodEnd = false;
    subscription.set("pendingChange", undefined);
    return subscription;
}
