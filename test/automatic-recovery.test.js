import test from 'node:test';
import assert from 'node:assert/strict';
import { MemorySummarizer, parseFloorSummary } from '../src/summarizer.js';
import { MemoryStore } from '../src/memory-store.js';
import { normalizeSettings } from '../src/defaults.js';
import { getAssistantMessages } from '../src/utils.js';
import { prepareMemoryResponse } from '../src/response-cleanup.js';
import { RETRY_DELAYS } from '../src/retry.js';

const summary = '[SUMMARY]\n[Event]\n信使把信交给医师，两人约定天亮前见面。';
const checkpoint = '[CHECKPOINT]\n[Stage Story]\n信使交信后离开，医师留下等待。';
const long = '[STORY_ARC]\n信使与医师建立通信约定，后来如期会面。\n[LONG_MEMORY]\n无';
function fixture(count = 1) {
    const chat = Array.from({ length: count }, (_, i) => ({ mes: `合成正文${i + 1}`, gen_started: `g${i}` }));
    const metadata = {}, waits = [], calls = [], statuses = [], settings = normalizeSettings();
    const store = new MemoryStore({ getChatId: () => 'recovery-chat', getMetadata: () => metadata, saveMetadata() {} });
    const summarizer = new MemorySummarizer({ store, getChat: () => chat, getSettings: () => settings,
        retryDelay: async ms => waits.push(ms), onStatus: (...args) => statuses.push(args),
        apiClient: { complete: async request => {
            const kind = request.userContent.startsWith('[PREVIOUS_CONTEXT]') ? 'Checkpoint'
                : request.userContent.startsWith('[EXISTING_LONG_FACTS]') ? 'Long' : 'Summary';
            calls.push({ kind, request });
            return { content: { Summary: summary, Checkpoint: checkpoint, Long: long }[kind] };
        } } });
    const seedSummaries = () => {
        for (const entry of getAssistantMessages(chat)) store.addSummary({
            messageId: entry.messageId, floor: entry.floor, messageIndex: entry.messageIndex,
            sourceFingerprint: entry.fingerprint, sourceContentFingerprint: entry.contentFingerprint,
            event: `原摘要${entry.floor}`, frozen: true, status: 'frozen',
        });
    };
    return { chat, store, summarizer, waits, calls, statuses, settings, seedSummaries };
}

for (const stage of ['Summary', 'Checkpoint', 'Long']) {
    test(`${stage}: invalid responses retry and share the network retry budget`, async () => {
        const f = fixture(5);
        if (stage !== 'Summary') f.seedSummaries();
        if (stage === 'Long') f.store.addCheckpoint({ id: 'cp-1', startFloor: 1, endFloor: 5, content: checkpoint, frozen: true, status: 'frozen' });
        let attempts = 0;
        f.summarizer.apiClient.complete = async () => {
            attempts++;
            if (attempts === 1) throw Object.assign(new Error('HTTP 503'), { status: 503 });
            return { content: attempts < 4 ? '[Title]\n只有标题' : { Summary: summary, Checkpoint: checkpoint, Long: long }[stage] };
        };
        const result = stage === 'Summary' ? await f.summarizer.summarizeMessage(getAssistantMessages(f.chat)[0].messageId, { deferAggregates: true })
            : stage === 'Checkpoint' ? await f.summarizer.generateCheckpoint(1, 5)
                : await f.summarizer.generateLongMemory(f.store.current().checkpoints);
        assert.equal(result.status, 'frozen'); assert.equal(attempts, 4);
        assert.deepEqual(f.waits, RETRY_DELAYS); assert.equal(f.summarizer.unsavedResponses.size, 0);
    });

    test(`${stage}: unconfirmed saves reuse the validated output without another model call`, async () => {
        const f = fixture(5); if (stage !== 'Summary') f.seedSummaries();
        if (stage === 'Long') f.store.addCheckpoint({ id: 'cp-1', startFloor: 1, endFloor: 5, content: checkpoint, status: 'frozen' });
        const generate = () => stage === 'Summary' ? f.summarizer.summarizeMessage(getAssistantMessages(f.chat)[0].messageId, { deferAggregates: true })
            : stage === 'Checkpoint' ? f.summarizer.generateCheckpoint(1, 5) : f.summarizer.generateLongMemory(f.store.current().checkpoints);
        f.summarizer.commitMemory = async () => { throw Object.assign(new Error('保存未确认'), { code: 'SAVE_UNCONFIRMED' }); };
        await assert.rejects(generate(), { code: 'SAVE_UNCONFIRMED' });
        assert.equal(f.calls.length, 1); assert.equal(f.summarizer.unsavedResponses.size, 1);
        f.summarizer.commitMemory = async mutate => mutate();
        await generate(); assert.equal(f.calls.length, 1); assert.equal(f.summarizer.unsavedResponses.size, 0);
    });
}

test('minor marker deviations keep real events without another request', () => {
    for (const text of ['[Event]\n医师收下信件。', '**[SUMMARY]**\n### [Event]: 医师收下信件。', '【summary】\n［event］：医师收下信件。']) {
        const result = prepareMemoryResponse(text, 'Summary', { prompt: '[SUMMARY]\n[Event]' });
        assert.match(result, /\[SUMMARY\]/); assert.match(result, /\[Event\]\n医师收下信件。/);
    }
    assert.match(prepareMemoryResponse('**[CHECKPOINT]**\n[Stage Story]: 医师收到信件。', 'Checkpoint'), /\[Stage Story\]\n医师收到信件。/);
    assert.match(prepareMemoryResponse('### 【STORY_ARC】：医师与信使如期会面。', 'Long Memory', { prompt: '[STORY_ARC]' }), /\[STORY_ARC\]\n医师/);
    for (const text of ['[Event]: 无', '**[Event]**: I cannot generate the requested content.', '[Event]: <think>只有思考</think>', '[Title]: 只有标题']) {
        assert.throws(() => prepareMemoryResponse(text, 'Summary', { prompt: '[SUMMARY]\n[Event]' }), { code: 'INVALID_MEMORY_RESPONSE' });
    }
});

test('translated and Markdown Summary headings recover only explicitly labelled plot', () => {
    const prompt = '[SUMMARY]\n[Event]';
    for (const text of [
        '## 楼层摘要\n标题：交信\n**剧情梗概：** 医师收下信件。\n### 未解决事项\n寄信人仍不明。',
        '[SUMMARY]\r[Title] 交信\r**[Event]:** 医师收下信件。\r[Open] 寄信人仍不明。',
        '### Summary\n__Title: 交信__\n### Event\n医师收下信件。\nOpen: 寄信人仍不明。',
    ]) {
        const record = parseFloorSummary(prepareMemoryResponse(text, 'Summary', { prompt }));
        assert.equal(record.title, '交信');
        assert.equal(record.event, '医师收下信件。');
        assert.equal(record.open, '寄信人仍不明。');
    }
    for (const text of ['标题：交信', '剧情：暂无\n**状态增量：** []', '[Event]\n[STATE_RESOLUTIONS]\n[]',
        '### Event\n抱歉，我无法完成此请求。', '[Event]\n**暂无**']) {
        assert.throws(() => prepareMemoryResponse(text, 'Summary', { prompt }), { code: 'INVALID_MEMORY_RESPONSE' });
    }
    const narrative = '医师收下信件。\n时间：信上写着明天见。';
    assert.equal(parseFloorSummary(prepareMemoryResponse(`[SUMMARY]\n[Event]\n${narrative}`, 'Summary', { prompt })).event, narrative);
    assert.equal(prepareMemoryResponse('标题：交信\n剧情：医师收下信件。', 'Summary', { prompt: '输出两行纯文本' }), '标题：交信\n剧情：医师收下信件。');
});

test('a Summary format error changes the next prompt, preserving the source and retry budget', async () => {
    const f = fixture(), requests = [];
    f.summarizer.apiClient.complete = async request => {
        requests.push(request);
        if (requests.length === 1) throw Object.assign(new Error('HTTP 503'), { status: 503 });
        if (requests.length === 2) return { content: '[SUMMARY]\n[Title]\n只有标题' };
        assert.match(request.systemPrompt, /小总结输出格式重试.*\[Event\]/);
        return { content: summary };
    };
    const entry = getAssistantMessages(f.chat)[0];
    const record = await f.summarizer.summarizeMessage(entry.messageId, { deferAggregates: true });
    assert.equal(record.event, '信使把信交给医师，两人约定天亮前见面。');
    assert.equal(requests[0].systemPrompt, requests[1].systemPrompt);
    assert.ok(requests[2].systemPrompt.startsWith(requests[1].systemPrompt));
    assert.ok(requests.every(request => request.userContent === requests[0].userContent && request.maxTokens === requests[0].maxTokens));
    assert.deepEqual(f.waits, RETRY_DELAYS.slice(0, 2));
    assert.ok(f.statuses.some(([state, message]) => state === 'busy' && /第 1 层.*没有可用的剧情正文/.test(message)));
});

test('persistent format failures retain existing memory and point to the generation log', async () => {
    const f = fixture(); f.seedSummaries();
    const entry = getAssistantMessages(f.chat)[0], before = structuredClone(f.store.getSummary(entry.messageId));
    const requests = [];
    f.summarizer.apiClient.complete = async request => { requests.push(request); return { content: '[Event]\n无' }; };
    await assert.rejects(f.summarizer.summarizeMessage(entry.messageId, { overwrite: true, deferAggregates: true }), { code: 'INVALID_MEMORY_RESPONSE' });
    assert.deepEqual(f.store.getSummary(entry.messageId), before);
    assert.deepEqual(f.waits, RETRY_DELAYS);
    assert.equal(requests.length, 4);
    assert.ok(requests.slice(1).every(request => request.systemPrompt === requests[1].systemPrompt));
    assert.ok(f.statuses.some(([state, message]) => state === 'error' && /第 1 层.*占位词.*生成日志/.test(message)));
});

test('plain narrative with no Event label is saved on the first attempt and unblocks CP generation', async () => {
    const f = fixture(5);
    const prose = '信使交出信件，医师收好后答应天亮前见面。';
    const complete = f.summarizer.apiClient.complete;
    f.summarizer.apiClient.complete = async request => {
        if (request.userContent.startsWith('[PREVIOUS_CONTEXT]')) return complete(request);
        f.calls.push({ kind: 'Summary', request });
        return { content: '<think>internal only</think>\n' + prose + '\n[Changes]\n[]' };
    };
    for (const entry of getAssistantMessages(f.chat)) {
        const result = await f.summarizer.summarizeMessage(entry.messageId, { deferAggregates: true });
        assert.equal(result.event, prose);
        assert.equal(result.frozen, true);
        assert.doesNotMatch(result.event, /Changes|internal/);
    }
    const cp = await f.summarizer.generateCheckpoint(1, 5);
    assert.equal(cp.frozen, true);
    assert.equal(f.calls.filter(call => call.kind === 'Summary').length, 5);
    assert.deepEqual(f.waits, []);
    assert.deepEqual(f.summarizer.getMissingMemoryPlan().summaries, []);
});

test('Summary prose fallback preserves fields and deltas but rejects metadata-only and error responses', () => {
    const prompt = '[SUMMARY]\n[Event]';
    const prose = '信使把信交给医师，两人约好明晨会面。';
    for (const text of [prose, '[SUMMARY]\n' + prose, '<summary>' + prose + '</summary>', '```markdown\n' + prose + '\n```',
        '[SUMMARY]\n[正文]\n' + prose, JSON.stringify({ summary: prose, Changes: [] }),
        '[SUMMARY]\n' + prose + '\n[Title]\n交信\n[Changes]\n[]']) {
        const result = parseFloorSummary(prepareMemoryResponse(text, 'Summary', { prompt }));
        assert.equal(result.event, prose);
        assert.equal(result.format, 'structured');
        if (text.includes('[Title]')) {
            assert.equal(result.title, '交信');
            assert.equal(result.changes, '[]');
        }
    }
    for (const text of ['[SUMMARY]\n[Title]\n交信\n[Characters]\n信使、医师', '[Changes]\n[{"value":"信件"}]',
        '[SUMMARY]\n无', '<think>信使交信。</think>', 'API error: failed', '抱歉，我无法完成此请求。',
        '{"Title":"交信"}', '{"event":"抱歉，我无法完成此请求。"}', '{"event":"无"}', '[]', '[SUMMARY]\n[Event]\n无\n[State]\n医师收信。']) {
        assert.throws(() => prepareMemoryResponse(text, 'Summary', { prompt }), { code: 'INVALID_MEMORY_RESPONSE' });
    }
});

function screenshotFixture() {
    const f = fixture(153); f.seedSummaries();
    const entries = getAssistantMessages(f.chat);
    for (const floor of [107, 153]) delete f.store.current().summaries[entries[floor - 1].messageId];
    Object.assign(f.store.current().summaries[entries[149].messageId], { status: 'failed', frozen: false, event: '', error: '缺少有效剧情字段' });
    for (let start = 1; start <= 105; start += 5) f.store.addCheckpoint({ id: `cp-${start}`, startFloor: start, endFloor: start + 4, content: `原阶段${start}`, status: 'frozen' });
    for (const start of [1, 51]) f.store.addLongMemory({ id: `long-${start}`, startFloor: start, endFloor: start + 49, content: `原长期${start}`, status: 'frozen' });
    return f;
}

test('153-floor screenshot: automatic updates repair old holes then catch up all nine CPs and the missing Long', async () => {
    const f = screenshotFixture(), before = structuredClone(f.store.current());
    const latest = getAssistantMessages(f.chat).at(-1);
    await f.summarizer.summarizeMessage(latest.messageId, { expectedFingerprint: latest.fingerprint, recoverPending: true });
    await f.summarizer.waitForAutomaticBackfill();
    assert.deepEqual(f.calls.filter(call => call.kind === 'Summary').map(call => Number(call.request.userContent.match(/^\[SUMMARY_SOURCE\]\n合成正文(\d+)/)[1])), [153, 107, 150]);
    assert.equal(f.calls.filter(call => call.kind === 'Checkpoint').length, 9);
    assert.equal(f.calls.filter(call => call.kind === 'Long').length, 1);
    assert.equal(f.store.current().checkpoints.length, 30); assert.equal(f.store.current().longMemories.length, 3);
    assert.deepEqual(f.summarizer.getMissingMemoryPlan().summaries, []);
    assert.deepEqual(f.store.current().checkpoints.slice(0, 21), before.checkpoints);
    assert.deepEqual(f.store.current().longMemories.slice(0, 2), before.longMemories);
    for (const row of Object.values(before.summaries).filter(row => row.status !== 'failed')) assert.deepEqual(f.store.getSummary(row.messageId), row);
    assert.equal(f.summarizer.aggregateDeferrals, 0);
});

test('a repeatedly invalid old floor never blocks the latest summary and is retried after cooldown', async () => {
    const f = screenshotFixture(), complete = f.summarizer.apiClient.complete;
    f.summarizer.apiClient.complete = async request => /^\[SUMMARY_SOURCE\]\n合成正文150(?:\n|$)/.test(request.userContent)
        ? (f.calls.push({ kind: 'bad', request }), { content: '[SUMMARY]\n[Title]\n缺少正文' }) : complete(request);
    await f.summarizer.summarizeLatest();
    await f.summarizer.waitForAutomaticBackfill();
    assert.equal(f.calls.filter(call => call.kind === 'bad').length, 4);
    assert.equal(f.store.current().checkpoints.length, 29);
    assert.equal(f.store.getSummaryForEntry(getAssistantMessages(f.chat).at(-1)).status, 'frozen');
    assert.equal(f.store.current().longMemories.length, 2);
    assert.equal(f.summarizer.unsavedResponses.size, 0);
    assert.ok(f.statuses.some(([status, text]) => status === 'warning' && /后台补齐暂有|下次自动更新/u.test(text)));
    f.chat.push({ mes: '合成正文154', gen_started: 'g154' });
    f.summarizer.apiClient.complete = complete;
    f.summarizer.recovery.retryAt = Date.now();
    await f.summarizer.summarizeLatest();
    await f.summarizer.waitForAutomaticBackfill();
    assert.equal(f.store.current().checkpoints.length, 30); assert.equal(f.store.current().longMemories.length, 3);
    assert.equal(f.summarizer.getMissingMemoryPlan().summaries.length, 0);
});

test('a save interrupted by the network is retried on the next automatic update, then fills earlier missing floors', async () => {
    const f = fixture(3); f.seedSummaries();
    const middle = getAssistantMessages(f.chat)[1];
    delete f.store.current().summaries[middle.messageId];
    const commit = f.summarizer.commitMemory;
    let failOnce = true;
    f.summarizer.commitMemory = async (...args) => {
        if (failOnce) {
            failOnce = false;
            throw Object.assign(new Error('Load failed'), { code: 'SAVE_UNCONFIRMED' });
        }
        return commit(...args);
    };
    await f.summarizer.summarizeLatest();
    await f.summarizer.waitForAutomaticBackfill();
    assert.equal(f.store.getSummaryForEntry(middle), null);
    f.summarizer.recovery.retryAt = Date.now();
    await f.summarizer.summarizeLatest();
    await f.summarizer.waitForAutomaticBackfill();
    assert.equal(f.store.getSummaryForEntry(middle).status, 'frozen');
    assert.deepEqual(f.calls.filter(call => call.kind === 'Summary').map(call => Number(
        call.request.userContent.match(/^\[SUMMARY_SOURCE\]\n合成正文(\d+)/)?.[1])), [2]);
});

test('automatic recovery fills missing floors before the oldest saved Summary', async () => {
    const f = fixture(3), entries = getAssistantMessages(f.chat);
    f.store.addSummary({ messageId: entries[2].messageId, floor: 3, messageIndex: entries[2].messageIndex,
        sourceFingerprint: entries[2].fingerprint, sourceContentFingerprint: entries[2].contentFingerprint,
        event: '已有第3层摘要', frozen: true, status: 'frozen' });
    await f.summarizer.summarizeLatest();
    await f.summarizer.waitForAutomaticBackfill();
    assert.deepEqual(f.calls.filter(call => call.kind === 'Summary').map(call =>
        Number(call.request.userContent.match(/^\[SUMMARY_SOURCE\]\n合成正文(\d+)/)[1])), [1, 2]);
    assert.ok(f.store.getSummaryForEntry(entries[0])); assert.ok(f.store.getSummaryForEntry(entries[1]));
    assert.equal(f.store.getSummaryForEntry(entries[2]).event, '已有第3层摘要');
});

test('background historical repair does not block the next turn Summary request', async () => {
    const f = fixture(3), entries = getAssistantMessages(f.chat), started = { resolve: null };
    const held = new Promise(resolve => { started.resolve = resolve; });
    let release;
    const older = new Promise(resolve => { release = resolve; });
    f.store.addSummary({ messageId: entries[2].messageId, floor: 3, messageIndex: entries[2].messageIndex,
        sourceFingerprint: entries[2].fingerprint, sourceContentFingerprint: entries[2].contentFingerprint,
        event: '已有第3层摘要', frozen: true, status: 'frozen' });
    const complete = f.summarizer.apiClient.complete;
    f.summarizer.apiClient.complete = async request => {
        if (/^\[SUMMARY_SOURCE\]\n合成正文1(?:\n|$)/u.test(request.userContent)) { started.resolve(); await older; }
        return complete(request);
    };
    await f.summarizer.summarizeLatest();
    await held;
    f.chat.push({ mes: '合成正文4', gen_started: 'g4' });
    await f.summarizer.summarizeLatest();
    assert.ok(f.store.getSummaryForEntry(getAssistantMessages(f.chat).at(-1)), 'the next floor must finish while floor 1 is still waiting');
    release();
    await f.summarizer.waitForAutomaticBackfill();
});

test('a busy repair picks up new gaps and the next CP boundary once without a manual click', async () => {
    const f = fixture(3);
    let release;
    const held = new Promise(resolve => { release = resolve; });
    const complete = f.summarizer.apiClient.complete;
    f.summarizer.apiClient.complete = async request => {
        if (request.userContent.startsWith('[SUMMARY_SOURCE]\n合成正文1')) await held;
        return complete(request);
    };
    await f.summarizer.summarizeLatest();
    f.chat.push({ mes: '合成正文4', gen_started: 'g4' }, { mes: '合成正文5', gen_started: 'g5' });
    await f.summarizer.summarizeLatest();
    assert.equal(f.summarizer.resumeAutomaticBackfill(), f.summarizer.automaticBackfill);
    release();
    await f.summarizer.waitForAutomaticBackfill();
    assert.equal(f.store.currentSummaries(f.chat).length, 5);
    assert.equal(f.store.current().checkpoints.length, 1);
    assert.equal(f.calls.length, 6);
});

test('automatic recovery skips backfill when automatic generation is disabled', async () => {
    const f = fixture(153);
    f.settings.autoSummarize = false;
    await f.summarizer.summarizeLatest();
    assert.equal(f.calls.length, 0); assert.equal(Object.keys(f.store.current().summaries).length, 0);
    f.chat.push({ mes: '合成正文154', gen_started: 'g154' });
    await f.summarizer.summarizeLatest(); assert.equal(f.calls.length, 0);
});

test('content retry stops before another request when cancelled, edited, or switched to a different chat revision', async () => {
    for (const action of ['cancel', 'edit', 'switch']) {
        const f = fixture(), controller = new AbortController(); let calls = 0;
        f.summarizer.apiClient.complete = async () => { calls++; return { content: '[SUMMARY]\n[Event]\n无' }; };
        f.summarizer.retryDelay = async () => {
            if (action === 'cancel') controller.abort();
            else if (action === 'edit') f.chat[0].mes = '修改后的正文';
            else f.summarizer.invalidateContext();
        };
        await assert.rejects(f.summarizer.summarizeMessage(getAssistantMessages(f.chat)[0].messageId, { signal: controller.signal }),
            { code: { cancel: 'REQUEST_ABORTED', edit: 'SOURCE_CHANGED', switch: 'CHAT_CHANGED' }[action] });
        assert.equal(calls, 1); assert.equal(Object.keys(f.store.current().summaries).length, 0);
        assert.equal(f.summarizer.unsavedResponses.size, 0);
    }
});

test('one-click completion continues after an invalid floor, leaving only dependent ranges pending', async () => {
    const f = fixture(10), complete = f.summarizer.apiClient.complete; let invalid = 0;
    f.summarizer.apiClient.complete = async request => /^\[SUMMARY_SOURCE\]\n合成正文1(?:\n|$)/.test(request.userContent)
        ? (invalid++, { content: '[SUMMARY]\n[Event]\n无' }) : complete(request);
    const result = await f.summarizer.fillMissingMemories();
    assert.equal(invalid, 4); assert.equal(result.failed, 1); assert.equal(result.created, 10);
    assert.equal(result.processed, result.total); assert.equal(result.skipped, 1);
    assert.deepEqual(f.store.current().checkpoints.map(row => [row.startFloor, row.endFloor]), [[6, 10]]);
    assert.equal(f.summarizer.aggregateDeferrals, 0);
});

test('save failures mentioning the network still stop one-click completion before downstream generation', async () => {
    const f = fixture(10);
    f.seedSummaries();
    f.summarizer.flushMemory = async () => ({ state: 'failed', detail: '网络断开，HTTP 503' });
    const result = await f.summarizer.fillMissingMemories();
    assert.equal(result.failed, 1); assert.match(result.errors[0], /保存/);
    assert.deepEqual(f.calls.map(call => call.kind), ['Checkpoint']);
});

test('automatic recovery stops on authentication or save failure without starting historical requests', async () => {
    for (const code of ['AUTH_FAILED', 'SAVE_UNCONFIRMED']) {
        const f = screenshotFixture();
        if (code === 'AUTH_FAILED') f.summarizer.apiClient.complete = async request => {
            f.calls.push({ request }); throw Object.assign(new Error('Unauthorized'), { code, category: 'authentication_error', status: 401 });
        };
        else f.summarizer.commitMemory = async () => { throw Object.assign(new Error('网络错误，保存未确认'), { code }); };
        await assert.rejects(f.summarizer.summarizeLatest(), { code });
        assert.equal(f.calls.length, 1); assert.equal(f.summarizer.aggregateDeferrals, 0);
    }
});

test('new turns beyond the aggregate range do not invalidate Checkpoint or Long Memory', async () => {
    const f = fixture(5);
    f.seedSummaries();
    const complete = f.summarizer.apiClient.complete;
    f.summarizer.apiClient.complete = request => {
        f.chat.push({ mes: '后续剧情', gen_started: 'new' + f.chat.length });
        return complete(request);
    };
    const cp = await f.summarizer.generateCheckpoint(1, 5);
    assert.equal(cp.status, 'frozen');
    const result = await f.summarizer.generateLongMemory([cp]);
    assert.equal(result.status, 'frozen');
    assert.equal(f.calls.length, 2);
});

test('a real edit within the aggregate range still rejects the response', async () => {
    const f = fixture(5);
    f.seedSummaries();
    f.summarizer.apiClient.complete = async () => {
        f.chat[2].mes = '修订后的原文';
        return { content: checkpoint };
    };
    await assert.rejects(f.summarizer.generateCheckpoint(1, 5), { code: 'SOURCE_CHANGED' });
    assert.equal(f.store.current().checkpoints.length, 0);
});

test('missing summary refreshes changed prior state once, never submits the first answer', async () => {
    const f = fixture(2);
    f.seedSummaries();
    const [first, last] = getAssistantMessages(f.chat);
    delete f.store.current().summaries[last.messageId];
    const complete = f.summarizer.apiClient.complete;
    f.summarizer.apiClient.complete = async request => {
        const result = await complete(request);
        if (f.calls.length === 1) {
            f.store.getSummary(first.messageId).stateChanges = [{ id: 'task-1', kind: 'thread', entity: '角色甲', key: '任务：归途',
                value: '尚未完成', status: 'active', acquisition: 'pending', evidence: '系统正式发布归途任务' }];
            return { content: '[SUMMARY]\n[Event]\n这是过期内容，不能采用。' };
        }
        return result;
    };
    const result = await f.summarizer.fillMissingMemories();
    assert.equal(result.failed, 0, result.errors.join());
    assert.equal(f.calls.length, 2);
    assert.match(f.calls[1].request.userContent, /归途/);
    assert.match(f.store.getSummary(last.messageId).event, /信使/);
});

test('continuous prior state changes stop after one refresh and never commit stale content', async () => {
    const f = fixture(2);
    f.seedSummaries();
    const [first, last] = getAssistantMessages(f.chat);
    delete f.store.current().summaries[last.messageId];
    let attempts = 0;
    f.summarizer.apiClient.complete = async () => {
        f.store.getSummary(first.messageId).stateChanges = [{ id: 'task-1', kind: 'thread', entity: '角色甲', key: '任务：归途',
            value: '任务进度' + ++attempts, status: 'active', acquisition: 'pending', evidence: '系统正式发布归途任务' }];
        return { content: summary };
    };
    await assert.rejects(f.summarizer.summarizeMessage(last.messageId), { code: 'SOURCE_CHANGED' });
    assert.equal(attempts, 2);
    assert.equal(f.store.getSummary(last.messageId), null);
    assert.equal(f.summarizer.inFlight.size, 0);
});

test('a live edit on displayed floor 166 leaves the 152–156 checkpoint valid', async () => {
    const f = fixture(165);
    f.chat.unshift({ mes: '合成开场白', send_date: 'opening' });
    f.seedSummaries();
    const complete = f.summarizer.apiClient.complete;
    f.summarizer.apiClient.complete = request => {
        f.chat.at(-1).mes += '流式追加的内容';
        return complete(request);
    };
    const result = await f.summarizer.generateCheckpoint(151, 155);
    assert.equal(result.status, 'frozen');
    assert.equal(f.calls.length, 1);
    assert.equal(result.summaryIds.length, 5);
});

test('verified idle recovery fills aggregate-only gaps without another turn or duplicate calls', async () => {
    const f = fixture(5);
    f.settings.longMemoryInterval = 5;
    f.seedSummaries();
    f.summarizer.resumeAutomaticBackfill();
    f.summarizer.resumeAutomaticBackfill();
    await f.summarizer.waitForAutomaticBackfill();
    assert.deepEqual(f.calls.map(row => row.kind), ['Checkpoint', 'Long']);
    assert.equal(f.summarizer.recovery, null);
});

test('163 turns: an empty response at 149 does not strand later floors and heals on idle verification', async t => {
    const f = fixture(163);
    f.seedSummaries();
    const entries = getAssistantMessages(f.chat);
    for (const entry of entries.slice(148)) delete f.store.current().summaries[entry.messageId];
    for (let start = 1; start <= 130; start += 5) f.store.addCheckpoint({ id: 'cp-' + start, startFloor: start, endFloor: start + 4, content: checkpoint, status: 'frozen' });
    const complete = f.summarizer.apiClient.complete;
    let attempts = 0, now = Date.now();
    t.mock.method(Date, 'now', () => now);
    f.summarizer.apiClient.complete = async request => {
        if (request.userContent.includes('合成正文149') && ++attempts <= 4)
            throw Object.assign(new Error('API 返回成功，但没有可用文本'), { code: 'EMPTY_RESPONSE', status: 200 });
        return complete(request);
    };
    await f.summarizer.resumeAutomaticBackfill();
    assert.equal(attempts, 4);
    assert.ok(f.store.getSummary(entries.at(-1).messageId));
    assert.match(f.summarizer.recovery.message, /149.*空.*自动/);
    await f.summarizer.resumeAutomaticBackfill();
    assert.equal(attempts, 4);
    now += 61000;
    await f.summarizer.resumeAutomaticBackfill();
    assert.equal(f.summarizer.recovery, null);
    assert.equal(f.summarizer.getMissingMemoryPlan().summaries.length, 0);
    assert.equal(f.store.current().checkpoints.length, 32);
    assert.equal(f.store.current().longMemories.length, 3);
});

test('idle recovery pauses on credentials and resumes after settings correction', async () => {
    const f = fixture(5);
    const complete = f.summarizer.apiClient.complete;
    let calls = 0;
    f.summarizer.apiClient.complete = async () => { calls++; throw Object.assign(new Error('Unauthorized'), { status: 401 }); };
    await f.summarizer.resumeAutomaticBackfill();
    assert.match(f.summarizer.recovery.message, /模型接口/);
    await f.summarizer.resumeAutomaticBackfill();
    assert.equal(calls, 1);
    f.summarizer.apiClient.complete = complete;
    f.summarizer.resetRecovery();
    await f.summarizer.resumeAutomaticBackfill();
    assert.equal(f.summarizer.getMissingMemoryPlan().summaries.length, 0);
});

test('a persistently empty service has a finite budget and stays paused during injection', async t => {
    const f = fixture(20);
    let calls = 0, now = Date.now();
    t.mock.method(Date, 'now', () => now);
    f.summarizer.apiClient.complete = async () => {
        calls++;
        throw Object.assign(new Error('empty'), { code: 'EMPTY_RESPONSE', status: 200 });
    };
    for (const [round, delay] of [0, 1, 3, 10].entries()) {
        now += delay * 60000;
        await f.summarizer.resumeAutomaticBackfill();
        assert.equal(calls, (round + 1) * 12);
        await f.summarizer.resumeAutomaticBackfill();
        f.summarizer.requestInjectionBackfill(f.chat.length - 1);
        await f.summarizer.resumeAutomaticBackfill();
        assert.equal(calls, (round + 1) * 12);
    }
    assert.equal(f.summarizer.recovery.paused, true);
    assert.match(f.statuses.at(-1)[1], /自动补齐已暂停/);
});

test('a manual stop prevents idle restart in the current chat', async () => {
    const f = fixture(2);
    f.summarizer.pauseAutomaticBackfill();
    await f.summarizer.resumeAutomaticBackfill();
    assert.equal(f.calls.length, 0);
    f.summarizer.invalidateContext();
    await f.summarizer.resumeAutomaticBackfill();
    assert.equal(f.calls.length, 2);
});

test('an empty latest reply waits for recovery instead of spending two retry budgets in a row', async () => {
    const f = fixture(1);
    let calls = 0;
    f.summarizer.apiClient.complete = async () => {
        calls++;
        throw Object.assign(new Error('empty'), { status: 200, code: 'EMPTY_RESPONSE', reasoningOnly: true });
    };
    await f.summarizer.summarizeLatest();
    await f.summarizer.waitForAutomaticBackfill();
    assert.equal(calls, 4);
    assert.match(f.summarizer.recovery.message, /思考过程.*自动复查/);
    assert.equal(f.statuses.filter(([state]) => state === 'warning' || state === 'error').length, 1);
});

test('an empty current floor defers only that floor while older gaps, stages and long memory catch up', async () => {
    const f = fixture(6), complete = f.summarizer.apiClient.complete;
    f.settings.longMemoryInterval = 5;
    let attempts = 0;
    f.summarizer.apiClient.complete = async request => {
        if (request.userContent.startsWith('[SUMMARY_SOURCE]\n合成正文6')) {
            attempts++;
            throw Object.assign(new Error('empty'), { code: 'EMPTY_RESPONSE', status: 200 });
        }
        return complete(request);
    };
    await f.summarizer.summarizeLatest();
    await f.summarizer.waitForAutomaticBackfill();
    assert.equal(attempts, 4);
    assert.deepEqual(f.summarizer.getMissingMemoryPlan().summaries.map(row => row.floor), [6]);
    assert.equal(f.store.current().checkpoints.length, 1);
    assert.equal(f.store.current().longMemories.length, 1);
    assert.equal(f.summarizer.recovery.attempts, 1);
});

test('one truncated floor does not block a new independent floor or retry the truncated output', async () => {
    const f = fixture(2), complete = f.summarizer.apiClient.complete;
    let failures = 0;
    f.summarizer.apiClient.complete = async request => {
        if (request.userContent.includes('合成正文1')) {
            failures++;
            return { content: summary, finishReason: 'length' };
        }
        return complete(request);
    };
    await f.summarizer.resumeAutomaticBackfill();
    f.chat.push({ mes: '合成正文3', gen_started: 'g3' });
    await f.summarizer.resumeAutomaticBackfill();
    assert.equal(failures, 1);
    assert.equal(f.store.currentSummaries(f.chat).length, 2);
});

for (const error of [{ code: 'REQUEST_TIMEOUT' }, { status: 429 }, { status: 503 }, { code: 'CONNECTION_CLOSED' },
    { category: 'quota_error', status: 429 }]) test('one transport retry budget during automatic repair ' + JSON.stringify(error), async () => {
    const f = fixture(1);
    let calls = 0;
    f.summarizer.apiClient.complete = async () => { calls++; throw Object.assign(new Error('synthetic'), error); };
    await f.summarizer.resumeAutomaticBackfill();
    for (let i = 0; i < 10; ++i) {
        f.summarizer.requestInjectionBackfill(0);
        await f.summarizer.resumeAutomaticBackfill();
    }
    assert.equal(calls, 1);
    assert.equal(f.summarizer.recovery.paused, error.category === 'quota_error');
    assert.equal(f.summarizer.automaticBackfill, null);
    assert.equal(f.summarizer.pendingSummaries.size, 0);
});

test('two cooling ranges do not block an appended reply or repeat either failed call', async () => {
    const f = fixture(5), complete = f.summarizer.apiClient.complete;
    let bad = 0;
    f.summarizer.apiClient.complete = async request => {
        if (/^\[SUMMARY_SOURCE\]\n合成正文[13](?:\n|$)/.test(request.userContent)) {
            bad++;
            throw Object.assign(new Error('empty'), { code: 'EMPTY_RESPONSE' });
        }
        return complete(request);
    };
    await f.summarizer.resumeAutomaticBackfill();
    assert.equal(bad, 8);
    f.chat.push({ mes: '第六层', gen_started: 'g6' });
    await f.summarizer.resumeAutomaticBackfill({ preferredIndex: 5 });
    assert.equal(bad, 8);
    f.summarizer.invalidateContext({ sameChat: true, fromFloor: 6 });
    f.store.discardTimelineFrom(6);
    f.chat[5].mes = '切换后的第六层';
    await f.summarizer.resumeAutomaticBackfill({ preferredIndex: 5 });
    assert.equal(bad, 8);
    assert.equal(f.store.current().checkpoints.length, 0);
    assert.equal(f.store.getSummaryForEntry(getAssistantMessages(f.chat).at(-1)).status, 'frozen');
});

test('manual stop survives a same-chat timeline retirement', async () => {
    const f = fixture(2);
    f.summarizer.pauseAutomaticBackfill();
    f.summarizer.invalidateContext({ sameChat: true });
    f.summarizer.requestInjectionBackfill(1);
    await f.summarizer.resumeAutomaticBackfill();
    assert.deepEqual(f.calls, []);
});

test('changed prior narrative invalidates an in-flight summary even without active state tracking', async () => {
    const f = fixture(2);
    f.seedSummaries();
    const [first, last] = getAssistantMessages(f.chat);
    delete f.store.current().summaries[last.messageId];
    f.settings.activeStateEnabled = f.settings.continuityEnabled = false;
    f.summarizer.apiClient.complete = async () => {
        f.store.getSummary(first.messageId).event = '手动更正过的前序剧情';
        return { content: summary };
    };
    await assert.rejects(f.summarizer.summarizeMessage(last.messageId), { code: 'SOURCE_CHANGED' });
    assert.equal(f.store.getSummary(last.messageId), null);
});

test('browser yields before the initial gap scan and rechecks a newly started foreground turn', async t => {
    const f = fixture(2);
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'document');
    t.after(() => {
        if (previous) Object.defineProperty(globalThis, 'document', previous);
        else delete globalThis.document;
    });
    globalThis.document = {};
    let busy = false;
    f.summarizer.canStartAutomatic = () => !busy;
    const scan = t.mock.method(f.summarizer, 'getMissingMemoryPlan');
    const task = f.summarizer.resumeAutomaticBackfill();
    await Promise.resolve();
    busy = true;
    await task;
    assert.equal(scan.mock.callCount(), 0);
    assert.deepEqual(f.calls, []);
    busy = false;
    await f.summarizer.resumeAutomaticBackfill({ preferredIndex: 1 });
    assert.equal(f.calls.length, 2);
    assert.match(f.calls[0].request.userContent, /合成正文2/);
});
