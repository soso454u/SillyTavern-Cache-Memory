export function fnv1a(value) {
    let hash = 0x811c9dc5;
    const text = String(value ?? '');
    for (let index = 0; index < text.length; index += 1) {
        hash ^= text.charCodeAt(index);
        hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(36);
}

export function isNormalAssistant(message) {
    return Boolean(message)
        && message.is_user !== true
        && message.is_system !== true
        && message.extra?.type !== 'narrator'
        && message.extra?.isSmallSys !== true
        && !Array.isArray(message.extra?.tool_invocations)
        && typeof message.mes === 'string'
        && message.mes.trim().length > 0;
}

// Cache only derived values. Check their primitive inputs even when the host
// edits a message or swipe_info in place; object identity is not a version.
const identities = new WeakMap();
const fingerprints = new WeakMap();
const contentFingerprints = new WeakMap();
const cacheable = value => value !== null && typeof value === 'object';

function cachedIdentity(owner, parts) {
    const canCache = cacheable(owner) && parts.every(part => !cacheable(part) && typeof part !== 'function');
    const previous = canCache ? identities.get(owner) : null;
    if (previous && parts.length === previous.parts.length && parts.every((part, index) => part === previous.parts[index])) return previous.value;
    const value = `message-${fnv1a(parts.join('\u001f'))}`;
    if (canCache) identities.set(owner, { parts, value });
    return value;
}

export function messageIdentity(message) {
    const parts = [
        message?.name ?? '',
        message?.send_date ?? '',
        message?.gen_started ?? '',
        message?.extra?.gen_id ?? '',
    ];
    if (!parts.slice(1).some(Boolean)) parts.push(message?.mes ?? '');
    return cachedIdentity(message, parts);
}

export function messageFingerprint(message, identity = messageIdentity(message)) {
    const swipe = message?.swipe_id ?? 0, text = message?.mes ?? '';
    const canCache = cacheable(message) && !cacheable(swipe) && !cacheable(text)
        && typeof swipe !== 'function' && typeof text !== 'function';
    const previous = canCache ? fingerprints.get(message) : null;
    if (previous && previous.identity === identity && previous.swipe === swipe && previous.text === text) return previous.value;
    const value = fnv1a([identity, swipe, text].join('\u001f'));
    if (canCache) fingerprints.set(message, { identity, swipe, text, value });
    return value;
}

export function messageContentFingerprint(message) {
    const text = String(message?.mes ?? '');
    const previous = cacheable(message) ? contentFingerprints.get(message) : null;
    if (previous?.text === text) return previous.value;
    const value = fnv1a(text.replace(/\s+/gu, ' ').trim());
    if (cacheable(message)) contentFingerprints.set(message, { text, value });
    return value;
}

// ST keeps the identities of real alternatives in swipe_info. A floor alone
// cannot establish that two imported records came from the same message.
function swipeMessageIds(message) {
    return (Array.isArray(message.swipe_info) ? message.swipe_info : []).flatMap((info, index) => {
        if (!info || typeof message.swipes?.[index] !== 'string') return [];
        const parts = [message.name ?? '', info.send_date ?? '', info.gen_started ?? '', info.extra?.gen_id ?? ''];
        if (!parts.slice(1).some(Boolean)) parts.push(message.swipes[index]);
        return [cachedIdentity(info, parts)];
    });
}

function collectAssistantMessages(chat, messageIndex = null) {
    let floor = chatFloorOffset(chat);
    const inheritedThrough = chatInheritedThrough(chat);
    const entries = [];
    const end = Array.isArray(chat) ? Math.min(chat.length, (messageIndex ?? chat.length) + 1) : 0;
    for (let index = 0; index < end; index++) {
        const message = chat[index];
        if (!isNormalAssistant(message)) continue;
        const isUngeneratedGreeting = index === 0
            && message.extra?.cache_memory_branch?.hasOpening !== false
            && !message.gen_started
            && !message.gen_finished
            && !message.extra?.api
            && !message.extra?.model;
        if (isUngeneratedGreeting) continue;
        if (inheritedThrough > 0) {
            // A copied reply keeps its original slot, including when a swipe
            // restores the saved extra from a different alternative.
            const savedFloor = message.extra?.cache_memory_branch_floor
                ?? message.swipe_info?.find?.(info => Number.isSafeInteger(info?.extra?.cache_memory_branch_floor))?.extra?.cache_memory_branch_floor;
            floor = Number.isSafeInteger(savedFloor) && savedFloor > floor && savedFloor <= inheritedThrough
                ? savedFloor : Math.max(floor, inheritedThrough) + 1;
        } else {
            floor += 1;
        }
        // Earlier replies contribute to numbering. Only build the requested
        // entry's identities and fingerprints for a single-message lookup.
        if (messageIndex !== null && index !== messageIndex) continue;
        const relatedMessageIds = swipeMessageIds(message);
        const messageId = messageIdentity(message);
        entries.push({
            floor,
            messageIndex: index,
            message,
            messageId,
            fingerprint: messageFingerprint(message, messageId),
            contentFingerprint: messageContentFingerprint(message),
            relatedMessageIds,
            sourceMessageKey: relatedMessageIds[0] ?? messageId,
        });
    }
    return entries;
}

export function getAssistantMessages(chat) {
    return collectAssistantMessages(chat);
}

export function getAssistantMessageAt(chat, messageIndex) {
    if (!Number.isInteger(messageIndex) || messageIndex < 0 || !isNormalAssistant(chat?.[messageIndex])) return undefined;
    return collectAssistantMessages(chat, messageIndex)[0];
}

export function chatFloorOffset(chat) {
    const offset = chat?.[0]?.extra?.cache_memory_branch?.floorOffset;
    return Number.isSafeInteger(offset) && offset >= 0 ? offset : 0;
}

// New branches record how far inherited memory must cover omitted raw replies.
export function chatInheritedThrough(chat) {
    const floor = chat?.[0]?.extra?.cache_memory_branch?.inheritedThrough;
    return Number.isSafeInteger(floor) && floor > 0 ? floor : 0;
}

// Clearing memory also clears the branch's inherited timeline, including the
// copies restored by native Swipe. Preserve only how the opening is classified.
export function resetBranchNumbering(chat) {
    const hasOpening = chat?.[0]?.extra?.cache_memory_branch?.hasOpening;
    for (const message of chat ?? []) {
        for (const owner of [message, ...(message?.swipe_info ?? [])]) {
            if (!owner?.extra) continue;
            delete owner.extra.cache_memory_branch;
            delete owner.extra.cache_memory_branch_floor;
        }
    }
    if (typeof hasOpening === 'boolean' && chat?.[0]) {
        const branch = { version: 1, floorOffset: 0, hasOpening };
        chat[0].extra = { ...chat[0].extra, cache_memory_branch: branch };
        for (const swipe of chat[0].swipe_info ?? []) {
            if (swipe) swipe.extra = { ...swipe.extra, cache_memory_branch: { ...branch } };
        }
    }
}

export function trimBranchTimeline(chat, floor) {
    const branch = chat?.[0]?.extra?.cache_memory_branch;
    if (!branch || !chatInheritedThrough(chat)) return false;
    const next = Math.max(chatFloorOffset(chat), Math.min(chatInheritedThrough(chat), floor - 1));
    if (branch.inheritedThrough === next) return false;
    const updated = { ...branch, inheritedThrough: next };
    chat[0].extra.cache_memory_branch = updated;
    for (const swipe of chat[0].swipe_info ?? []) {
        if (swipe) swipe.extra = { ...swipe.extra, cache_memory_branch: { ...updated } };
    }
    return true;
}

export function replacePromptVariables(template, values) {
    return Object.entries(values).reduce(
        (text, [key, value]) => text.replaceAll(`{{${key}}}`, String(value ?? '')),
        String(template ?? ''),
    );
}

export function clampText(text, maxLength) {
    const value = String(text ?? '').trim();
    const limit = Math.max(1, Number(maxLength) || value.length);
    return value.length <= limit ? value : `${value.slice(0, Math.max(1, limit - 1)).trimEnd()}…`;
}

export function formatDate(iso) {
    if (!iso) return '未知';
    const date = new Date(iso);
    return Number.isNaN(date.getTime()) ? String(iso) : date.toLocaleString();
}

export function downloadJson(filename, data, doc = document) {
    downloadText(filename, JSON.stringify(data, null, 2), 'application/json', doc);
}

export function downloadText(filename, content, type = 'text/plain', doc = document) {
    const blob = new Blob([content], { type });
    const link = doc.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = filename;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 0);
}
