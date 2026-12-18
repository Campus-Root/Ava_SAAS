import { normalizePhoneNumber, PROVIDER_MAP } from "./setup.js";

export function voiceLinkCustomerNumber(phone) {
    const normalized = normalizePhoneNumber(phone?.handle, phone?.metadata?.country ?? "IN");
    if (!normalized || normalized.countryCallingCode !== "91" || !/^\d{10}$/.test(normalized.nationalNumber)) return null;
    return normalized.nationalNumber;
}

export function voiceLinkDialBody({ channel, callSessionId, customerNumber, businessId, campaignId, model }) {
    const provider = PROVIDER_MAP.VoiceLink;
    const sessionId = callSessionId != null ? String(callSessionId) : null;
    const custom = {
        callSessionId: sessionId,
        callSession: sessionId,
        callType: "outbound",
    };
    if (businessId) custom.business = String(businessId);
    if (campaignId) custom.campaign = String(campaignId);
    return {
        did_number: channel.config?.didNumber,
        customer_number: customerNumber,
        country_code: "91",
        // Per-call URL carries callSessionId so /media-stream reuses the campaign CallSession (same idea as Exotel).
        websocket_url: provider.mediaUrl({ channelId: channel._id, callSessionId: sessionId, model }),
        webhook_url: provider.webhookUrl,
        custom_parameters: JSON.stringify(custom),
    };
}

export function voiceLinkTaskData(args) {
    return { provider: "VoiceLink", input: voiceLinkDialBody(args) };
}

export async function placeVoiceLinkCall(body) {
    return PROVIDER_MAP.VoiceLink.addLead(body);
}
