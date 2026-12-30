import { Payment, SUBSCRIPTION_STATUS } from "@avakado.ai/schemas";
import { getEntitlement, postgresConfigured } from "@avakado.ai/persistence";
import { RazorPayService } from "./razorPayService.js";

const GRAPHQL_STATUSES = new Set(SUBSCRIPTION_STATUS);

const ENTITLEMENT_STATUS = {
    none: null,
    authenticated: "authenticated",
    active: "active",
    past_due: "halted",
    paused: "paused",
    cancelled: "cancelled",
};

const INVOICE_PAYMENT_STATUS = {
    paid: "captured",
    issued: "authorized",
    partially_paid: "authorized",
    cancelled: "failed",
    expired: "failed",
    deleted: "failed",
    draft: "authorized",
};

const toUnixDate = (unix) => (unix ? new Date(Number(unix) * 1000) : null);

export function mapRazorpaySubscriptionStatus(rzpSub, fallback = null) {
    if (!rzpSub?.status) return fallback;
    if (rzpSub.status === "active" && rzpSub.ended_at) return "cancel_at_period_end";
    if (GRAPHQL_STATUSES.has(rzpSub.status)) return rzpSub.status;
    return fallback;
}

export function mapEntitlementStatus(status, fallback = null) {
    if (!status) return fallback;
    if (GRAPHQL_STATUSES.has(status)) return status;
    return ENTITLEMENT_STATUS[status] ?? fallback;
}

export async function loadBillingContext(businessId) {
    const context = {
        entitlement: null,
        rzpSub: null,
        invoices: [],
    };
    if (!businessId) return context;

    if (postgresConfigured()) {
        try {
            context.entitlement = await getEntitlement(businessId);
        } catch (error) {
            console.error("[billing] entitlement read failed", error.message);
        }
    }

    const subscriptionId = context.entitlement?.razorpay_subscription_id;
    if (!subscriptionId) return context;

    try {
        context.rzpSub = await RazorPayService.fetchSubscriptionById(subscriptionId);
    } catch (error) {
        console.error("[billing] Razorpay subscription fetch failed", error?.error?.description || error.message);
    }

    try {
        const invoices = await RazorPayService.fetchSubscriptionInvoices(subscriptionId);
        context.invoices = invoices?.items || [];
    } catch (error) {
        console.error("[billing] Razorpay invoice fetch failed", error?.error?.description || error.message);
    }

    return context;
}

export async function overlaySubscriptions(subscriptions, billing) {
    const cache = new Map();
    if (billing?.rzpSub?.id) cache.set(billing.rzpSub.id, billing.rzpSub);
    for (const subscription of subscriptions || []) {
        const gatewayId = subscription?.gatewaySubscriptionId;
        if (gatewayId && !cache.has(gatewayId)) {
            try {
                cache.set(gatewayId, await RazorPayService.fetchSubscriptionById(gatewayId));
            } catch (error) {
                console.error("[billing] Razorpay history fetch failed", error?.error?.description || error.message);
                cache.set(gatewayId, null);
            }
        }
        overlaySubscription(subscription, {
            ...billing,
            rzpSub: gatewayId ? cache.get(gatewayId) : billing?.rzpSub,
        });
    }
    return subscriptions;
}

export function overlaySubscription(subscription, billing) {
    if (!subscription) return subscription;
    const gatewayId = subscription.gatewaySubscriptionId;
    const currentId = billing?.entitlement?.razorpay_subscription_id;
    const isCurrent = Boolean(gatewayId && currentId && gatewayId === currentId);
    const liveMatches = Boolean(gatewayId && billing?.rzpSub?.id && gatewayId === billing.rzpSub.id);
    if (!isCurrent && !liveMatches) return subscription;

    const liveStatus = mapRazorpaySubscriptionStatus(
        liveMatches ? billing.rzpSub : null,
        isCurrent ? mapEntitlementStatus(billing.entitlement?.status, subscription.status) : subscription.status,
    );
    if (liveStatus) subscription.status = liveStatus;
    if (isCurrent && billing.entitlement?.plan_code) subscription.planCode = billing.entitlement.plan_code;
    if (liveMatches) {
        subscription.gatewayPayload = billing.rzpSub;
        if (billing.rzpSub.short_url) subscription.shortUrl = billing.rzpSub.short_url;
        subscription.billing = {
            ...(subscription.billing || {}),
            periodStart: toUnixDate(billing.rzpSub.current_start) || subscription.billing?.periodStart,
            periodEnd: toUnixDate(billing.rzpSub.current_end) || subscription.billing?.periodEnd,
            nextChargeAt: toUnixDate(billing.rzpSub.charge_at) || subscription.billing?.nextChargeAt,
            paidCount: billing.rzpSub.paid_count ?? subscription.billing?.paidCount ?? 0,
            totalCount: billing.rzpSub.total_count ?? subscription.billing?.totalCount,
        };
        subscription.cancelAtPeriodEnd = liveStatus === "cancel_at_period_end";
        if (billing.rzpSub.ended_at) subscription.endedAt = toUnixDate(billing.rzpSub.ended_at);
    }
    return subscription;
}

function invoiceAmount(invoice) {
    const paise = invoice.amount_paid ?? invoice.amount ?? 0;
    return {
        value: Math.round(Number(paise) / 100),
        currency: invoice.currency || "INR",
    };
}

function mapInvoice(invoice, mongoPayment) {
    return {
        _id: mongoPayment?._id || invoice.id,
        status: INVOICE_PAYMENT_STATUS[invoice.status] || mongoPayment?.status || invoice.status,
        amount: invoiceAmount(invoice),
        gatewayPaymentId: invoice.payment_id || mongoPayment?.gatewayPaymentId || null,
        invoiceId: invoice.id,
        paidAt: toUnixDate(invoice.paid_at) || mongoPayment?.paidAt || null,
    };
}

async function hydrateMongoPayment(payment) {
    let gateway = null;
    if (payment.gatewayPaymentId) {
        try {
            gateway = await RazorPayService.fetchPayment(payment.gatewayPaymentId);
        } catch {
            gateway = null;
        }
    }
    return {
        _id: payment._id,
        status: gateway?.status || payment.status,
        amount: gateway ? { value: (gateway.amount || 0) / 100, currency: gateway.currency } : payment.amount,
        gatewayPaymentId: payment.gatewayPaymentId,
        invoiceId: payment.gatewayInvoiceId,
        paidAt: payment.paidAt,
    };
}

export async function readPaymentHistory(businessId, { page = 1, limit = 10 } = {}) {
    const billing = await loadBillingContext(businessId);
    const mongoPayments = await Payment.find({ business: businessId }).sort({ createdAt: -1 }).lean();
    const mongoByInvoice = new Map();
    const mongoByPayment = new Map();
    for (const payment of mongoPayments) {
        if (payment.gatewayInvoiceId) mongoByInvoice.set(payment.gatewayInvoiceId, payment);
        if (payment.gatewayPaymentId) mongoByPayment.set(payment.gatewayPaymentId, payment);
    }

    let rows;
    if (billing.invoices.length) {
        const used = new Set();
        rows = billing.invoices.map((invoice) => {
            const mongoPayment = mongoByInvoice.get(invoice.id) || mongoByPayment.get(invoice.payment_id);
            if (mongoPayment?._id) used.add(String(mongoPayment._id));
            return mapInvoice(invoice, mongoPayment);
        });
        for (const payment of mongoPayments) {
            if (used.has(String(payment._id))) continue;
            rows.push(await hydrateMongoPayment(payment));
        }
        rows.sort((a, b) => new Date(b.paidAt || 0) - new Date(a.paidAt || 0));
    } else {
        rows = [];
        for (const payment of mongoPayments) {
            rows.push(await hydrateMongoPayment(payment));
        }
    }

    const start = Math.max(0, (page - 1) * limit);
    return {
        data: rows.slice(start, start + limit),
        page,
        limit,
    };
}
