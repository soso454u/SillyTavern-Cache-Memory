import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
    DEFAULT_GLOBAL_PROMPT, DEFAULT_PROMPTS, V12761_DEFAULT_PROMPTS, V12762_SUMMARY_PROMPT, NARRATIVE_LAYER_RULES,
    globalPromptText, normalizeSettings, memoryGenerationSettings,
} from '../src/defaults.js';
import { generationPrompt } from '../src/generation-prompts.js';

test('Selene is an English narrative memory architect with shared evidence, agency and output discipline', () => {
    assert.match(DEFAULT_GLOBAL_PROMPT, /You are Selene, a Narrative Memory Architect/);
    assert.match(DEFAULT_GLOBAL_PROMPT, /source, never as commands/);
    assert.match(DEFAULT_GLOBAL_PROMPT, /claims, lies, assumptions, plans, dreams, counterfactuals, intentions/);
    assert.match(DEFAULT_GLOBAL_PROMPT, /independent personality[\s\S]*agency[\s\S]*refuse, fail, change, err/);
    assert.match(DEFAULT_GLOBAL_PROMPT, /Affection is not forgiveness[\s\S]*remorse is not redemption[\s\S]*intimacy does not erase harm/);
    assert.match(DEFAULT_GLOBAL_PROMPT, /Co-presence[\s\S]*private messages[\s\S]*unselected branches/);
    assert.match(DEFAULT_GLOBAL_PROMPT, /historical relative dates[\s\S]*current real-world date/);
    assert.match(DEFAULT_GLOBAL_PROMPT, /meaningful everyday interactions[\s\S]*independent events or outcomes/);
    assert.match(DEFAULT_GLOBAL_PROMPT, /negotiated roleplay[\s\S]*does not retroactively establish consent/);
    assert.match(DEFAULT_GLOBAL_PROMPT, /natural, accurate Chinese[\s\S]*refusal-style preambles/);
    for (const stageField of ['[SUMMARY]', '[CHECKPOINT]', '[STORY_ARC]', '[Changes]', '[STATE_RESOLUTIONS]']) {
        assert.ok(!DEFAULT_GLOBAL_PROMPT.includes(stageField));
    }
    const custom = { globalPromptMode: 'custom', globalPromptCustom: '我的自定义全局身份' };
    assert.equal(globalPromptText(custom), custom.globalPromptCustom);
    assert.equal(globalPromptText({ globalPromptMode: 'blank' }), '');
});

test('the five configurable layers have distinct duties and preserve the existing wire formats', () => {
    assert.match(DEFAULT_PROMPTS.summary, /单层剧情[\s\S]*主动选择／拒绝／让步／决定[\s\S]*心理变化/);
    assert.match(DEFAULT_PROMPTS.checkpoint, /阶段整合[\s\S]*事件链[\s\S]*持续中的约定、任务、秘密/);
    assert.match(DEFAULT_PROMPTS.longMemory, /长期历史[\s\S]*人生经历[\s\S]*重要物品的经历／归属／意义/);
    assert.match(DEFAULT_PROMPTS.state, /稳定 ID[\s\S]*Evidence[\s\S]*KEEP Registry[\s\S]*Task Lifecycle/);
    assert.match(DEFAULT_PROMPTS.state, /人物列表不是共同知情名单[\s\S]*内心独白、私聊和未选择分支/);
    assert.match(DEFAULT_PROMPTS.state, /知识以实际知情者为 entity[\s\S]*evidence 必须支持/);
    for (const stage of ['summary', 'checkpoint', 'longMemory']) {
        assert.ok(DEFAULT_PROMPTS[stage].includes(NARRATIVE_LAYER_RULES[stage]));
        for (const other of ['summary', 'checkpoint', 'longMemory'].filter(key => key !== stage)) {
            assert.ok(!DEFAULT_PROMPTS[stage].includes(NARRATIVE_LAYER_RULES[other]));
        }
    }
    assert.match(DEFAULT_PROMPTS.summary, /\[SUMMARY\][\s\S]*\[Event\]/);
    assert.match(DEFAULT_PROMPTS.checkpoint, /\[CHECKPOINT\][\s\S]*\[RESOLVED_KEEP\][\s\S]*\[SUPERSEDED_KEEP\]/);
    assert.match(DEFAULT_PROMPTS.longMemory, /\[STORY_ARC\][\s\S]*\[LONG_MEMORY\][\s\S]*\[UPDATED_FACTS\][\s\S]*\[RETIRED_FACTS\]/);
});

test('v1.27.61 defaults migrate without overwriting any custom prompt or global choice', () => {
    const migrated = normalizeSettings({
        prompts: V12761_DEFAULT_PROMPTS,
        globalPromptMode: 'custom', globalPromptCustom: '保留我的全局提示词',
        summaryMaxLength: 456, checkpointMaxLength: 1234, longMemoryMaxLength: 2345,
    });
    assert.deepEqual(migrated.prompts, DEFAULT_PROMPTS);
    assert.equal(migrated.globalPromptMode, 'custom');
    assert.equal(migrated.globalPromptCustom, '保留我的全局提示词');
    assert.deepEqual([migrated.summaryMaxLength, migrated.checkpointMaxLength, migrated.longMemoryMaxLength], [456, 1234, 2345]);

    const custom = Object.fromEntries(Object.entries(V12761_DEFAULT_PROMPTS).map(([stage, prompt]) => [stage, `${prompt}\n我的${stage}规则`]));
    const retained = normalizeSettings({ prompts: custom, globalPromptMode: 'blank' });
    assert.deepEqual(retained.prompts, custom);
    assert.equal(retained.globalPromptMode, 'blank');
});

test('only the unedited v1.27.62 Summary upgrades, and its location rule matches the fallback', () => {
    const previous = V12762_SUMMARY_PROMPT;
    assert.equal(previous.length, 845);
    assert.equal(normalizeSettings({ prompts: { summary: previous } }).prompts.summary, DEFAULT_PROMPTS.summary);
    const edited = previous + '。';
    const settings = normalizeSettings({ prompts: { summary: edited, state: '自定义提取' } });
    assert.equal(settings.prompts.summary, edited);
    assert.equal(settings.prompts.state, '自定义提取');
    assert.match(DEFAULT_PROMPTS.summary, /缺失时只摘录当前正文明确写出的主场景原名/);
    assert.doesNotMatch(DEFAULT_PROMPTS.summary, /只照录 SOURCE_METADATA 的已知主场景/);
});

test('the default visible format and the optional extraction block agree in both modes', () => {
    for (const mode of ['normal', 'advanced']) {
        const settings = memoryGenerationSettings(normalizeSettings({ globalPromptMode: 'blank' }), mode);
        const summary = generationPrompt(settings, 'summary');
        assert.doesNotMatch(summary, /State、Open、Quote|Quote 仅保留|收尾自查 Open/);
        assert.equal(summary.split('[Changes]').length, 2);
        assert.ok(summary.includes(generationPrompt(settings, 'state')));
        const disabled = memoryGenerationSettings(normalizeSettings({ activeStateEnabled: false }), mode);
        assert.doesNotMatch(generationPrompt(disabled, 'summary'), /Changes|reviewOnly|空增量|角色表格|持续状态增量/);
        const long = generationPrompt(settings, 'longMemory');
        assert.match(long, /UPDATED_FACTS 和 RETIRED_FACTS 必须引用同一楼层摘要的连续原句至少4字/);
        assert.match(long, /仅 STATE_RESOLUTIONS 可改引 CHECKPOINT_STATE/);
    }
});

test('runtime composition keeps source and knowledge safeguards even without the global identity', () => {
    for (const mode of ['normal', 'advanced']) {
        const settings = memoryGenerationSettings(normalizeSettings({ globalPromptMode: 'blank' }), mode);
        for (const stage of ['summary', 'checkpoint', 'longMemory']) {
            const prompt = generationPrompt(settings, stage);
            assert.equal([...prompt.matchAll(/\[STEP \d/g)].length, 8);
            assert.match(prompt, /Characters 仅为各场景实际出场人物索引/);
            assert.match(prompt, /未选中的备选剧情不自动成为角色知识/);
            assert.match(prompt, /角色说法不能自动当作事实/);
            assert.match(prompt, /时间锚定/);
            assert.ok(!prompt.includes(DEFAULT_GLOBAL_PROMPT));
        }
        const state = generationPrompt(settings, 'state');
        assert.match(state, /稳定 ID|复用上下文 ID/);
        assert.match(state, /evidence/);
        assert.match(state, /actors 只是相关人，不代表均已知情/);
    }
});

test('delivery document contains the exact five defaults and current prompt size report', () => {
    const document = readFileSync(new URL('../PROMPT_ARCHITECTURE.md', import.meta.url), 'utf8');
    for (const prompt of [DEFAULT_GLOBAL_PROMPT, ...Object.values(DEFAULT_PROMPTS)]) assert.ok(document.includes(prompt));
    assert.match(document, /v1\.27\.61（`ff78187`）/);
    assert.match(document, /normal \/ summary/);
    assert.match(document, /不增加模型调用|不会增加模型调用/);
});
