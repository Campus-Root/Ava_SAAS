import { Plan } from '@avakado.ai/schemas';
import { CURRENT_SUBSCRIPTION_STATUSES, Subscription } from "@avakado.ai/schemas";
import { Payment } from "@avakado.ai/schemas";
import graphqlFields from "graphql-fields";
import { getSelectFields } from '../../utils/graphqlTools.js';
import { GraphQLError } from "graphql";
import axios from "axios";
import {
    applyGatewayBilling, checkoutOrder, checkoutSubscription, razorpayPlanId, setActiveSubscription, supersedeCurrent,
} from "../../services/subscriptionService.js";
import { Business } from "@avakado.ai/schemas";
import { RazorPayService } from "../../services/razorPayService.js";
import { canClaimFreeTrial, freeTrialGrant, freeTrialResetJob, topupAllowed, buildTopupPaymentDoc } from "../../services/billingRules.js";
import { grantTrialCredits, setCreditsActive } from "../../services/wallet.js";
import { upsertEntitlement } from "@avakado.ai/persistence";


import { CHANGEABLE_STATUSES, PAID_PLAN_TYPES, periodEndResetJob, planChangeApplyAt, planChangeKind } from "../../services/creditsCycle.js";

const compactInput = (input = {}) => {
    const update = {};
    for (const [key, value] of Object.entries(input)) {
        if (value !== undefined) update[key] = value;
    }
    return update;
};


const populateAllowedTopUps = async (plans, info) => {
    const requestedFields = graphqlFields(info, {}, { processArguments: false });
    const source = requestedFields.data || requestedFields;
    const { populateFields } = getSelectFields(source);
    if (!populateFields?.allowedTopUps) return plans;
    await Plan.populate(plans, { path: "allowedTopUps", select: populateFields.allowedTopUps });
    return plans;
};

const scheduleResetCredits = async ({ idempotencyKey, name, body, runAt }) => {
    try {
        console.log(`seting up cron job for ${name}`);
        const response = await axios.post("https://socketio.avakado.ai/api/cron", {
            "id": idempotencyKey,
            "name": name,
            "scheduleType": "once",
            "runAt": runAt,
            "type": "http",
            "url": "https://chat.avakado.ai/aux/trigger-reset-credits",
            "method": "POST",
            "headers": { "Content-Type": "application/json" },
            "body": body,
            "enabled": true,
            "miscIds": body,
        })
        console.log(`cron job set up for ${name}`, response.data);
    } catch (error) {
        console.error(error);
        throw new GraphQLError(`Failed to set up cron job for ${name}`, { extensions: { code: "INTERNAL_SERVER_ERROR" } });
    }
};
export const paymentResolvers = {
    Query: {
        async fetchPlans(_, { code, name, type, status, id, sort = { updatedAt: -1 } }, context, info) {
            const filter = { business: context.user.business };
            if (id) filter._id = id;
            if (code) filter.code = code;
            if (name) filter.name = { $regex: name, $options: "i" };
            if (status) filter.status = status;
            if (type) filter.type = type;
            const plans = await Plan.find(filter).sort(sort);
            await populateAllowedTopUps(plans, info);
            return plans;
        },
        async fetchPublicPlans(_, { code, name, id, status = "active", type, sort = { updatedAt: -1 } }, context, info) {
            const filter = { public: true };
            if (id) filter._id = id;
            if (code) filter.code = code;
            if (name) filter.name = { $regex: name, $options: "i" };
            if (status) filter.status = status;
            if (type) filter.type = type;
            const plans = await Plan.find(filter).sort(sort);
            await populateAllowedTopUps(plans, info);
            return plans;
        },
        async subscriptionHistory(_, { page = 1, limit = 10, id, planId, status, startedAt, endedAt, cancelledAt, sort = { updatedAt: -1 } }, context, info) {
            const requestedFields = graphqlFields(info, {}, { processArguments: false });
            const { rootFields, populateFields } = getSelectFields(requestedFields.data);
            let filter = { business: context.user.business };
            if (id) filter._id = id;
            if (planId) filter.plan = planId;
            if (status) filter.status = status;
            if (startedAt) filter.startedAt = { $gte: startedAt };
            if (endedAt) filter.endedAt = { $lte: endedAt };
            if (cancelledAt) filter.cancelledAt = { $lte: cancelledAt };
            const subscriptions = await Subscription.find(filter).sort(sort).skip((page - 1) * limit).limit(limit);
            if (populateFields?.plan) await Plan.populate(subscriptions, { path: "plan", select: populateFields.plan });
            if (populateFields?.pendingChange) await Subscription.populate(subscriptions, { path: "pendingChange.targetPlan", select: populateFields.pendingChange });
            const totalDocuments = await Subscription.countDocuments({ business: context.user.business });
            return {
                data: subscriptions,
                metaData: {
                    page,
                    limit,
                    totalPages: Math.ceil(totalDocuments / limit),
                    totalDocuments
                }
            };
        },
        async paymentHistory(_, { page = 1, limit = 10 }, context) {
            const payments = await Payment.find({ business: context.user.business }).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean();
            const hydrated = [];
            for (const payment of payments) {
                let gateway = null;
                if (payment.gatewayPaymentId) {
                    try { gateway = await RazorPayService.fetchPayment(payment.gatewayPaymentId); } catch { gateway = null; }
                }
                hydrated.push({
                    _id: payment._id,
                    status: gateway?.status || payment.status,
                    amount: gateway ? { value: (gateway.amount || 0) / 100, currency: gateway.currency } : payment.amount,
                    gatewayPaymentId: payment.gatewayPaymentId,
                    invoiceId: payment.gatewayInvoiceId,
                    paidAt: payment.paidAt,
                });
            }
            return { data: hydrated, page, limit };
        },
        async tenantUsage(_, __, context) {
            const { measureTenantStorage } = await import("../../services/tenantUsage.js");
            return measureTenantStorage(context.user.business);
        }
    },
    Mutation: {
        async createAVAPlan(_, { input }, context, info) {
            if (!input?.name) throw GraphQLError("Plan name is required", { extensions: { code: "BAD_USER_INPUT" } });
            if (!input?.type) throw GraphQLError("Plan type is required", { extensions: { code: "BAD_USER_INPUT" } });
            if (!input?.code) throw GraphQLError("Plan code is required", { extensions: { code: "BAD_USER_INPUT" } });
            try {
                const plan = await Plan.create(compactInput(input));
                await populateAllowedTopUps(plan, info);
                return plan;
            } catch (error) {
                throw GraphQLError(error.message, { extensions: { code: "INTERNAL_SERVER_ERROR" } });
            }
        },
        async updateAVAPlan(_, { id, input }, context, info) {
            try {
                const plan = await Plan.findByIdAndUpdate(id, compactInput(input), { new: true, runValidators: true });
                if (!plan) throw GraphQLError("Plan not found", { extensions: { code: "NOT_FOUND" } });
                await populateAllowedTopUps(plan, info);
                return plan;
            } catch (error) {
                if (error instanceof GraphQLError) throw error;
                throw GraphQLError(error.message, { extensions: { code: "INTERNAL_SERVER_ERROR" } });
            }
        },
        async deleteAVAPlan(_, { id }) {
            const inUse = await Subscription.countDocuments({ plan: id });
            if (inUse) throw GraphQLError("Cannot delete a plan that is used by subscriptions", { extensions: { code: "BAD_USER_INPUT" } });
            const deleted = await Plan.findByIdAndDelete(id);
            if (!deleted) throw GraphQLError("Plan not found", { extensions: { code: "NOT_FOUND" } });
            return true;
        },
        async startFreeTrail(_, __, context, info) {
            const requestedFields = graphqlFields(info, {}, { processArguments: false });
            const { rootFields, populateFields } = getSelectFields(requestedFields.data);
            const business = await Business.findById(context.user.business).select("credits.freeTrailClaimed credits.freeTrailExpiry credits.currentSubscription");
            const claim = canClaimFreeTrial(business.credits);
            if (!claim.ok && claim.reason === "already_claimed") throw new GraphQLError("Free trial already claimed", { extensions: { code: "BAD_USER_INPUT" } });
            if (!claim.ok && claim.reason === "not_expired") throw new GraphQLError("Free trial not expired", { extensions: { code: "BAD_USER_INPUT" } });
            if (!claim.ok && claim.reason === "has_subscription") throw new GraphQLError("An active subscription already exists. Use upgrade or downgrade.", { extensions: { code: "BAD_USER_INPUT" } });
            const trial = freeTrialGrant();
            await grantTrialCredits({ businessId: business._id, credits: trial.balance, freeTrailExpiry: trial.freeTrailExpiry });
            const updated = await Business.findById(business._id).select("credits");
            await scheduleResetCredits(freeTrialResetJob(business._id, trial.freeTrailExpiry));
            return updated.credits;
        },
        async startSubscription(_, { planId }, context, info) {
            const requestedFields = graphqlFields(info, {}, { processArguments: false });
            const { populateFields } = getSelectFields(requestedFields.subscription || {});
            const plan = await Plan.findById(planId);
            if (!plan) throw new GraphQLError("Plan not found", { extensions: { code: "NOT_FOUND" } });
            if (plan.type === "TOPUP") throw new GraphQLError("Use purchaseTopup for top-up plans", { extensions: { code: "BAD_USER_INPUT" } });
            if (!razorpayPlanId(plan)) throw new GraphQLError("Plan is missing a Razorpay plan id", { extensions: { code: "BAD_USER_INPUT" } });
            const current = await Subscription.findOne({ business: context.user.business, status: { $in: CURRENT_SUBSCRIPTION_STATUSES } }).populate("plan");
            if (current && PAID_PLAN_TYPES.has(current.plan?.type) && !["created", "pending_payment"].includes(current.status)) {
                throw new GraphQLError("An active paid subscription already exists. Use upgrade or downgrade.", { extensions: { code: "BAD_USER_INPUT" } });
            }
            if (current) await supersedeCurrent(context.user.business, { reason: `Replaced by ${plan.code}` });
            let subscription, rzpSub;
            try {
                subscription = await Subscription.create({ business: context.user.business, createdBy: context.user._id, plan: plan._id, planCode: plan.code, gateway: "razorpay", status: "pending_payment", amount: plan.amount, creditsPerCycle: plan.credits, spendRatio: plan.spendRatio });
                rzpSub = await RazorPayService.createSubscription({ plan_id: razorpayPlanId(plan), notes: { subscriptionId: subscription._id.toString(), businessId: context.user.business.toString(), planId: plan._id.toString(), planCode: plan.code, action: "start", credits: String(plan.credits || 0) } });
                applyGatewayBilling(subscription, rzpSub);
                await subscription.save();
                await upsertEntitlement({
                    tenantId: context.user.business,
                    razorpaySubscriptionId: rzpSub?.id,
                    planCode: plan.code,
                    status: "pending_payment",
                });
            } catch (error) {
                console.error(error);
                if (subscription) await Subscription.findByIdAndDelete(subscription._id);
                if (rzpSub?.id) {
                    try { await RazorPayService.cancelSubscription(rzpSub.id); } catch (cancelError) { console.error(cancelError); }
                }
                const razorpayMessage = error?.error?.description || error?.message || "Failed to start subscription";
                throw new GraphQLError(razorpayMessage, { extensions: { code: "INTERNAL_SERVER_ERROR" } });
            }
            if (populateFields?.plan) await Plan.populate(subscription, { path: "plan", select: populateFields.plan });
            if (populateFields?.pendingChange) await Subscription.populate(subscription, { path: "pendingChange.targetPlan", select: populateFields.pendingChange });
            return { subscription, checkout: checkoutSubscription(rzpSub, plan.amount) };
        },
        async purchaseTopup(_, { planId }, context) {
            const plan = await Plan.findById(planId);
            if (!plan) throw new GraphQLError("Plan not found", { extensions: { code: "NOT_FOUND" } });
            const business = await Business.findById(context.user.business).select("credits.currentSubscription");
            const currentSubscription = await Subscription.findById(business?.credits?.currentSubscription).populate("plan");
            const allowed = topupAllowed(plan, currentSubscription, planId);
            if (!allowed.ok && allowed.reason === "not_topup") throw new GraphQLError("Plan is not a top-up", { extensions: { code: "BAD_USER_INPUT" } });
            if (!allowed.ok && allowed.reason === "no_subscription") throw new GraphQLError("An active subscription is required to buy a top-up", { extensions: { code: "BAD_USER_INPUT" } });
            if (!allowed.ok && allowed.reason === "not_active") throw new GraphQLError("Top-ups are only available on an active paid month", { extensions: { code: "BAD_USER_INPUT" } });
            if (!allowed.ok && allowed.reason === "period_ended") throw new GraphQLError("This billing month has ended. Top-ups expire with the month", { extensions: { code: "BAD_USER_INPUT" } });
            if (!allowed.ok) throw new GraphQLError("Plan is not allowed for this subscription", { extensions: { code: "BAD_USER_INPUT" } });
            const receiptId = `tp${context.user.business.toString().slice(-8)}${Date.now().toString().slice(-8)}`;
            const rzpOrder = await RazorPayService.createOrder({
                amount: plan.amount.value,
                currency: plan.amount.currency || "INR",
                receiptId,
                notes: {
                    businessId: context.user.business.toString(),
                    planId: plan._id.toString(),
                    planCode: plan.code,
                    subscriptionId: currentSubscription._id.toString(),
                    action: "topup",
                    credits: String(plan.credits || 0)
                }
            });
            const payment = await Payment.create(buildTopupPaymentDoc({
                businessId: context.user.business,
                plan,
                currentSubscription,
                rzpOrder,
            }));

            return { payment, checkout: checkoutOrder(rzpOrder, plan.amount.value, plan.amount.currency) };
        },
        async upgradeSubscription(_, { targetPlanCode }, context, info) {
            const requestedFields = graphqlFields(info, {}, { processArguments: false });
            const { populateFields } = getSelectFields(requestedFields.subscription || {});
            const subscription = await Subscription.findOne({ business: context.user.business, status: { $in: [...CHANGEABLE_STATUSES] } }).populate("plan");
            if (!subscription) throw new GraphQLError("No active subscription to change", { extensions: { code: "BAD_USER_INPUT" } });
            if (!subscription.plan) throw new GraphQLError("Current plan not found", { extensions: { code: "BAD_USER_INPUT" } });
            const target = await Plan.findOne({ code: targetPlanCode, public: true, status: "active" });
            if (!target) throw new GraphQLError("Plan not found", { extensions: { code: "NOT_FOUND" } });
            if (!PAID_PLAN_TYPES.has(target.type)) throw new GraphQLError("Target plan cannot be used for this change", { extensions: { code: "BAD_USER_INPUT" } });
            if (!razorpayPlanId(target)) throw new GraphQLError("Target plan is missing a Razorpay plan id", { extensions: { code: "BAD_USER_INPUT" } });
            if (!subscription.gatewaySubscriptionId) throw new GraphQLError("Subscription is not linked to Razorpay", { extensions: { code: "BAD_USER_INPUT" } });
            if (planChangeKind(subscription.plan, target) !== "upgrade") throw new GraphQLError("Target plan is not an upgrade. Use downgrade instead.", { extensions: { code: "BAD_USER_INPUT" } });
            const business = await Business.findById(context.user.business).select("credits.balance");
            const apply = planChangeApplyAt({ balance: business?.credits?.balance, periodEnd: subscription.billing?.periodEnd });
            const previousStatus = subscription.status;
            subscription.pendingChange = { type: "upgrade", targetPlan: target._id, targetPlanCode: target.code, applyAt: apply === "now" ? new Date() : (subscription.billing?.periodEnd || null), orderId: `paid:${subscription.billing?.paidCount ?? 0}` };
            await subscription.save();
            let rzpSub;
            try {
                rzpSub = await RazorPayService.updateSubscription(subscription.gatewaySubscriptionId, { plan_id: razorpayPlanId(target), schedule_change_at: apply });
            } catch (error) {
                console.error(error);
                subscription.set("pendingChange", undefined);
                subscription.status = previousStatus;
                await subscription.save();
                const razorpayMessage = error?.error?.description || error?.message || "Failed to upgrade subscription";
                throw new GraphQLError(razorpayMessage, { extensions: { code: "INTERNAL_SERVER_ERROR" } });
            }
            applyGatewayBilling(subscription, rzpSub);
            await subscription.save();
            if (populateFields?.plan) await Plan.populate(subscription, { path: "plan", select: populateFields.plan });
            if (populateFields?.pendingChange) await Subscription.populate(subscription, { path: "pendingChange.targetPlan", select: populateFields.pendingChange });
            return { subscription, checkout: checkoutSubscription(rzpSub, subscription.amount) };
        },
        async downgradeSubscription(_, { targetPlanCode }, context, info) {
            const requestedFields = graphqlFields(info, {}, { processArguments: false });
            const { populateFields } = getSelectFields(requestedFields.subscription || {});
            const subscription = await Subscription.findOne({ business: context.user.business, status: { $in: [...CHANGEABLE_STATUSES] } }).populate("plan");
            if (!subscription) throw new GraphQLError("No active subscription to change", { extensions: { code: "BAD_USER_INPUT" } });
            if (!subscription.plan) throw new GraphQLError("Current plan not found", { extensions: { code: "BAD_USER_INPUT" } });
            const target = await Plan.findOne({ code: targetPlanCode, public: true, status: "active" });
            if (!target) throw new GraphQLError("Plan not found", { extensions: { code: "NOT_FOUND" } });
            if (!PAID_PLAN_TYPES.has(target.type)) throw new GraphQLError("Target plan cannot be used for this change", { extensions: { code: "BAD_USER_INPUT" } });
            if (!razorpayPlanId(target)) throw new GraphQLError("Target plan is missing a Razorpay plan id", { extensions: { code: "BAD_USER_INPUT" } });
            if (!subscription.gatewaySubscriptionId) throw new GraphQLError("Subscription is not linked to Razorpay", { extensions: { code: "BAD_USER_INPUT" } });
            if (planChangeKind(subscription.plan, target) !== "downgrade") throw new GraphQLError("Target plan is not a downgrade. Use upgrade instead.", { extensions: { code: "BAD_USER_INPUT" } });
            const business = await Business.findById(context.user.business).select("credits.balance");
            const apply = planChangeApplyAt({ balance: business?.credits?.balance, periodEnd: subscription.billing?.periodEnd });
            const previousStatus = subscription.status;
            subscription.pendingChange = { type: "downgrade", targetPlan: target._id, targetPlanCode: target.code, applyAt: apply === "now" ? new Date() : (subscription.billing?.periodEnd || null), orderId: `paid:${subscription.billing?.paidCount ?? 0}` };
            if (apply !== "now") subscription.status = "pending_downgrade";
            await subscription.save();
            let rzpSub;
            try {
                rzpSub = await RazorPayService.updateSubscription(subscription.gatewaySubscriptionId, { plan_id: razorpayPlanId(target), schedule_change_at: apply });
            } catch (error) {
                console.error(error);
                subscription.set("pendingChange", undefined);
                subscription.status = previousStatus;
                await subscription.save();
                const razorpayMessage = error?.error?.description || error?.message || "Failed to downgrade subscription";
                throw new GraphQLError(razorpayMessage, { extensions: { code: "INTERNAL_SERVER_ERROR" } });
            }
            applyGatewayBilling(subscription, rzpSub);
            await subscription.save();
            if (populateFields?.plan) await Plan.populate(subscription, { path: "plan", select: populateFields.plan });
            if (populateFields?.pendingChange) await Subscription.populate(subscription, { path: "pendingChange.targetPlan", select: populateFields.pendingChange });
            return { subscription, checkout: checkoutSubscription(rzpSub, subscription.amount) };
        },
        async cancelSubscription(_, __, context, info) {
            const requestedFields = graphqlFields(info, {}, { processArguments: false });
            const { populateFields } = getSelectFields(requestedFields.subscription || {});
            const subscription = await Subscription.findOne({ business: context.user.business, status: { $in: ["active", "authenticated", "pending_downgrade", "paused", "halted"] } });
            if (!subscription) throw new GraphQLError("No cancellable subscription found", { extensions: { code: "BAD_USER_INPUT" } });
            let rzpSub;
            try {
                if (subscription.gateway === "razorpay" && subscription.gatewaySubscriptionId) {
                    rzpSub = await RazorPayService.cancelSubscription(subscription.gatewaySubscriptionId);
                    applyGatewayBilling(subscription, rzpSub);
                }
                subscription.cancelAtPeriodEnd = true;
                subscription.status = "cancel_at_period_end";
                subscription.cancelledAt = new Date();
                subscription.cancelReason = "Cancelled by user";
                subscription.pendingChange = { type: "cancel", applyAt: subscription.billing?.periodEnd || null };
                await subscription.save();
            } catch (error) {
                console.error(error);
                const razorpayMessage = error?.error?.description || error?.message || "Failed to cancel subscription";
                throw new GraphQLError(razorpayMessage, { extensions: { code: "INTERNAL_SERVER_ERROR" } });
            }
            try {
                const job = periodEndResetJob(subscription);
                if (job.runAt) await scheduleResetCredits(job);
            } catch (error) {
                console.error("Period-end reset cron was skipped", error?.response?.status || error.message);
            }
            if (populateFields?.plan) await Plan.populate(subscription, { path: "plan", select: populateFields.plan });
            if (populateFields?.pendingChange) await Subscription.populate(subscription, { path: "pendingChange.targetPlan", select: populateFields.pendingChange });
            return { subscription, checkout: checkoutSubscription(rzpSub, subscription.amount) };
        },
        async pauseSubscription(_, __, context, info) {
            const requestedFields = graphqlFields(info, {}, { processArguments: false });
            const { populateFields } = getSelectFields(requestedFields.subscription || {});
            const subscription = await Subscription.findOne({ business: context.user.business, status: { $in: ["active", "authenticated", "pending_downgrade"] } }).populate("plan");
            if (!subscription) throw new GraphQLError("No active subscription to pause", { extensions: { code: "BAD_USER_INPUT" } });
            if (!subscription.gatewaySubscriptionId) throw new GraphQLError("Subscription is not linked to Razorpay", { extensions: { code: "BAD_USER_INPUT" } });
            let rzpSub;
            try {
                rzpSub = await RazorPayService.pauseSubscription(subscription.gatewaySubscriptionId);
                subscription.status = "paused";
                applyGatewayBilling(subscription, rzpSub);
                await subscription.save();
                await setCreditsActive(context.user.business, false);
            } catch (error) {
                console.error(error);
                const razorpayMessage = error?.error?.description || error?.message || "Failed to pause subscription";
                throw new GraphQLError(razorpayMessage, { extensions: { code: "INTERNAL_SERVER_ERROR" } });
            }
            if (populateFields?.plan) await Plan.populate(subscription, { path: "plan", select: populateFields.plan });
            if (populateFields?.pendingChange) await Subscription.populate(subscription, { path: "pendingChange.targetPlan", select: populateFields.pendingChange });
            return { subscription, checkout: checkoutSubscription(rzpSub, subscription.amount) };
        },
        async resumeSubscription(_, __, context, info) {
            const requestedFields = graphqlFields(info, {}, { processArguments: false });
            const { populateFields } = getSelectFields(requestedFields.subscription || {});
            const subscription = await Subscription.findOne({ business: context.user.business, status: { $in: ["paused", "cancel_at_period_end", "halted"] } }).populate("plan");
            if (!subscription) throw new GraphQLError("No paused or cancelling subscription to resume", { extensions: { code: "BAD_USER_INPUT" } });
            if (subscription.status === "cancel_at_period_end") throw new GraphQLError("A period-end cancellation cannot be undone on Razorpay. Start a new subscription after this period ends.", { extensions: { code: "BAD_USER_INPUT" } });
            if (!subscription.gatewaySubscriptionId) throw new GraphQLError("Subscription is not linked to Razorpay", { extensions: { code: "BAD_USER_INPUT" } });
            let rzpSub;
            try {
                rzpSub = await RazorPayService.resumeSubscription(subscription.gatewaySubscriptionId);
                subscription.status = "active";
                subscription.cancelAtPeriodEnd = false;
                applyGatewayBilling(subscription, rzpSub);
                await subscription.save();
                await setActiveSubscription(context.user.business, subscription, subscription.plan, { planActive: true });
            } catch (error) {
                console.error(error);
                const razorpayMessage = error?.error?.description || error?.message || "Failed to resume subscription";
                throw new GraphQLError(razorpayMessage, { extensions: { code: "INTERNAL_SERVER_ERROR" } });
            }
            if (populateFields?.plan) await Plan.populate(subscription, { path: "plan", select: populateFields.plan });
            if (populateFields?.pendingChange) await Subscription.populate(subscription, { path: "pendingChange.targetPlan", select: populateFields.pendingChange });
            return { subscription, checkout: checkoutSubscription(rzpSub, subscription.amount) };
        },
    }
};
