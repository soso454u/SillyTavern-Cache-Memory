import { getSummaryEntries, getSummaryEntryAt, displayFloor } from './src/opening-source.js?v=1.27.81';
import {
    chat,
    chat_metadata,
    eventSource,
    event_types,
    extension_prompt_roles,
    extension_prompt_types,
    getCurrentChatId,
    isGenerating,
    saveSettingsDebounced,
    setExtensionPrompt,
} from '../../../../script.js';
import { extension_settings, getContext } from '../../../extensions.js';
import { promptManager } from '../../../openai.js';
import { SummaryApiClient } from './src/api-client.js?v=1.27.82';
import { ApiCacheAdapterBridge, describeApiConnection } from './src/api-cache-adapter.js?v=1.27.81';
import { API_KEY_STORAGE_KEY, INJECTION_KEY, INJECTION_MODES, MODULE_ID, normalizeLoadedSettings, normalizeSettings } from './src/defaults.js?v=1.27.82';
import { CacheDiagnostics, refreshSnapshot, shouldRefreshInjection } from './src/cache-control.js?v=1.27.81';
import { CacheMemoryInjectionPublisher } from './src/injection-target.js?v=1.27.81';
import { chatFloorOffset, chatInheritedThrough, getAssistantMessages, trimBranchTimeline, resetBranchNumbering } from './src/utils.js?v=1.27.81';
import { MemoryStore } from './src/memory-store.js?v=1.27.82';
import { MemorySummarizer } from './src/summarizer.js?v=1.27.82';
import { CacheMemoryUI } from './src/ui.js?v=1.27.82';
import { createMemoryVerificationScheduler, MemoryPersistenceCoordinator, readSillyTavernRemoteStore } from './src/persistence.js?v=1.27.82';
import { MemoryServerClient } from './src/memory-server.js?v=1.27.81';
import { filterCoveredHistory, promptHistoryFloor } from './src/history-handoff.js?v=1.27.82';
import { chatFileIdentity } from './src/chat-file.js?v=1.27.81';
import { captureChatFile, chatFileDownload, prepareChatBranch, saveChatBranch } from './src/chat-branch.js?v=1.27.81';
import { memoryContentDigest } from './src/memory-store.js?v=1.27.82';
import { BackgroundMemoryTasks } from './src/background-memory.js?v=1.27.82';
import { hydrateHostChat, saveHostMetadata, hostMessageIndex } from './src/host-chat.js?v=1.27.81';
import { characterCardSources, normalizeCharacterTables, characterTablesEnabled } from './src/character-tables.js?v=1.27.81';
import { CharacterReferenceTracker, cardReferences, structuredReferenceRows } from './src/character-sources.js?v=1.27.81';
import { referenceSafeSnapshot } from './src/injection.js?v=1.27.81';

const LOG_PREFIX = '[Cache Memory]';
let settings;
let initialized = false;
let ui;
let replyCheckTimer = null;
let observedAssistantEntries = new Map();
const pendingMessageChanges = new Set();
const pendingMessageEdits = new Map();
const MESSAGE_EDIT_SETTLE_MS = 32;
let mountObserver = null;
let runtimeController = new AbortController();
const eventBindings = [];
const timers = new Set();
const frames = new Set();
const diagnostics = new CacheDiagnostics();
const MAIN_GENERATION_TYPES = new Set([undefined, 'normal', 'swipe', 'regenerate', 'continue']);
const REQUEST_CONFLICTS = new Set(['prefix-changed', 'memory-text-changed', 'memory-message-suffix-changed',
    'memory-no-longer-found', 'cache-parameters-changed']);
const HISTORY_RETENTION_LABELS = {
    'summary-missing': '缺少摘要',
    'summary-source-unverified': '摘要来源不符或不可用',
    'source-identity-unverified': '消息身份无法核实',
    'user-source-changed': '对应 user 输入已变化',
    'protected-message': '含受保护内容',
    'no-verified-story-coverage': '已注入记忆未确认覆盖',
};
let cacheDebugState = {};
let activeChatId = null;
let reconcileMemoryVerification;
let refreshingChat = false;
let memoryProbe = null;
let memoryProbeAttempted = false;
let refreshRevision = 0;
let publishedMemoryValue = null;
let promptPinned = false;
const rollingProjections = new WeakMap();
let backgroundTasks = null;
const characterReferences = new CharacterReferenceTracker();
const activeCharacterReferences = () => [...cardReferences(getContext()), ...characterReferences.get(memoryChatId())];

function getBackgroundTasks() {
    return backgroundTasks ??= new BackgroundMemoryTasks({
        getContext, getSettings: () => settings, memoryServer,
        canStartRequest: () => !isGenerating() && !promptPinned,
        fetchImpl: (...args) => window.fetch(...args),
        createApiClient: getSettings => {
            // Keep the startup endpoint paired with its own credentials even
            // if the foreground switches or deletes an API profile mid-job.
            const profileId = apiClient.profileIndex()?.activeId;
            const saved = new Map();
            for (let index = 0; index < window.localStorage.length; index++) {
                const key = window.localStorage.key(index);
                if (key?.startsWith(API_KEY_STORAGE_KEY)) saved.set(key, window.localStorage.getItem(key));
            }
            const storage = { getItem: key => saved.get(key) ?? null, setItem: (key, value) => saved.set(key, String(value)),
                removeItem: key => saved.delete(key), key: index => [...saved.keys()][index], get length() { return saved.size; } };
            const client = new SummaryApiClient({ getSettings, storage, storageKey: API_KEY_STORAGE_KEY,
                observeInternalRequest: (signal, payload) => apiCacheAdapter.trackInternal(signal, payload) });
            client.activeProfileId = profileId;
            return client;
        },
        onChange: state => ui?.renderBackgroundState(state),
    });
}

// ST chat filenames are only unique inside a character/group, not globally.
function memoryChatId() {
    return chatFileIdentity(getContext(), getCurrentChatId());
}

const apiCacheAdapter = new ApiCacheAdapterBridge({
    getSettings: () => settings,
    updateSettings,
    fetchImpl: (...args) => window.fetch(...args),
    observeMain: observeMainRequest,
    onInternal: report => reportCacheDebug('internal', report, report.changes?.some(change => change.kind !== 'comparison-unavailable')),
});

const memoryServer = new MemoryServerClient({
    fetchImpl: (...args) => window.fetch(...args),
    getHeaders: () => getContext()?.getRequestHeaders?.(),
    storage: window.localStorage,
    onStatus: (state, detail) => console.info(LOG_PREFIX, `authoritative memory ${state}: ${detail}`),
});

const injectionPublisher = new CacheMemoryInjectionPublisher({
    getPromptManager: () => promptManager,
    publishFallback: value => setExtensionPrompt(
        INJECTION_KEY,
        value,
        extension_prompt_types.IN_PROMPT,
        0,
        false,
        extension_prompt_roles.SYSTEM,
    ),
});

function schedule(callback, delay = 0) {
    const id = window.setTimeout(async () => {
        timers.delete(id);
        if (runtimeController.signal.aborted) return;
        try { await callback(); }
        catch (error) { console.warn(LOG_PREFIX, error); }
    }, delay);
    timers.add(id);
    return id;
}

function cancelScheduled(id) {
    window.clearTimeout(id);
    timers.delete(id);
}

function nextFrame(callback) {
    const id = requestAnimationFrame(() => {
        frames.delete(id);
        if (!runtimeController.signal.aborted) callback();
    });
    frames.add(id);
    return id;
}

function bindEvent(name, handler) {
    if (!name) return;
    eventSource.on(name, handler);
    eventBindings.push([name, handler]);
}

function loadSettings() {
    const saved = extension_settings[MODULE_ID];
    settings = normalizeLoadedSettings(saved);
    extension_settings[MODULE_ID] = settings;
    if (JSON.stringify(saved) !== JSON.stringify(settings)) saveSettingsDebounced();
}

function updateSettings(patch) {
    const previous = settings;
    const next = normalizeSettings({ ...settings, ...patch });
    if (Object.keys(patch).every(key => JSON.stringify(previous[key]) === JSON.stringify(next[key]))) return previous;
    settings = next;
    if (Object.hasOwn(patch, 'cacheDebug')) {
        diagnostics.reset();
        cacheDebugState = {};
        ui?.setCacheDebug(cacheDebugState);
    }
    extension_settings[MODULE_ID] = settings;
    saveSettingsDebounced();
    if (Object.hasOwn(patch, 'memoryConflictPolicy')) {
        void persistence.flush().catch(error => console.warn(LOG_PREFIX, error));
        reconcileMemoryVerification?.({ immediate: true, force: true });
    }
    if (['enabled', 'autoSummarize', 'independentApi', 'apiBaseUrl', 'model'].some(key => previous?.[key] !== settings[key])) {
        summarizer.resetRecovery?.();
        if (!settings.enabled || !settings.independentApi) backgroundTasks?.cancel();
        ui?.queueManagerRender();
    }
    if (previous.injectionMode !== settings.injectionMode && settings.injectionMode === INJECTION_MODES.NONE && !settings.autoSummarize)
        summarizer.resetRecovery?.();
    if (previous.enabled !== settings.enabled
        || settings.enabled && settings.autoSummarize && !previous.autoSummarize) {
        if (!settings.enabled && !persistence.needsVerification(activeChatId)) persistence.cancelBackgroundRead();
        reconcileMemoryVerification?.({ immediate: settings.enabled, force: true });
    }
    return settings;
}

const persistence = new MemoryPersistenceCoordinator({
    getChatId: memoryChatId,
    getMetadata: () => chat_metadata,
    getConflictPolicy: () => settings.memoryConflictPolicy,
    storage: window.localStorage,
    sessionStorage: window.sessionStorage,
    locks: window.navigator.locks,
    createJournalChannel: window.BroadcastChannel ? name => new window.BroadcastChannel(name) : null,
    readRemoteStore: (chatId, options) => {
        if (memoryChatId() !== chatId) throw new Error('聊天身份已变化');
        return readSillyTavernRemoteStore(getContext, getCurrentChatId(), window.fetch.bind(window), options);
    },
    saveMetadata: async chatId => {
        const context = getContext();
        if (memoryChatId() !== chatId) throw new Error('聊天已切换，取消旧聊天保存');
        await saveHostMetadata(context);
    },
    readAuthoritativeStore: async (chatId, options) => memoryServer.read(chatId, options),
    readAuthoritativeHistory: async chatId => memoryServer.history(chatId),
    commitAuthoritative: async (chatId, payload) => memoryServer.commit(chatId, payload),
    authoritativeAvailable: () => memoryServer.available,
    onStatus: (chatId, status) => {
        if (memoryChatId() !== chatId) return;
        queueMicrotask(() => {
            if (runtimeController.signal.aborted || memoryChatId() !== chatId) return;
            reconcileMemoryVerification?.({ checkAt: status.state === 'failed' ? Date.now() + 60000 : undefined });
            ui?.renderMemorySaveState();
            ui?.notifySaveState?.(chatId, status);
            // A verified replacement has its own change notification once the draft is released.
            if (status.state === 'confirmed' && store.replacementView) return;
            if (status.state === 'confirmed' || status.state === 'conflict') {
                if (!promptPinned && status.state === 'confirmed' && store.current().injectionSnapshot?.value !== publishedMemoryValue) updateInjection('chat changed');
                ui?.refreshSummaryMode();
                ui?.queueManagerRender();
                ui?.queueMessageRender();
            }
        });
    },
});

const store = new MemoryStore({
    getSummaryFilter: () => settings,
    getOpeningDefault: () => settings?.defaultAutoSummarizeOpening,
    getMetadata: () => chat_metadata,
    getChatId: memoryChatId,
    saveMetadata: (snapshot, reason) => {
        // Source bookkeeping during loading/rendering is not a user memory edit.
        // The next real mutation includes these updated links in its snapshot.
        if (reason === 'history metadata changed' || reason === 'store migration' && !persistence.pending.has(snapshot.chatId)) {
            persistence.noteReadOnlySnapshot(snapshot); return;
        }
        return persistence.enqueue(snapshot, reason);
    },
    onChange: (changedStore, reason, messageIndex) => {
        queueMicrotask(() => {
            if (runtimeController.signal.aborted || memoryChatId() !== changedStore.chatId) return;
            if (!promptPinned) {
                ui?.queueMessageRender(changedStore.injectionSnapshot?.needsRebuild ? undefined : messageIndex);
                ui?.queueManagerRender();
            }
            // Replacement drafts already contain the projection prepared for
            // this boundary. Publish it at idle if a prompt is pinned.
            if (promptPinned && ['new summary', 'new checkpoint', 'new long memory'].includes(reason)) return;
            if (settings && shouldRefreshInjection(settings, reason)) updateInjection(reason);
        });
    },
});

const apiClient = new SummaryApiClient({
    getSettings: () => settings,
    storage: window.localStorage,
    storageKey: API_KEY_STORAGE_KEY,
    observeInternalRequest: (signal, payload) => apiCacheAdapter.trackInternal(signal, payload),
});

const summarizer = new MemorySummarizer({
    store,
    apiClient,
    getSettings: () => settings,
    getChat: () => chat,
    getCharacterCards: () => characterCardSources(getContext()),
    getCharacterReferences: activeCharacterReferences,
    canStartAutomatic: () => !isGenerating() && !promptPinned && !refreshingChat && document.visibilityState !== 'hidden'
        && window.navigator.onLine !== false && activeChatId === memoryChatId()
        && !chat.some(row => row == null),
    getPersistenceState: () => persistence.getState(),
    flushMemory: chatId => persistence.flush(chatId),
    commitMemory: (mutate, assertActive) => persistence.commitReplacement(store, mutate, assertActive, prepareSnapshot),
    onGeneration: event => ui?.recordGeneration(event),
    onStatus: (state, message, error, messageIndex) => {
        if (state !== 'settled') ui?.setStatus(state, message, error);
        if (error?.recovery === 'retry') reconcileMemoryVerification?.({ checkAt: summarizer.recovery.retryAt });
        if (error?.recovery) ui?.queueManagerRender();
        if (Number.isInteger(messageIndex)) ui?.queueMessageRender(messageIndex);
        if (state === 'error') console.warn(LOG_PREFIX, message);
    },
});

// Prepare derived bytes with the candidate. Publish only after confirmation.
function prepareSnapshot(reason, injectionFloor, view = {}) {
    if (!settings || !shouldRefreshInjection(settings, reason)) return;
    const current = store.current();
    const entries = view.entries ??= getSummaryEntries(chat);
    injectionFloor ??= promptHistoryFloor(chat, chat, current.summaries, view);
    const inheritedThrough = chatInheritedThrough(chat), summaryFloorOffset = displayFloor(chat, 0);
    const sourceOnlyFacts = view.facts ??= structuredReferenceRows(activeCharacterReferences());
    // Only reuse a projection of this exact published snapshot. Replacements,
    // manual edits, changed settings, references and range boundaries invalidate it.
    const rolling = settings.injectionMode === INJECTION_MODES.ROLLING;
    const key = rolling && JSON.stringify([current.chatId, current.updatedAt, injectionFloor, inheritedThrough, summaryFloorOffset, sourceOnlyFacts]);
    const snapshot = current.injectionSnapshot;
    const cached = rolling && rollingProjections.get(snapshot);
    if (reason === 'before generation' && cached && cached.settings === settings && cached.key === key && !snapshot.needsRebuild)
        return { value: snapshot.value, changed: false };
    const result = refreshSnapshot(current, { ...settings, injectionFloor, inheritedThrough, sourceOnlyFacts, summaryFloorOffset },
        reason, store.effectiveStore(chat, entries));
    if (rolling && current.injectionSnapshot) rollingProjections.set(current.injectionSnapshot, { settings, key });
    return result;
}

function updateInjection(reason = 'manual edit', injectionFloor, view) {
    const result = prepareSnapshot(reason, injectionFloor, view);
    if (!result) return;
    const current = store.current();
    // Publish this format migration once through the existing confirmed save
    // queue; ordinary reloads still never upload an unchanged window snapshot.
    const migration = reason === 'chat changed' && result.migrated;
    const readOnly = !migration && ['before generation', 'chat changed', 'history metadata changed', 'store migration'].includes(reason);
    if (readOnly && (reason !== 'before generation' || result.changed)) {
        persistence.noteReadOnlySnapshot(current, { projectionOnly: reason === 'before generation' || reason === 'chat changed' });
    }
    if ((result.changed || result.coverageChanged) && !readOnly && reason !== 'timeline changed') store.persist('injection snapshot', { notify: false });
    // A confirmed save may finish while ST is still assembling the prompt.
    // Keep the bytes selected by the interceptor until the next idle boundary.
    if (promptPinned && reason !== 'before generation' && settings.enabled) return result;
    const placement = injectionPublisher.publish(result.value, { forceRelocate: reason === 'manual reinject' });
    publishedMemoryValue = result.value;
    return { ...result, placement };
}

function probeMemoryServer() {
    memoryProbeAttempted = true;
    return memoryProbe ??= memoryServer.probe({ signal: runtimeController.signal }).finally(() => { memoryProbe = null; });
}

async function refreshChatState({ serverLoaded = false } = {}) {
    if (!settings) return;
    const revision = ++refreshRevision;
    const signal = runtimeController.signal;
    refreshingChat = true;
    reconcileMemoryVerification?.();
    let loaded;
    try { loaded = await loadChatState(revision, serverLoaded, signal); }
    finally {
        if (revision === refreshRevision) {
            refreshingChat = false;
            reconcileMemoryVerification?.();
            if (loaded) resumeVerifiedMemory(loaded.chatId, signal, loaded.preferredIndex);
        }
    }
}

function resumeVerifiedMemory(chatId, signal, preferredIndex = chat.length - 1) {
    if (signal.aborted || !chatId || activeChatId !== chatId || memoryChatId() !== chatId
        || document.visibilityState === 'hidden' || window.navigator.onLine === false
        || !settings.enabled || (!settings.autoSummarize && !(summarizer.injectionThrough >= 0))
        || ui?.importingMemory || ui?.restoringServerMemory || ui?.uploadingMemory
        || !['confirmed', 'pending', 'saving'].includes(persistence.getState(chatId).state)) return;
    if (ui?.backfill?.active || ui?.isMissingCheckpointBackfillActive?.()) {
        summarizer.deferAutomaticBackfill({ signal, preferredIndex });
        return;
    }
    if (isGenerating() || promptPinned) return queueReplyCheck(400);
    summarizer.resumeAutomaticBackfill?.({ signal, preferredIndex });
}

async function loadChatState(revision, serverLoaded, signal) {
    await persistence.ready;
    if (signal.aborted || revision !== refreshRevision) return;
    if (!memoryChatId()) { activeChatId = null; return; }
    if (!memoryProbeAttempted && window.navigator.onLine !== false) await probeMemoryServer();
    else if (memoryProbe) await memoryProbe;
    if (signal.aborted || revision !== refreshRevision) return;
    try { await hydrateHostChat(getContext, window); }
    catch (error) { ui?.setStatus('error', error.message); return; }
    if (revision !== refreshRevision) return;
    let current, rebound = false;
    try { current = store.current(); }
    catch (error) {
        if (chat_metadata.cache_memory?.chatId && chat_metadata.cache_memory.chatId !== memoryChatId()) {
            summarizer.invalidateContext();
            injectionPublisher.publish(''); publishedMemoryValue = ''; activeChatId = null;
            try { current = await persistence.rebindImportedChatMemory(); rebound = true; }
            catch (verificationError) {
                if (revision === refreshRevision) ui?.setStatus('error', verificationError.message);
                console.warn(LOG_PREFIX, verificationError); return;
            }
        } else { ui?.setStatus('error', error.message); console.warn(LOG_PREFIX, error); return; }
    }
    if (revision !== refreshRevision || memoryChatId() !== current.chatId) return;
    const chatId = current.chatId;
    if (!chatId) return;
    if (chatId !== activeChatId || serverLoaded) {
        summarizer.invalidateContext({ sameChat: chatId === activeChatId });
        persistence.activate(chatId, current);
        await persistence.loadLatest(chatId);
    }
    if (revision !== refreshRevision || memoryChatId() !== chatId) return;
    // Older versions only saved opt-outs in the chat. Adopt one until the user chooses a default.
    if (settings.defaultAutoSummarizeOpening == null && chat_metadata.cache_memory?.autoSummarizeOpening === false) {
        updateSettings({ defaultAutoSummarizeOpening: false });
    }
    if ((rebound || persistence.importedChatBindings.has(chatId)) && !['failed', 'conflict'].includes(persistence.getState(chatId).state)) {
        await persistence.enqueue(store.current(), 'chat file identity changed');
        await persistence.flush(chatId);
        if (revision !== refreshRevision || memoryChatId() !== chatId) return;
        if (persistence.getState(chatId).state === 'confirmed') {
            persistence.importedChatBindings.delete(chatId);
            ui?.setStatus('success', '已核对导入聊天，原有摘要、阶段总结和大总结已恢复。');
        }
    }
    store.persistMigration();
    let entries = store.syncMessages(chat);
    const changedFloor = store.changedTimelineFloor(chat, entries);
    if (changedFloor !== null) {
        retireTimeline(changedFloor);
        entries = store.syncMessages(chat);
    }
    observedAssistantEntries = new Map(entries.map(entry => [entry.messageIndex, entry]));
    if (revision !== refreshRevision || memoryChatId() !== chatId) return;
    const switched = chatId !== activeChatId;
    if (switched) {
        summarizer.invalidateContext();
        ui?.clearGenerationLog(chatId);
        ui?.backfill?.cancel({ discard: true });
        ui?.cancelMissingCheckpointBackfill({ discard: true });
        activeChatId = chatId;
        updateInjection('chat changed');
    } else if (serverLoaded) updateInjection('chat changed');
    else if (!settings.strictCacheMode) updateInjection('history metadata changed');
    nextFrame(() => { ui?.refreshSummaryMode(); ui?.queueMessageRender(); ui?.queueManagerRender(); });
    if (switched || serverLoaded) return { chatId, preferredIndex: entries.at(-1)?.messageIndex };
}

function reportCacheDebug(key, report, warning = false) {
    if (!settings?.cacheDebug) return;
    cacheDebugState = { ...cacheDebugState, [key]: report };
    (warning ? console.warn : console.info)(LOG_PREFIX, 'CACHE DEBUG', key, report);
    ui?.setCacheDebug(cacheDebugState);
}

function mainRequestKey(chatId, connection, data) {
    return JSON.stringify([chatId, connection.key, data.type ?? 'normal']);
}

function cacheDebugSnapshot(data) {
    if (!settings?.cacheDebug || !MAIN_GENERATION_TYPES.has(data?.type)) return;
    const current = store.current();
    const chatId = memoryChatId();
    const expected = chatId && chatId === activeChatId && current.chatId === chatId ? publishedMemoryValue : null;
    let compatibility;
    if (data && Array.isArray(data.messages)) {
        const reason = settings.injectionMode === 'rolling' ? 'rolling projection refreshed' : current.injectionSnapshot?.reason ?? 'publication changed';
        compatibility = diagnostics.settingsReady(mainRequestKey(chatId, describeApiConnection(data), data),
            data, expected, undefined, reason, true);
    }
    const snapshot = diagnostics.memory(current, settings, getAssistantMessages(chat).at(-1)?.floor ?? 0);
    snapshot.history = Array.isArray(data?.messages) ? diagnostics.history(current.chatId, data.messages)
        : { unavailable: true, message: '当前 ST 未提供设置事件的 messages' };
    if (Array.isArray(data?.messages)) snapshot.history.assistantMessageCount = data.messages.filter(message => message?.role === 'assistant').length;
    reportCacheDebug('main', { snapshot, compatibility, upstream: '未观察到最终上游请求' },
        compatibility?.settingsReady.memory.state === 'changed' || compatibility?.settingsReady.cache.count > 0);
}

function observeMainRequest(data, connection) {
    if (!MAIN_GENERATION_TYPES.has(data.type)) return;
    const chatId = memoryChatId();
    const key = mainRequestKey(chatId, connection, data);
    const { observation, early, report } = diagnostics.browserRequest(key, data, settings.cacheDebug);
    if (!report) return;
    const previous = early?.report && early.report === cacheDebugState.main?.compatibility ? cacheDebugState.main : null;
    if (Array.isArray(data.messages)) report.browserFetch.assistantMessageCount = data.messages.filter(message => message?.role === 'assistant').length;
    const compatibility = { ...early?.report, ...report };
    const main = { ...previous, compatibility, upstream: '未观察到最终上游请求' };
    const warning = ['changed', 'ambiguous'].includes(observation.memory.state) || observation.cache.count > 0
        || report.sinceSettingsReady?.some?.(change => REQUEST_CONFLICTS.has(change.kind));
    reportCacheDebug('main', main, warning);
}

function prepareInjection() {
    summarizer.requestInjectionBackfill?.(chat.length - 1, settings);
    queueReplyCheck();
}

function applyHistorySelection(coreChat, type, snapshot, publishedValue, summaries, view) {
    if (snapshot) snapshot = referenceSafeSnapshot(snapshot, store.current(), view?.facts ?? structuredReferenceRows(activeCharacterReferences()));
    const result = filterCoveredHistory(coreChat, chat, snapshot, publishedValue, {
        type, summaries, view, historyHandoff: settings.historyHandoff, lastUserOnly: settings.lastUserOnly,
        injectionMode: settings.injectionMode, recentRawFloors: settings.recentRawFloors,
    });
    if (result.removed || result.replacedWithSummaries) coreChat.splice(0, coreChat.length, ...result.messages);
    if (result.retainedOlderDetails?.length) {
        const details = result.retainedOlderDetails.slice(0, 6).map(({ floor, reason }) => `第${displayFloor(chat, floor)}层（${HISTORY_RETENTION_LABELS[reason] ?? '未确认覆盖'}）`);
        ui?.setStatus('warning', `最近${settings.recentRawFloors}层模式额外保留 ${result.retainedOlderDetails.length} 层原文：${details.join('、')}。`);
    }
    reportCacheDebug('historyHandoff', {
        recentFloors: result.recentFloors, retainedOlder: result.retainedOlderDetails,
        recentRawCount: result.recentRawCount, omittedOlder: result.omittedOlderDetails,
        removedMessages: result.removed, summaryTailFloors: result.replacedWithSummaries, reason: result.reason,
    });
}

// ST awaits this hook. Selection and publication are one local operation.
// Do not hydrate, drain a queue, start a model or wait for persistence here.
function historyInterceptor(coreChat, _contextSize, _abort, type) {
    if (!settings?.enabled || !MAIN_GENERATION_TYPES.has(type)) return;
    const chatId = memoryChatId();
    const rolling = settings.injectionMode === INJECTION_MODES.ROLLING;
    promptPinned = false;
    try {
        if (chatId && chatId === activeChatId && !chat.some(row => row == null)) {
            // The host can send again before the edit debounce fires. Fold the
            // entire burst into one source check; keep rendering and repair idle.
            for (const { id, index, chatId: owner } of pendingMessageEdits.values()) {
                cancelScheduled(id);
                if (owner === chatId) pendingMessageChanges.add(index);
            }
            pendingMessageEdits.clear();
            const view = {};
            if (pendingMessageChanges.size) {
                const entries = view.entries = getSummaryEntries(chat);
                const byIndex = new Map(entries.map(entry => [entry.messageIndex, entry]));
                let floor = store.changedTimelineFloor(chat, entries);
                for (const index of pendingMessageChanges) {
                    const previous = observedAssistantEntries.get(index);
                    if (previous && previous.contentFingerprint !== byIndex.get(index)?.contentFingerprint)
                        floor = Math.min(floor ?? previous.floor, previous.floor);
                }
                if (floor !== null) {
                    if (retireTimeline(floor, { rollingPrompt: rolling })) view.entries = getSummaryEntries(chat);
                    observedAssistantEntries = new Map(view.entries.map(entry => [entry.messageIndex, entry]));
                }
                pendingMessageChanges.clear();
            }
            const current = store.current();
            if (current.chatId === chatId) {
                prepareInjection();
                const shortHistory = settings.injectionMode === INJECTION_MODES.CHECKPOINT_SHORT_HISTORY;
                if (shortHistory && (getContext()?.mainApi !== 'openai' || !injectionPublisher.supportsHistoryPlacement(type))) {
                    ui?.setStatus('warning', '短正文策略需要 Chat Completion 和启用的 chatHistory 标记。本次沿用原文。');
                    return;
                }
                if (rolling) {
                    view.entries ??= getSummaryEntries(chat);
                    updateInjection('before generation', promptHistoryFloor(coreChat, chat, current.summaries, view), view);
                }
                else if (current.injectionSnapshot?.value !== publishedMemoryValue) updateInjection('chat changed');
                promptPinned = true;
                if (rolling || shortHistory || settings.historyHandoff || settings.lastUserOnly)
                    applyHistorySelection(coreChat, type, current.injectionSnapshot, publishedMemoryValue, current.summaries, view);
                return;
            }
        }
    } catch (error) {
        console.warn(LOG_PREFIX, '本轮记忆不可用', error.message);
    }
    // Loading, sparse or mismatched chat: do not inherit another timeline.
    try {
        if (publishedMemoryValue) { injectionPublisher.publish(''); publishedMemoryValue = ''; }
        if (rolling) applyHistorySelection(coreChat, type);
    } catch (error) { console.warn(LOG_PREFIX, error.message); }
}

function invalidateTimelineWork(fromFloor) {
    summarizer.invalidateContext({ sameChat: Number.isInteger(fromFloor), fromFloor });
    apiClient.abortAll();
    ui?.backfill?.cancel({ discard: true });
    ui?.cancelMissingCheckpointBackfill({ discard: true });
}

function retireTimeline(floor, { saveBranch = true, rollingPrompt = false } = {}) {
    invalidateTimelineWork(floor);
    const renumbered = floor === 0 ? (resetBranchNumbering(chat), true) : trimBranchTimeline(chat, floor);
    const pending = persistence.pending.get(memoryChatId());
    store.discardTimelineFrom(floor, { persist: false, draft: pending?.replacementFallback && pending.snapshot });
    // Rolling will project the selected prompt immediately below the edit
    // check. Do not render the whole chat first or persist a prompt-only view.
    try { if (!rollingPrompt) updateInjection('timeline changed'); }
    finally { store.persist('timeline changed', { notify: false }); }
    ui?.queueMessageRender();
    ui?.queueManagerRender();
    if (renumbered && saveBranch) {
        const owner = memoryChatId();
        schedule(async () => {
            if (owner !== memoryChatId()) return;
            try { await getContext().saveChat?.(); }
            catch (error) { ui?.setStatus('error', `分支楼层重置尚未保存：${error.message}`); }
        });
    }
    return renumbered;
}

function reconcileMessageSummary(messageIndex, { autoSummarize = true } = {}) {
    const index = Number(messageIndex);
    if (!Number.isInteger(index) || index < 0) return;
    const previous = observedAssistantEntries.get(index);
    let entry = getSummaryEntryAt(chat, index), retiredFrom = null;
    if (!entry) {
        if (chat[index]?.is_user) retiredFrom = store.changedTimelineFloor(chat);
        if (previous && !String(chat[index]?.mes ?? '').trim()) {
            retiredFrom = Math.min(retiredFrom ?? previous.floor, previous.floor);
        }
    } else if ((previous && previous.contentFingerprint !== entry.contentFingerprint)
        || Object.values(store.current().summaries).some(row => row.floor === entry.floor
            && row.sourceContentFingerprint && row.sourceContentFingerprint !== entry.contentFingerprint)) {
        retiredFrom = entry.floor;
    }

    const renumbered = retiredFrom !== null && retireTimeline(retiredFrom);
    const slotChanged = previous?.floor !== entry?.floor;
    if (renumbered || slotChanged) {
        observedAssistantEntries = new Map(getSummaryEntries(chat).map(row => [row.messageIndex, row]));
        entry = observedAssistantEntries.get(index);
    } else if (entry) observedAssistantEntries.set(index, entry);

    // Timeline retirement already refreshes both views.
    if (retiredFrom === null) {
        ui?.queueMessageRender(slotChanged && index !== chat.length - 1 ? undefined : index);
        if (!entry || !previous || slotChanged || previous.fingerprint !== entry.fingerprint || previous.sourceMessageKey !== entry.sourceMessageKey
            || previous.relatedMessageIds.length !== entry.relatedMessageIds.length
            || previous.relatedMessageIds.some((id, position) => id !== entry.relatedMessageIds[position])) ui?.queueManagerRender();
    }
    if (autoSummarize && settings?.enabled && settings.autoSummarize)
        resumeVerifiedMemory(memoryChatId(), runtimeController.signal, index);
}

// Some hosts emit MESSAGE_RECEIVED while streaming and omit GENERATION_ENDED.
// Keep one idle check for the chat, never summarize an intermediate chunk.
function queueReplyCheck(delay = 100) {
    const chatId = memoryChatId();
    if (!chatId && !backgroundTasks?.active) return;
    if (replyCheckTimer !== null) cancelScheduled(replyCheckTimer);
    replyCheckTimer = schedule(() => {
        replyCheckTimer = null;
        if (memoryChatId() !== chatId) return;
        if (isGenerating() || refreshingChat) return queueReplyCheck(Math.min(2000, Math.max(400, delay * 2)));
        const pinned = promptPinned;
        promptPinned = false;
        backgroundTasks?.resumeIfIdle();
        if (!chatId || activeChatId !== chatId || !settings.enabled || chat.some(row => row == null)) return;
        if (pinned) {
            if (store.current().injectionSnapshot?.value !== publishedMemoryValue) updateInjection('chat changed');
            ui?.queueMessageRender();
            ui?.queueManagerRender();
        }
        const latest = getSummaryEntries(chat).at(-1);
        if (latest) pendingMessageChanges.add(latest.messageIndex);
        const indices = [...pendingMessageChanges];
        pendingMessageChanges.clear();
        for (const index of indices) reconcileMessageSummary(index, { autoSummarize: false });
        // A duplicate or already saved turn can still have older gaps.
        resumeVerifiedMemory(chatId, runtimeController.signal, latest?.messageIndex);
    }, delay);
}

function clearPendingMessageEdits() {
    if (replyCheckTimer !== null) cancelScheduled(replyCheckTimer);
    replyCheckTimer = null;
    for (const { id } of pendingMessageEdits.values()) cancelScheduled(id);
    pendingMessageEdits.clear();
    pendingMessageChanges.clear();
    promptPinned = false;
}

function reconcileQueuedMessageEdit(key) {
    const { chatId, index, message } = pendingMessageEdits.get(key);
    pendingMessageEdits.delete(key);
    if (memoryChatId() !== chatId) return;
    const currentIndex = chat[index] === message ? index : message ? chat.indexOf(message) : -1;
    if (currentIndex < 0) return;
    if (isGenerating() || promptPinned || refreshingChat) {
        pendingMessageChanges.add(currentIndex);
        queueReplyCheck(400);
        return;
    }
    reconcileMessageSummary(currentIndex);
}

function queueMessageEdit(messageIndex) {
    const chatId = memoryChatId(), index = hostMessageIndex(messageIndex);
    if (!chatId || index === null) return;
    const key = JSON.stringify([chatId, index]);
    const pending = pendingMessageEdits.get(key);
    if (pending) cancelScheduled(pending.id);
    if (isGenerating() || promptPinned || refreshingChat) {
        pendingMessageEdits.delete(key);
        pendingMessageChanges.add(index);
        queueReplyCheck(400);
        return;
    }
    // The host awaits other listeners between EDITED and UPDATED. Combine
    // nearby notifications without blocking native formatting or saving.
    const id = schedule(() => reconcileQueuedMessageEdit(key), MESSAGE_EDIT_SETTLE_MS);
    pendingMessageEdits.set(key, { id, chatId, index, message: chat[index] });
}

function bindEvents() {
    bindEvent(event_types.GENERATION_STOPPED, () => { diagnostics.clearPending(); queueReplyCheck(); });
    bindEvent(event_types.GENERATION_STARTED, type => {
        diagnostics.clearPending();
        characterReferences.reset(memoryChatId());
        if (settings?.enabled && MAIN_GENERATION_TYPES.has(type)) {
            promptPinned = true;
            queueReplyCheck(400);
        }
        if (!event_types.CHAT_COMPLETION_SETTINGS_READY) cacheDebugSnapshot();
    });
    if (event_types.CHAT_COMPLETION_SETTINGS_READY) {
        bindEvent(event_types.CHAT_COMPLETION_SETTINGS_READY, data => {
            try { cacheDebugSnapshot(data); } catch { /* The settings event must continue to other listeners. */ }
        });
    }
    bindEvent(event_types.GENERATION_ENDED, () => {
        diagnostics.clearPending();
        queueReplyCheck();
    });
    bindEvent(event_types.CHAT_CHANGED, () => {
        characterReferences.reset();
        ui?.clearCharacterSourcePreview?.();
        clearPendingMessageEdits();
        if (activeChatId !== memoryChatId()) {
            invalidateTimelineWork();
            injectionPublisher.publish(''); publishedMemoryValue = '';
        }
        backgroundTasks?.stopIfOpened();
        backgroundTasks?.resumeIfIdle();
        diagnostics.clearPending();
        cacheDebugState = {};
        ui?.setCacheDebug(cacheDebugState);
        schedule(() => refreshChatState({ serverLoaded: true }));
    });
    bindEvent(event_types.WORLD_INFO_ACTIVATED, entries => {
        if (!settings?.enabled || !characterTablesEnabled(chat_metadata.cache_memory, settings) || !Object.values(normalizeCharacterTables(settings.characterTables)).some(Boolean)) return;
        if (characterReferences.activate(memoryChatId(), entries) && ui?.managerView === 'tables') ui.queueManagerRender();
    });
    for (const name of new Set([event_types.WORLDINFO_UPDATED, event_types.WORLDINFO_SETTINGS_UPDATED])) bindEvent(name, () => {
        characterReferences.reset();
        ui?.clearCharacterSourcePreview?.();
        ui?.queueManagerRender();
    });
    bindEvent(event_types.CHAT_LOADED, () => schedule(() => refreshChatState({ serverLoaded: true })));
    bindEvent(event_types.CHARACTER_MESSAGE_RENDERED, messageIndex => {
        const index = hostMessageIndex(messageIndex) ?? chat.length - 1;
        ui?.queueMessageRender(index);
        if (index === chat.length - 1 && !observedAssistantEntries.has(index)
            && activeChatId === memoryChatId() && !refreshingChat) queueMessageEdit(index);
    });
    bindEvent(event_types.MORE_MESSAGES_LOADED, () => nextFrame(() => ui?.queueMessageRender()));
    bindEvent(event_types.MESSAGE_DELETED, () => {
        if (memoryChatId() !== activeChatId) return;
        if (chat.some(row => row == null)) return;
        let entries = store.reconcileDeletion(chat);
        const positions = new Map();
        for (const { messageId, messageIndex } of entries) {
            // Duplicate identities cannot establish that the original slot survived.
            positions.set(messageId, positions.has(messageId) ? null : messageIndex);
        }
        let removedFrom = Infinity;
        for (const prior of observedAssistantEntries.values()) {
            if (positions.get(prior.messageId) !== prior.messageIndex) removedFrom = Math.min(removedFrom, prior.floor);
        }
        if (removedFrom !== Infinity && retireTimeline(removedFrom)) entries = store.syncMessages(chat);
        observedAssistantEntries = new Map(entries.map(entry => [entry.messageIndex, entry]));
        schedule(refreshChatState);
    });
    bindEvent(event_types.MESSAGE_RECEIVED, messageIndex => {
        const index = hostMessageIndex(messageIndex);
        if (index === null || !chat[index]) queueReplyCheck();
        else queueMessageEdit(index);
    });
    for (const name of new Set([event_types.MESSAGE_EDITED, event_types.MESSAGE_UPDATED,
        event_types.MESSAGE_SWIPED, event_types.MESSAGE_SWIPE_DELETED])) {
        bindEvent(name, queueMessageEdit);
    }
}

function initialize() {
    if (initialized) return;
    if (runtimeController.signal.aborted) runtimeController = new AbortController();
    initialized = true;
    if (persistence.journalLockReleased) persistence.ready = persistence.claimJournal(window.navigator.locks);
    loadSettings();
    globalThis.cacheMemoryHistoryInterceptor = historyInterceptor;
    ui = new CacheMemoryUI({
        getSettings: () => settings,
        updateSettings,
        persistSettings: () => saveSettingsDebounced.flush?.(),
        apiClient,
        store,
        summarizer,
        getChat: () => chat,
        getCharacterCards: () => characterCardSources(getContext()),
        getCharacterReferences: activeCharacterReferences,
        getBackgroundTasks,
        trimChatMemory: async keepFloor => {
            const identity = memoryChatId(), context = getContext();
            if (isGenerating() || identity !== activeChatId) throw new Error('请等待聊天加载及回复生成完成');
            if (typeof context.saveChat !== 'function') throw new Error('当前酒馆缺少保存聊天接口，未清理记忆');
            const latest = Math.max(getAssistantMessages(chat).at(-1)?.floor ?? 0, chatInheritedThrough(chat));
            if (!Number.isSafeInteger(keepFloor) || keepFloor < -1 || keepFloor > latest) throw new Error('请选择当前聊天内有效的保留楼层');
            if (keepFloor > 0 && keepFloor < chatFloorOffset(chat)) throw new Error('当前分支缺少更早正文，请选择保留起点以后的楼层，或填0从现有正文重新开始');
            if (keepFloor === -1) {
                invalidateTimelineWork(); store.clearCurrentChat(chat); updateInjection('current chat cleared');
            } else {
                if (keepFloor === 0) resetBranchNumbering(chat);
                retireTimeline(keepFloor + 1, { saveBranch: false });
            }
            await context.saveChat();
            const state = await persistence.flush(identity);
            if (memoryChatId() !== identity) throw new Error('聊天已切换，请重新进入原聊天核对保存状态');
            if (state.state !== 'confirmed') throw new Error(state.detail || '记忆清理尚未确认保存');
            observedAssistantEntries = new Map(getSummaryEntries(chat).map(entry => [entry.messageIndex, entry]));
        },
        saveChat: async () => {
            const context = getContext(), identity = memoryChatId();
            if (identity !== activeChatId || isGenerating()) throw new Error('请等待当前聊天加载及生成完成');
            if (typeof context.saveChat !== 'function') throw new Error('当前酒馆缺少保存聊天接口，无法保存楼层重置');
            await context.saveChat();
            if (memoryChatId() !== identity) throw new Error('保存期间聊天已切换，请重新进入原聊天核对');
            observedAssistantEntries = new Map(getSummaryEntries(chat).map(entry => [entry.messageIndex, entry]));
        },
        captureChat: () => {
            if (isGenerating() || memoryChatId() !== activeChatId) throw new Error('请等待当前聊天加载及回复生成完成');
            return captureChatFile(getContext(), store.current());
        },
        exportChat: rows => chatFileDownload(rows, getCurrentChatId()),
        createChatBranch: async (rows, options) => {
            const context = getContext(), identity = memoryChatId();
            if (isGenerating() || identity !== activeChatId || rows[0].chat_metadata.cache_memory.chatId !== identity
                || memoryContentDigest(rows[0].chat_metadata.cache_memory) !== memoryContentDigest(store.current())
                || JSON.stringify(rows.slice(1)) !== JSON.stringify(chat)) throw new Error('选择期间聊天或记忆已变化，请重新打开平行线设置');
            const branch = prepareChatBranch(rows, options, settings);
            let saveGroupBranch;
            if (context.groupId !== null && context.groupId !== undefined && context.groupId !== '') {
                ({ saveGroupBookmarkChat: saveGroupBranch } = await import('../../../group-chats.js'));
            }
            return saveChatBranch({ branch, context, getContext, fetchImpl: window.fetch.bind(window), saveGroupBranch,
                openAfterCreate: options.openAfterCreate, canSwitch: () => !isGenerating() });
        },
        updateInjection,
        prepareInjection,
        persistence,
    });
    if (!ui.mountSettings()) {
        mountObserver = new ui.root.MutationObserver(() => {
            if (ui.mountSettings()) {
                mountObserver?.disconnect();
                mountObserver = null;
            }
        });
        mountObserver.observe(ui.doc.body, { childList: true, subtree: true });
    }
    ui.bindChatActions();
    apiCacheAdapter.install(window);
    bindEvents();
    const signal = runtimeController.signal;
    const currentChat = () => !refreshingChat && activeChatId && memoryChatId() === activeChatId ? activeChatId : null;
    const canCheck = id => document.visibilityState !== 'hidden' && window.navigator.onLine !== false
        && (settings.enabled || persistence.needsVerification(id));
    reconcileMemoryVerification = createMemoryVerificationScheduler({
        getChatId: currentChat, canCheck, signal, idleInterval: 180000,
        check: async (id, { probe }) => {
            // Each memory write already verifies the server. Avoid an unrelated full chat read mid-batch.
            if (!persistence.needsVerification(id) && ((!probe && isGenerating()) || summarizer.inFlight?.size || summarizer.pendingSummaries?.size
                || summarizer.automaticBackfill || ui?.backfill?.active || ui?.isMissingCheckpointBackfillActive?.())) return;
            if (probe) await probeMemoryServer();
            if (signal.aborted || currentChat() !== id || !canCheck(id)) return;
            const state = await persistence.verify(id, { background: true });
            if (currentChat() === id && state?.state === 'confirmed') resumeVerifiedMemory(id, signal);
            return state;
        },
        onError: error => console.warn(LOG_PREFIX, error),
    });
    window.addEventListener('online', () => reconcileMemoryVerification?.({ probe: true }), { signal });
    window.addEventListener('offline', () => {
        persistence.cancelBackgroundRead();
        reconcileMemoryVerification?.();
    }, { signal });
    window.addEventListener('focus', () => {
        if (!isGenerating()) promptPinned = false;
        reconcileMemoryVerification?.({ immediate: true });
    }, { signal });
    document.addEventListener('visibilitychange', () => {
        const visible = document.visibilityState !== 'hidden';
        if (!visible) {
            persistence.cancelBackgroundRead();
            if (persistence.pending.size) persistence.persistPending();
        }
        reconcileMemoryVerification?.({ immediate: visible });
    }, { signal });
    window.addEventListener('pagehide', () => { if (persistence.pending.size) persistence.persistPending(); }, { signal });
    // Background chat tools also use the optional server, even before the
    // first foreground chat is opened. Probe capability once at startup.
    if (window.navigator.onLine !== false) void probeMemoryServer();
    refreshChatState({ serverLoaded: true }).catch(error => console.warn(LOG_PREFIX, error));
    console.info(LOG_PREFIX, 'Initialized with append-only memory storage.');
}

export function onActivate() {
    if (runtimeController.signal.aborted) runtimeController = new AbortController();
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initialize, { once: true, signal: runtimeController.signal });
        return;
    }
    initialize();
}

export function onHotUnload() {
    runtimeController.abort();
    refreshRevision++;
    refreshingChat = false;
    reconcileMemoryVerification = undefined;
    memoryProbeAttempted = false;
    if (globalThis.cacheMemoryHistoryInterceptor === historyInterceptor) delete globalThis.cacheMemoryHistoryInterceptor;
    if (persistence.pending.size) persistence.persistPending();
    persistence.cancelRead();
    persistence.releaseJournal?.();
    apiCacheAdapter.uninstall();
    mountObserver?.disconnect();
    mountObserver = null;
    for (const [name, handler] of eventBindings.splice(0)) {
        if (typeof eventSource.off === 'function') eventSource.off(name, handler);
        else if (typeof eventSource.removeListener === 'function') eventSource.removeListener(name, handler);
    }
    clearPendingMessageEdits();
    for (const id of timers) window.clearTimeout(id);
    for (const id of frames) cancelAnimationFrame(id);
    timers.clear();
    frames.clear();
    apiClient.abortAll();
    backgroundTasks?.cancel();
    backgroundTasks = null;
    summarizer.invalidateContext();
    ui?.destroy();
    diagnostics.reset();
    cacheDebugState = {};
    activeChatId = null;
    publishedMemoryValue = null;
    ui = undefined;
    observedAssistantEntries.clear();
    injectionPublisher.dispose();
    initialized = false;
}

export function onDisable() {
    onHotUnload();
}

export function onUpdate() {}

onActivate();
