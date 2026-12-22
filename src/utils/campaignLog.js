function safeJson(data) {
    try {
        return JSON.stringify(data);
    } catch (error) {
        return JSON.stringify({ stringifyError: error.message });
    }
}

export function campaignLog(step, data = {}) {
    console.log('[campaign-debug]', step, safeJson(data));
}

export function campaignError(step, error, data = {}) {
    console.error('[campaign-debug]', step, safeJson({
        ...data,
        message: error?.message || String(error),
        stack: error?.stack,
    }));
}
