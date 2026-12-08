import test from 'node:test';
import assert from 'node:assert/strict';
import { createEmptyStore, MemoryStore } from '../src/memory-store.js';
import { MemorySummarizer } from '../src/summarizer.js';
import { getAssistantMessages } from '../src/utils.js';
import { parseStateChanges, projectActiveState, stateId, isPriorityContinuityFact } from '../src/active-state.js';
import { generationPrompt } from '../src/generation-prompts.js';
import { normalizeSettings, memoryGenerationSettings } from '../src/defaults.js';
import { currentInjectionBlocks, memoryReadingRules } from '../src/injection.js';

const known = (entity, key, value, evidence, extra = {}) => ({
    kind: 'state', entity, key, value, evidence, category: 'knowledge', status: 'active',
    lifetime: 'permanent', confirmed: true, ...extra,
});

test('separate scenes and unselected choices do not become shared knowledge evidence', async () => {
    const evidence = '林舟独自在桥边认出失踪的许岚。';
    const option = '周远跑出屋子也认出了许岚。';
    const story = '<content>周远与陈宁在屋里闲谈。</content>'
        + '<content>' + evidence + '周远隔墙喊林舟买药。</content>'
        + '<choices>A. ' + option + '</choices>';
    const chat = [{ is_user: true, name: 'player', mes: '许岚绕小路过桥。' }, { mes: story, gen_started: 'k1' }];
    const stored = {}, requests = [];
    const settings = normalizeSettings({ injectionMode: 'rolling', recentRawFloors: 1 });
    const store = new MemoryStore({ getMetadata: () => stored, getChatId: () => 'synthetic', saveMetadata() {} });
    const deltas = [
        known('林舟', '与许岚重逢的知情范围', '独自在桥边认出许岚；周远、陈宁未证实知情', evidence, { actors: ['林舟', '许岚', '周远', '陈宁'] }),
        known('周远', '对许岚行踪的认知', '已经认出许岚', option),
    ];
    const summarizer = new MemorySummarizer({ store, getChat: () => chat, getSettings: () => settings, retryDelay: async () => {},
        apiClient: { complete: async request => { requests.push(request); return { content: '[SUMMARY]\n[Characters]\n林舟、许岚、周远、陈宁\n[Event]\n林舟独自认出许岚。周远与陈宁在屋里。\n[Changes]\n' + JSON.stringify(deltas) }; } } });
    const row = await summarizer.summarizeMessage(getAssistantMessages(chat).at(-1).messageId, { deferAggregates: true });
    assert.equal(requests.length, 1);
    assert.ok(requests[0].userContent.includes(evidence));
    assert.ok(!requests[0].userContent.includes(option));
    assert.equal(row.stateChanges.length, 1);
    assert.equal(row.stateChanges[0].entity, '林舟');
    // Advance one floor so the first Summary leaves the retained raw window.
    store.current().summaries.next = { messageId: 'next', floor: row.floor + 1, event: '后来天色渐暗。', frozen: true, status: 'frozen' };
    const text = currentInjectionBlocks(store.current(), settings).map(block => block.text).join('\n');
    assert.match(text, /周远、陈宁未证实知情/);
    assert.doesNotMatch(text, /周远 · 对许岚行踪的认知/);
    assert.match(text, /人物列表只是各场景出场索引/);
});

test('explicit player scope preserves exact source and bypasses optional table filtering', () => {
    const player = '林舟独自认出了许岚，周远和陈宁均不知情。';
    const proposed = known('林舟', '与许岚重逢的知情范围', '三人都已认出许岚', player, { playerEstablished: true });
    const ordinary = Array.from({ length: 24 }, (_, i) => known('林舟', '普通事情' + i, '买药', '林舟去买药'));
    const parsed = parseStateChanges(JSON.stringify([...ordinary, proposed]), [player, '林舟去买药'], [], { playerSources: [player] });
    assert.equal(parsed[0].value, player);
    assert.equal(parsed[0].evidence, player);
    assert.ok(isPriorityContinuityFact(parsed[0]));
    assert.equal(parsed.length, 24);
    assert.equal(parseStateChanges(JSON.stringify([proposed]), player)[0].playerEstablished, undefined);
    const store = createEmptyStore('scope');
    store.summaryMode = 'ensemble';
    store.summaries.m1 = { messageId: 'm1', floor: 1, storyTime: '2015/07/19', frozen: true,
        status: 'frozen', event: '林舟在桥边。', stateChanges: [parsed[0], { ...ordinary[0], id: stateId(ordinary[0]) }] };
    const settings = normalizeSettings({ injectionMode: 'rolling', characterTables: { characters: false, relationships: false, knowledge: false, tasks: false } });
    const block = currentInjectionBlocks(store, settings).find(x => x.id === 'continuity:player-facts');
    assert.ok(block);
    assert.match(block.text, /周远和陈宁均不知情/);
    assert.doesNotMatch(block.text, /三人都已认出许岚|普通事情/);
    assert.equal(projectActiveState(store).filter(row => row.key.includes('知情范围')).length, 1);
});

test('summary, checkpoint, long memory, and final injection preserve observer boundaries', () => {
    const settings = memoryGenerationSettings(normalizeSettings(), 'normal');
    for (const stage of ['summary', 'checkpoint', 'longMemory']) {
        const prompt = generationPrompt(settings, stage);
        assert.match(prompt, /Characters 仅为各场景实际出场人物索引/);
        assert.match(prompt, /未选中的备选剧情不自动成为角色知识/);
        assert.match(prompt, /未证实知情/);
        assert.match(prompt, /知道化名与知道真实身份/);
    }
    assert.match(generationPrompt(settings, 'summary'), /actors 只是相关人，不代表均已知情/);
    assert.match(memoryReadingRules(), /未证实知情的人不得写成已经知道/);
});
