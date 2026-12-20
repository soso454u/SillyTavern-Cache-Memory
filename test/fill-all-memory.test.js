import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryStore } from '../src/memory-store.js';
import { MemorySummarizer } from '../src/summarizer.js';
import { normalizeSettings } from '../src/defaults.js';
import { getAssistantMessages } from '../src/utils.js';
import { CacheMemoryUI } from '../src/ui.js';

function fixture(count = 208) {
    const chat = Array.from({ length: count }, (_, i) => ({ name: 'A', mes: `正文${i + 1}`, gen_started: `g${i}` }));
    const metadata = {};
    const store = new MemoryStore({ getChatId: () => 'a', getMetadata: () => metadata, saveMetadata() {} });
    for (const entry of getAssistantMessages(chat)) store.current().summaries[entry.messageId] = {
        messageId: entry.messageId, floor: entry.floor, messageIndex: entry.messageIndex, sourceFingerprint: entry.fingerprint,
        sourceContentFingerprint: entry.contentFingerprint, sourceValidity: 'valid', event: `原摘要${entry.floor}`, status: 'frozen', frozen: true,
    };
    const calls = [];
    const summarizer = new MemorySummarizer({ store, getChat: () => chat, getSettings: () => normalizeSettings(),
        apiClient: { complete: async request => {
            const type = request.systemPrompt.includes('[CHECKPOINT]') ? 'Checkpoint' : request.systemPrompt.includes('[LONG_MEMORY]') ? 'Long Memory' : 'Summary';
            calls.push(type);
            return { content: type === 'Checkpoint' ? '[CHECKPOINT]\n[Current State]\n阶段内容'
                : type === 'Long Memory' ? '[STORY_ARC]\n已保存阶段的剧情整合。\n[LONG_MEMORY]\n无\n[UPDATED_FACTS]\n无\n[RETIRED_FACTS]\n无' : '[SUMMARY]\n[Title]\n补齐\n[Event]\n补齐内容\n[KEEP]\n无' };
        } } });
    const checkpoint = start => store.addCheckpoint({ id: `cp-${start}`, startFloor: start, endFloor: start + 4, content: `原阶段${start}`, status: 'frozen', frozen: true });
    const long = start => store.addLongMemory({ id: `long-${start}`, startFloor: start, endFloor: start + 49, content: `原长期${start}`, status: 'frozen', frozen: true });
    return { chat, store, summarizer, calls, checkpoint, long };
}

test('208 floors fills exactly 17 missing checkpoints and 3 long memories and preserves existing frozen content', async () => {
    const f = fixture();
    for (let start = 1; start <= 120; start += 5) f.checkpoint(start);
    f.long(1);
    const before = structuredClone(f.store.current());
    const result = await f.summarizer.fillMissingMemories();
    assert.equal(result.created, 20); assert.equal(result.failed, 0);
    assert.equal(f.store.current().checkpoints.length, 41); assert.equal(f.store.current().longMemories.length, 4);
    assert.deepEqual(f.calls, [...Array(17).fill('Checkpoint'), ...Array(3).fill('Long Memory')]);
    assert.deepEqual(f.store.current().summaries, before.summaries);
    for (const row of before.checkpoints) assert.deepEqual(f.store.current().checkpoints.find(item => item.id === row.id), row);
    assert.deepEqual(f.store.current().longMemories.find(item => item.id === 'long-1'), before.longMemories[0]);
    assert.equal((await f.summarizer.fillMissingMemories()).created, 0); assert.equal(f.calls.length, 20);
});

test('missing and failed summaries precede aggregates; earlier holes are filled even with later long memories', async () => {
    const f = fixture(102), entries = getAssistantMessages(f.chat);
    delete f.store.current().summaries[entries[0].messageId];
    Object.assign(f.store.current().summaries[entries[1].messageId], { status: 'failed', frozen: false, error: 'Unauthorized' });
    for (let start = 1; start <= 100; start += 5) if (start !== 1) f.checkpoint(start);
    f.long(51);
    const result = await f.summarizer.fillMissingMemories();
    assert.equal(result.created, 4); assert.equal(result.failed, 0);
    assert.deepEqual(f.calls, ['Summary', 'Summary', 'Checkpoint', 'Long Memory']);
    assert.equal(f.store.current().longMemories.find(item => item.startFloor === 51).content, '原长期51');
    assert.ok(f.store.current().longMemories.some(item => item.startFloor === 1 && item.endFloor === 50));
});

test('saved floor memory survives ID drift, while explicit regeneration still replaces it', async () => {
    const f = fixture(1), entry = getAssistantMessages(f.chat)[0];
    const old = f.store.current().summaries[entry.messageId];
    delete f.store.current().summaries[entry.messageId];
    f.store.current().summaries['old-swipe'] = { ...old, messageId: 'old-swipe', event: '旧 Swipe 摘要' };

    const before = structuredClone(f.store.current());
    assert.deepEqual(f.summarizer.getMissingMemoryPlan().summaries, []);
    const result = await f.summarizer.fillMissingMemories();
    assert.equal(result.created, 0);
    await f.summarizer.summarizeLatest();
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.store.current(), before);
    await f.summarizer.summarizeMessage(entry.messageId, { overwrite: true, deferAggregates: true });
    assert.deepEqual(f.calls, ['Summary']);
    assert.equal(f.store.getSummary(entry.messageId).event, '补齐内容');
    assert.equal(f.store.getSummary('old-swipe'), null);
});

test('209 floors with complete checkpoints can explicitly generate all four missing long memories', async () => {
    const f = fixture(209);
    for (let start = 1; start <= 205; start += 5) f.checkpoint(start);
    const result = await f.summarizer.fillMissingMemories({ onlyLong: true });
    assert.equal(result.failed, 0); assert.equal(result.created, 4);
    assert.deepEqual(f.calls, Array(4).fill('Long Memory'));
    assert.deepEqual(f.store.current().longMemories.map(row => [row.startFloor, row.endFloor]), [[1, 50], [51, 100], [101, 150], [151, 200]]);
    assert.equal(f.summarizer.getMissingMemoryPlan({ onlyLong: true }).longMemories.length, 0);
});

test('long-only completion leaves unrelated recent missing summaries and checkpoints untouched', async () => {
    const f = fixture(110), entry = getAssistantMessages(f.chat).at(-1);
    delete f.store.current().summaries[entry.messageId];
    for (let start = 1; start <= 100; start += 5) f.checkpoint(start);
    const result = await f.summarizer.fillMissingMemories({ onlyLong: true });
    assert.equal(result.created, 2); assert.equal(result.failed, 0);
    assert.deepEqual(f.calls, ['Long Memory', 'Long Memory']);
    assert.equal(f.store.getSummary(entry.messageId), null); assert.equal(f.store.current().checkpoints.length, 20);
});

test('authorization and unconfirmed saves stop the chain without calling downstream models', async () => {
    const f = fixture(50), entries = getAssistantMessages(f.chat);
    delete f.store.current().summaries[entries[0].messageId];
    let calls = 0;
    f.summarizer.apiClient.complete = async () => { calls++; throw new Error('Unauthorized'); };
    let result = await f.summarizer.fillMissingMemories();
    assert.equal(result.failed, 1); assert.match(result.errors[0], /Unauthorized/); assert.equal(calls, 1);
    assert.equal(f.store.current().checkpoints.length, 0); assert.equal(f.summarizer.aggregateDeferrals, 0);
    const g = fixture(50);
    g.summarizer.flushMemory = async () => ({ state: 'failed', detail: '服务器超时' });
    result = await g.summarizer.fillMissingMemories();
    assert.equal(result.failed, 1); assert.match(result.errors[0], /服务器超时/); assert.deepEqual(g.calls, ['Checkpoint']);
});

test('safe stop or a chat revision change prevents committing late generated content', async () => {
    for (const switchChat of [false, true]) {
        const f = fixture(50), controller = new AbortController();
        f.summarizer.apiClient.complete = async () => {
            if (switchChat) f.summarizer.invalidateContext(); else controller.abort();
            return { content: '[CHECKPOINT]\n[Current State]\n迟到内容' };
        };
        await assert.rejects(f.summarizer.fillMissingMemories({ signal: controller.signal }), { code: switchChat ? 'CHAT_CHANGED' : 'REQUEST_ABORTED' });
        assert.equal(f.store.current().checkpoints.length, 0); assert.equal(f.summarizer.aggregateDeferrals, 0);
    }
});

test('one-click UI does not require an uploaded record before filling memory and releases its stop control', async () => {
    const f = fixture(5); let reads = 0;
    const ui = Object.assign(Object.create(CacheMemoryUI.prototype), { store: f.store, summarizer: f.summarizer,
        persistence: { epoch: 1, reread: async () => { reads++; return { state: 'failed', detail: '尚未上传' }; } },
        missingCheckpointRunId: 0, missingCheckpointState: { status: 'idle' },
        renderManager() {}, renderMessageMemories() {}, showTaskProgress() {},
    });
    await ui.handleManagerClick({ target: { closest: selector => selector === '[data-fill-all-memories]' ? {} : null } });
    assert.equal(reads, 0); assert.equal(ui.missingCheckpointState.status, 'completed');
    assert.equal(ui.missingCheckpointState.created, 1); assert.equal(ui.missingCheckpointController, null);
});

function manualBatch() {
    const f = fixture(5);
    const settings = normalizeSettings({ independentApi: false });
    const notices = [];
    f.summarizer.getSettings = () => settings;
    f.summarizer.retryDelay = async () => {};
    const ui = Object.assign(Object.create(CacheMemoryUI.prototype), {
        store: f.store, summarizer: f.summarizer, getSettings: () => settings,
        missingCheckpointRunId: 0, missingCheckpointState: { status: 'idle' },
        renderManager() {}, renderMessageMemories() {}, queueManagerRender() {},
        setStatus: (state, text) => notices.push({ state, text }),
    });
    f.summarizer.onStatus = ui.setStatus;
    return { ...f, ui, notices };
}

test('one-click completion reports a retry for new gaps with zero failures and limits it to that batch', async t => {
    const f = manualBatch();
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const complete = f.summarizer.apiClient.complete;
    f.summarizer.apiClient.complete = async request => {
        f.chat.push({ mes: '补全中新增', gen_started: 'g6' }, { mes: '补全中新增二', gen_started: 'g7' });
        return complete(request);
    };
    await f.ui.startMissingMemoryBackfill();
    assert.equal(f.ui.missingCheckpointState.failed, 0);
    assert.equal(f.notices.at(-1).state, 'warning');
    assert.match(f.notices.at(-1).text, /仍有 2 条记忆未补齐.*1 分钟.*自动重试.*1\/3/);
    f.summarizer.apiClient.complete = complete;
    f.chat.push({ mes: '之后的新楼层', gen_started: 'g8' });
    await f.summarizer.resumeAutomaticBackfill();
    assert.deepEqual(f.calls, ['Checkpoint']);
    now += 60000;
    await f.summarizer.resumeAutomaticBackfill();
    assert.deepEqual(f.calls, ['Checkpoint', 'Summary', 'Summary']);
    assert.deepEqual(f.summarizer.getMissingMemoryPlan().summaries.map(row => row.floor), [8]);
    assert.equal(f.summarizer.canResumeBackfill(), false);
    assert.equal(f.summarizer.recovery, null);
});

test('temporary failure schedules a retry that can be stopped, credentials pause immediately', async t => {
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    for (const status of [503, 401]) {
        const f = manualBatch();
        let calls = 0;
        f.summarizer.apiClient.complete = async () => { calls++; throw Object.assign(new Error('HTTP ' + status), { status }); };
        await f.ui.startMissingMemoryBackfill();
        if (status === 503) {
            assert.match(f.notices.at(-1).text, /自动重试/);
            await f.ui.handleManagerClick({ target: { closest: selector => selector === '[data-cancel-missing-checkpoints]' ? {} : null } });
            assert.equal(f.summarizer.recovery.stopped, true);
        } else {
            assert.match(f.notices.at(-1).text, /已暂停.*密钥/);
            assert.doesNotMatch(f.notices.at(-1).text, /自动重试/);
        }
        now += 60000;
        await f.summarizer.resumeAutomaticBackfill();
        assert.equal(calls, status === 503 ? 4 : 1);
    }
});
