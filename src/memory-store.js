import { getSummaryEntries } from './opening-source.js?v=1.27.81';
import { chatFloorOffset, chatInheritedThrough, fnv1a, resetBranchNumbering } from './utils.js?v=1.27.81';
import { extractSummaryKeepEntries, hasAggregateContent, isUsableMemory, normalizeKeepText, parseFactUpdates, projectLongFacts, readSection, summaryText } from './continuity.js?v=1.27.81';
import { projectActiveState, stateId, ACTIVE_THREAD_STATUSES, activeStateVersion } from './active-state.js?v=1.27.81';
import { isRejectedSummary } from './response-quality.js?v=1.27.81';
import { extractSummarySource, summaryUserSource, timeJumpEvidence, isLongTimeJump } from './summary-source.js?v=1.27.81';
import { needsStoryDate, summaryTurnMetadata, withSceneDate } from './story-metadata.js?v=1.27.81';

export const STORE_VERSION = 6;
const completeSummaryIndexes = new WeakSet();
// Complete, call-local indexes: no persistent cache of mutable memory records.
export function indexSummaries(store) {
    const byFloor = new Map(), keys = new Map();
    for (const [key, item] of Object.entries(store?.summaries ?? {})) {
        const rows = byFloor.get(item.floor) ?? [];
        rows.push(item); byFloor.set(item.floor, rows);
        if (!keys.has(item)) keys.set(item, key);
    }
    completeSummaryIndexes.add(byFloor);
    return { byFloor, keys };
}
export function summaryMatchesEntry(record, entry) {
    if (!record || !entry) return false;
    return record.sourceContentFingerprint ? record.sourceContentFingerprint === entry.contentFingerprint
        : Boolean(record.sourceFingerprint && record.sourceFingerprint === entry.fingerprint);
}

export function summaryForEntry(store, entry, byFloor = null) {
    const summaries = store?.summaries ?? {};
    const direct = summaries[entry.messageId];
    // Prefer the actual current record, including a real generation failure.
    // A different stored ID alone does not make a saved floor Summary missing.
    if (direct) return direct;
    const rows = byFloor?.get(entry.floor) ?? (byFloor && completeSummaryIndexes.has(byFloor)
        ? [] : Object.values(summaries).filter(item => item.floor === entry.floor));
    const usable = rows.filter(isUsableMemory);
    return usable.sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')) || String(a.messageId).localeCompare(String(b.messageId)))[0] ?? direct ?? null;
}

export function currentSummaryHealth(record) {
    const health = memoryHealth(record);
    if (health.code !== 'valid') return health;
    if (!isUsableMemory(record)) return { code: 'invalid', label: '摘要未冻结或状态不可用，原记录保留' };
    return health;
}
const KEEP_STATUSES = new Set(['active', 'resolved', 'superseded', 'invalid']);

export function createEmptyStore(chatId = '') {
    return {
        version: STORE_VERSION,
        chatId: String(chatId ?? ''),
        summaryMode: 'normal',
        autoSummarizeOpening: true,
        summaries: {},
        checkpoints: [],
        longMemories: [],
        keepRegistry: {},
        stateOverrides: {},
        tombstones: {},
        sync: { revision: 0, writerId: '', writeId: '', savedAt: '' },
        updatedAt: new Date().toISOString(),
    };
}

export function normalizeStore(value, chatId = '') {
    if (value != null && (typeof value !== 'object' || Array.isArray(value))) throw new Error('记忆数据格式异常，已停止初始化；原数据未清空');
    const store = value && typeof value === 'object' ? value : {};
    // Reject damaged persisted sections before defaults can turn them into empties.
    for (const section of ['summaries', 'keepRegistry', 'stateOverrides', 'tombstones']) {
        if (Object.hasOwn(store, section) && (!store[section] || typeof store[section] !== 'object' || Array.isArray(store[section])))
            throw new Error(`记忆 ${section} 格式异常；原数据未清空`);
    }
    for (const section of ['checkpoints', 'longMemories']) {
        if (Object.hasOwn(store, section) && !Array.isArray(store[section])) throw new Error(`记忆 ${section} 格式异常；原数据未清空`);
    }
    if (Number(store.version) >= STORE_VERSION && Number(store.sync?.revision) > 0
        && ['summaries', 'checkpoints', 'longMemories', 'keepRegistry'].some(section => !Object.hasOwn(store, section)))
        throw new Error('已保存记忆缺少必要分区；原数据未清空');
    const retained = { ...store };
    delete retained.recovery;
    const summaries = store.summaries && typeof store.summaries === 'object' && !Array.isArray(store.summaries) ? store.summaries : {};
    const checkpoints = Array.isArray(store.checkpoints) ? store.checkpoints : [];
    const longMemories = Array.isArray(store.longMemories) ? store.longMemories : [];
    const keepRegistry = normalizeKeepRegistry(Number(store.version) >= 3 ? store.keepRegistry : null,
        { summaries, checkpoints, longMemories, updatedAt: store.updatedAt });
    return {
        ...retained,
        version: Math.max(STORE_VERSION, Number(store.version) || 0),
        chatId: String(chatId ?? store.chatId ?? ''),
        summaryMode: store.summaryMode === 'advanced' ? 'advanced' : 'normal',
        autoSummarizeOpening: store.autoSummarizeOpening !== false,
        summaries,
        checkpoints,
        longMemories,
        keepRegistry,
        stateOverrides: store.stateOverrides && typeof store.stateOverrides === 'object' ? store.stateOverrides : {},
        tombstones: store.tombstones ?? {},
        sync: {
            revision: Math.max(0, Math.floor(Number(store.sync?.revision) || 0)),
            writerId: String(store.sync?.writerId ?? ''),
            writeId: String(store.sync?.writeId ?? ''),
            savedAt: String(store.sync?.savedAt ?? ''),
        },
        ...(store.injectionSnapshot && typeof store.injectionSnapshot.value === 'string' && Array.isArray(store.injectionSnapshot.blocks) ? { injectionSnapshot: store.injectionSnapshot } : {}),
        updatedAt: store.updatedAt ?? new Date().toISOString(),
    };
}

function normalizedKeepRecord(item, id, fallbackTime) {
    const now = fallbackTime ?? new Date().toISOString();
    return {
        text: String(item?.text ?? '').trim(),
        sourceFloor: Number(item?.sourceFloor ?? item?.floor) || 0,
        sourceId: String(item?.sourceId ?? ''),
        sourceStoryTime: String(item?.sourceStoryTime ?? ''),
        sourceLocation: String(item?.sourceLocation ?? ''),
        resolvedStoryTime: String(item?.resolvedStoryTime ?? ''),
        status: KEEP_STATUSES.has(item?.status) ? item.status : 'active',
        reason: String(item?.reason ?? ''),
        evidence: String(item?.evidence ?? ''),
        createdAt: item?.createdAt ?? now,
        updatedAt: item?.updatedAt ?? item?.createdAt ?? now,
        replacedBy: String(item?.replacedBy ?? ''),
        ...(item?.sourceInvalidated ? { sourceInvalidated: true } : {}),
    };
}

function nextKeepId(registry, tombstones = {}) {
    const ids = [...Object.keys(registry), ...Object.keys(tombstones).filter(key => key.startsWith('KEEP:')).map(key => key.slice(5))];
    const maximum = ids.reduce((current, id) => Math.max(current, Number(String(id).match(/^KEEP-(\d+)$/i)?.[1]) || 0), 0);
    return `KEEP-${String(maximum + 1).padStart(4, '0')}`;
}

function normalizeKeepRegistry(registry, legacy) {
    if (registry && typeof registry === 'object' && !Array.isArray(registry)) {
        const fields = ['text', 'sourceFloor', 'sourceId', 'sourceStoryTime', 'sourceLocation', 'resolvedStoryTime', 'status', 'reason', 'evidence', 'createdAt', 'updatedAt', 'replacedBy'];
        const alreadyNormalized = Object.entries(registry).every(([id, item]) => id === id.toUpperCase()
            && item && typeof item === 'object' && fields.every(field => Object.hasOwn(item, field)) && KEEP_STATUSES.has(item.status));
        if (alreadyNormalized) return registry;
        return Object.fromEntries(Object.entries(registry).map(([id, item]) => [String(id).toUpperCase(), normalizedKeepRecord(item, id, legacy.updatedAt)]));
    }
    const migrated = {};
    const identities = new Map();
    const remember = (item, identity) => {
        if (!item?.text) return;
        const existingId = identities.get(identity);
        if (existingId) {
            const existing = migrated[existingId];
            if (KEEP_STATUSES.has(item.status)) Object.assign(existing, {
                status: item.status,
                reason: String(item.reason ?? existing.reason ?? ''),
                evidence: String(item.evidence ?? existing.evidence ?? ''),
                replacedBy: String(item.replacedBy ?? existing.replacedBy ?? ''),
                updatedAt: item.updatedAt ?? item.createdAt ?? existing.updatedAt,
            });
            return;
        }
        const id = nextKeepId(migrated);
        identities.set(identity, id);
        migrated[id] = normalizedKeepRecord(item, id, legacy.updatedAt);
    };
    // Old checkpoint/long-memory snapshots already contain the plugin's legacy
    // identity and status. Collapse repeated snapshots by that identity only.
    for (const aggregate of [...legacy.checkpoints, ...legacy.longMemories]) {
        for (const item of aggregate?.keepItems ?? []) {
            const identity = item.id ? `id:${String(item.id).toLowerCase()}` : `snapshot:${aggregate.id}:${normalizeKeepText(item.text)}`;
            remember(item, identity);
        }
    }
    // Add explicit Summary [KEEP] entries that never reached an aggregate.
    for (const summary of Object.values(legacy.summaries).sort((a, b) => (a.floor ?? 0) - (b.floor ?? 0))) {
        for (const text of extractSummaryKeepEntries(summary)) {
            const normalized = normalizeKeepText(text);
            const existing = Object.values(migrated).find(item => normalizeKeepText(item.text) === normalized);
            if (existing) {
                if (!existing.sourceFloor) existing.sourceFloor = Number(summary.floor) || 0;
                if (!existing.sourceId) existing.sourceId = String(summary.messageId ?? '');
                continue;
            }
            remember({ text, sourceFloor: summary.floor, sourceId: summary.messageId, sourceStoryTime: summary.storyTime,
                sourceLocation: summary.location, status: 'active', createdAt: summary.createdAt }, `summary:${summary.messageId}:${normalized}`);
        }
    }
    return migrated;
}

export class MemoryStore {
    constructor({ getMetadata, getChatId, saveMetadata, onChange = () => {}, getOpeningDefault = () => true, getSummaryFilter = () => ({}) }) {
        this.getSummaryFilter = getSummaryFilter;
        this.recoveredTimes = new WeakMap();
        this.getOpeningDefault = getOpeningDefault;
        this.getMetadata = getMetadata;
        this.getChatId = getChatId;
        this.saveMetadata = saveMetadata;
        this.onChange = onChange;
        this.aggregateBatches = new Map();
        this.pendingMigrations = new Set();
        this.summaryLinks = new Map();
    }

    current() {
        if (this.replacementView?.chatId === String(this.getChatId())) return this.replacementView;
        const metadata = this.getMetadata();
        const old = metadata.cache_memory;
        const chatId = String(this.getChatId() ?? '');
        if (old?.chatId && old.chatId !== chatId) {
            let scope; try { scope = JSON.parse(chatId); } catch { /* Legacy unscoped caller. */ }
            if (!(Number(old.version) <= 4 && Array.isArray(scope) && old.chatId === scope[2]))
                throw new Error('页面记忆的聊天身份不匹配；原副本保留，等待聊天加载完成');
        }
        const needsMigration = Number(old?.version) < STORE_VERSION || !old?.keepRegistry || Boolean(old?.recovery);
        const normalized = normalizeStore(metadata.cache_memory, this.getChatId());
        if (old == null) normalized.autoSummarizeOpening = this.getOpeningDefault() !== false;
        // Projection reads must not detach the object receiving refreshSnapshot.
        // Otherwise the rebuilt bytes never reach the metadata being saved.
        const current = old && typeof old === 'object' && !Array.isArray(old) ? Object.assign(old, normalized) : normalized;
        delete current.recovery;
        metadata.cache_memory = current;
        if (needsMigration) this.pendingMigrations.add(current.chatId);
        return current;
    }

    setSummaryMode(mode) {
        const store = this.current();
        const next = mode === 'advanced' ? 'advanced' : 'normal';
        if (store.summaryMode === next) return;
        store.summaryMode = next;
        this.persist('summary mode changed');
    }

    setAutoSummarizeOpening(enabled) {
        const store = this.current();
        const next = enabled !== false;
        if (store.autoSummarizeOpening === next) return;
        store.autoSummarizeOpening = next;
        this.persist('opening summary preference changed');
    }

    persistMigration() {
        const store = this.current();
        if (!this.pendingMigrations.delete(store.chatId)) return false;
        this.persist('store migration');
        return true;
    }

    persist(reason = 'history metadata changed', { notify = true } = {}) {
        if (this.maintenanceDepth && ['new checkpoint', 'new long memory', 'manual edit', 'aggregate failed'].includes(reason)) reason = 'memory maintenance';
        const store = this.current();
        if (['memory maintenance', 'memory import', 'state management'].includes(reason) && store.injectionSnapshot) store.injectionSnapshot.needsRebuild = true;
        store.updatedAt = new Date().toISOString();
        this.saveMetadata(store, reason);
        if (notify) this.notifyChange(store, reason);
        return store;
    }

    notifyChange(store, reason, messageIndex) {
        const batch = this.aggregateBatches.get(store.chatId);
        if (batch && ['new checkpoint', 'new long memory', 'aggregate failed'].includes(reason)) {
            if (!batch.reason || reason === 'new long memory' || (batch.reason === 'aggregate failed' && reason === 'new checkpoint')) batch.reason = reason;
        } else this.onChange(store, reason, messageIndex);
    }

    async withAggregateBatch(callback) {
        const chatId = this.current().chatId;
        const batch = this.aggregateBatches.get(chatId) ?? { depth: 0, reason: null };
        batch.depth++;
        this.aggregateBatches.set(chatId, batch);
        try { return await callback(); }
        finally {
            if (--batch.depth === 0) {
                this.aggregateBatches.delete(chatId);
                if (batch.reason && this.current().chatId === chatId) this.onChange(this.current(), batch.reason);
            }
        }
    }

    syncMessages(chat) {
        // Loading, rendering and source metadata changes never edit saved memory.
        return getSummaryEntries(chat);
    }

    validateDependencies() { return false; }

    revalidate(chat) {
        this.syncMessages(chat);
        if (this.validateDependencies()) this.persist('memory maintenance');
        return this.current().checkpoints.filter(item => !isUsableMemory(item));
    }

    reconcileDeletion(chat) { return this.syncMessages(chat); }

    changedTimelineFloor(chat, entries = null) {
        if (!Array.isArray(chat) || !chat.length || chat.some(row => row == null)) return null;
        entries ??= getSummaryEntries(chat);
        const byFloor = new Map(entries.map(row => [row.floor, row]));
        const inherited = Math.max(chatFloorOffset(chat), chatInheritedThrough(chat));
        const changed = Object.values(this.current().summaries).filter(row => {
            const entry = byFloor.get(row.floor);
            if (!entry) return row.floor === 0 || row.floor > inherited;
            return row.sourceContentFingerprint && row.sourceContentFingerprint !== entry.contentFingerprint
                || Object.hasOwn(row, 'userSourceFingerprint') && row.userSourceFingerprint !== summaryUserSource(chat, entry).fingerprint;
        }).map(row => row.floor).filter(floor => Number.isSafeInteger(floor) && floor >= 0);
        const latest = Math.max(entries.at(-1)?.floor ?? 0, inherited);
        if ([...this.current().checkpoints, ...this.current().longMemories].some(row => row.endFloor > latest)) changed.push(latest + 1);
        return changed.length ? Math.min(...changed) : null;
    }

    markSummaryOrphanedAtMessageIndex(messageIndex) {
        return Object.values(this.current().summaries).find(item => item.messageIndex === Number(messageIndex)) ?? null;
    }

    rebindSummaryAtMessageIndex(messageIndex, chat) {
        const assistants = getSummaryEntries(chat);
        const entry = assistants.find(item => item.messageIndex === Number(messageIndex));
        if (!entry) return null;
        const store = this.current();
        // An explicit edit/swipe event proves the message slot, but does not
        // make its old summary describe the new body. Keep it until commit.
        const keys = Object.keys(store.summaries).filter(key => store.summaries[key]?.messageIndex === Number(messageIndex));
        this.summaryLinks.set(`${store.chatId}:${entry.messageId}`, new Set(keys));
        return store.summaries[entry.messageId] ?? null;
    }

    summaryCandidates(entry, store = this.current()) {
        const links = this.summaryLinks.get(`${store.chatId}:${entry.messageId}`);
        return Object.entries(store.summaries).filter(([key, item]) => key === entry.messageId || item.messageId === entry.messageId
            || links?.has(key) || entry.relatedMessageIds?.includes(key)
            || item.sourceMessageKey && item.sourceMessageKey === entry.sourceMessageKey
            || item.floor === entry.floor && (item.messageIndex === entry.messageIndex || summaryMatchesEntry(item, entry)));
    }

    currentSummaries(chat, entries = getSummaryEntries(chat), byFloor = null) {
        const store = this.current();
        byFloor ??= indexSummaries(store).byFloor;
        const records = entries.flatMap(entry => {
            const record = this.getSummaryForEntry(entry, store, byFloor);
            return isUsableMemory(record) ? [record] : [];
        });
        // A branch intentionally omits raw replies for these inherited floors.
        // Their saved summaries remain valid sources for new stage memories.
        const inheritedThrough = Math.max(chatFloorOffset(chat), chatInheritedThrough(chat));
        if (!inheritedThrough) return records;
        const loadedFloors = new Set(entries.map(entry => entry.floor));
        for (const floor of byFloor.keys()) {
            if (floor < 1 || floor > inheritedThrough || loadedFloors.has(floor)) continue;
            const record = summaryForEntry(store, { floor }, byFloor);
            if (isUsableMemory(record)) records.push(record);
        }
        return records.sort((a, b) => a.floor - b.floor);
    }

    summarySourceIndex(chat) {
        const entries = getSummaryEntries(chat), ids = new Map(), sources = new Map(), floors = new Map();
        const store = this.current(), chatId = store.chatId;
        const records = Object.values(store.summaries);
        // Legacy exports sometimes lost the stable swipe key. Use a positional
        // slot only when the complete stored floor/index range is loaded and a
        // current, body-verified Summary anchors that very slot. A floor alone,
        // a partial chat, or a record without a source fingerprint is not proof.
        for (const entry of entries) {
            for (const id of [entry.messageId, ...(entry.relatedMessageIds ?? []), ...(this.summaryLinks.get(`${chatId}:${entry.messageId}`) ?? [])]) ids.set(id, entry);
            if (entry.sourceMessageKey) sources.set(entry.sourceMessageKey, entry);
            floors.set(entry.floor, entry);
        }
        const completeSlots = entries.length > 0 && records.every(item => !item.floor || floors.has(item.floor)
            && (item.messageIndex == null || item.messageIndex === floors.get(item.floor).messageIndex));
        const sourceFor = (key, item) => {
            const entry = floors.get(item.floor);
            return ids.get(key) ?? ids.get(item.messageId) ?? sources.get(item.sourceMessageKey)
                ?? (summaryMatchesEntry(item, entry) ? entry : null)
                ?? (completeSlots && entry && (item.sourceContentFingerprint || item.sourceFingerprint)
                    && item.messageIndex === entry.messageIndex && summaryMatchesEntry(this.getSummaryForEntry(entry, store), entry) ? entry : null);
        };
        sourceFor.complete = completeSlots;
        return sourceFor;
    }

    // Read-only recovery for old frozen summaries. Leave saved raw text and
    // dependency versions untouched, including a deliberately blank manual time.
    storyTimeForEntry(record, entry, chat, { forDisplay = false } = {}) {
        if (record.storyTime && (!forDisplay || !needsStoryDate(record.storyTime))) return record.storyTime;
        if (record.manualEdited || record.status === 'manual-edited' || !isUsableMemory(record)
            || !entry?.message || !summaryMatchesEntry(record, entry)) return record.storyTime;
        const filter = this.getSummaryFilter() ?? {};
        const user = record.userSourceFingerprint ? summaryUserSource(chat, entry) : null;
        if (user && user.fingerprint !== record.userSourceFingerprint) return record.storyTime || '';
        const key = JSON.stringify([entry.contentFingerprint, entry.fingerprint, user?.fingerprint, filter.summaryFilterMode, filter.summaryFilterTags, record.storyTime]);
        const display = forDisplay ? entry.message.extra?.display_text : undefined;
        const cached = this.recoveredTimes.get(record);
        if (cached?.key === key && (!forDisplay || cached.display === display)) return forDisplay ? cached.visible : cached.time;
        const raw = entry.message.mes;
        const readTime = (text, input) => summaryTurnMetadata(text, extractSummarySource(text, filter).text, input).storyTime;
        const time = readTime(raw, user?.messages.map(m => m.text).join('\n'));
        let visible = withSceneDate(record.storyTime, time) || time;
        // TT can show a formatted copy instead of mes. Keep it out of stored
        // summaries, model input and the timeline used for injection.
        if (needsStoryDate(visible) && typeof display === 'string' && display && display !== raw) {
            visible = withSceneDate(visible, readTime(display, ''));
        }
        this.recoveredTimes.set(record, { key, time, visible, display });
        return forDisplay ? visible : time;
    }

    effectiveStore(chat, entries = getSummaryEntries(chat)) {
        const store = this.current(), byFloor = new Map();
        for (const item of Object.values(store.summaries).filter(isUsableMemory).sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')) || String(a.messageId).localeCompare(String(b.messageId)))) byFloor.set(item.floor, item);
        const byEntryFloor = new Map(entries.map(entry => [entry.floor, entry]));
        for (const item of this.currentSummaries(chat, entries)) {
            const entry = byEntryFloor.get(item.floor);
            // Recover legacy jumps only when the saved summary still matches both sides of this turn.
            let record = item;
            if (!isLongTimeJump(item.transitionEvidence) && entry && summaryMatchesEntry(item, entry) && item.userSourceFingerprint) {
                const userSource = summaryUserSource(chat, entry);
                if (userSource.fingerprint === item.userSourceFingerprint) {
                    const jump = timeJumpEvidence(userSource);
                    if (isLongTimeJump(jump)) record = { ...item, timelineJump: jump };
                }
            }
            const storyTime = this.storyTimeForEntry(item, entry, chat);
            if (storyTime && !record.storyTime) record = { ...record, storyTime };
            byFloor.set(record.floor, record);
        }
        // One Summary per floor is a read-only selection. CP, Long, KEEP and
        // manual state remain usable regardless of historical source flags.
        return { ...store, summaries: Object.fromEntries([...byFloor.values()].map(item => [item.messageId, item])) };
    }

    getSummaryForEntry(entry, store = this.current(), byFloor = null) {
        return summaryForEntry(store, entry, byFloor);
    }

    retireSummaries(entry, record, store = this.current()) {
        for (const [key, old] of this.summaryCandidates(entry, store)) {
            if (key === record.messageId) continue;
            store.tombstones[`Summary:${key}`] = { replacedBy: record.messageId, sourceFloor: entry.floor };
            delete store.summaries[key];
        }
    }

    cleanupSuperseded(chat, { persist = true } = {}) {
        const store = this.current();
        for (const entry of getSummaryEntries(chat)) {
            const direct = store.summaries[entry.messageId];
            const current = isUsableMemory(direct) && summaryMatchesEntry(direct, entry) ? direct
                : Object.values(store.summaries).filter(item => item.floor === entry.floor
                    && isUsableMemory(item) && summaryMatchesEntry(item, entry))
                    .sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')))[0];
            if (current && current.messageId !== entry.messageId) {
                store.summaries[entry.messageId] = { ...structuredClone(current), messageId: entry.messageId,
                    floor: entry.floor, messageIndex: entry.messageIndex, sourceMessageKey: entry.sourceMessageKey };
                delete store.tombstones[`Summary:${entry.messageId}`];
            }
        }
        const sourceFor = this.summarySourceIndex(chat);
        for (const [key, old] of Object.entries(store.summaries)) {
            const entry = sourceFor(key, old), record = entry && store.summaries[entry.messageId];
            if (!entry || key === entry.messageId || !isUsableMemory(record) || !summaryMatchesEntry(record, entry)) continue;
            store.tombstones[`Summary:${key}`] = { replacedBy: record.messageId, sourceFloor: entry.floor };
            delete store.summaries[key];
        }
        if (persist) this.persist('memory replacement');
    }

    // Later summaries and aggregates may have used the changed floor as model
    // background. Retire that suffix rather than guessing which prose mentions it.
    discardTimelineFrom(floor, { notify = true, persist = true, draft } = {}) {
        if (!Number.isSafeInteger(floor) || floor < 0) return false;
        const store = this.current(), deletedAt = new Date().toISOString();
        const retire = (type, id) => { store.tombstones[`${type}:${id}`] = { deletedAt, sourceFloor: floor }; };
        // A generated record may still be in the save journal, invisible to
        // current(). Its server acknowledgement must not resurrect this suffix.
        if (draft?.chatId === store.chatId) {
            for (const [key, row] of Object.entries(draft.summaries)) if (row.floor >= floor) retire('Summary', key);
            for (const row of draft.checkpoints) if (row.endFloor >= floor) retire('Checkpoint', row.id);
            for (const row of draft.longMemories) if (row.endFloor >= floor) retire('Long Memory', row.id);
        }
        for (const [key, item] of Object.entries(store.summaries)) {
            if (item.floor >= floor) { retire('Summary', key); delete store.summaries[key]; }
        }
        for (const [section, type] of [['checkpoints', 'Checkpoint'], ['longMemories', 'Long Memory']]) {
            store[section] = store[section].filter(item => {
                if (item.endFloor < floor) return true;
                retire(type, item.id); return false;
            });
        }
        // KEEP lifecycle and manual state can themselves contain later evidence.
        // Rebuild KEEP from the surviving summaries instead of retaining a future resolution.
        for (const key of Object.keys(store.keepRegistry)) retire('KEEP', key);
        store.keepRegistry = {};
        for (const row of Object.values(store.summaries)) this.registerSummaryKeeps(row);
        for (const key of Object.keys(store.stateOverrides)) retire('stateOverrides', key);
        store.stateOverrides = {};
        delete store.injectionSnapshot;
        this.summaryLinks.clear();
        if (persist) this.persist('timeline changed', { notify });
        return true;
    }

    discardChangedSummary(entry, { previouslyDifferent = false } = {}) {
        if (!entry?.contentFingerprint) return false;
        const store = this.current();
        const rows = Object.entries(store.summaries).filter(([, item]) => item?.floor === entry.floor);
        if (!(previouslyDifferent || rows.some(([, item]) =>
            item.sourceContentFingerprint && item.sourceContentFingerprint !== entry.contentFingerprint))) return false;
        return this.discardTimelineFrom(entry.floor);
    }

    discardDeletedSummary(prior) {
        if (!prior) return false;
        return this.discardTimelineFrom(prior.floor);
    }

    getSummary(messageId) {
        return this.current().summaries[messageId] ?? null;
    }

    addSummary(record, { overwrite = false, background = false, entry = null } = {}) {
        const store = this.current();
        if (store.summaries[record.messageId] && !overwrite) return store.summaries[record.messageId];
        const replacesFrozen = store.summaries[record.messageId]?.frozen !== false && ['frozen', 'manual-edited'].includes(store.summaries[record.messageId]?.status);
        delete store.tombstones[`Summary:${record.messageId}`];
        store.summaries[record.messageId] = structuredClone(record);
        if (entry && isUsableMemory(record)) {
            this.retireSummaries(entry, record, store);
        }
        this.registerSummaryKeeps(store.summaries[record.messageId]);
        this.validateDependencies(store);
        this.persist(replacesFrozen && !background ? 'manual edit' : 'new summary');
        return store.summaries[record.messageId];
    }

    updateSummary(messageId, updates) {
        const record = this.getSummary(messageId);
        if (!record) return null;
        Object.assign(record, structuredClone(updates), { messageId });
        this.registerSummaryKeeps(record);
        this.validateDependencies();
        this.persist('manual edit');
        return record;
    }

    deleteSummary(messageId) {
        const store = this.current();
        if (!store.summaries[messageId]) return false;
        store.tombstones[`Summary:${messageId}`] = { deletedAt: new Date().toISOString(), sourceFloor: store.summaries[messageId].floor };
        delete store.summaries[messageId];
        this.validateDependencies(store);
        this.persist('manual edit');
        return true;
    }

    reparseStructuredSummaries(parser) {
        const store = this.current();
        let updated = 0;
        for (const record of Object.values(store.summaries)) {
            if (!record?.raw || (record.format !== 'structured' && !/^\s*\[SUMMARY\]/im.test(record.raw))) continue;
            const parsed = parser(record.raw);
            if (!parsed || parsed.format !== 'structured') continue;
            Object.assign(record, parsed);
            this.registerSummaryKeeps(record);
            updated++;
        }
        if (updated) this.persist('summary reparse');
        return updated;
    }

    registerSummaryKeeps(record) {
        const store = this.current();
        const existing = new Set(Object.values(store.keepRegistry).map(item => normalizeKeepText(item.text)).filter(Boolean));
        for (const text of extractSummaryKeepEntries(record)) {
            const normalized = normalizeKeepText(text);
            if (!normalized) continue;
            if (existing.has(normalized)) continue;
            const id = nextKeepId(store.keepRegistry, store.tombstones);
            const now = new Date().toISOString();
            store.keepRegistry[id] = normalizedKeepRecord({
                text, sourceFloor: record.floor, sourceId: record.messageId, sourceStoryTime: record.storyTime,
                sourceLocation: record.location, status: 'active', createdAt: now, updatedAt: now,
            }, id, now);
            existing.add(normalized);
        }
    }

    editTrackedState(updates, chat, { persist = true } = {}) {
        const store = this.current();
        const projection = chat ? this.effectiveStore(chat) : store;
        const tracked = projectActiveState(projection);
        const existing = tracked.find(item => updates.id ? item.id === updates.id : stateId(item) === stateId(updates));
        if (updates.id && !existing) throw new Error('该记录已变化，请重新打开后编辑');
        const source = Object.values(projection.summaries).find(item => item.floor === Number(updates.sourceFloor) && summaryIsCurrent(item));
        if (!source) throw new Error('请选择具有已生成摘要的来源楼层');
        const item = { ...existing, ...structuredClone(updates), entity: String(updates.entity ?? existing?.entity ?? '').trim(), key: String(updates.key ?? existing?.key ?? '').trim() };
        if (!item.entity || !item.key || !String(item.value ?? '').trim()) throw new Error('人物身份、事项/技能名称和当前进度/数值不能为空');
        if (!['thread', 'state'].includes(item.kind)) throw new Error('未知状态类型');
        const allowed = item.kind === 'thread' ? [...ACTIVE_THREAD_STATUSES, 'completed', 'failed', 'cancelled'] : ['active', 'expired'];
        if (!allowed.includes(item.status)) throw new Error('未知事项状态');
        const subject = stateId(item);
        if (tracked.some(row => row.id !== existing?.id && stateId(row) === subject)) throw new Error('该人物已有同名事项，请编辑现有记录');
        item.id = existing?.id ?? subject;
        item.sourceFloor = source.floor; item.sourceId = source.messageId; item.sourceFingerprint = source.sourceFingerprint;
        // The selected floor is evidence. Replay the correction after the
        // generated state that was already available when the user saved it.
        const latest = (rows, getFloor) => rows.reduce((floor, row) => Math.max(floor, Number(getFloor(row)) || 0), 0);
        const overrides = Object.values(store.stateOverrides);
        item.appliedFloor = Math.max(source.floor, existing?.sourceFloor ?? 0,
            latest(Object.values(projection.summaries).filter(summaryIsCurrent), row => row.floor),
            latest(projection.checkpoints.filter(isUsableMemory), row => row.endFloor),
            latest(projection.longMemories.filter(isUsableMemory), row => row.endFloor),
            latest(overrides.filter(row => row.id === item.id), row => row.appliedFloor ?? row.sourceFloor));
        item.originSourceId = source.messageId; // Explicit correction re-anchors reviewed evidence.
        item.manual = true; item.evidence = ['character-card', 'world-info'].includes(updates.evidenceOrigin)
            ? `${updates.referenceLabel || (updates.evidenceOrigin === 'world-info' ? '世界书' : '角色卡')}：${updates.evidence}` : '用户手动确认';
        item.sequence = latest(overrides, row => row.sequence) + 1;
        delete item.history;
        delete item.reviewConflicts;
        delete item.reviewOnly;
        delete item.needsReview;
        store.stateOverrides[`${item.id}:${item.sequence}`] = item;
        for (const aggregate of [...store.checkpoints, ...store.longMemories]) {
            if (aggregate.endFloor < source.floor) continue;
            if (aggregate.startFloor <= source.floor || String(aggregate.content).includes(item.entity) && String(aggregate.content).includes(item.key)) {
                aggregate.factCorrection = item.id;
            }
        }
        this.validateDependencies(store);
        if (persist) this.persist('state management');
        return item;
    }

    updateKeep(id, updates, { persist = true } = {}) {
        const store = this.current();
        const key = String(id).toUpperCase();
        const record = store.keepRegistry[key];
        if (!record) return null;
        const allowed = ['text', 'status', 'reason', 'evidence', 'replacedBy', 'resolvedStoryTime'];
        for (const field of allowed) if (Object.hasOwn(updates, field)) record[field] = String(updates[field] ?? '').trim();
        if (!KEEP_STATUSES.has(record.status)) record.status = 'active';
        record.updatedAt = new Date().toISOString();
        if (persist) { delete record.sourceInvalidated; this.persist('manual edit'); }
        return { ...record, id: key };
    }

    applyKeepItems(items, { persist = true } = {}) {
        const store = this.current();
        let changed = 0;
        for (const item of items) {
            const key = String(item.id).toUpperCase();
            const current = store.keepRegistry[key];
            // Automatic lifecycle application cannot resurrect a KEEP changed
            // while the request was in flight; manual status tools are separate.
            if (!current || current.status !== 'active' || !KEEP_STATUSES.has(item.status) || item.status === 'active') continue;
            if (['status', 'reason', 'evidence', 'replacedBy', 'resolvedStoryTime'].some(field => String(current[field] ?? '') !== String(item[field] ?? ''))) {
                Object.assign(current, { status: item.status, reason: item.reason ?? '', evidence: item.evidence ?? '', replacedBy: item.replacedBy ?? '',
                    resolvedStoryTime: item.resolvedStoryTime ?? '', updatedAt: item.updatedAt ?? new Date().toISOString() });
                changed++;
            }
        }
        if (changed && persist) this.persist('keep lifecycle');
        return changed;
    }

    setKeepStatus(ids, status, details = {}) {
        if (!KEEP_STATUSES.has(status)) throw new Error('未知 KEEP 状态');
        const store = this.current();
        let changed = 0;
        for (const id of ids) {
            const record = store.keepRegistry[String(id).toUpperCase()];
            if (!record) continue;
            Object.assign(record, {
                status,
                reason: status === 'active' ? '' : String(details.reason ?? record.reason ?? ''),
                evidence: status === 'active' ? '' : String(details.evidence ?? record.evidence ?? ''),
                replacedBy: status === 'active' ? '' : String(details.replacedBy ?? record.replacedBy ?? ''),
                resolvedStoryTime: status === 'active' ? '' : String(details.resolvedStoryTime ?? record.resolvedStoryTime ?? ''),
                updatedAt: new Date().toISOString(),
            });
            changed++;
        }
        if (changed) this.persist('manual edit');
        return changed;
    }

    organizeKeepRegistry() {
        const store = this.current();
        const groups = new Map();
        let normalized = 0;
        let duplicates = 0;
        for (const [id, record] of Object.entries(store.keepRegistry)) {
            const text = normalizeKeepText(record.text);
            if (text !== record.text) { record.text = text; normalized++; }
            if (!text) {
                record.status = 'invalid';
                record.reason = '本地整理：空白 KEEP';
                record.updatedAt = new Date().toISOString();
                duplicates++;
                continue;
            }
            const group = groups.get(text) ?? [];
            group.push(id);
            groups.set(text, group);
        }
        const priority = { active: 0, resolved: 1, superseded: 2, invalid: 3 };
        for (const ids of groups.values()) {
            if (ids.length < 2) continue;
            ids.sort((left, right) => (priority[store.keepRegistry[left].status] ?? 9) - (priority[store.keepRegistry[right].status] ?? 9)
                || (Number(left.match(/\d+/)?.[0]) || 0) - (Number(right.match(/\d+/)?.[0]) || 0));
            const first = ids[0];
            for (const id of ids.slice(1)) {
                const record = store.keepRegistry[id];
                if (record.status === 'invalid' && record.replacedBy === first) continue;
                record.status = 'invalid';
                record.reason = `本地整理：与 ${first} 完全重复`;
                record.evidence = '';
                record.replacedBy = first;
                record.updatedAt = new Date().toISOString();
                duplicates++;
            }
        }
        if (normalized || duplicates) this.persist('manual edit');
        return { normalized, duplicates, total: Object.keys(store.keepRegistry).length };
    }

    addCheckpoint(record, { overwrite = false } = {}) {
        return this.addAggregate('checkpoints', 'Checkpoint', record, overwrite);
    }

    addLongMemory(record, { overwrite = false } = {}) {
        return this.addAggregate('longMemories', 'Long Memory', record, overwrite);
    }

    addAggregate(section, type, record, overwrite) {
        const store = this.current();
        const sameRange = item => item.startFloor === record.startFloor && item.endFloor === record.endFloor;
        if (store[section].some(item => item.id === record.id && !sameRange(item))) throw new Error('记忆 ID 对应不同范围，已停止替换');
        const old = store[section].filter(sameRange), existing = old.find(isUsableMemory) ?? old[0];
        if (existing && !overwrite) return existing;
        if (existing && isUsableMemory(existing) && !isUsableMemory(record)) return existing;
        for (const item of old) if (item.id !== record.id) {
            store.tombstones[`${type}:${item.id}`] = { replacedBy: record.id };
            for (const target of [...store.checkpoints, ...store.longMemories]) {
                if (!target.checkpointIds && Object.hasOwn(target.checkpointVersions ?? {}, item.id)) target.checkpointIds = Object.keys(target.checkpointVersions);
                if (target.checkpointIds) target.checkpointIds = [...new Set(target.checkpointIds.map(id => id === item.id ? record.id : id))];
                if (target.previousCheckpointId === item.id) target.previousCheckpointId = record.id;
                if (Object.hasOwn(target.checkpointVersions ?? {}, item.id)) {
                    target.checkpointVersions[record.id] ??= target.checkpointVersions[item.id]; delete target.checkpointVersions[item.id];
                }
            }
        }
        store[section] = store[section].filter(item => !sameRange(item));
        store[section].push(structuredClone(record));
        store[section].sort((a, b) => a.startFloor - b.startFloor);
        delete store.tombstones[`${type}:${record.id}`];
        this.validateDependencies(store);
        this.persist(isUsableMemory(record) ? (isUsableMemory(existing) ? 'manual edit' : section === 'checkpoints' ? 'new checkpoint' : 'new long memory') : 'aggregate failed');
        return store[section].find(item => item.id === record.id);
    }

    updateFact(id, text) {
        const store = this.current();
        const key = String(id ?? '');
        const value = String(text ?? '').trim();
        if (!key || !value) return null;
        const fact = projectLongFacts(store).facts.find(item => item.id === key);
        const memory = fact && store.longMemories.find(item => item.id === fact.sourceId);
        const update = memory?.factUpdates?.findLast(item => item.id === key && item.action !== 'retire');
        if (!update) return null;
        const previousText = String(update.text ?? '');
        update.text = value;
        if (previousText && String(memory.content ?? '').includes(previousText)) {
            memory.content = memory.content.replace(previousText, () => value);
        }
        Object.assign(memory, { manualEdited: true, frozen: true, status: 'manual-edited', editedAt: new Date().toISOString() });
        this.persist('manual edit');
        return { ...update };
    }

    updateAggregate(type, id, updates) {
        const store = this.current();
        const list = type === 'long' ? store.longMemories : store.checkpoints;
        const item = list.find(entry => entry.id === id);
        if (!item) return null;
        const previousContent = item.content;
        const previousUpdates = item.factUpdates ?? [];
        Object.assign(item, structuredClone(updates), { id });
        if (updates.content !== undefined) { delete item.factCorrection; delete item.invalidSourceIds; delete item.invalidSourceVersions; }
        if (item.memoryKind === 'facts' && Object.hasOwn(updates, 'content') && item.content !== previousContent) {
            const evidence = Object.values(store.summaries).filter(summary => summary.floor >= item.startFloor && summary.floor <= item.endFloor)
                .map(summary => summaryText(summary, { includeTransitionEvidence: true }));
            const sections = { add: 'LONG_MEMORY', replace: 'UPDATED_FACTS', retire: 'RETIRED_FACTS' };
            const structured = /^\s*\[LONG_MEMORY\]\s*$/im.test(previousContent ?? '') && /^\s*\[LONG_MEMORY\]\s*$/im.test(item.content);
            const unchanged = update => {
                if (!structured) return false;
                const before = readSection(previousContent, sections[update.action]), after = readSection(item.content, sections[update.action]);
                if (before === after) return true;
                const contains = text => text.split('\n').some(line => {
                    const value = line.replace(/^\s*[-*]\s*/, '').trim();
                    if (update.action === 'add') return value === update.text;
                    const [id, fact, quote] = value.split('|').map(part => part.trim());
                    return id === update.previousId && fact === (update.text ?? update.reason) && quote === update.evidence;
                });
                return contains(before) && contains(after);
            };
            const parsed = parseFactUpdates(item.content, projectLongFacts(store, item.startFloor - 1), evidence);
            // Editing narrative must not discard separate tracked states, or revalidate
            // untouched historical sections against summaries that may no longer be loaded.
            item.factUpdates = [
                ...parsed.filter(update => !unchanged(update)).map(update => previousUpdates.find(previous => !previous.stateId
                    && previous.action === update.action && previous.text === update.text && previous.previousId === update.previousId) ?? update),
                ...previousUpdates.filter(update => !update.stateId && unchanged(update)),
                ...previousUpdates.filter(update => update.stateId),
            ];
        }
        this.validateDependencies(store);
        this.persist('manual edit');
        return item;
    }

    deleteAggregate(type, id) {
        const store = this.current();
        const key = type === 'long' ? 'longMemories' : 'checkpoints';
        const next = store[key].filter(item => item.id !== id);
        if (next.length === store[key].length) return false;
        store.tombstones[`${type === 'long' ? 'Long Memory' : 'Checkpoint'}:${id}`] = { deletedAt: new Date().toISOString() };
        store[key] = next;
        this.validateDependencies(store);
        this.persist('manual edit');
        return true;
    }

    clearCurrentChat(chat) {
        const chatId = this.getChatId();
        const previous = this.current();
        const cleared = createEmptyStore(chatId);
        cleared.summaryMode = previous.summaryMode;
        cleared.autoSummarizeOpening = previous.autoSummarizeOpening !== false;
        cleared.tombstones = { ...previous.tombstones };
        for (const [type, ids] of [['Summary', Object.keys(previous.summaries)], ['Checkpoint', previous.checkpoints.map(item => item.id)], ['Long Memory', previous.longMemories.map(item => item.id)], ['KEEP', Object.keys(previous.keepRegistry)], ['stateOverrides', Object.keys(previous.stateOverrides)]]) {
            for (const id of ids) cleared.tombstones[`${type}:${id}`] = { deletedAt: new Date().toISOString() };
        }
        this.aggregateBatches.delete(String(chatId ?? ''));
        resetBranchNumbering(chat);
        this.getMetadata().cache_memory = cleared;
        this.saveMetadata(cleared, 'current chat cleared');
        this.onChange(cleared, 'current chat cleared');
        return cleared;
    }

    replace(imported, reason = 'memory import') {
        const normalized = normalizeStore(structuredClone(imported), this.getChatId());
        this.getMetadata().cache_memory = normalized;
        this.validateDependencies(normalized);
        this.persist(reason);
        return normalized;
    }

    merge(imported) {
        const current = this.current();
        const result = mergeMemoryStores(current, imported, current.chatId);
        this.getMetadata().cache_memory = result.merged;
        if (result.added.total || result.conflicts.length) this.persist('manual edit');
        return result;
    }
}

export const summaryIsCurrent = item => item && !isRejectedSummary(item) && item.frozen !== false && item.status !== 'failed';
const summaryFields = item => [item?.sourceFingerprint, item?.raw, item?.event, item?.state, item?.open, item?.stateChanges, item?.keep];
export const summaryVersion = item => `s2:${fnv1a(JSON.stringify(stableClone([...summaryFields(item), item?.floor, item?.title, item?.characters, item?.storyTime, item?.location,
    ...(item && Object.hasOwn(item, 'userSourceFingerprint') ? [item.userSourceFingerprint] : []),
    ...(item?.transitionEvidence ? [item.transitionEvidence] : [])])))}`;
export const summaryVersionMatches = (item, version) => summaryVersion(item) === version || (!String(version).startsWith('s2:') && fnv1a(JSON.stringify(summaryFields(item))) === version);
export const aggregateVersion = item => item ? fnv1a(JSON.stringify(stableClone([item.id, item.startFloor, item.endFloor, item.content, item.factUpdates, item.continuityState,
    ...(item.openingContentFingerprint ? [item.openingContentFingerprint] : []),
    ...(item.stateChanges?.length ? [item.stateChanges] : [])]))) : '';
export function memoryHealth(item) {
    if (!item) return { code: 'missing', label: '尚未生成 / 记录不存在' };
    if (item.status === 'failed') return { code: 'failed', label: `生成失败：${item.error || '未提供错误'}` };
    if (isRejectedSummary(item)) return { code: 'invalid-response', label: '拒答或检索失败 · 待重生成' };
    if (item.startFloor !== undefined && !hasAggregateContent(item)) return { code: 'missing', label: '内容为空，待生成' };
    if (item.startFloor === undefined && !['raw', 'event', 'state', 'open', 'keep', 'quote'].some(key => String(item[key] ?? '').trim())) return { code: 'empty', label: '摘要内容为空，原记录保留' };
    return { code: 'valid', label: item.status === 'manual-edited' ? '已冻结 · 人工编辑' : '已冻结' };
}

const VOLATILE_RECORD_FIELDS = new Set(['createdAt', 'updatedAt', 'editedAt', 'staleAt', 'orphanedAt', 'sourceValidity', 'sourceVersions', 'checkpointVersions', 'trackedStateVersion']);

function stableClone(value, { omitVolatile = false } = {}) {
    if (Array.isArray(value)) return value.map(item => stableClone(item, { omitVolatile }));
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.keys(value).filter(key => !omitVolatile || !VOLATILE_RECORD_FIELDS.has(key)).sort()
        .map(key => [key, stableClone(value[key], { omitVolatile })]));
}

export function memoryContentDigest(value) {
    const store = value && typeof value === 'object' ? value : {};
    // Keep the digest byte-for-byte compatible with stores created before the
    // opening-summary preference existed. The default is enabled, so only the
    // opt-out needs to affect content identity.
    const serialized = JSON.stringify(stableClone({
        summaryMode: store.summaryMode === 'advanced' ? 'advanced' : 'normal',
        ...(store.autoSummarizeOpening === false ? { autoSummarizeOpening: false } : {}),
        summaries: store.summaries ?? {},
        checkpoints: [...(store.checkpoints ?? [])].sort((a, b) => String(a.id).localeCompare(String(b.id))),
        longMemories: [...(store.longMemories ?? [])].sort((a, b) => String(a.id).localeCompare(String(b.id))),
        keepRegistry: store.keepRegistry ?? {},
        stateOverrides: store.stateOverrides ?? {},
        tombstones: store.tombstones ?? {},
        injectionSnapshot: store.injectionSnapshot ?? null,
    }));
    return `${serialized.length}:${fnv1a(serialized)}`;
}

function sameRecord(left, right) {
    return JSON.stringify(stableClone(left, { omitVolatile: true })) === JSON.stringify(stableClone(right, { omitVolatile: true }));
}

export function mergeMemoryStores(currentValue, importedValue, chatId = '') {
    const current = normalizeStore(structuredClone(currentValue), chatId);
    const imported = normalizeStore(structuredClone(importedValue), chatId);
    const merged = structuredClone(current);
    merged.tombstones = { ...imported.tombstones, ...current.tombstones };
    let conflicts = [];
    const added = { summaries: 0, checkpoints: 0, longMemories: 0, keeps: 0, stateOverrides: 0, total: 0 };

    const summaryIds = new Map(Object.entries(merged.summaries).map(([key, item]) => [String(item?.messageId || key), key]));
    for (const [sourceKey, item] of Object.entries(imported.summaries)) {
        const id = String(item?.messageId || sourceKey);
        const existingKey = summaryIds.get(id);
        if (!existingKey) {
            merged.summaries[id] = structuredClone({ ...item, messageId: id });
            summaryIds.set(id, id);
            added.summaries++;
        } else if (!sameRecord(merged.summaries[existingKey], item)) {
            conflicts.push({ type: 'Summary', id, current: structuredClone(merged.summaries[existingKey]), incoming: structuredClone(item) });
        }
    }

    const mergeList = (key, label, counter) => {
        const byId = new Map(merged[key].map(item => [String(item.id), item]));
        for (const item of imported[key]) {
            const id = String(item?.id ?? '');
            if (!id) continue;
            const existing = byId.get(id);
            if (!existing) {
                const copy = structuredClone(item);
                merged[key].push(copy);
                byId.set(id, copy);
                added[counter]++;
            } else if (!sameRecord(existing, item)) conflicts.push({ type: label, id, current: structuredClone(existing), incoming: structuredClone(item) });
        }
    };
    mergeList('checkpoints', 'Checkpoint', 'checkpoints');
    mergeList('longMemories', 'Long Memory', 'longMemories');
    merged.checkpoints.sort((a, b) => (a.startFloor ?? 0) - (b.startFloor ?? 0));
    merged.longMemories.sort((a, b) => (a.startFloor ?? 0) - (b.startFloor ?? 0));

    for (const [sourceId, item] of Object.entries(imported.keepRegistry)) {
        const id = String(sourceId).toUpperCase();
        const existing = merged.keepRegistry[id];
        if (!existing) {
            merged.keepRegistry[id] = structuredClone(item);
            added.keeps++;
        } else if (!sameRecord(existing, item)) conflicts.push({ type: 'KEEP', id, current: structuredClone(existing), incoming: structuredClone(item) });
    }
    for (const section of ['stateOverrides']) {
        for (const [id, item] of Object.entries(imported[section])) {
            if (!merged[section][id]) { merged[section][id] = structuredClone(item); added[section]++; }
            else if (!sameRecord(merged[section][id], item)) conflicts.push({ type: section, id, current: structuredClone(merged[section][id]), incoming: structuredClone(item) });
        }
    }
    applyMemoryTombstones(merged);
    conflicts = conflicts.filter(row => !merged.tombstones[`${row.type}:${row.id}`]);
    added.total = added.summaries + added.checkpoints + added.longMemories + added.keeps + added.stateOverrides;
    merged.updatedAt = new Date().toISOString();
    return { merged, conflicts, added };
}

export function applyMemoryTombstones(store) {
    for (const key of Object.keys(store.tombstones ?? {})) {
        const colon = key.indexOf(':'), type = key.slice(0, colon), id = key.slice(colon + 1);
        const section = { Summary: 'summaries', Checkpoint: 'checkpoints', 'Long Memory': 'longMemories', KEEP: 'keepRegistry', stateOverrides: 'stateOverrides' }[type];
        if (!section) continue;
        const list = Array.isArray(store[section]);
        if (list) store[section] = store[section].filter(item => item.id !== id); else delete store[section][id];
    }
    return store;
}

// Compare records against a shared baseline. Wall-clock timestamps, focus and
// writer identity never decide which facts win.
export function mergeMemoryStoresThreeWay(baseValue, localValue, remoteValue, chatId = '') {
    const base = normalizeStore(structuredClone(baseValue), chatId);
    const local = normalizeStore(structuredClone(localValue), chatId);
    const remote = normalizeStore(structuredClone(remoteValue), chatId);
    const merged = structuredClone(remote), conflicts = [];
    merged.summaryMode = local.summaryMode !== base.summaryMode ? local.summaryMode : remote.summaryMode;
    if (local.autoSummarizeOpening === base.autoSummarizeOpening) merged.autoSummarizeOpening = remote.autoSummarizeOpening;
    else if (remote.autoSummarizeOpening === base.autoSummarizeOpening || local.autoSummarizeOpening === remote.autoSummarizeOpening)
        merged.autoSummarizeOpening = local.autoSummarizeOpening;
    else conflicts.push({ type: '设置', id: 'autoSummarizeOpening', current: local.autoSummarizeOpening, incoming: remote.autoSummarizeOpening });
    for (const [section, type] of [['summaries', 'Summary'], ['checkpoints', 'Checkpoint'], ['longMemories', 'Long Memory'],
        ['keepRegistry', 'KEEP'], ['stateOverrides', 'stateOverrides'], ['tombstones', 'tombstones']]) {
        const list = ['checkpoints', 'longMemories'].includes(section);
        const map = store => list ? Object.fromEntries(store[section].map(row => [row.id, row])) : store[section];
        const b = map(base), l = map(local), r = map(remote), output = {};
        for (const id of new Set([...Object.keys(b), ...Object.keys(l), ...Object.keys(r)])) {
            let value;
            const recordSection = ['summaries', 'checkpoints', 'longMemories', 'keepRegistry', 'stateOverrides'].includes(section);
            if (recordSection && l[id] === undefined && r[id] !== undefined && !local.tombstones[`${type}:${id}`]) value = r[id];
            else if (recordSection && r[id] === undefined && l[id] !== undefined && !remote.tombstones[`${type}:${id}`]) value = l[id];
            else if (sameRecord(l[id], b[id])) value = r[id];
            else if (sameRecord(r[id], b[id]) || sameRecord(l[id], r[id])) value = l[id];
            else { conflicts.push({ type, id, current: l[id], incoming: r[id] }); value = r[id]; }
            if (value !== undefined) output[id] = structuredClone(value);
        }
        merged[section] = list ? Object.values(output).sort((a, b) => a.startFloor - b.startFloor) : output;
    }
    // A delete concurrent with a real edit is ambiguous too; never silently
    // delete that edit just because a tombstone exists on the other device.
    for (const [section, type] of [['summaries', 'Summary'], ['checkpoints', 'Checkpoint'], ['longMemories', 'Long Memory'], ['keepRegistry', 'KEEP'], ['stateOverrides', 'stateOverrides']]) {
        const map = store => Array.isArray(store[section]) ? Object.fromEntries(store[section].map(row => [row.id, row])) : store[section];
        const b = map(base), l = map(local), r = map(remote);
        for (const id of new Set([...Object.keys(l), ...Object.keys(r)])) {
            const key = `${type}:${id}`;
            if (local.tombstones[key] && !base.tombstones[key] && r[id] && !sameRecord(r[id], b[id])
                || remote.tombstones[key] && !base.tombstones[key] && l[id] && !sameRecord(l[id], b[id])) {
                if (!conflicts.some(row => row.type === type && row.id === id)) conflicts.push({ type, id, current: l[id], incoming: r[id] });
            }
        }
    }
    if (conflicts.length) return { merged, conflicts };
    if (sameRecord(local.injectionSnapshot, base.injectionSnapshot)) merged.injectionSnapshot = structuredClone(remote.injectionSnapshot);
    else if (sameRecord(remote.injectionSnapshot, base.injectionSnapshot) || sameRecord(local.injectionSnapshot, remote.injectionSnapshot)) merged.injectionSnapshot = structuredClone(local.injectionSnapshot);
    else {
        // Snapshots are derived projections; do not make a
        // projection difference a conflict between otherwise disjoint facts.
        merged.injectionSnapshot = { ...structuredClone(local.injectionSnapshot), needsRebuild: true };
    }
    // A projection prepared with a local edit is still current if the server has not changed.
    if (merged.injectionSnapshot && !sameRecord(local.injectionSnapshot, remote.injectionSnapshot)
        && !sameRecord(remote, base)) merged.injectionSnapshot.needsRebuild = true;
    applyMemoryTombstones(merged);
    return { merged, conflicts };
}

// Automatic synchronization only accepts changes that a shared baseline can
// explain. Use the explicit selection policy below only for deliberate user choices.
export function mergeMemoryStoresSafely(base, localValue, remoteValue, chatId = '') {
    const local = normalizeStore(structuredClone(localValue), chatId);
    const remote = normalizeStore(structuredClone(remoteValue), chatId);
    for (const section of ['summaries', 'checkpoints', 'longMemories']) {
        const list = Array.isArray(local[section]);
        for (const item of list ? [...local[section]] : Object.values(local[section])) {
            const id = list ? item.id : item.messageId;
            const complete = list ? remote[section].find(row => row.id === id) : remote[section][id];
            if (!(item.status === 'failed' || item.frozen === false || item.startFloor !== undefined && !hasAggregateContent(item)) || !isUsableMemory(complete)) continue;
            if (list) local[section] = local[section].map(row => row.id === id ? structuredClone(complete) : row);
            else local[section][id] = structuredClone(complete);
        }
    }
    return mergeMemoryStoresThreeWay(base ?? createEmptyStore(chatId), local, remote, chatId);
}

// Explicit conflict selection only: the selected branch wins concurrent changes.
// Automatic synchronization uses mergeMemoryStoresSafely instead.
export function mergeForCurrentChat(base, localValue, remoteValue, chatId = '') {
    const local = normalizeStore(structuredClone(localValue), chatId);
    const remote = normalizeStore(structuredClone(remoteValue), chatId);
    const result = mergeMemoryStoresThreeWay(base ?? createEmptyStore(chatId), local, remote, chatId);
    const incomplete = item => item && (item.status === 'failed' || item.frozen === false
        || item.startFloor !== undefined && !hasAggregateContent(item));
    for (const section of ['summaries', 'checkpoints', 'longMemories']) {
        const list = Array.isArray(local[section]);
        const records = list ? local[section] : Object.values(local[section]);
        for (const item of records) {
            const id = list ? item.id : item.messageId;
            const valid = list ? remote[section].find(row => row.id === id) : remote[section][id];
            if (!incomplete(item) || !isUsableMemory(valid)) continue;
            if (list) { result.merged[section] = result.merged[section].filter(row => row.id !== id); result.merged[section].push(structuredClone(valid)); }
            else result.merged[section][id] = structuredClone(valid);
        }
    }
    if (!result.conflicts.length) return result;
    const merged = result.merged;
    for (const row of result.conflicts) {
        const section = { Summary: 'summaries', Checkpoint: 'checkpoints', 'Long Memory': 'longMemories', KEEP: 'keepRegistry',
            stateOverrides: 'stateOverrides', tombstones: 'tombstones' }[row.type];
        if (!section) continue;
        // An empty/failed local generation must not replace complete memory.
        const value = ['Summary', 'Checkpoint', 'Long Memory'].includes(row.type) && row.current
            && incomplete(row.current) && isUsableMemory(row.incoming) ? row.incoming : row.current;
        if (Array.isArray(merged[section])) {
            merged[section] = merged[section].filter(item => item.id !== row.id);
            if (value !== undefined) merged[section].push(structuredClone(value));
        } else if (value === undefined) delete merged[section][row.id];
        else merged[section][row.id] = structuredClone(value);
        const key = `${row.type}:${row.id}`;
        if (local.tombstones[key]) merged.tombstones[key] = structuredClone(local.tombstones[key]);
        else if (value !== undefined) delete merged.tombstones[key];
    }
    if (local.injectionSnapshot) merged.injectionSnapshot = { ...structuredClone(local.injectionSnapshot), needsRebuild: true };
    applyMemoryTombstones(merged);
    return { merged, conflicts: [], resolvedConflicts: result.conflicts };
}
