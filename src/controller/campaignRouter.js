import { Router } from 'express';
import { AgentModel, CallSession, Campaign, Channel, Conversation, Lead, Message, Task } from '@avakado.ai/schemas';
import { authMiddleware } from '../middleware/auth.js';
import { sendKafkaMessage } from '../utils/kafka.js';
import { normalizePhoneNumber } from '../utils/setup.js';
import { buildComponents } from '../utils/tools.js';
import { campaignCronJobSpec } from '../services/campaignEvents.js';
import { sessionMedia } from '../utils/CallSessions.js';
import { constructWhatsappMessageFromTemplate } from '../graphql/campaigns/helpers.js';
import { buildDirectMessageTasks } from '../utils/messagingChannels.js';
import { voiceLinkCustomerNumber, voiceLinkTaskData } from '../utils/voiceLinkDial.js';
import { campaignError, campaignLog } from '../utils/campaignLog.js';

export const campaignRoutes = Router();

campaignRoutes.get('/', authMiddleware, async (req, res) => {
    try {
        const { business } = req.user;
        const { page = 1, limit = 10, name, status, channelIds, leadIds } = req.query;
        const filter = { business };
        if (name) filter.name = { $regex: name, $options: 'i' };
        if (status) filter.status = status;
        if (channelIds) filter.channel = { $in: channelIds.split(',') };
        if (leadIds) filter.leads = { $in: leadIds.split(',') };
        const campaigns = await Campaign.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit);
        const total = await Campaign.countDocuments(filter);
        res.status(200).json({ success: true, message: 'Campaigns fetched successfully', data: campaigns, metaData: { total, page, limit } });
    } catch (error) {
        console.error(error);
        res.status(500).json({ success: false, message: 'Failed to fetch campaigns', error: error.message });
    }
});

campaignRoutes.get('/:id', authMiddleware, async (req, res) => {
    try {
        const campaign = await Campaign.findOne({ _id: req.params.id, business: req.user.business });
        if (!campaign) return res.status(404).json({ success: false, message: 'Campaign not found' });
        res.status(200).json({ success: true, message: 'Campaign fetched successfully', data: campaign });
    } catch (error) {
        console.error(error);
        res.status(500).json({ success: false, message: 'Failed to fetch campaign', error: error.message });
    }
});

campaignRoutes.post('/', authMiddleware, async (req, res) => {
    let campaign = null;
    try {
        const { business, _id: userId, name: userName } = req.user;
        const { name, channelId, leadIds, config = { retries: 1 }, scheduledAt = new Date(Date.now() + 10 * 60 * 1000) } = req.body;
        campaignLog('create.rest.received', { name, channelId, leadCount: Array.isArray(leadIds) ? leadIds.length : 0, scheduledAt, retries: config?.retries ?? null, business: String(business) });
        if (!name || !channelId || !Array.isArray(leadIds) || leadIds.length === 0) {
            return res.status(400).json({ success: false, message: 'name, channelId, and leadIds are required' });
        }
        const channel = await Channel.findById(channelId, '_id name config provider apiAuthenticator').populate('provider').populate('apiAuthenticator');
        if (!channel) return res.status(404).json({ success: false, message: 'Channel not found' });
        if (!channel.provider?.name) return res.status(400).json({ success: false, message: 'Channel has no provider' });
        campaignLog('create.rest.channel', { channelId, provider: channel.provider.name, didNumber: channel.config?.didNumber || null, clientId: channel.config?.clientId || null, authId: channel.apiAuthenticator?._id ? String(channel.apiAuthenticator._id) : null });

        const runAt = new Date(scheduledAt);
        campaign = await Campaign.create({
            name,
            business,
            channel: channelId,
            leads: leadIds,
            config,
            status: 'pending',
            timeLines: { scheduledAt: runAt, startedAt: null, completedAt: null, cancelledAt: null },
            cancel_requested: false,
            createdBy: userId,
        });

        const tasks = [];
        switch (channel.provider.name) {
            case 'Whatsapp': {
                const { template, runtime: { templateName, languageCode, parametersMap } } = config;
                if (!templateName || !languageCode) {
                    await campaign.deleteOne();
                    campaign = null;
                    return res.status(400).json({ success: false, message: 'templateName and languageCode are required' });
                }
                for (const leadId of leadIds) {
                    const lead = await Lead.findById(leadId);
                    if (!lead) {
                        await campaign.deleteOne();
                        campaign = null;
                        return res.status(404).json({ success: false, message: 'Lead not found' });
                    }
                    const to = lead.contactDetails?.whatsapp?.find((entry) => entry.isPrimary)?.handle
                        ?? lead.contactDetails?.whatsapp?.[0]?.handle
                        ?? lead.contactDetails?.phone?.[0]?.handle;
                    const components = buildComponents(parametersMap, { lead });
                    let lastConversation = await Conversation.findOne({ lead: leadId, channel: channelId, business });
                    if (!lastConversation) {
                        const agentDetails = await AgentModel.findOne({ channels: channelId });
                        lastConversation = await Conversation.create({
                            lead: leadId,
                            channel: channelId,
                            agent: agentDetails?._id,
                            business,
                            externalConversationId: to,
                        });
                    }
                    const message = await Message.create({
                        conversation: lastConversation?._id,
                        business,
                        campaign: campaign._id,
                        direction: 'outbound',
                        sender: { type: 'user', id: userId, name: userName, ref: userId, refModel: 'Users' },
                        type: 'template',
                        content: constructWhatsappMessageFromTemplate(template, components),
                        statusTimeline: { scheduled: runAt },
                    });
                    tasks.push({
                        lead: leadId,
                        type: 'quick',
                        data: {
                            input: { to, templateName, languageCode, components },
                            config: { phoneNumberId: channel.config?.phone_number_id },
                            apiId: '6a4c109329ef086643c24211',
                            authId: channel.apiAuthenticator,
                        },
                        references: { type: 'Message', id: message?._id },
                    });
                }
                break;
            }
            case 'Telegram':
            case 'Instagram': {
                tasks.push(...await buildDirectMessageTasks({
                    providerName: channel.provider.name,
                    leadIds,
                    channel,
                    businessId: business,
                    user: { _id: userId, name: userName },
                    scheduledAt: runAt,
                    runtime: config.runtime,
                    campaignId: campaign._id,
                }));
                break;
            }
            case 'VoiceLink': {
                if (!channel.config?.didNumber || !channel.config?.clientId) {
                    campaignLog('create.rest.voicelink-missing-did', { campaignId: String(campaign._id), didNumber: channel.config?.didNumber || null, clientId: channel.config?.clientId || null });
                    await campaign.deleteOne();
                    campaign = null;
                    return res.status(400).json({ success: false, message: 'VoiceLink channel is missing a mapped DID' });
                }
                if (!channel.apiAuthenticator?._id) {
                    campaignLog('create.rest.voicelink-missing-auth', { campaignId: String(campaign._id) });
                    await campaign.deleteOne();
                    campaign = null;
                    return res.status(400).json({ success: false, message: 'VoiceLink channel is missing apiAuthenticator' });
                }
                for (const leadId of leadIds) {
                    const lead = await Lead.findById(leadId);
                    if (!lead) {
                        await campaign.deleteOne();
                        campaign = null;
                        return res.status(404).json({ success: false, message: 'Lead not found' });
                    }
                    const completePhoneNumber = lead.contactDetails?.phone?.find((entry) => entry.isPrimary) ?? lead.contactDetails?.phone?.[0];
                    const customerNumber = voiceLinkCustomerNumber(completePhoneNumber);
                    if (!customerNumber) {
                        await campaign.deleteOne();
                        campaign = null;
                        return res.status(400).json({ success: false, message: `VoiceLink needs a 10-digit India number for leadId: ${leadId}` });
                    }
                    const agentDetails = await AgentModel.findOne({ channels: channelId });
                    let lastConversation = await Conversation.findOne({ lead: leadId, channel: channelId, business });
                    if (!lastConversation) {
                        lastConversation = await Conversation.create({
                            lead: leadId,
                            channel: channelId,
                            agent: agentDetails?._id,
                            business,
                            externalConversationId: customerNumber,
                        });
                    }
                    const callSession = await CallSession.create({
                        lead: leadId,
                        agent: agentDetails?._id,
                        conversation: lastConversation?._id,
                        campaign: campaign._id,
                        business,
                        channel: channel._id,
                        direction: 'outbound-dial',
                        statusTimeline: { scheduledAt: runAt },
                        callDetails: {
                            session: sessionMedia({
                                channelName: 'VoiceLink',
                                channelConfig: channel.config,
                                agent: agentDetails,
                            }),
                        },
                    });
                    tasks.push({
                        lead: leadId,
                        type: 'webhook',
                        data: voiceLinkTaskData({
                            channel,
                            callSessionId: callSession._id,
                            customerNumber,
                            businessId: business,
                            campaignId: campaign._id,
                            model: callSession.callDetails?.session?.model,
                        }),
                        references: { type: 'CallSession', id: callSession?._id },
                    });
                }
                break;
            }
            case 'Exotel': {
                const { exophone, appId } = channel.config ?? {};
                const accountSid = channel.apiAuthenticator?.credentials?.accountSid;
                if (!accountSid || !exophone || !appId) {
                    await campaign.deleteOne();
                    campaign = null;
                    return res.status(400).json({ success: false, message: 'accountSid, exophone, and appId are required' });
                }
                for (const leadId of leadIds) {
                    const lead = await Lead.findById(leadId);
                    if (!lead) {
                        await campaign.deleteOne();
                        campaign = null;
                        return res.status(404).json({ success: false, message: 'Lead not found' });
                    }
                    const completePhoneNumber = lead.contactDetails?.phone?.find((entry) => entry.isPrimary) ?? lead.contactDetails?.phone?.[0];
                    const normalizedPhoneNumber = normalizePhoneNumber(completePhoneNumber?.handle, completePhoneNumber?.metadata?.country ?? 'IN');
                    if (!normalizedPhoneNumber) {
                        await campaign.deleteOne();
                        campaign = null;
                        return res.status(400).json({ success: false, message: `Invalid phone number of leadId: ${leadId}` });
                    }
                    const leadPhoneNumber = normalizedPhoneNumber.nationalNumber;
                    const agentDetails = await AgentModel.findOne({ channels: channelId });
                    let lastConversation = await Conversation.findOne({ lead: leadId, channel: channelId, business });
                    if (!lastConversation) {
                        lastConversation = await Conversation.create({
                            lead: leadId,
                            channel: channelId,
                            agent: agentDetails?._id,
                            business,
                            externalConversationId: leadPhoneNumber,
                        });
                    }
                    const callSession = await CallSession.create({
                        lead: leadId,
                        agent: agentDetails?._id,
                        conversation: lastConversation?._id,
                        campaign: campaign._id,
                        business,
                        channel: channel._id,
                        direction: 'outbound-dial',
                        statusTimeline: { scheduledAt: runAt },
                        callDetails: {
                            session: sessionMedia({
                                channelName: channel.provider.name,
                                channelConfig: channel.config,
                                agent: agentDetails,
                            }),
                        },
                    });
                    tasks.push({
                        lead: leadId,
                        type: 'webhook',
                        data: {
                            input: {
                                From: leadPhoneNumber,
                                CallerId: exophone,
                                Url: `http://my.exotel.com/${accountSid}/exoml/start_voice/${appId}`,
                                StatusCallback: `https://chat.avakado.ai/webhook/${channel.provider.name}`,
                                Record: true,
                                CustomField: { callSession: callSession._id, campaign: campaign._id, business },
                            },
                            apiId: '6a50b6bf445a2fbf099b4a29',
                            authId: channel.apiAuthenticator._id,
                        },
                        references: { type: 'CallSession', id: callSession?._id },
                    });
                }
                break;
            }
            default: {
                await campaign.deleteOne();
                campaign = null;
                return res.status(400).json({ success: false, message: 'Cannot service campaign for this channel' });
            }
        }

        await Task.insertMany(tasks.map((task) => ({ ...task, campaign: campaign._id, business })));
        campaignLog('create.rest.tasks', { campaignId: String(campaign._id), taskCount: tasks.length, references: tasks.map((task) => task.references) });
        const cronSpec = campaignCronJobSpec(campaign, runAt);
        await sendKafkaMessage({
            topic: 'cron-job',
            messages: [{ key: 'create', value: JSON.stringify(cronSpec) }],
        });
        campaignLog('create.rest.scheduled', { campaignId: String(campaign._id), runAt: cronSpec.runAt, url: cronSpec.url });
        res.status(200).json({ success: true, message: 'Campaign created successfully', data: campaign });
    } catch (error) {
        campaignError('create.rest.failed', error, { campaignId: campaign?._id ? String(campaign._id) : null });
        if (campaign) await campaign.deleteOne().catch(() => { });
        res.status(500).json({ success: false, message: 'Failed to create campaign', error: error.message });
    }
});