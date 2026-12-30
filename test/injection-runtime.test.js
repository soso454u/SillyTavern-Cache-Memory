import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import * as defaults from '../src/defaults.js';
import * as cache from '../src/cache-control.js';
import { MemoryStore, createEmptyStore, memoryContentDigest } from '../src/memory-store.js';
import { getAssistantMessages } from '../src/utils.js';

const clone = value => structuredClone(value);
const settle = () => new Promise(resolve => setImmediate(resolve));
function gate() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }
const storage = () => {
    const data = new Map();
    return { getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value), removeItem: key => data.delete(key), key: i => [...data.keys()][i], get length() { return data.size; } };
};
const source = (await readFile(new URL('../index.js', import.meta.url), 'utf8'))
    .replace(/^import[\s\S]*?from ['"][^'"]+['"];\n/gm, '').replaceAll('export function ', 'function ');
const modules = Object.assign({}, ...await Promise.all(['defaults', 'cache-control', 'utils', 'memory-store', 'summarizer', 'persistence', 'history-handoff', 'chat-file', 'chat-branch', 'host-chat', 'character-tables', 'character-sources', 'injection', 'opening-source', 'summary-source']
    .map(name => import(`../src/${name}.js`))));
async function runtimeFixture(t, { blocked = false, invalid = false, shortHistory = false, generating = true, userTurn = false, stageGap = false } = {}) {
    t.mock.method(console, 'info', () => {}); t.mock.method(console, 'warn', () => {});
    const chatId = JSON.stringify(['character', 'synthetic.png', 'synthetic']);
    const chat = Array.from({ length: stageGap ? 50 : 5 }, (_, i) => ({ mes: `运行时合成正文${i + 1}`, gen_started: `g${i}` }));
    chat[0].extra = { cache_memory_branch: { hasOpening: false } };
    if (userTurn) chat.splice(2, 0, { mes: '合成用户输入', is_user: true });
    const settings = defaults.normalizeSettings({ autoSummarize: false, checkpointInterval: 5, longMemoryInterval: 5,
        ...(shortHistory ? { injectionMode: defaults.INJECTION_MODES.CHECKPOINT_SHORT_HISTORY } : {}) });
    let remote = createEmptyStore(chatId);
    for (const entry of getAssistantMessages(chat)) if (stageGap || entry.floor !== 2) remote.summaries[entry.messageId] = {
        floor: entry.floor, messageIndex: entry.messageIndex, messageId: entry.messageId, sourceFingerprint: entry.fingerprint,
        sourceContentFingerprint: entry.contentFingerprint, event: `原合成摘要${entry.floor}`, status: 'frozen', frozen: true,
        ...(userTurn ? { userSourceFingerprint: modules.summaryUserSource(chat, entry).fingerprint } : {}),
    };
    if (stageGap) for (let start = 1; start < 46; start += 5) {
        remote.checkpoints.push({ id: 'cp-' + start, startFloor: start, endFloor: start + 4, content: '已有阶段', status: 'frozen' });
        remote.longMemories.push({ id: 'long-' + start, startFloor: start, endFloor: start + 4, content: '已有长期', status: 'frozen' });
    }
    cache.refreshSnapshot(remote, settings, 'manual reinject');
    const metadata = { cache_memory: clone(remote) }, calls = [], publications = [], statuses = [], handlers = new Map(), hold = gate();
    const context = { chatId: 'synthetic', mainApi: 'openai', characterId: 0, characters: [{ name: 'A', avatar: 'synthetic.png' }], chatMetadata: metadata, chat,
        getRequestHeaders: () => ({ 'Content-Type': 'application/json' }), saveMetadata: async () => { remote = clone(metadata.cache_memory); } };
    const timers = new Map();
    let timerId = 0;
    const window = Object.assign(new EventTarget(), { localStorage: storage(), sessionStorage: storage(), navigator: {},
        setTimeout: callback => { timers.set(++timerId, callback); return timerId; }, clearTimeout: id => timers.delete(id),
        fetch: async () => new Response(JSON.stringify([{ chat_metadata: { cache_memory: clone(remote) } }, ...chat])) });
    const document = Object.assign(new EventTarget(), { readyState: 'complete', visibilityState: 'visible' });
    class UI {
        constructor(options) { this.callbacks = options; }
        setStatus(...args) { statuses.push(args); }
        clearGenerationLog() {} recordGeneration() {} cancelMissingCheckpointBackfill() {} mountSettings() { return true; } bindChatActions() {} renderMemorySaveState() {}
        refreshSummaryMode() {} queueManagerRender() {} queueMessageRender() {} setCacheDebug() {} destroy() {}
    }
    class EmptyClient { abortAll() {} install() {} probe() { return Promise.resolve(); } uninstall() {} }
    class Server extends EmptyClient { available = false; }
    class Publisher { publish(value) { publications.push(value); return {}; } supportsHistoryPlacement() { return true; } dispose() {} }
    class Client extends EmptyClient {
        async complete(request) {
            const kind = request.userContent.startsWith('[PREVIOUS_CONTEXT]') ? 'CP' : request.userContent.startsWith('[EXISTING_LONG_FACTS]') ? 'Long' : 'Summary';
            calls.push(kind);
            if (blocked && calls.length === 1) await new Promise((resolve, reject) => {
                const stop = () => reject(Object.assign(new Error('cancelled'), { code: 'REQUEST_ABORTED' }));
                request.signal.addEventListener('abort', stop, { once: true });
                if (request.signal.aborted) stop();
                hold.promise.then(() => { request.signal.removeEventListener('abort', stop); resolve(); });
            });
            return { content: invalid ? '[SUMMARY]\n[Event]\n无' : { Summary: '[SUMMARY]\n[Event]\n信使确认明天送信。',
                CP: '[CHECKPOINT]\n[Stage Story]\n信使与医师商定了通信约定。', Long: '[STORY_ARC]\n医师与信使完成通信，并约定继续合作。\n[LONG_MEMORY]\n无' }[kind] };
        }
    }
    const saveSettingsDebounced = t.mock.fn();
    const bindings = { ...modules, chat, chat_metadata: metadata,
        eventSource: { on: (name, fn) => handlers.set(name, fn), off: name => handlers.delete(name) }, event_types: {
            CHARACTER_MESSAGE_RENDERED: 'rendered', GENERATION_STOPPED: 'stopped', GENERATION_ENDED: 'ended', CHAT_CHANGED: 'changed',
            MESSAGE_DELETED: 'deleted', MESSAGE_SWIPED: 'swiped', MESSAGE_EDITED: 'edited', MESSAGE_UPDATED: 'updated', MESSAGE_RECEIVED: 'received', MESSAGE_SWIPE_DELETED: 'swipeDeleted', WORLD_INFO_ACTIVATED: 'worldActivated', GENERATION_STARTED: 'started',
        },
        extension_prompt_roles: {}, extension_prompt_types: {}, getCurrentChatId: () => context.chatId, isGenerating: () => generating,
        saveSettingsDebounced, setExtensionPrompt() {}, extension_settings: { [defaults.MODULE_ID]: settings }, getContext: () => context, promptManager: null,
        SummaryApiClient: Client, ApiCacheAdapterBridge: EmptyClient, CacheMemoryInjectionPublisher: Publisher, MemoryServerClient: Server, CacheMemoryUI: UI,
        window, document, requestAnimationFrame: fn => setTimeout(fn, 0), cancelAnimationFrame: clearTimeout };
    const runtime = new Function(...Object.keys(bindings), `${source}\nreturn {store, summarizer, persistence, refreshChatState, historyInterceptor, onHotUnload, ui, updateSettings};`)(...Object.values(bindings));
    t.after(() => runtime.onHotUnload());
    await runtime.refreshChatState({ serverLoaded: true }); await settle();
    runtime.summarizer.retryDelay = async () => {};
    const runTimers = () => {
        for (const id of [...timers.keys()]) {
            const callback = timers.get(id);
            timers.delete(id);
            callback?.();
        }
    };
    return { ...runtime, chat, context, window, document, calls, publications, statuses, handlers, hold, runTimers, saveSettingsDebounced,
        async newChat(name, saved = null) {
            context.chatId = name;
            chat.splice(0, chat.length, { mes: '新聊天开场白', send_date: name });
            remote = saved;
            metadata.cache_memory = clone(saved);
            await runtime.refreshChatState({ serverLoaded: true });
        },
        setGenerating: value => { generating = value; }, get remote() { return remote; } };
}

test('opening opt-out survives new chats, empty server reads and reopening a saved chat', async t => {
    const f = await runtimeFixture(t);
    f.updateSettings({ defaultAutoSummarizeOpening: false });
    await f.newChat('fresh');
    assert.equal(f.store.current().autoSummarizeOpening, false);
    await f.persistence.verify();
    assert.equal(f.store.current().autoSummarizeOpening, false);
    f.updateSettings({ autoSummarize: true });
    const [opening] = modules.getSummaryEntries(f.chat);
    assert.equal(opening.isOpening, true);
    await f.summarizer.summarizeAutomaticEntry(opening);
    assert.deepEqual(f.calls, []);
    f.store.setSummaryMode('advanced');
    await f.persistence.flush();
    assert.equal(f.remote?.autoSummarizeOpening, false);
    await f.newChat('synthetic', createEmptyStore(JSON.stringify(['character', 'synthetic.png', 'synthetic'])));
    assert.equal(f.store.current().autoSummarizeOpening, true);
    await f.newChat('second');
    assert.equal(f.store.current().autoSummarizeOpening, false);
    f.updateSettings({ defaultAutoSummarizeOpening: true });
    await f.newChat('third');
    assert.equal(f.store.current().autoSummarizeOpening, true);
});

test('a legacy chat opt-out seeds the new chat default only until a manual choice', async t => {
    const f = await runtimeFixture(t);
    const old = createEmptyStore(JSON.stringify(['character', 'synthetic.png', 'old']));
    old.autoSummarizeOpening = false;
    await f.newChat('old', old);
    await f.newChat('first');
    assert.equal(f.store.current().autoSummarizeOpening, false);
    f.updateSettings({ defaultAutoSummarizeOpening: true });
    await f.newChat('old', old);
    assert.equal(f.store.current().autoSummarizeOpening, false);
    await f.newChat('next');
    assert.equal(f.store.current().autoSummarizeOpening, true);
});

async function idle(f) {
    f.setGenerating(false);
    f.handlers.get('ended')();
    f.runTimers();
    await f.summarizer.waitForAutomaticBackfill();
    await settle();
}

test('a silent 46–50 CP never blocks ten sends, swipe, regenerate or continue, and native stop leaves it alive', async t => {
    const f = await runtimeFixture(t, { blocked: true, stageGap: true });
    const complete = t.mock.method(f.summarizer.apiClient, 'complete');
    await f.historyInterceptor(clone(f.chat), 10000, assert.fail, 'normal');
    f.setGenerating(false); f.runTimers(); await settle();
    assert.deepEqual(f.calls, ['CP']);
    const request = complete.mock.calls[0].arguments[0];
    assert.match(request.userContent, /第46层[\s\S]*第50层/);
    f.setGenerating(true);
    for (const type of [...Array(10).fill('normal'), 'swipe', 'regenerate', 'continue', undefined]) {
        const prompt = clone(f.chat);
        assert.equal(f.historyInterceptor(prompt, 10000, assert.fail, type), undefined);
        assert.equal(prompt.length, 3);
        f.handlers.get('stopped')(); f.runTimers();
    }
    assert.equal(request.signal.aborted, false);
    assert.deepEqual(f.calls, ['CP']);
    const published = f.publications.at(-1);
    f.hold.resolve();
    await f.summarizer.waitForAutomaticBackfill();
    assert.equal(f.remote.checkpoints.length, 10);
    assert.equal(f.publications.at(-1), published);
    assert.deepEqual(f.calls, ['CP']);
    await idle(f);
    assert.deepEqual(f.calls, ['CP', 'Long']);
});

test('interceptor caps history immediately and confirms layers for the next prompt', async t => {
    const f = await runtimeFixture(t), prompt = clone(f.chat), before = clone(f.chat), aborted = [];
    await f.historyInterceptor(prompt, 10000, assert.fail, 'normal');
    assert.deepEqual(f.calls, []);
    assert.deepEqual(prompt, before.slice(-3));
    await idle(f);
    assert.deepEqual(f.calls, ['Summary', 'CP', 'Long']);
    assert.equal(f.remote.checkpoints[0].status, 'frozen'); assert.equal(f.remote.longMemories[0].status, 'frozen');
    assert.equal(Object.keys(f.remote.summaries).length, 5);
    assert.equal(prompt.length, 3); assert.deepEqual(aborted, []); assert.deepEqual(f.chat, before);
    assert.match(f.publications.at(-1), /信使确认明天送信/);
    await f.historyInterceptor(clone(f.chat), 10000, () => assert.fail('complete injection must not abort'), 'normal');
    assert.equal(f.calls.length, 3);
});

test('native deletion clears the memory suffix, aggregates and published snapshot before a new floor is summarized', async t => {
    const f = await runtimeFixture(t, { generating: false });
    await f.historyInterceptor(clone(f.chat), 10000, () => {}, 'normal');
    await idle(f);
    assert.equal(f.remote.checkpoints.length, 1); assert.equal(f.remote.longMemories.length, 1);
    f.chat.splice(2);
    f.handlers.get('deleted')();
    assert.deepEqual(Object.values(f.store.current().summaries).map(row => row.floor), [1, 2]);
    assert.equal(f.store.current().checkpoints.length, 0); assert.equal(f.store.current().longMemories.length, 0);
    assert.doesNotMatch(f.publications.at(-1), /商定了通信约定|完成通信/);
    await f.persistence.flush(); await settle();
    assert.equal(f.remote.checkpoints.length, 0); assert.equal(f.remote.longMemories.length, 0);
    f.chat.push({ mes: '删除后重写的第三层', gen_started: 'replacement-g3' });
    await f.summarizer.summarizeMessage(getAssistantMessages(f.chat).at(-1).messageId);
    assert.deepEqual(Object.values(f.remote.summaries).map(row => row.floor), [1, 2, 3]);
});

test('native save coalesces both edit events and reconciles the latest historical text once', async t => {
    const f = await runtimeFixture(t, { generating: false });
    await f.historyInterceptor(clone(f.chat), 10000, () => {}, 'normal');
    await idle(f);
    const retire = t.mock.method(f.store, 'discardTimelineFrom');
    const publications = f.publications.length;
    f.chat[2].mes = '第一次修订';
    f.handlers.get('edited')(2);
    f.handlers.get('updated')('2');
    f.chat[2].mes = '最后一次修订';
    f.handlers.get('edited')(2);
    f.handlers.get('updated')(2);
    assert.equal(retire.mock.callCount(), 0);
    f.runTimers();
    await settle();
    assert.deepEqual(retire.mock.calls.map(call => call.arguments[0]), [3]);
    assert.equal(f.publications.length - publications, 1);
    assert.deepEqual(Object.values(f.store.current().summaries).map(row => row.floor), [1, 2]);
    assert.deepEqual(f.store.current().checkpoints, []);
    assert.deepEqual(f.store.current().longMemories, []);
    await f.persistence.flush();
    assert.deepEqual(Object.values(f.remote.summaries).map(row => row.floor), [1, 2]);

    // An isolated update after an ordinary whitespace-only edit still runs,
    // but the latest content fingerprint already matches the observed slot.
    f.chat[2].mes += ' ';
    f.handlers.get('updated')(2);
    f.runTimers();
    assert.equal(retire.mock.callCount(), 1);

    const original = modules.getSummaryEntryAt(f.chat, 2);
    Object.assign(f.chat[2], { mes: '当前备选回复', gen_started: 'swipe-g3', swipe_id: 1,
        swipes: ['最后一次修订', '当前备选回复'], swipe_info: [{ gen_started: 'g2' }, { gen_started: 'swipe-g3' }] });
    f.handlers.get('swiped')(2);
    f.runTimers();
    const active = modules.getSummaryEntryAt(f.chat, 2);
    assert.equal(active.floor, original.floor);
    assert.notEqual(active.messageId, original.messageId);
    assert.ok(active.relatedMessageIds.includes(original.messageId));
    assert.deepEqual(retire.mock.calls.map(call => call.arguments[0]), [3, 3]);
});

test('a standalone user edit deferred during generation retires dependent memory after generation ends', async t => {
    const f = await runtimeFixture(t, { userTurn: true });
    const retire = t.mock.method(f.store, 'discardTimelineFrom');
    f.chat[2].mes = '修改此轮用户输入';
    f.handlers.get('edited')(2);
    f.runTimers();
    assert.equal(retire.mock.callCount(), 0);
    f.setGenerating(false);
    f.handlers.get('ended')();
    f.runTimers();
    assert.deepEqual(retire.mock.calls.map(call => call.arguments[0]), [3]);
    assert.deepEqual(Object.values(f.store.current().summaries).map(row => row.floor), [1]);
});

test('generation starting immediately after save checks the edited source before local history selection', async t => {
    const f = await runtimeFixture(t, { generating: false });
    const edited = getAssistantMessages(f.chat)[2];
    f.chat[2].mes = '生成前立即编辑历史';
    f.handlers.get('edited')(2);
    f.handlers.get('updated')(2);
    const retire = t.mock.method(f.store, 'discardTimelineFrom');
    f.setGenerating(true);
    await f.historyInterceptor(clone(f.chat), 10000, () => assert.fail('latest edit must not abort generation'), 'normal');
    assert.equal(f.store.getSummary(edited.messageId), null);
    f.runTimers();
    assert.deepEqual(retire.mock.calls.map(call => call.arguments[0]), [3]);
});

test('ordinary saves request one scoped refresh and one summary; switching and unloading clear queued edits', async t => {
    const f = await runtimeFixture(t, { generating: false });
    const render = t.mock.method(f.ui, 'queueMessageRender');
    const manager = t.mock.method(f.ui, 'queueManagerRender');
    f.handlers.get('updated')(3);
    f.handlers.get('edited')(3);
    f.runTimers();
    assert.deepEqual(render.mock.calls.map(call => call.arguments), [[3]]);
    assert.equal(manager.mock.callCount(), 0);

    f.updateSettings({ autoSummarize: true });
    f.updateSettings({ checkpointInterval: 10 });
    const summarize = t.mock.method(f.summarizer, 'summarizeMessage');
    f.handlers.get('edited')(1);
    f.handlers.get('updated')(1);
    f.runTimers();
    await f.summarizer.queue; await f.summarizer.waitForAutomaticBackfill();
    assert.equal(summarize.mock.callCount(), 1);
    assert.deepEqual(f.calls, ['Summary']);

    f.handlers.get('edited')(1);
    f.handlers.get('changed')();
    f.runTimers();
    f.handlers.get('updated')(1);
    f.onHotUnload();
    f.runTimers();
    assert.equal(summarize.mock.callCount(), 1);
});

test('the existing-memory repair callback retains a selected prefix and confirms its save', async t => {
    const f = await runtimeFixture(t, { generating: false });
    f.context.saveChat = f.context.saveMetadata;
    await f.historyInterceptor(clone(f.chat), 10000, () => {}, 'normal');
    await idle(f);
    await f.ui.callbacks.trimChatMemory(2);
    assert.deepEqual(Object.values(f.remote.summaries).map(row => row.floor), [1, 2]);
    assert.deepEqual(f.remote.checkpoints, []); assert.deepEqual(f.remote.longMemories, []);
    assert.equal(f.chat.length, 5);
});

test('invalid memory stays in cooldown across repeated sends and Rolling keeps its cap', async t => {
    const f = await runtimeFixture(t, { invalid: true });
    for (let i = 0; i < 3; i++) {
        const prompt = clone(f.chat);
        await f.historyInterceptor(prompt, 10000, assert.fail, 'normal');
        assert.deepEqual(prompt, f.chat.slice(-3));
        await idle(f);
        assert.equal(f.calls.length, 4);
    }
    assert.ok(f.summarizer.recovery.retryAt > Date.now());
    assert.equal(f.remote.checkpoints.length, 0); assert.equal(f.remote.longMemories.length, 0);
});

test('Rolling caps the request while the new chat memory is still loading', async t => {
    const f = await runtimeFixture(t), prompt = clone(f.chat);
    f.context.chatId = 'next-chat';
    await f.historyInterceptor(prompt, 10000, () => assert.fail('window selection must not abort'), 'normal');
    assert.deepEqual(prompt, f.chat.slice(-3));
    assert.equal(f.calls.length, 0);
    assert.equal(f.publications.at(-1), '');
});

test('manual summary mode excludes new replies outside the registered injection range', async t => {
    const f = await runtimeFixture(t);
    await f.historyInterceptor(clone(f.chat), 10000, assert.fail, 'normal');
    f.chat.push({ mes: '不应自动付费', gen_started: 'g6' });
    await idle(f);
    assert.deepEqual(f.calls, ['Summary', 'CP', 'Long']);
    assert.equal(f.store.getSummaryForEntry(getAssistantMessages(f.chat).at(-1)), null);
});

test('short history applies Summary replacements even with no removed rows or new frozen bytes', async t => {
    const f = await runtimeFixture(t, { shortHistory: true }), prompt = clone(f.chat), original = clone(f.chat);
    await f.historyInterceptor(prompt, 10000, () => assert.fail('short history must not abort'), 'normal');
    assert.deepEqual(f.calls, []);
    assert.equal(prompt[1].mes, original[1].mes);
    await idle(f);
    prompt.splice(0, prompt.length, ...clone(original));
    await f.historyInterceptor(prompt, 10000, assert.fail, 'normal');
    assert.equal(prompt.length, 5);
    assert.deepEqual(prompt.slice(0, 2).map(row => [row.extra.type, row.mes.split('\n')[0]]), [
        ['narrator', '[SUMMARY_STORY_1]'], ['narrator', '[SUMMARY_STORY_2]'],
    ]);
    assert.deepEqual(prompt.slice(2), original.slice(2));
    assert.equal(f.publications.at(-1), '');
    assert.deepEqual(f.chat, original);
    const frozen = f.store.current().injectionSnapshot;
    await f.historyInterceptor(clone(f.chat), 10000, () => assert.fail('short history must not abort'), 'normal');
    assert.equal(f.store.current().injectionSnapshot, frozen);
    assert.equal(f.calls.length, 3);
});

test('quiet background generations skip injection completion entirely', async t => {
    const f = await runtimeFixture(t), prompt = clone(f.chat), before = clone(prompt);
    await f.historyInterceptor(prompt, 10000, () => assert.fail('quiet hook must not abort'), 'quiet');
    assert.deepEqual(f.calls, []); assert.deepEqual(prompt, before);
});

test('source changes discard the late result without aborting a main request', async t => {
    const f = await runtimeFixture(t, { blocked: true });
    await f.historyInterceptor(clone(f.chat), 10000, assert.fail, 'normal');
    f.setGenerating(false); f.runTimers(); await settle();
    f.chat[1].mes = '另一条备选';
    f.hold.resolve();
    await f.summarizer.waitForAutomaticBackfill();
    assert.equal(Object.keys(f.remote.summaries).length, 4);
    assert.deepEqual(f.calls, ['Summary']);
    assert.equal(f.summarizer.aggregateDeferrals, 0);
});

test('late duplicate edit, received and swipe-deleted events schedule only one automatic summary for the same source', async t => {
    const f = await runtimeFixture(t, { generating: false });
    f.updateSettings({ autoSummarize: true });
    f.updateSettings({ checkpointInterval: 10 });
    const summarize = t.mock.method(f.summarizer, 'summarizeMessage');
    f.handlers.get('received')(1); f.runTimers(); await f.summarizer.queue; await f.summarizer.waitForAutomaticBackfill();
    f.handlers.get('edited')({ messageId: 1 }); f.runTimers(); await f.summarizer.queue; await f.summarizer.waitForAutomaticBackfill();
    f.handlers.get('updated')('1'); f.runTimers(); await f.summarizer.queue; await f.summarizer.waitForAutomaticBackfill();
    assert.equal(summarize.mock.callCount(), 1);
    const retire = t.mock.method(f.store, 'discardTimelineFrom');
    f.chat[1].mes = '被切换的另一条合成正文';
    f.handlers.get('swipeDeleted')({ messageId: 1, swipeId: 0, newSwipeId: 0 });
    f.runTimers(); await f.summarizer.queue; await f.summarizer.waitForAutomaticBackfill();
    assert.equal(summarize.mock.calls.filter(call => call.arguments[1].messageIndex === 1).length, 2);
    assert.equal(retire.mock.callCount(), 1);
});

test('world activation listener is gated by character tables and duplicate events cause one plugin refresh with no saves or model calls', async t => {
    const f = await runtimeFixture(t, { generating: false });
    f.ui.managerView = 'tables';
    const entries = [{ world: '合成人物书', uid: 1, key: ['医师'], comment: '医师', constant: false, content: '医师是一名女性，年龄十九岁。' }];
    const render = t.mock.method(f.ui, 'queueManagerRender');
    f.handlers.get('worldActivated')(entries);
    assert.equal(render.mock.callCount(), 0);
    f.store.setSummaryMode('advanced'); await settle(); await f.persistence.flush(); await settle();
    render.mock.resetCalls();
    const before = memoryContentDigest(f.store.current());
    f.handlers.get('worldActivated')(entries);
    const cached = f.ui.callbacks.getCharacterReferences().find(row => row.kind === 'world-info');
    for (let index = 0; index < 100; index++) f.handlers.get('worldActivated')([{ ...entries[0] }]);
    assert.equal(render.mock.callCount(), 1);
    assert.equal(f.ui.callbacks.getCharacterReferences().find(row => row.kind === 'world-info'), cached);
    assert.deepEqual(f.calls, []); assert.equal(memoryContentDigest(f.store.current()), before);
    f.handlers.get('changed')();
    assert.deepEqual(f.ui.callbacks.getCharacterReferences(), []);
});

test('verified chat load repairs summary, stage and long without new messages or a click', async t => {
    const f = await runtimeFixture(t, { generating: false });
    f.updateSettings({ autoSummarize: true });
    await f.refreshChatState({ serverLoaded: true });
    await f.summarizer.waitForAutomaticBackfill();
    assert.deepEqual(f.calls, ['Summary', 'CP', 'Long']);
    assert.equal(f.remote.longMemories.length, 1);
    f.remote.longMemories.length = 0;
    f.remote.checkpoints.length = 0;
    // A separate verified chat can already have all summaries but no aggregates.
    const saved = clone(f.remote);
    saved.chatId = JSON.stringify(['character', 'synthetic.png', 'ready']);
    f.context.chatId = 'ready';
    Object.assign(f.remote, saved);
    f.context.chatMetadata.cache_memory = clone(saved);
    await f.refreshChatState({ serverLoaded: true });
    await f.summarizer.waitForAutomaticBackfill();
    assert.deepEqual(f.calls, ['Summary', 'CP', 'Long', 'CP', 'Long']);
});

test('live replies save every final floor even without an end event, then repair older gaps and aggregates', async t => {
    const f = await runtimeFixture(t);
    f.updateSettings({ autoSummarize: true });
    const complete = t.mock.method(f.summarizer.apiClient, 'complete');
    f.chat.push({ mes: '游戏中的用户输入', is_user: true }, { mes: '未完成', gen_started: 'g6' });
    f.handlers.get('received')(6);
    f.runTimers();
    assert.deepEqual(f.calls, []);
    f.chat[6].mes = '第六层的最终正文';
    f.setGenerating(false);
    f.runTimers();
    await f.summarizer.queue;
    await f.summarizer.waitForAutomaticBackfill();
    assert.match(complete.mock.calls[0].arguments[0].userContent, /第六层的最终正文/);
    assert.match(complete.mock.calls[1].arguments[0].userContent, /运行时合成正文2/);
    assert.deepEqual(f.calls, ['Summary', 'Summary', 'CP', 'Long']);
    assert.equal(Object.keys(f.remote.summaries).length, 6);

    f.chat.push({ mes: '第七层的最终正文', gen_started: 'g7' });
    f.handlers.get('rendered')(7);
    f.runTimers();
    await f.summarizer.queue;
    await f.summarizer.waitForAutomaticBackfill();
    assert.equal(Object.keys(f.remote.summaries).length, 7);
    f.handlers.get('received')(7);
    f.handlers.get('ended')();
    f.runTimers();
    await f.summarizer.queue;
    await f.summarizer.waitForAutomaticBackfill();
    assert.equal(f.calls.filter(kind => kind === 'Summary').length, 3);
});

test('a new floor is queued once while an earlier automatic gap is still waiting for the model', async t => {
    const f = await runtimeFixture(t, { generating: false, blocked: true });
    f.updateSettings({ autoSummarize: true });
    f.summarizer.resumeAutomaticBackfill();
    await settle();
    assert.deepEqual(f.calls, ['Summary']);
    f.chat.push({ mes: '后台补齐时的新回复', gen_started: 'g6' });
    f.handlers.get('received')(5);
    f.handlers.get('ended')();
    f.runTimers();
    await settle();
    assert.deepEqual(f.calls, ['Summary']);
    f.hold.resolve();
    await f.summarizer.waitForAutomaticBackfill();
    assert.equal(f.remote.summaries[getAssistantMessages(f.chat).at(-1).messageId]?.status, 'frozen');
    assert.deepEqual(f.calls, ['Summary', 'Summary', 'CP', 'Long']);
});

test('an idle check for a streaming reply is cancelled when leaving the chat', async t => {
    const f = await runtimeFixture(t);
    f.updateSettings({ autoSummarize: true });
    f.handlers.get('received')(1);
    f.handlers.get('changed')();
    f.setGenerating(false);
    f.runTimers();
    assert.equal(f.summarizer.pendingSummaries.size, 0);
    assert.deepEqual(f.calls, []);
});

test('opening and each of four replies get separate summaries with automatic generation enabled', async t => {
    const f = await runtimeFixture(t);
    f.updateSettings({ autoSummarize: true, independentApi: false });
    await f.newChat('playing');
    f.setGenerating(false);
    f.runTimers();
    await f.summarizer.queue;
    await f.summarizer.waitForAutomaticBackfill();
    assert.deepEqual(Object.values(f.remote.summaries).map(row => row.floor), [0]);
    for (let turn = 1; turn <= 4; turn++) {
        f.setGenerating(true);
        f.chat.push({ is_user: true, mes: '用户输入' + turn }, { mes: '角色回复' + turn, gen_started: 'turn' + turn });
        f.handlers.get('received')(f.chat.length - 1);
        f.handlers.get('ended')();
        f.setGenerating(false);
        f.runTimers();
        await f.summarizer.queue;
        await f.summarizer.waitForAutomaticBackfill();
        assert.equal(f.calls.length, turn + 1);
        assert.equal(f.remote.summaries[getAssistantMessages(f.chat).at(-1).messageId]?.floor, turn);
    }
    assert.deepEqual(f.calls, Array(5).fill('Summary'));
});

test('same open chat with independent API off saves each reply, repairs a missed turn and catches up both aggregates', async t => {
    const f = await runtimeFixture(t);
    f.updateSettings({ autoSummarize: true, independentApi: false });
    const complete = f.summarizer.apiClient.complete;
    let failures = 0;
    f.summarizer.apiClient.complete = async request => {
        if (request.userContent.startsWith('[SUMMARY_SOURCE]\n同窗回复7') && failures < 1) {
            failures++;
            throw Object.assign(new Error('HTTP 503'), { status: 503 });
        }
        return complete(request);
    };
    for (let turn = 6; turn <= 10; turn++) {
        f.setGenerating(true);
        f.chat.push({ is_user: true, mes: '用户输入' + turn }, { mes: '同窗回复' + turn, gen_started: 'turn' + turn });
        f.handlers.get('received')(f.chat.length - 1);
        if (turn !== 8) f.handlers.get('ended')();
        f.setGenerating(false);
        f.runTimers();
        await f.summarizer.queue;
        await f.summarizer.waitForAutomaticBackfill();
        const latest = getAssistantMessages(f.chat).at(-1);
        if (turn === 7) {
            assert.equal(f.store.current().summaries[latest.messageId]?.status, 'failed');
            assert.equal(f.summarizer.recovery.attempts, 1);
            f.summarizer.recovery.retryAt = Date.now();
        } else {
            assert.equal(f.remote.summaries[latest.messageId]?.status, 'frozen');
            assert.equal(Object.values(f.remote.summaries).filter(row => row.frozen).length, turn);
        }
    }
    assert.equal(failures, 1);
    assert.equal(f.calls.filter(kind => kind === 'Summary').length, 6);
    assert.equal(f.remote.checkpoints.length, 2);
    assert.equal(f.remote.longMemories.length, 2);
    assert.equal(f.summarizer.getSettings().independentApi, false);
});

test('each generated memory and its Rolling snapshot share one verified native save, independent API off', async t => {
    const f = await runtimeFixture(t);
    const read = t.mock.method(f.persistence, 'readRemoteStore');
    const write = t.mock.method(f.context, 'saveMetadata');
    const patch = { autoSummarize: true, independentApi: false, longMemoryInterval: 50 };
    f.updateSettings(patch);
    const saves = f.saveSettingsDebounced.mock.callCount();
    f.updateSettings(patch);
    await f.ui.callbacks.persistSettings();
    for (const turn of [6, 7]) {
        f.setGenerating(true);
        f.chat.push({ mes: '用户输入' + turn, is_user: true }, { mes: '新的回复' + turn, gen_started: 'turn' + turn });
        f.handlers.get('received')(f.chat.length - 1);
        f.setGenerating(false);
        f.handlers.get('ended')();
        f.runTimers();
        await f.summarizer.queue;
        await f.summarizer.waitForAutomaticBackfill();
        await settle();
        const count = turn === 6 ? 3 : 4; // Turn 6 repairs floor 2 and the first checkpoint too.
        assert.equal(f.calls.length, count);
        assert.equal(write.mock.callCount(), count);
        assert.equal(read.mock.callCount(), count * 2);
        assert.equal(f.remote.injectionSnapshot.value, f.publications.at(-1));
        assert.equal(f.persistence.pending.size, 0);
        assert.equal(f.persistence.getState().state, 'confirmed');
        assert.equal(f.saveSettingsDebounced.mock.callCount(), saves);
    }
});

test('an unconfirmed generated snapshot cannot replace the active prompt', async t => {
    const f = await runtimeFixture(t, { generating: false });
    const before = f.publications.at(-1);
    const entry = getAssistantMessages(f.chat)[1];
    t.mock.method(f.context, 'saveMetadata', async () => {
        assert.equal(f.publications.at(-1), before);
        throw new Error('write rejected');
    });
    await assert.rejects(f.summarizer.summarizeMessage(entry.messageId), { code: 'SAVE_UNCONFIRMED' });
    assert.equal(f.publications.at(-1), before);
    assert.equal(f.store.getSummary(entry.messageId), null);
    assert.equal(f.persistence.pending.size, 1);
});

test('a stalled save cannot publish a draft or hold a new prompt, and confirmation leaves the prompt pinned', async t => {
    const f = await runtimeFixture(t, { generating: false });
    const hold = gate(), started = gate(), save = f.context.saveMetadata;
    f.context.saveMetadata = async () => { started.resolve(); await hold.promise; await save(); };
    f.updateSettings({ autoSummarize: true });
    const pending = f.summarizer.resumeAutomaticBackfill();
    await started.promise;
    f.setGenerating(true);
    const prompt = clone(f.chat);
    assert.equal(f.historyInterceptor(prompt, 10000, assert.fail, 'normal'), undefined);
    const published = f.publications.at(-1);
    assert.doesNotMatch(published, /信使确认明天送信/);
    assert.deepEqual(prompt, f.chat.slice(-3));
    hold.resolve(); await pending;
    assert.equal(f.publications.at(-1), published);
    assert.equal(f.remote.checkpoints.length, 0);
    await idle(f);
    assert.match(f.publications.at(-1), /信使确认明天送信/);
    assert.equal(f.remote.longMemories.length, 1);
});

test('hidden/offline gaps resume after verification, disabling cancels the memory controller only', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const f = await runtimeFixture(t, { blocked: true, generating: false });
    f.updateSettings({ autoSummarize: true });
    f.document.visibilityState = 'hidden'; f.document.dispatchEvent(new Event('visibilitychange'));
    f.window.navigator.onLine = false; f.window.dispatchEvent(new Event('offline'));
    await f.historyInterceptor(clone(f.chat), 10000, assert.fail, 'normal');
    f.runTimers(); await settle();
    assert.deepEqual(f.calls, []);
    f.document.visibilityState = 'visible'; f.document.dispatchEvent(new Event('visibilitychange'));
    f.window.navigator.onLine = true; f.window.dispatchEvent(new Event('online'));
    t.mock.timers.tick(5000);
    f.runTimers(); await settle(); await settle();
    assert.deepEqual(f.calls, ['Summary']);
    const pending = f.summarizer.waitForAutomaticBackfill();
    f.updateSettings({ enabled: false });
    await pending;
    assert.equal(f.summarizer.automaticBackfill, null);
    assert.equal(f.summarizer.pendingSummaries.size, 0);
    assert.equal(Object.keys(f.remote.summaries).length, 4);
});

test('120s memory request and 1500 gaps never put a scan, save or model call in the synchronous interceptor', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const f = await runtimeFixture(t, { blocked: true, generating: false });
    f.updateSettings({ autoSummarize: true });
    const pending = f.summarizer.resumeAutomaticBackfill();
    await settle();
    assert.deepEqual(f.calls, ['Summary']);
    setTimeout(f.hold.resolve, 120000);
    f.setGenerating(true);
    for (let i = 0; i < 1500; i++) f.chat.push({ mes: '未总结正文' + i, gen_started: 'gap' + i });
    const scan = t.mock.method(f.summarizer, 'getMissingMemoryPlan');
    const save = t.mock.method(f.persistence, 'enqueue');
    const project = t.mock.method(f.store, 'effectiveStore');
    for (const type of ['normal', 'swipe', 'regenerate', 'continue']) {
        f.handlers.get('started')(type);
        const prompt = clone(f.chat);
        assert.equal(f.historyInterceptor(prompt, 8000, assert.fail, type), undefined);
        assert.deepEqual(prompt, f.chat.slice(-3));
        t.mock.timers.tick(29999);
    }
    assert.equal(scan.mock.callCount(), 0);
    assert.equal(save.mock.callCount(), 0);
    assert.equal(project.mock.callCount(), 1);
    assert.deepEqual(f.calls, ['Summary']);
    t.mock.timers.tick(4);
    await pending;
    assert.deepEqual(f.calls, ['Summary']);
    assert.ok(f.remote.summaries[getAssistantMessages(f.chat)[1].messageId]);
});

test('a swipe during a stalled save retires the invisible candidate as well as the published suffix', async t => {
    const f = await runtimeFixture(t, { generating: false });
    const hold = gate(), start = gate(), save = f.context.saveMetadata;
    f.context.saveMetadata = async () => { start.resolve(); await hold.promise; await save(); };
    f.updateSettings({ autoSummarize: true });
    const task = f.summarizer.resumeAutomaticBackfill();
    await start.promise;
    const old = getAssistantMessages(f.chat)[1];
    Object.assign(f.chat[1], { mes: '完全不同的备选', swipe_id: 1, gen_started: 'new' });
    f.handlers.get('swiped')(1);
    f.setGenerating(true);
    f.historyInterceptor(clone(f.chat), 8000, assert.fail, 'swipe');
    hold.resolve();
    await task;
    await f.persistence.flush();
    assert.equal(f.remote.summaries[old.messageId], undefined);
    assert.equal(f.store.getSummary(old.messageId), null);
    assert.doesNotMatch(f.publications.at(-1), /信使确认明天送信/);
});

test('sparse TT history clears stale publication and still caps Rolling without starting repair', async t => {
    const f = await runtimeFixture(t);
    const prompt = clone(f.chat.slice(1));
    f.chat[0] = null;
    f.historyInterceptor(prompt, 8000, assert.fail, 'normal');
    assert.deepEqual(prompt, f.chat.slice(-3));
    assert.equal(f.publications.at(-1), '');
    assert.deepEqual(f.calls, []);
});

test('a memory timeout during a new prompt never aborts the host or restarts on native stop', async t => {
    const f = await runtimeFixture(t, { generating: false });
    f.updateSettings({ autoSummarize: true });
    let sends = 0;
    f.summarizer.apiClient.complete = async () => {
        sends++;
        await f.hold.promise;
        throw Object.assign(new Error('timeout'), { code: 'REQUEST_TIMEOUT' });
    };
    const task = f.summarizer.resumeAutomaticBackfill();
    await settle();
    f.setGenerating(true);
    f.handlers.get('started')('normal');
    const prompt = clone(f.chat);
    assert.equal(f.historyInterceptor(prompt, 8000, assert.fail, 'normal'), undefined);
    assert.deepEqual(prompt, f.chat.slice(-3));
    f.hold.resolve();
    await task;
    f.handlers.get('stopped')();
    await idle(f);
    assert.equal(sends, 1);
    assert.equal(f.summarizer.recovery.attempts, 1);
    assert.equal(f.store.getSummaryForEntry(getAssistantMessages(f.chat)[1]).status, 'failed');
    assert.deepEqual(f.summarizer.getMissingMemoryPlan().summaries.map(row => row.floor), [2]);
    const next = clone(f.chat);
    f.historyInterceptor(next, 8000, assert.fail, 'continue');
    assert.deepEqual(next, f.chat.slice(-3));
    assert.doesNotMatch(f.publications.at(-1), /生成失败|timeout/);
});
