import test from 'node:test';
import assert from 'node:assert/strict';
import { createEmptyStore, MemoryStore } from '../src/memory-store.js';
import { MemorySummarizer } from '../src/summarizer.js';
import { getAssistantMessages } from '../src/utils.js';
import { projectActiveState, parseStateChanges, stateId } from '../src/active-state.js';
import { generationPrompt } from '../src/generation-prompts.js';
import { normalizeSettings, memoryGenerationSettings } from '../src/defaults.js';
import { currentInjectionBlocks, buildInjection } from '../src/injection.js';
import { refreshSnapshot } from '../src/cache-control.js';
import { anchorStoryTime } from '../src/story-metadata.js';
import { summaryText } from '../src/continuity.js';

const change = (key, value, evidence, category = 'history', extra = {}) => ({
    kind: 'state', entity: '林舟', key, value, evidence, category, status: 'active',
    lifetime: 'permanent', confirmed: true, ...extra,
});
const summary = (floor, storyTime, stateChanges = []) => ({
    messageId: 'm' + floor, floor, storyTime, event: '合成剧情。', frozen: true, status: 'frozen',
    stateChanges: stateChanges.map(row => ({ ...row, id: stateId(row) })),
});
const cp = (endFloor, start, end) => ({
    id: 'cp-' + endFloor, startFloor: 1, endFloor, storyStartTime: start, storyEndTime: end,
    content: '[Stage Story]\n- 已完成的旧剧情。', status: 'frozen', frozen: true,
});

test('explicit player boundaries use the existing Summary request, survive a missing Event and preserve original evidence', async () => {
    const user = '林舟从未与许岚建立恋爱关系，两人只是同事。林舟始终单身。';
    const evidence = '林舟从未与许岚建立恋爱关系';
    const rows = [
        change('与许岚的恋爱关系', '曾经与许岚恋爱', evidence, 'relationship', { playerEstablished: true }), // erroneous model paraphrase
        change('婚恋状态', '始终单身', '林舟始终单身', 'relationship', { playerEstablished: true }),
        change('旅行经历', '去过河边', '林舟走到河边', 'history', { playerEstablished: true }), // not user evidence
    ];
    const chat = [{ is_user: true, name: 'player', mes: user }, { mes: '<date>2015/10/05 周一</date><content>林舟走到河边。</content>', gen_started: 'a1' }];
    const metadata = {}, calls = [];
    const settings = normalizeSettings({ globalPromptMode: 'blank', injectionMode: 'rolling', recentRawFloors: 3 });
    const store = new MemoryStore({ getMetadata: () => metadata, getChatId: () => 'synthetic', saveMetadata() {} });
    const summarizer = new MemorySummarizer({ store, getChat: () => chat, getSettings: () => settings, retryDelay: async () => {},
        apiClient: { complete: async request => { calls.push(request); return { content: '[SUMMARY]\n[Event]\n林舟走到河边。\n[Changes]\n' + JSON.stringify(rows) }; } } });
    const row = await summarizer.summarizeMessage(getAssistantMessages(chat).at(-1).messageId, { deferAggregates: true });
    assert.equal(calls.length, 1);
    assert.match(calls[0].userContent, /CURRENT_USER_INPUT/);
    assert.ok(calls[0].userContent.includes(user));
    assert.equal(row.stateChanges[0].value, evidence);
    assert.equal(row.stateChanges[0].evidence, evidence);
    assert.equal(row.stateChanges[0].playerEstablished, true);
    assert.equal(row.stateChanges.find(x => x.key === '旅行经历').playerEstablished, undefined);
    assert.match(row.state, /从未与许岚建立恋爱关系/);
    assert.match(summaryText(row, { includeTransitionEvidence: true }), /TURN_FACTS[\s\S]*林舟从未与许岚建立恋爱关系/);
    const blocks = currentInjectionBlocks(store.current(), settings);
    const priority = blocks.find(block => block.id === 'continuity:player-facts');
    assert.match(priority.text, /从未与许岚建立恋爱关系/);
    assert.match(priority.text, /始终单身/);
    assert.doesNotMatch(priority.text, /曾经与许岚恋爱|旅行经历/);
    assert.match(priority.text, /玩家明确设定/);
});

test('verified player deltas are not pushed out by the normal cap; fake evidence is not upgraded', () => {
    const evidence = '林舟从未加入该组织';
    const player = change('阵营', evidence, evidence, 'history', { playerEstablished: true });
    const ordinary = Array.from({ length: 24 }, (_, i) => change('普通事项' + i, '经过河边', '经过河边'));
    const rows = parseStateChanges(JSON.stringify([...ordinary, player]), [evidence, '经过河边'], [], { playerSources: [evidence] });
    assert.equal(rows.length, 24);
    assert.equal(rows[0].playerEstablished, true);
    assert.ok(rows.some(row => row.key === '阵营'));
    assert.equal(parseStateChanges(JSON.stringify([player]), evidence)[0].playerEstablished, undefined);
});

test('legacy important negative history survives the optional table budget, routine history does not', () => {
    const store = createEmptyStore('negative-history');
    store.summaryMode = 'ensemble';
    const important = change('婚恋经历', '从未结婚', '林舟从未结婚');
    const routine = change('游览经历', '去过公园', '林舟去过公园');
    store.summaries.m1 = summary(1, '2015/10/05 周一', [important, routine]);
    store.checkpoints.push(cp(5, '2015/10/05', '2015/10/06'));
    for (let floor = 2; floor <= 5; floor++) store.summaries['m' + floor] = summary(floor, '2015/10/06', [
        change('其他关系' + floor, '普通同事', '确认普通同事', 'relationship', { entity: '其他人物' }),
    ]);
    const settings = normalizeSettings({ injectionMode: 'checkpoint_boundary', characterTables: { characters: false, relationships: false, knowledge: false, tasks: false } });
    const before = structuredClone(store);
    const text = refreshSnapshot(store, settings, 'manual reinject').value;
    assert.match(text, /婚恋经历：从未结婚/);
    assert.doesNotMatch(text, /游览经历|去过公园/);
    assert.match(text, /来源剧情时间：2015\/10\/05/);
    assert.match(text, /当前平行线/);
    assert.deepEqual(store.summaries, before.summaries);
    assert.deepEqual(store.checkpoints, before.checkpoints);
    assert.equal(projectActiveState(store).find(row => row.key === '婚恋经历').id, stateId(important));
});

test('source dates anchor Tracked State and KEEP; stage ranges cannot invent a day; frozen bytes still survive new Summary', () => {
    const store = createEmptyStore('time-anchor');
    store.summaries.m1 = summary(1, '2015/10/05 周一 12:03', [
        change('秘密线索', '前天有人打听道路', '林舟获悉前天有人打听道路', 'knowledge'),
    ]);
    store.summaries.m5 = summary(5, '2015/10/08 周四 10:40');
    store.checkpoints.push(cp(5, '2015/10/05 周一', '2015/10/08 周四'));
    store.keepRegistry['KEEP-0001'] = { text: '前天有人经过旧城', sourceFloor: 1, sourceStoryTime: '2015/10/05 周一', status: 'active' };
    const settings = normalizeSettings({ injectionMode: 'checkpoint_boundary' });
    const initial = refreshSnapshot(store, settings, 'manual reinject').value;
    assert.match(initial, /最后已知剧情时间[^\n]*2015\/10\/08 周四 10:40/);
    assert.match(initial, /前天有人打听道路[^\n]*前天=2015\/10\/03/);
    assert.match(initial, /前天有人经过旧城[^\n]*前天=2015\/10\/03/);
    assert.match(initial, /来源剧情区间：2015\/10\/05 周一 至 2015\/10\/08 周四/);
    store.summaries.m6 = summary(6, '2016/01/10 周日');
    assert.equal(refreshSnapshot(store, settings, 'new summary').value, initial);
    const rolling = buildInjection(store, normalizeSettings({ injectionMode: 'rolling', strictCacheMode: false, recentRawFloors: 1 }));
    assert.match(rolling, /最后已知剧情时间[^\n]*2016\/01\/10/);
    assert.match(rolling, /前天有人打听道路[^\n]*前天=2015\/10\/03/);
    assert.doesNotMatch(anchorStoryTime('前天有人来访', { start: '2015/10/05', end: '2015/10/08' }), /前天=/);
    assert.match(anchorStoryTime('几个月前见过', { time: '2015/10/05' }), /来源剧情时间：2015\/10\/05/);
    assert.equal(anchorStoryTime('前天有人来访'), '前天有人来访');
    assert.match(anchorStoryTime('昨天发生', { time: '2016/03/01' }), /2016\/02\/29/);
});

test('all three generation stages require grounded player facts and source-relative time', () => {
    const settings = memoryGenerationSettings(normalizeSettings(), 'normal');
    for (const stage of ['summary', 'checkpoint', 'longMemory']) {
        const prompt = generationPrompt(settings, stage);
        assert.match(prompt, /否定|负事实/);
        assert.match(prompt, /来源楼层剧情时间/);
        assert.match(prompt, /无法确定/);
    }
});

test('rolling memory dates are relative to the latest available scene, without changing stored events', () => {
    const store = createEmptyStore('story-dates');
    store.summaries.m1 = summary(1, '2026年3月1号');
    store.summaries.m2 = summary(2, '2026/03/01 19:00');
    store.summaries.m3 = summary(3, '2026/05/31');
    store.summaries.m4 = summary(4, '2026/06/01');
    store.summaries.m5 = summary(5, '2026/07/01');
    const settings = { ...normalizeSettings({ injectionMode: 'rolling', recentRawFloors: 1 }), injectionFloor: 4 };
    const index = () => currentInjectionBlocks(store, settings).find(block => block.id === 'continuity:reading-rules').text;
    const text = index();
    assert.match(text, /以2026\/06\/01为准.*2026\/03\/01=92天前.*2026\/05\/31=1天前/);
    assert.equal(text.match(/92天前/g).length, 1);
    assert.equal(store.summaries.m1.storyTime, '2026年3月1号');
    store.summaries.m4.storyTime = '';
    store.summaries.m4.transitionEvidence = '三个月后，雨季结束了。';
    assert.match(index(), /最后已知剧情时间.*三个月后/);
    assert.doesNotMatch(index(), /日期对照/);
    store.summaries.m4.storyTime = '次日清晨';
    assert.doesNotMatch(index(), /日期对照/);
});
