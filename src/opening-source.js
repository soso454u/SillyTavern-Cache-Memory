import { getAssistantMessageAt, getAssistantMessages, messageIdentity, messageContentFingerprint, messageFingerprint } from './utils.js?v=1.27.60';

// Opening is an extra source of the first stage, never a permanent prompt block
// or a renumbering of the existing assistant floors / CP5 / Long50 ranges.
export function getOpeningSource(chat) {
    const message = chat?.[0];
    if (message?.extra?.cache_memory_branch?.hasOpening === false) return null;
    if (!message || message.is_system || Array.isArray(message.extra?.tool_invocations)
        || typeof message.mes !== 'string' || !message.mes.trim()) return null;
    return { message, fingerprint: messageFingerprint(message), contentFingerprint: messageContentFingerprint(message) };
}

// Keep saved ranges stable for existing chats. The UI presents the extra
// opening summary as layer 1 and shifts ordinary reply labels by one.
function openingEntry(opening) {
    const messageId = messageIdentity(opening.message);
    return { ...opening, floor: 0, messageIndex: 0, messageId, sourceMessageKey: messageId, relatedMessageIds: [], isOpening: true };
}

export function getSummaryEntries(chat) {
    const assistants = getAssistantMessages(chat), opening = getOpeningSource(chat);
    if (!opening || assistants.some(entry => entry.message === opening.message)) return assistants;
    return [openingEntry(opening), ...assistants];
}

export function getSummaryEntryAt(chat, index) {
    const assistant = getAssistantMessageAt(chat, index);
    const opening = index === 0 && !assistant ? getOpeningSource(chat) : null;
    return opening ? openingEntry(opening) : assistant;
}

// A synchronous view, never a cache across await. Call again after each async
// boundary to preserve edits, floor changes and source cancellation checks.
export function captureTimeline(chat) {
    const entries = getSummaryEntries(chat);
    const byIndex = new Map(entries.map(entry => [entry.messageIndex, entry]));
    const signature = JSON.stringify([
        chat.map((message, index) => [message.is_user === true, message.is_system === true,
            byIndex.get(index)?.fingerprint ?? messageFingerprint(message)]),
        entries.filter(entry => !entry.isOpening).map(({ messageId, floor, fingerprint }) => [messageId, floor, fingerprint]),
    ]);
    return { chat, entries, signature };
}

export function displayFloor(chat, floor) {
    return Number(floor) + (getOpeningSource(chat) && !getAssistantMessages(chat?.slice(0, 1)).length ? 1 : 0);
}

export function sourceFloor(chat, floor) {
    return Number(floor) - (getOpeningSource(chat) && !getAssistantMessages(chat?.slice(0, 1)).length ? 1 : 0);
}

export function publishedOpeningCoverage(chat, snapshot, publishedValue) {
    const opening = getOpeningSource(chat);
    return Boolean(opening && publishedValue && snapshot?.value === publishedValue
        && snapshot.blocks?.some(block => ['checkpoint', 'long-story', 'summary-story'].includes(block.type)
            && block.coversHistory === true && block.openingContentFingerprint === opening.contentFingerprint
            && block.text?.trim() && publishedValue.includes(block.text)));
}

export const stageStartLabel = item => item.openingContentFingerprint ? 0 : item.startFloor;
