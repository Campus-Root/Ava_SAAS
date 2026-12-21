import { normalizePhoneNumber, PROVIDER_MAP } from "./setup.js";

/** Api.title = voicelink.calls.addLead — same generic external-api-call path as Exotel. */
export const VOICELINK_ADD_LEAD_API_ID = "6af86631a5b2829d4d5d082d";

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
    const authId = args.authId ?? args.channel?.apiAuthenticator?._id ?? args.channel?.apiAuthenticator;
    if (!authId) throw new Error("VoiceLink channel apiAuthenticator is required");
    return {
        input: voiceLinkDialBody(args),
        apiId: VOICELINK_ADD_LEAD_API_ID,
        authId: String(authId),
    };
}

export async function placeVoiceLinkCall(body) {
    return PROVIDER_MAP.VoiceLink.addLead(body);
}
