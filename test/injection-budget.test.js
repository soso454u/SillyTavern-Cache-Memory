import test from 'node:test';
import assert from 'node:assert/strict';
import { createEmptyStore } from '../src/memory-store.js';
import { normalizeSettings, INJECTION_MODES } from '../src/defaults.js';
import { refreshSnapshot } from '../src/cache-control.js';
import { buildInjection } from '../src/injection.js';
import { estimateTokenCount, memoryOverviewStats } from '../src/memory-overview.js';
import { budgetRollingBlocks, ROLLING_TOKEN_TARGET } from '../src/injection-budget.js';
import { configTemplate } from '../src/ui-templates.js';

const filler = '河畔的树影落在石板路上，行人从树下走过。'.repeat(20);
const settings = { ...normalizeSettings(), injectionFloor: 59 };
function fixture() {
    const store = createEmptyStore('synthetic');
    const events = Array.from({ length: 55 }, (_, i) =>
        `- 时间：2025年8月1日 周五 09:${String(i).padStart(2, '0')}\n  关键事件（渡口${i}）：${filler}船长承诺只有收到信才出发。${filler}\n  重要细节：信在信使手里。\n  核心原话：船长“别动。等我回来！”`);
    store.longMemories.push({ id: 'long-001', startFloor: 1, endFloor: 50, content: '[STORY_ARC]\n' + events.slice(0, 50).join('\n') });
    store.checkpoints.push({ id: 'checkpoint-011', startFloor: 51, endFloor: 55, content: '[Stage Story]\n' + events.slice(50).join('\n') });
    store.summaries.m56 = { floor: 56, messageId: 'm56', format: 'structured', title: '守卫的误会', characters: '守卫、医师',
        event: `${filler}守卫误以为医师已经来过。${filler}\n医师说“我从未收信。谁签的字？”随后离开。${filler}`, quote: '医师“谁签的字？”' };
    store.keepRegistry['KEEP-0001'] = { text: '交还原件前须核验印章', sourceFloor: 2, status: 'active' };
    return store;
}

test('Rolling excerpts preserve event coverage, protected facts, quotes and source records', () => {
    const store = fixture();
    const original = structuredClone(store);
    const full = refreshSnapshot(store, { ...settings, compactRollingMemory: false }).value;
    assert.ok(estimateTokenCount(full) > ROLLING_TOKEN_TARGET);
    const before = store.injectionSnapshot.blocks;
    const { value } = refreshSnapshot(store, settings, 'chat changed');
    assert.ok(estimateTokenCount(value) <= ROLLING_TOKEN_TARGET);
    assert.equal(value.match(/船长承诺只有收到信才出发。/gu).length, 55);
    assert.equal(value.match(/信在信使手里。/gu).length, 55);
    assert.equal(value.match(/船长“别动。等我回来！”/gu).length, 55);
    for (let i = 0; i < 55; i++) {
        assert.ok(value.includes('渡口' + i));
        assert.ok(value.includes('09:' + String(i).padStart(2, '0')));
    }
    assert.match(value, /守卫误以为医师已经来过。/u);
    assert.match(value, /医师说“我从未收信。谁签的字？”随后离开。/u);
    assert.match(value, /原话：医师“谁签的字？”/u);
    assert.match(value, /交还原件前须核验印章/u);
    const metadata = blocks => blocks.map(({ text, ...rest }) => rest);
    assert.deepEqual(metadata(store.injectionSnapshot.blocks), metadata(before));
    const stats = memoryOverviewStats(store, [], settings);
    assert.equal(Object.values(stats.tokenBreakdown).reduce((a, b) => a + b), stats.estimatedTokens);
    assert.equal(refreshSnapshot(store, settings, 'manual reinject').value, value);
    assert.equal(buildInjection(store, { ...settings, strictCacheMode: false }), value);
    assert.equal(refreshSnapshot(store, { ...settings, compactRollingMemory: false }, 'settings changed').value, full);
    const { injectionSnapshot, ...records } = store;
    assert.deepEqual(records, original);
});

test('manual and unstructured memories can exceed the soft target without clipping', () => {
    const store = fixture();
    store.longMemories[0].manualEdited = true;
    store.checkpoints[0].status = 'manual-edited';
    store.checkpoints[0].content += '\n关键事件（未闭合）：医师说“请听我说。先别走。';
    delete store.summaries.m56.format;
    const full = refreshSnapshot(store, { ...settings, compactRollingMemory: false }).value;
    assert.equal(refreshSnapshot(store, settings).value, full);
    assert.ok(estimateTokenCount(full) > ROLLING_TOKEN_TARGET);
});

test('soft target preserves disclosures, explanations, outcomes and the recent handoff under pressure', () => {
    const store = createEmptyStore('synthetic');
    const events = [
        '林收到一封来信，钥匙在车站。她把信收起来。她说这是朋友的私事。她回信说会代为保管。',
        '乔以为林要离开。林解释车票是替妹妹买的。乔并未告诉其他人。',
        '初稿安排两人值班。商量后换成四人轮岗。新表发出，次日执行。',
        '借车每天只限两次。一趟往返计一次，按此计数口径登记。救援属于例外。',
    ];
    const stageEnd = '信使把纸船放在水面上。三人目送它漂到桥下。';
    const blocks = [
        { type: 'keep', text: '留'.repeat(ROLLING_TOKEN_TARGET) },
        { type: 'checkpoint', coversHistory: true, text: [
            ...events.map((body, i) => `关键事件（记录${i}）：${body}${filler}`),
            '关键事件（告别）：' + stageEnd,
        ].join('\n') },
        ...[1, 2].map(i => ({ type: 'summary-story', coversHistory: true,
            text: `标题：晚归${i}\n事件：${filler}小船靠岸了。${filler}` })),
    ];
    const original = structuredClone(blocks);
    const result = budgetRollingBlocks(blocks, store, []);
    for (const event of [...events, stageEnd]) assert.ok(result[1].text.includes(event));
    assert.ok(!result[1].text.includes(filler));
    assert.deepEqual(result.slice(2), original.slice(2));
    assert.deepEqual(blocks, original);
});

test('a short protected aside cannot displace the action named by the title', () => {
    const blocks = [
        { type: 'keep', text: '留'.repeat(ROLLING_TOKEN_TARGET) },
        { type: 'long-story', coversHistory: true,
            text: '关键事件（木桥修复）：工匠确认木桥修复完毕，拆掉路障后让村民先行。邻居笑他违约了。' + filler },
    ];
    const [, story] = budgetRollingBlocks(blocks, createEmptyStore('synthetic'), []);
    assert.match(story.text, /修复完毕，拆掉路障后让村民先行。邻居笑他违约了。…/u);
});

test('small snapshots, disabled budgeting and frozen publication retain their existing bytes', () => {
    const store = fixture();
    const frozen = { ...settings, injectionMode: INJECTION_MODES.CHECKPOINT_BOUNDARY };
    const full = refreshSnapshot(store, { ...frozen, compactRollingMemory: false }).value;
    assert.equal(refreshSnapshot(store, frozen, 'chat changed').value, full);
    assert.equal(refreshSnapshot(store, frozen, 'manual reinject').value, full);
    store.longMemories = [];
    const small = refreshSnapshot(store, { ...settings, compactRollingMemory: false }).value;
    assert.ok(estimateTokenCount(small) < ROLLING_TOKEN_TARGET);
    assert.equal(refreshSnapshot(store, settings).value, small);
    assert.equal(normalizeSettings({ compactRollingMemory: false }).compactRollingMemory, false);
    assert.match(configTemplate(), /data-setting="compactRollingMemory"/u);
});
