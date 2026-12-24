
import { Business, Lead, LeadTemplate, sessionChatClosed, User } from '@avakado.ai/schemas';
import graphqlFields from "graphql-fields";
import { documentTypes, getSelectFields } from "../../utils/graphqlTools.js";
import { GraphQLError } from "graphql";
import {
  buildDuplicateQuery,
  mergeContactDetails,
  findMatchedHandles,
  contactMatchClauses,
  indexLeadsByHandle,
  classifyBulkCreateRows,
} from "../../utils/leadDuplicateUtils.js";
import { Channel } from '@avakado.ai/schemas';
import { sendKafkaMessage } from "../../utils/kafka.js";
import { Message } from '@avakado.ai/schemas';
import { Providers } from '@avakado.ai/schemas';
import { uploadFileToWhatsApp } from "../../utils/whatsapp-app-bootstrap.js";
import { Conversation } from "@avakado.ai/schemas";
import { AgentModel } from '@avakado.ai/schemas';
import { normalizePhoneNumber } from "../../utils/setup.js";
import axios from "axios";
import mongoose from "mongoose";
import { CallSession } from '@avakado.ai/schemas';
import { sessionMedia } from "../../utils/CallSessions.js";
import { voiceLinkCustomerNumber, voiceLinkTaskData } from "../../utils/voiceLinkDial.js";
import { contactDirectMessage } from "../../utils/messagingChannels.js";
import { constructWhatsappMessageFromTemplate } from "../campaigns/helpers.js";

export const leadResolvers = {
  Query: {
    fetchleadsTemplates: async (
      _,
      { limit = 10, page = 1, id, isActive, templateId: ID, sort = { updatedAt: -1 } },
      context,
      info
    ) => {
      const filter = { business: context.user.business };
      if (id !== undefined) filter._id = id;
      if (isActive !== undefined) filter.isActive = isActive;

      const requestedFields = graphqlFields(info, {}, { processArguments: false });
      const { rootFields } = getSelectFields(requestedFields.data);

      const [leadsTemplates, totalDocuments] = await Promise.all([
        LeadTemplate.find(filter)
          .sort(sort)
          .skip((page - 1) * limit)
          .limit(limit)
          .select(rootFields),
        LeadTemplate.countDocuments(filter),
      ]);

      return {
        data: leadsTemplates,
        metaData: { page, limit, totalPages: Math.ceil(totalDocuments / limit), totalDocuments },
      };
    },

    fetchLeads: async (_, { limit = 10, page = 1, templateIds = [], tags = [], identifier, ids = [], status = [], origin = [], sort = { updatedAt: -1 } }, context, info) => {
      const orderedSort = { ...sort };
      if (orderedSort._id == null) orderedSort._id = Object.values(sort)[0] === 1 ? 1 : -1;
      const filter = { business: context.user.business };
      if (ids.length > 0) filter._id = { $in: ids.map(id => new mongoose.Types.ObjectId(id)) };
      if (templateIds.length > 0) filter.template = { $in: templateIds.map(id => new mongoose.Types.ObjectId(id)) };
      if (status.length > 0) filter.status = { $in: status };
      if (origin.length > 0) filter.source = { $in: origin };
      if (tags.length > 0) filter.tags = { $in: tags };

      if (identifier !== undefined) {
        const regex = { $regex: identifier, $options: 'i' };
        filter.$or = [{ name: regex }, ...["whatsapp", "telegram", "email", "phone", "twitter", "instagram", "facebook"].map(platform => ({ [`contactDetails.${platform}.handle`]: regex }))];
      }

      const requestedFields = graphqlFields(info, {}, { processArguments: false });
      const { rootFields, populateFields } = getSelectFields(requestedFields.data);
      const [leads, totalDocuments] = await Promise.all([
        Lead.find(filter)
          .sort(orderedSort)
          .skip((page - 1) * limit)
          .limit(limit)
          .select(rootFields),
        Lead.countDocuments(filter),
      ]);
      if (populateFields?.business) await Business.populate(leads, { path: 'business', select: populateFields.business });
      if (populateFields?.createdBy) await User.populate(leads, { path: 'createdBy', select: populateFields.createdBy });
      if (populateFields?.template) await LeadTemplate.populate(leads, { path: 'template', select: populateFields.template });
      return { data: leads, metaData: { page, limit, totalPages: Math.ceil(totalDocuments / limit), totalDocuments } };
    },
    fetchLeadFacets: async (_, { }, context) => {
      const baseFilter = { business: context.user.business };
      const [result] = await Lead.aggregate([
        { $match: baseFilter },
        {
          $facet: {
            status: [
              { $group: { _id: '$status', count: { $sum: 1 } } },
              { $project: { _id: 0, value: '$_id', count: 1 } },
              { $sort: { count: -1 } },
            ],
            origin: [
              { $group: { _id: '$source', count: { $sum: 1 } } },
              { $project: { _id: 0, value: '$_id', count: 1 } },
              { $sort: { count: -1 } },
            ],
            tags: [
              { $unwind: '$tags' },
              { $group: { _id: '$tags', count: { $sum: 1 } } },
              { $project: { _id: 0, value: '$_id', count: 1 } },
              { $sort: { count: -1 } },
              { $limit: 20 },
            ],
            template: [
              { $group: { _id: '$template', count: { $sum: 1 } } },
              { $project: { _id: 0, value: '$_id', count: 1 } },
              { $sort: { count: -1 } },
            ],
          },
        },
      ]);

      return result;
    },
    validateBulkCreateLeads: async (_, { dataList }, context) => {
      const businessId = context.user.business;

      // One DB round-trip: fetch any leads that share a handle with this batch
      const orClauses = dataList.flatMap((input) => contactMatchClauses(input.contactDetails));

      const existingLeads = orClauses.length
        ? await Lead.find({ business: businessId, $or: orClauses }).lean()
        : [];

      const { wouldCreate, conflicts } = classifyBulkCreateRows(
        dataList,
        indexLeadsByHandle(existingLeads)
      );

      return {
        wouldCreate,
        conflicts,
        summary: {
          total: dataList.length,
          wouldCreate: wouldCreate.length,
          existingDuplicates: conflicts.filter((c) => c.reason === 'EXISTING_LEAD').length,
          withinBatchDuplicates: conflicts.filter((c) => c.reason === 'WITHIN_BATCH').length,
        },
      };
    },
  },

  Mutation: {
    createLeadTemplate: async (_, { LeadTemplateInput }, context) => {
      const { name, description, fields, isActive } = LeadTemplateInput;
      if (!name)
        throw new GraphQLError("Name is required", { extensions: { code: "BAD_USER_INPUT" } });
      if (await LeadTemplate.findOne({ name, business: context.user.business }))
        throw new GraphQLError("Template name already exists", { extensions: { code: "BAD_USER_INPUT" } });

      return LeadTemplate.create({
        name, description, fields,
        isActive: isActive !== undefined ? isActive : true,
        business: context.user.business,
        createdBy: context.user._id,
      });
    },

    updateLeadTemplate: async (_, { id, LeadTemplateInput }, context) => {
      const { name, description, fields, isActive } = LeadTemplateInput;
      const updateData = {};
      if (name !== undefined) updateData.name = name;
      if (description !== undefined) updateData.description = description;
      if (fields !== undefined) updateData.fields = fields;
      if (isActive !== undefined) updateData.isActive = isActive;

      const updated = await LeadTemplate.findOneAndUpdate(
        { _id: id, business: context.user.business },
        updateData,
        { new: true, runValidators: true }
      );
      if (!updated)
        throw new GraphQLError("Template not found", { extensions: { code: "NOT_FOUND" } });
      return updated;
    },

    deleteLeadTemplate: async (_, { id }, context) => {
      const deleted = await LeadTemplate.findOneAndDelete({
        _id: id,
        business: context.user.business,
      });
      if (!deleted)
        throw new GraphQLError("Template not found", { extensions: { code: "NOT_FOUND" } });
      return true;
    },
    createLead: async (_, { LeadCreateInput }, context) => {
      const {
        templateId, name, contactDetails, lastInteractedAt, nextFollowUpAt,
        source, tags, leadScore, status, notes, data,
      } = LeadCreateInput;
      const businessId = context.user.business;
      const duplicateQuery = buildDuplicateQuery(contactDetails, businessId);
      const existingLead = duplicateQuery ? await Lead.findOne(duplicateQuery) : null;
      if (existingLead) throw new GraphQLError("Lead already exists", { extensions: { code: "DUPLICATE_LEAD", existingLeadId: existingLead._id.toString(), matchedOn: findMatchedHandles(contactDetails, existingLead) } });
      return Lead.create({
        template: templateId,
        contactDetails,
        lastInteractedAt,
        nextFollowUpAt,
        name, source, tags, leadScore,
        status: status || 'new',
        notes, data,
        business: businessId,
        createdBy: context.user._id,
      });
    },

    contactLead: async (_, { id, action = "sendMessage", channelId, message, file, caption, conversationId }, context) => {
      const lead = await Lead.findById(id);
      const channel = await Channel.findOne({ _id: channelId, business: context.user.business });
      if (!channel) throw new GraphQLError("Channel not found", { extensions: { code: "NOT_FOUND" } });
      await channel.populate('apiAuthenticator');
      await Providers.populate(channel, { path: 'apiAuthenticator.provider', select: 'name' });
      if (!lead) throw new GraphQLError("Lead not found", { extensions: { code: "NOT_FOUND" } });
      let result
      switch (channel.apiAuthenticator.provider.name) {
        case "Whatsapp": {
          let toId = null, topic = null, platformMeta = null;
          let type, data, content, template;
          topic = 'sending-whatsapp-message'
          const { whatsapp } = lead.contactDetails;
          toId = whatsapp?.find(entry => entry.isPrimary)?.handle ?? whatsapp?.[0]?.handle;
          if (!toId) {
            const { phone } = lead.contactDetails;
            const completePhoneNumber = phone?.find(entry => entry.isPrimary) ?? phone?.[0];
            const normalizedPhoneNumber = normalizePhoneNumber(completePhoneNumber?.handle, completePhoneNumber?.metadata?.country ?? 'IN');
            if (normalizedPhoneNumber) toId = normalizedPhoneNumber.countryCallingCode + normalizedPhoneNumber.nationalNumber;
            else throw new GraphQLError("Invalid phone number", { extensions: { code: "BAD_REQUEST" } })
          }
          platformMeta = {
            accessToken: channel.apiAuthenticator.credentials.accessToken,
            phone_number_id: channel.config.phone_number_id,
          };
          switch (action) {
            case "sendMessage":
              ({ type, data, template } = message) ?? {};
              content = (type === 'template') ? constructWhatsappMessageFromTemplate(template, data) : data
              break;
            case "sendMedia":
              if (!file) throw new GraphQLError("No file provided", { extensions: { code: "BAD_REQUEST" } });
              // ✅ Await the file promise first
              const { createReadStream, filename, mimetype } = await file.promise;
              console.log('File data:', { filename, mimetype });
              if (!createReadStream || typeof createReadStream !== 'function') throw new GraphQLError("Uploaded file has no readable stream", { extensions: { code: "INTERNAL_SERVER_ERROR" } });
              // Create the upload stream
              const fileStream = createReadStream();
              const { id: mediaId } = await uploadFileToWhatsApp(fileStream, mimetype, filename, platformMeta);
              type = documentTypes.has(mimetype) ? "document" : mimetype.split("/")[0];
              content = [{
                id: mediaId,
                mimeType: mimetype,
                caption: caption,
                filename: filename, // documents only
                ref: { strategy: "whatsapp_media_id", value: mediaId, needsAuth: true, url: `https://graph.facebook.com/v23.0/${mediaId}` },
              }]
              data = { id: mediaId };
              if (type === 'document' && filename) data.filename = filename;
              if (caption && type !== 'audio') data.caption = caption;
              break;
            default:
              break;
          }
          if (action === 'sendMedia' || type !== 'template') {
            if (sessionChatClosed(lead, 'whatsapp')) {
              throw new GraphQLError('WhatsApp 24-hour chat window is closed. Use a template.', { extensions: { code: 'BAD_REQUEST' } });
            }
          }
          // create a message and conenct it to a conversation
          let conversation = null;
          // let CreateMessageSession = false;
          if (conversationId) {
            conversation = await Conversation.findById(conversationId);
            if (!conversation) throw new GraphQLError("Conversation not found", { extensions: { code: "NOT_FOUND" } });
            if (conversation.status !== 'open') {
              // CreateMessageSession = true;
              await conversation.updateStatus('open');
            }
          }
          else {
            const agent = await AgentModel.findOne({ business: context.user.business, channels: { $in: [channelId] } });
            conversation = await Conversation.create({
              agent: agent?._id,
              business: context.user.business,
              channel: channelId,
              lead: id,
              externalConversationId: toId?.toString() ?? 'unknown',
            });
            // CreateMessageSession = true;
          }
          result = await Message.create({
            conversation: conversation._id,
            business: context.user.business,
            externalMessageId: toId?.toString() ?? 'unknown',
            direction: 'outbound',
            sender: {
              type: 'user',
              id: context.user._id,
              name: context.user.name,
              ref: context.user._id,
              refModel: 'Users',
            },
            type: type,
            kind: 'message',
            content,
            statusTimeline: {
              initiated: new Date(),
            }
          });
          // if (CreateMessageSession) {
          //   await MessageSession.create({
          //     conversation: conversation._id,
          //     business: context.user.business,
          //     firstMessage: result._id
          //   });
          // }
          await sendKafkaMessage({ topic, messages: [{ key: toId?.toString() ?? 'unknown', value: JSON.stringify({ operation: 'sendMessage', toId, platformMeta, type, data, messageId: result._id.toString() }), }] });
          await sendKafkaMessage({ topic: 'socket-event', messages: [{ key: conversation._id.toString(), value: JSON.stringify({ nameSpace: "CONVERSATION", roomId: conversation._id, event: "message.send", payload: result }) }] });
          break;
        }
        case "Telegram":
        case "Instagram": {
          const sent = await contactDirectMessage({
            providerName: channel.apiAuthenticator.provider.name,
            lead,
            channel,
            conversationId,
            message,
            businessId: context.user.business,
            user: context.user,
          });
          if (!sent.ok) throw new GraphQLError(sent.message, { extensions: { code: sent.status === 404 ? "NOT_FOUND" : "BAD_REQUEST" } });
          result = sent.messageDoc;
          break;
        }
        case "VoiceLink": {
          const phone = lead.contactDetails?.phone;
          const completePhoneNumber = phone?.find(entry => entry.isPrimary) ?? phone?.[0];
          const customerNumber = voiceLinkCustomerNumber(completePhoneNumber);
          if (!customerNumber) throw new GraphQLError("VoiceLink needs a 10-digit India number. The country code is sent separately.", { extensions: { code: "BAD_REQUEST" } });
          if (!channel.config?.didNumber || !channel.config?.clientId) {
            throw new GraphQLError("VoiceLink channel is missing a mapped DID", { extensions: { code: "BAD_REQUEST" } });
          }
          if (!channel.apiAuthenticator?._id) {
            throw new GraphQLError("VoiceLink channel is missing apiAuthenticator", { extensions: { code: "BAD_REQUEST" } });
          }
          let lastConversation = await Conversation.findOne({ lead: id, channel: channelId, business: context.user.business });
          const agentDetails = await AgentModel.findOne({ channels: channelId });
          if (!lastConversation) lastConversation = await Conversation.create({ lead: id, channel: channelId, agent: agentDetails?._id, business: context.user.business, externalConversationId: customerNumber });
          else if (lastConversation.status !== "open" && !["closed", "archived", "spam"].includes(lastConversation.status)) await lastConversation.updateStatus("open");
          result = await CallSession.create({
            lead: id,
            agent: agentDetails?._id,
            conversation: lastConversation?._id,
            business: context.user.business,
            channel: channel._id,
            direction: "outbound-dial",
            statusTimeline: { initiatedAt: new Date() },
            callDetails: {
              session: sessionMedia({
                channelName: "VoiceLink",
                channelConfig: channel.config,
                agent: agentDetails,
              }),
            },
          });
          const body = voiceLinkTaskData({
            channel,
            callSessionId: result._id,
            customerNumber,
            businessId: context.user.business,
            model: result.callDetails?.session?.model,
          });
          try {
            await axios.post(`https://chat.avakado.ai/aux/external-api-call`, body, { headers: { 'Content-Type': 'application/json' } });
          } catch (error) {
            const message = error?.response?.data?.message || error?.response?.data || error.message || "Unknown error";
            throw new GraphQLError(`Error contacting lead: ${JSON.stringify(message)}`, { extensions: { code: "INTERNAL_SERVER_ERROR" } });
          }
          break;
        }
        case "Exotel": {
          // contact lead 
          let leadPhoneNumber = null;
          const { phone } = lead.contactDetails;
          const completePhoneNumber = phone?.find(entry => entry.isPrimary) ?? phone?.[0];
          const normalizedPhoneNumber = normalizePhoneNumber(completePhoneNumber?.handle, completePhoneNumber?.metadata?.country ?? 'IN');
          if (normalizedPhoneNumber) leadPhoneNumber = normalizedPhoneNumber.nationalNumber;
          else throw new GraphQLError("Invalid phone number", { extensions: { code: "BAD_REQUEST" } })
          const { accountSid } = channel.apiAuthenticator.credentials;
          const { exophone, appId } = channel.config;
          let lastConversation = await Conversation.findOne({ lead: id, channel: channelId, business: context.user.business });
          const agentDetails = await AgentModel.findOne({ channels: channelId })
          if (!lastConversation) lastConversation = await Conversation.create({ lead: id, channel: channelId, agent: agentDetails?._id, business: context.user.business, externalConversationId: leadPhoneNumber });
          else if (lastConversation.status !== "open" && !["closed", "archived", "spam"].includes(lastConversation.status)) await lastConversation.updateStatus("open");
          result = await CallSession.create({
            lead: id,
            agent: agentDetails?._id,
            conversation: lastConversation?._id,
            business: context.user.business,
            channel: channel._id,
            direction: "outbound-dial",
            statusTimeline: { initiatedAt: new Date() },
            callDetails: {
              session: sessionMedia({
                channelName: channel.apiAuthenticator.provider.name,
                channelConfig: channel.config,
                agent: agentDetails,
              }),
            }
          });
          let body = {
            "input": {
              "From": leadPhoneNumber,
              "CallerId": exophone,
              "Url": `http://my.exotel.com/${accountSid}/exoml/start_voice/${appId}`,
              "StatusCallback": `https://chat.avakado.ai/webhook/${channel.apiAuthenticator.provider.name}`,
              "Record": true,
              "CustomField": {
                callSession: result._id,
                business: context.user.business
              }
            },
            "apiId": "6a50b6bf445a2fbf099b4a29",
            "authId": channel.apiAuthenticator._id
          }
          try {
            const { data } = await axios.post(`https://chat.avakado.ai/aux/external-api-call`, body, { headers: { 'Content-Type': 'application/json' } });
            console.log('data:', JSON.stringify(data, null, 2));
          } catch (error) {
            const message = error?.response?.data?.message || error?.response?.data || error.message || "Unknown error";
            throw new GraphQLError(`Error contacting lead: ${JSON.stringify(message)}`, { extensions: { code: "INTERNAL_SERVER_ERROR" } });
          }
          break;
        }
        default:
          throw new GraphQLError("Invalid channel provider", { extensions: { code: "NOT_FOUND" } });
      }

      return result;
    },
    // ─── bulkCreateLeads ───────────────────────────────────────────────────────────

    bulkCreateLeads: async (_, { dataList }, context) => {
      const businessId = context.user.business;
      const created = [];
      const merged = [];
      const duplicatesRequiringMode = [];
      const errors = [];
      for (const input of dataList) {
        try {
          const {
            templateId, name, contactDetails, lastInteractedAt, nextFollowUpAt,
            source, tags, leadScore, status, notes, data, mode
          } = input;

          const duplicateQuery = buildDuplicateQuery(contactDetails, businessId);
          const existingLead = duplicateQuery ? await Lead.findOne(duplicateQuery) : null;

          if (existingLead) {
            if (!mode || !['merge', 'new'].includes(mode)) {
              // Don't throw — collect all conflicts and report at the end
              const matched = findMatchedHandles(contactDetails, existingLead);
              duplicatesRequiringMode.push({
                input,
                existingLeadId: existingLead._id,
                matchedOn: matched,
              });
              continue;
            }
            if (mode === 'merge') {
              const mergedContactDetails = mergeContactDetails(
                existingLead.contactDetails?.toObject?.() || existingLead.contactDetails,
                contactDetails
              );

              const updated = await Lead.findByIdAndUpdate(
                existingLead._id,
                {
                  $set: {
                    contactDetails: mergedContactDetails,
                    ...(name && { name }),
                    ...(source && { source }),
                    ...(notes && { notes }),
                    ...(leadScore != null && { leadScore }),
                    ...(status && { status }),
                    ...(lastInteractedAt && { lastInteractedAt }),
                    ...(nextFollowUpAt && { nextFollowUpAt }),
                    ...(data && { data: { ...existingLead.data, ...data } }),
                  },
                  $addToSet: { tags: { $each: tags || [] } },
                },
                { new: true }
              );
              merged.push(updated);
              continue;
            }
          }
          const newLead = await Lead.create({
            template: templateId,
            contactDetails,
            lastInteractedAt,
            nextFollowUpAt,
            name, source, tags, leadScore,
            status: status || 'new',
            notes, data,
            business: businessId,
            createdBy: context.user._id,
          });
          created.push(newLead);
        } catch (error) {
          console.error('Error creating lead input:', input);
          console.error('Error creating lead error:', error);
          errors.push({ input, error: error.message });
        }
      }
      return { created, merged, duplicatesRequiringMode, errors };
    },
    // bulkUpdateLeads: async (_, { dataList }, context) => {
    //   const updated = [];
    //   for (const input of dataList) {
    //     const { id, LeadCreateInput } = input;
    //     const updated = await Lead.findByIdAndUpdate(id, LeadCreateInput, { new: true, runValidators: true });
    //     updated.push(updated);
    //   }
    //   return updated;
    // },

    updateLead: async (_, { id, LeadCreateInput }, context) => {
      const { name, contactDetails, createdBy, lastInteractedAt, nextFollowUpAt, source, tags, leadScore, status, notes, data } = LeadCreateInput;
      const updateData = {};
      // Only set fields that were explicitly provided — never default status to "new" on update
      if (name !== undefined) updateData.name = name;
      if (source !== undefined) updateData.source = source;
      if (contactDetails !== undefined) updateData.contactDetails = contactDetails;
      if (createdBy !== undefined) updateData.createdBy = createdBy;
      if (lastInteractedAt !== undefined) updateData.lastInteractedAt = lastInteractedAt;
      if (nextFollowUpAt !== undefined) updateData.nextFollowUpAt = nextFollowUpAt;
      if (tags !== undefined) updateData.tags = tags;
      if (leadScore !== undefined) updateData.leadScore = leadScore;
      if (status !== undefined) updateData.status = status;
      if (notes !== undefined) updateData.notes = notes;
      if (data !== undefined) updateData.data = data;

      const updated = await Lead.findOneAndUpdate(
        { _id: id, business: context.user.business },
        updateData,
        { new: true, runValidators: true }
      );
      if (!updated)
        throw new GraphQLError("Lead not found", { extensions: { code: "NOT_FOUND" } });
      return updated;
    },

    deleteLead: async (_, { id }, context) => {
      const deleted = await Lead.findOneAndDelete({
        _id: id,
        business: context.user.business,
      });
      if (!deleted)
        throw new GraphQLError("Lead not found", { extensions: { code: "NOT_FOUND" } });
      return true;
    },
  },
};
