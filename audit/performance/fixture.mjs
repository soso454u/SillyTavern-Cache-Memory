// Synthetic data only. Never imports the host entry point or reads browser storage.
import { createEmptyStore, MemoryStore } from '../../src/memory-store.js?v=1.27.45';
import { getAssistantMessages } from '../../src/utils.js?v=1.27.45';
import { summaryUserSource } from '../../src/summary-source.js?v=1.27.45';
import { normalizeSettings } from '../../src/defaults.js?v=1.27.45';
import { MemorySummarizer } from '../../src/summarizer.js?v=1.27.45';

const date = '2026-01-01T00:00:00.000Z';
export function makeFixture(floors, { complete = false } = {}) {
    const chat = [{ name: 'Synthetic', mes: '合成开场白。', send_date: 'opening', extra: {} }];
    for (let floor = 1; floor <= floors; floor++) {
        chat.push({ name: 'User', is_user: true, mes: `合成用户输入 ${floor}。`.repeat(20), send_date: `user-${floor}` });
        const message = { name: 'Synthetic', mes: `合成剧情第 ${floor} 层，旅行者记录路线，与同伴核对约定。\n`.repeat(85),
            send_date: `assistant-${floor}`, gen_started: `generation-${floor}`, swipe_id: 0, extra: {} };
        if (floor % 5 === 0) {
            message.swipes = [message.mes, `合成备选回复 A ${floor}。`.repeat(85), `合成备选回复 B ${floor}。`.repeat(85)];
            message.swipe_info = message.swipes.map((_, i) => ({ send_date: `swipe-${floor}-${i}`, gen_started: `swipe-generation-${floor}-${i}`, extra: {} }));
        }
        chat.push(message);
    }
    const entries = getAssistantMessages(chat);
    const saved = createEmptyStore('synthetic-performance');
    saved.autoSummarizeOpening = false;
    saved.updatedAt = date;
    saved.sync = { revision: 42, writerId: 'synthetic-other-device', writeId: 'synthetic-write-42', savedAt: date };
    for (const entry of entries) {
        if (!complete && entry.floor % 10 === 0) continue;
        const record = { messageId: entry.messageId, messageIndex: entry.messageIndex, floor: entry.floor,
            sourceMessageKey: entry.sourceMessageKey, sourceFingerprint: entry.fingerprint, sourceContentFingerprint: entry.contentFingerprint,
            userSourceFingerprint: summaryUserSource(chat, entry).fingerprint,
            title: `合成摘要 ${entry.floor}`, event: `合成事件 ${entry.floor}，旅行者核对路线并确认约定。`.repeat(12),
            characters: '旅行者、同伴', storyTime: '合成日第一天', location: '合成营地', raw: '[SUMMARY]\n[Event]\n合成剧情',
            status: 'frozen', frozen: true, createdAt: date };
        saved.summaries[entry.messageId] = record;
        if (entry.floor % 20 === 1) saved.summaries[`old-${entry.messageId}`] = { ...record, messageId: `old-${entry.messageId}` };
        if (entry.floor % 10 === 1) saved.keepRegistry[`KEEP-${String(entry.floor).padStart(4, '0')}`] = {
            text: `合成约定 ${entry.floor}`, sourceFloor: entry.floor, sourceId: entry.messageId, status: 'active',
            sourceStoryTime: '', sourceLocation: '', resolvedStoryTime: '', reason: '', evidence: '', createdAt: date, updatedAt: date, replacedBy: '' };
    }
    for (let end = 5; end <= floors; end += 5) {
        if (complete || end % 20 !== 0) saved.checkpoints.push({ id: `cp-${end}`, startFloor: end - 4, endFloor: end,
            content: '[CHECKPOINT]\n[Stage Story]\n' + '合成阶段事件与约定。'.repeat(60), status: 'frozen', frozen: true, createdAt: date });
    }
    for (let end = 25; end <= floors; end += 25) {
        if (complete || end % 100 !== 0) saved.longMemories.push({ id: `long-${end}`, startFloor: end - 24, endFloor: end,
            content: '[STORY_ARC]\n' + '合成长篇剧情进展。'.repeat(100), status: 'frozen', frozen: true, createdAt: date });
    }
    saved.tombstones['Summary:synthetic-deleted'] = { deletedAt: date, sourceFloor: 0 };
    const metadata = { cache_memory: saved };
    const settings = normalizeSettings({ checkpointInterval: 5, longMemoryInterval: 25, independentApi: true, autoSummarize: true });
    const store = new MemoryStore({ getMetadata: () => metadata, getChatId: () => saved.chatId, saveMetadata() {} });
    const apiClient = { complete() { throw new Error('Model API forbidden in performance audit'); }, hasApiKey: () => false, abortAll() {} };
    const summarizer = new MemorySummarizer({ store, getChat: () => chat, getSettings: () => settings, apiClient });
    return { chat, entries, metadata, settings, store, summarizer, apiClient };
}

export function statistics(samples) {
    const sorted = [...samples].sort((a, b) => a - b);
    return { medianMs: sorted[Math.floor(sorted.length / 2)], p95Ms: sorted[Math.ceil(sorted.length * .95) - 1], samples: samples.length };
}
export async function measure(operation, { warmup = 5, samples = 25 } = {}) {
    for (let i = 0; i < warmup; i++) await operation();
    const values = [];
    for (let i = 0; i < samples; i++) {
        const start = performance.now();
        await operation();
        values.push(performance.now() - start);
    }
    return statistics(values);
}
