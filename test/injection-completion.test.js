import test from 'node:test';
import assert from 'node:assert/strict';
import { MemorySummarizer } from '../src/summarizer.js';
import { MemoryStore } from '../src/memory-store.js';
import { normalizeSettings } from '../src/defaults.js';
import { getAssistantMessages } from '../src/utils.js';
import { CacheMemoryUI } from '../src/ui.js';

const settle = () => new Promise(resolve => setImmediate(resolve));
function gate() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }
function fixture(count = 154) {
    const chat = Array.from({ length: count }, (_, i) => ({ mes: `注入测试正文${i + 1}`, gen_started: `g${i}` }));
    const metadata = {}, settings = normalizeSettings(), calls = [], statuses = [], waits = [];
    const store = new MemoryStore({ getMetadata: () => metadata, getChatId: () => 'injection-chat', saveMetadata() {} });
    const summarizer = new MemorySummarizer({ store, getChat: () => chat, getSettings: () => settings,
        retryDelay: async ms => waits.push(ms), onStatus: (...args) => statuses.push(args),
        apiClient: { complete: async request => {
            const kind = request.userContent.startsWith('[PREVIOUS_CONTEXT]') ? 'CP' : request.userContent.startsWith('[EXISTING_LONG_FACTS]') ? 'Long' : 'Summary';
            calls.push({ kind, request });
            return { content: { Summary: '[SUMMARY]\n[Event]\n信使交信，医师约定明天答复。', CP: '[CHECKPOINT]\n[Stage Story]\n信使与医师确立通信约定。',
                Long: '[STORY_ARC]\n两人经过多次通信建立合作，医师最后如期答复。\n[LONG_MEMORY]\n无' }[kind] };
        } } });
    for (const entry of getAssistantMessages(chat)) store.addSummary({ floor: entry.floor, messageIndex: entry.messageIndex, messageId: entry.messageId,
        sourceContentFingerprint: entry.contentFingerprint, sourceFingerprint: entry.fingerprint, event: `原摘要${entry.floor}`, status: 'frozen' });
    for (let start = 1; start + 4 <= count; start += 5) store.addCheckpoint({ id: `cp-${start}`, startFloor: start, endFloor: start + 4, content: `原阶段${start}`, status: 'frozen' });
    for (let start = 1; start + 49 <= count; start += 50) store.addLongMemory({ id: `long-${start}`, startFloor: start, endFloor: start + 49, content: `原长期${start}`, status: 'frozen' });
    const drop = floor => delete store.current().summaries[getAssistantMessages(chat)[floor - 1].messageId];
    return { chat, settings, store, summarizer, calls, statuses, waits, drop };
}
function gaps(f) {
    f.drop(150); f.drop(154);
    f.store.current().checkpoints = f.store.current().checkpoints.filter(row => row.startFloor !== 146);
    f.store.current().longMemories = f.store.current().longMemories.filter(row => row.startFloor !== 101);
}

function resume(f) {
    f.summarizer.requestInjectionBackfill(f.chat.length - 1);
    return f.summarizer.resumeAutomaticBackfill();
}

test('154-floor screenshot: background fills missing Summary, CP and Long in dependency order', async () => {
    const f = fixture(); gaps(f); const before = structuredClone(f.store.current());
    const result = await resume(f);
    assert.equal(result.created, 4); assert.equal(result.remaining, 0);
    assert.deepEqual(f.calls.map(call => call.kind), ['Summary', 'Summary', 'CP', 'Long']);
    assert.equal(Object.keys(f.store.current().summaries).length, 154);
    assert.equal(f.store.current().checkpoints.length, 30); assert.equal(f.store.current().longMemories.length, 3);
    for (const row of Object.values(before.summaries)) assert.deepEqual(f.store.getSummary(row.messageId), row);
    assert.deepEqual(f.store.current().checkpoints.slice(0, 29), before.checkpoints);
    assert.deepEqual(f.store.current().longMemories.slice(0, 2), before.longMemories);
    assert.equal(f.summarizer.automaticBackfill, null);
});

test('complete memory is a read-only no-op on repeated injections', async () => {
    const f = fixture(), before = structuredClone(f.store.current());
    for (let i = 0; i < 3; i++) assert.equal(await resume(f), null);
    assert.deepEqual(f.calls, []); assert.deepEqual(f.store.current(), before);
});

test('concurrent injection requests share one fill, then a later injection rescans for new gaps', async () => {
    const f = fixture(2), hold = gate(), complete = f.summarizer.apiClient.complete;
    f.drop(1);
    f.summarizer.apiClient.complete = async request => { await hold.promise; return complete(request); };
    const first = resume(f), second = resume(f);
    assert.equal(first, second); await settle();
    hold.resolve(); await Promise.all([first, second]); assert.equal(f.calls.length, 1);
    f.drop(2); await resume(f); assert.equal(f.calls.length, 2);
});

test('an exhausted content failure waits for cooldown despite repeated injection requests', async () => {
    const f = fixture(2), complete = f.summarizer.apiClient.complete; f.drop(1);
    let failures = 0;
    f.summarizer.apiClient.complete = async () => { failures++; return { content: '[SUMMARY]\n[Event]\n无' }; };
    const first = await resume(f);
    assert.equal(first.remaining, 1); assert.equal(first.failed, 1); assert.equal(failures, 4);
    assert.deepEqual(f.waits, [2000, 5000, 10000]);
    assert.equal(await resume(f), undefined);
    f.summarizer.recovery.retryAt = Date.now();
    f.summarizer.apiClient.complete = complete;
    assert.equal((await resume(f)).remaining, 0);
    assert.equal(f.calls.length, 1);
});

test('manual-summary mode still fills at injection; disabled plugin/API/injection does not request models', async () => {
    const f = fixture(2); f.drop(1); f.settings.autoSummarize = false;
    assert.equal((await resume(f)).created, 1);
    for (const patch of [{ enabled: false }, { independentApi: false }, { injectionMode: 'none' }]) {
        const disabled = fixture(2); disabled.drop(1); Object.assign(disabled.settings, { autoSummarize: false }, patch);
        assert.equal(await resume(disabled), null);
        assert.deepEqual(disabled.calls, []);
    }
});

test('pending summaries settle before checking gaps so an already generated floor is not regenerated', async () => {
    const f = fixture(2), complete = f.summarizer.apiClient.complete, hold = gate(); f.drop(1);
    f.summarizer.apiClient.complete = async request => { await hold.promise; return complete(request); };
    const summary = f.summarizer.summarizeMessage(getAssistantMessages(f.chat)[0].messageId, { deferAggregates: true });
    const injection = resume(f); await settle(); hold.resolve();
    await Promise.all([summary, injection]); assert.equal(f.calls.length, 1);
});

test('automatic cancellation releases queued work without cancelling the manual queue', async () => {
    const f = fixture(2), queued = gate(); f.drop(1); f.summarizer.queue = queued.promise;
    const pending = resume(f); await settle(); f.summarizer.pauseAutomaticBackfill();
    queued.resolve(); await pending;
    assert.deepEqual(f.calls, []); assert.equal(f.summarizer.automaticBackfill, null);
    const g = fixture(2); g.drop(1); let calls = 0;
    g.summarizer.apiClient.complete = async () => { calls++; return { content: '[SUMMARY]\\n[Event]\\n无' }; };
    g.summarizer.retryDelay = async () => g.summarizer.invalidateContext();
    await resume(g);
    assert.equal(calls, 1); assert.equal(g.summarizer.automaticBackfill, null);
});

for (const kind of ['assistant', 'user']) test(kind + ' edits while queued discard stale work', async () => {
    const f = fixture(2), queued = gate(); f.drop(1); f.summarizer.queue = queued.promise;
    if (kind === 'user') f.chat.unshift({ mes: '原用户输入', is_user: true });
    const pending = resume(f); await settle();
    f.chat[0].mes = '更改后的正文'; queued.resolve();
    await pending; assert.deepEqual(f.calls, []);
});

test('manual reinjection publishes immediately and registers repair separately', async () => {
    const f = fixture(2), calls = [], statuses = [];
    const ui = new CacheMemoryUI({ store: f.store, prepareInjection: () => calls.push('register'),
        updateInjection: reason => calls.push(reason) });
    ui.setManagerActionStatus = (...args) => statuses.push(args); ui.renderManager = () => {};
    await ui.performManagerClick({ target: { closest: selector => selector === '[data-reinject]' ? {} : null } });
    assert.deepEqual(calls, ['register', 'manual reinject']); assert.equal(statuses.at(-1)[0], 'success');
});

test('conflicts and active manual backfills do not start competing model requests', async () => {
    const f = fixture(2); f.drop(1); f.summarizer.getPersistenceState = () => ({ state: 'conflict' });
    assert.equal(await resume(f), null);
    f.summarizer.getPersistenceState = () => ({}); f.summarizer.aggregateDeferrals++;
    assert.equal(await resume(f), null); assert.deepEqual(f.calls, []);
});

test('incomplete history never leaks a background task or calls the model', async () => {
    const f = fixture(3);
    f.chat[1] = null;
    await resume(f);
    assert.equal(f.summarizer.automaticBackfill, null);
    assert.equal(f.summarizer.backfillController, null);
    assert.deepEqual(f.calls, []);
});

test('manual fill and an automatic scan of the same stage share one paid request', async () => {
    const f = fixture(5), hold = gate(), started = gate();
    f.store.current().checkpoints = [];
    const complete = f.summarizer.apiClient.complete;
    f.summarizer.apiClient.complete = async request => {
        started.resolve();
        await hold.promise;
        return complete(request);
    };
    const automatic = resume(f);
    await started.promise;
    const manual = f.summarizer.fillMissingMemories();
    hold.resolve();
    await Promise.all([automatic, manual]);
    assert.deepEqual(f.calls.map(call => call.kind), ['CP']);
    assert.equal(f.store.current().checkpoints.length, 1);
    assert.equal(f.summarizer.aggregateDeferrals, 0);
});

test('a queued manual overwrite cannot replace a newer manual edit', async () => {
    const f = fixture(2), hold = gate(), entry = getAssistantMessages(f.chat)[0];
    f.summarizer.queue = hold.promise;
    const pending = f.summarizer.summarizeMessage(entry.messageId, { overwrite: true });
    f.store.updateSummary(entry.messageId, { event: '用户确认的修正' });
    hold.resolve();
    await assert.rejects(pending, { code: 'SOURCE_CHANGED' });
    assert.equal(f.store.getSummary(entry.messageId).event, '用户确认的修正');
    assert.deepEqual(f.calls, []);
});
