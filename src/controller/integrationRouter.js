import { Router } from 'express';
import { Api, ApiAuthenticators, Providers } from '@avakado.ai/schemas';
import { authMiddleware } from '../middleware/auth.js';

export const integrationRoutes = Router();

function pageLimit(query) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.max(1, Number(query.limit) || 10);
    return { page, limit, skip: (page - 1) * limit };
}

function idList(value) {
    if (value == null || value === '') return [];
    return String(value).split(',').map((item) => item.trim()).filter(Boolean);
}

function parseSort(value) {
    if (!value) return { updatedAt: -1 };
    if (typeof value === 'object') return value;
    try {
        const parsed = JSON.parse(value);
        return parsed && typeof parsed === 'object' ? parsed : { updatedAt: -1 };
    } catch {
        return { updatedAt: -1 };
    }
}

function publicAuthenticator(doc) {
    const plain = doc?.toObject?.() ?? doc;
    if (!plain || typeof plain !== 'object') return plain;
    const { credentials, config, ...rest } = plain;
    return rest;
}

integrationRoutes.get('/provider', authMiddleware, async (req, res) => {
    try {
        const { name, description, _id, id } = req.query;
        const { page, limit, skip } = pageLimit(req.query);
        const filter = {};
        if (name) filter.name = { $regex: name, $options: 'i' };
        if (description) filter.description = { $regex: description, $options: 'i' };
        if (_id || id) filter._id = _id || id;
        const [providers, total] = await Promise.all([
            Providers.find(filter).sort(parseSort(req.query.sort)).skip(skip).limit(limit),
            Providers.countDocuments(filter),
        ]);
        return res.status(200).json({
            success: true,
            message: 'Providers fetched successfully',
            data: providers,
            metaData: { total, page, limit },
        });
    } catch (error) {
        console.error(error);
        return res.status(500).json({ success: false, message: 'Failed to fetch providers', error: error.message });
    }
});

integrationRoutes.get('/api', authMiddleware, async (req, res) => {
    try {
        const { providers, providerName, title, description, version, _id, id, category, feature } = req.query;
        const { page, limit, skip } = pageLimit(req.query);
        const filter = {};
        const providerIds = idList(providers);
        if (providerIds.length) filter.provider = { $in: providerIds };
        if (title) filter.title = title;
        if (description) filter.description = description;
        if (version) filter.version = version;
        if (_id || id) filter._id = _id || id;
        if (category) filter['metadata.category'] = category;
        if (feature) filter['metadata.feature'] = feature;

        if (providerName) {
            const pipeline = [
                { $match: filter },
                { $lookup: { from: 'Providers', localField: 'provider', foreignField: '_id', as: 'provider' } },
                { $unwind: '$provider' },
                { $match: { 'provider.name': providerName } },
                {
                    $facet: {
                        data: [{ $skip: skip }, { $limit: limit }],
                        totalCount: [{ $count: 'count' }],
                    },
                },
            ];
            const result = await Api.aggregate(pipeline);
            const data = result[0]?.data || [];
            const total = result[0]?.totalCount[0]?.count || 0;
            return res.status(200).json({
                success: true,
                message: 'APIs fetched successfully',
                data,
                metaData: { total, page, limit },
            });
        }

        const [apis, total] = await Promise.all([
            Api.find(filter).skip(skip).limit(limit).populate('provider'),
            Api.countDocuments(filter),
        ]);
        return res.status(200).json({
            success: true,
            message: 'APIs fetched successfully',
            data: apis,
            metaData: { total, page, limit },
        });
    } catch (error) {
        console.error(error);
        return res.status(500).json({ success: false, message: 'Failed to fetch APIs', error: error.message });
    }
});

integrationRoutes.get('/authenticator', authMiddleware, async (req, res) => {
    try {
        const business = req.user?.business?._id ?? req.user?.business;
        if (!business) return res.status(403).json({ success: false, message: 'This account is not attached to a business' });

        const { provider, providerName, _id, id } = req.query;
        const { page, limit, skip } = pageLimit(req.query);
        const filter = { business };
        if (provider) filter.provider = provider;
        if (_id || id) filter._id = _id || id;

        if (providerName) {
            const pipeline = [
                { $match: filter },
                { $lookup: { from: 'Providers', localField: 'provider', foreignField: '_id', as: 'provider' } },
                { $unwind: '$provider' },
                { $match: { 'provider.name': { $regex: providerName, $options: 'i' } } },
                { $project: { credentials: 0, config: 0 } },
                {
                    $facet: {
                        data: [{ $skip: skip }, { $limit: limit }],
                        totalCount: [{ $count: 'count' }],
                    },
                },
            ];
            const result = await ApiAuthenticators.aggregate(pipeline);
            const data = (result[0]?.data || []).map(publicAuthenticator);
            const total = result[0]?.totalCount[0]?.count || 0;
            return res.status(200).json({
                success: true,
                message: 'Authenticators fetched successfully',
                data,
                metaData: { total, page, limit },
            });
        }

        const [authenticators, total] = await Promise.all([
            ApiAuthenticators.find(filter).select('-credentials -config').skip(skip).limit(limit).populate('provider'),
            ApiAuthenticators.countDocuments(filter),
        ]);
        return res.status(200).json({
            success: true,
            message: 'Authenticators fetched successfully',
            data: authenticators.map(publicAuthenticator),
            metaData: { total, page, limit },
        });
    } catch (error) {
        console.error(error);
        return res.status(500).json({ success: false, message: 'Failed to fetch authenticators', error: error.message });
    }
});
