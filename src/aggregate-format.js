import { readSection } from './continuity.js?v=1.27.75';

export const isEmptyAggregateSection = text => /^(?:[-*•]\s*)?(?:无|暂无|无新增|无变化|none|\[none\]|\[\])[。.]?$/iu.test(text);

export const CHECKPOINT_SECTIONS = Object.freeze([
    ['stageStory', 'Stage Story', '本阶段剧情总结'],
    ['storySoFar', 'Story So Far', '必要前情'],
    ['characters', 'Characters', '人物状态'],
    ['currentState', 'Current State', '当前世界状态'],
    ['secretsKnowledge', 'Secrets & Knowledge', '秘密与认知差'],
    ['openThreads', 'Open Threads', '未解决事项'],
    ['continuityLocks', 'Continuity Locks', '连续性锁'],
]);

const LONG_MEMORY_SECTIONS = Object.freeze([
    ['longMemory', 'LONG_MEMORY', '必要前情'],
    ['updatedFacts', 'UPDATED_FACTS', '长期事实更新'],
    ['retiredFacts', 'RETIRED_FACTS', '已结束的历史事实'],
    ['storyArc', 'STORY_ARC', '本段剧情大总结'],
    ['trackedState', 'CURRENT_TRACKED_STATE', '角色状态'],
    ...CHECKPOINT_SECTIONS,
]);

export const longMemoryFields = fields => [...LONG_MEMORY_SECTIONS.filter(([key]) => key === 'storyArc' && Object.hasOwn(fields, key)),
    ...LONG_MEMORY_SECTIONS.filter(([key], index) => key !== 'storyArc' && (index < 3 || Object.hasOwn(fields, key)))];
export function hasLongStory(content) {
    const text = readSection(content, 'STORY_ARC');
    return Boolean(text.trim()) && !/^(?:[-*•]\s*)?(?:无|none|无新增)[。.]?$/iu.test(text.trim());
}
export const isLegacyLong = memory => !hasLongStory(memory.content) && (memory.memoryKind === 'facts'
    || /\[(?:LONG_MEMORY|UPDATED_FACTS|RETIRED_FACTS)\]/iu.test(String(memory.content ?? '')));

export function parseCheckpointSections(content) {
    const text = String(content ?? '');
    const parts = text.split(/^\s*\[([^\]\n]+)\]\s*$/m);
    const names = parts.filter((_, index) => index % 2 === 1).map(name => name.toLowerCase());
    const allowed = ['checkpoint', 'keep', 'resolved_keep', 'superseded_keep', 'state_resolutions',
        ...CHECKPOINT_SECTIONS.map(([, section]) => section.toLowerCase())];
    // Recognize narrative CPs without displaying protocol markers. Unknown or
    // duplicated custom fields keep the raw editor so no content is lost on save.
    const wrapper = readSection(text, 'CHECKPOINT');
    if (parts[0].trim() || (wrapper && !isEmptyAggregateSection(wrapper)) || !names.some(name => ['checkpoint', 'stage story'].includes(name))
        || new Set(names).size !== names.length || names.some(name => !allowed.includes(name))) return null;
    const fields = Object.fromEntries(CHECKPOINT_SECTIONS.filter(([, section]) => names.includes(section.toLowerCase()))
        .map(([key, section]) => [key, readSection(text, section)]));
    return Object.values(fields).some(Boolean) ? fields : null;
}

export function buildCheckpointContent(fields) {
    return ['[CHECKPOINT]', ...CHECKPOINT_SECTIONS.filter(([key]) => Object.hasOwn(fields, key))
        .flatMap(([key, section]) => [`[${section}]`, String(fields[key] ?? '').trim() || '无'])]
        .join('\n');
}

export function parseLongMemorySections(content) {
    const text = String(content ?? '');
    const parts = text.split(/^\s*\[([^\]\n]+)\]\s*$/m);
    const names = parts.filter((_, index) => index % 2 === 1).map(name => name.toUpperCase());
    // Custom formats remain fully visible and editable without losing extra sections.
    if (parts[0].trim() || !names.some(name => ['LONG_MEMORY', 'STORY_ARC'].includes(name)) || new Set(names).size !== names.length
        || names.some(name => !LONG_MEMORY_SECTIONS.some(([, section]) => section.toUpperCase() === name))) return null;
    return Object.fromEntries(LONG_MEMORY_SECTIONS.filter(([, section], index) => index < 3 || names.includes(section.toUpperCase()))
        .map(([key, section]) => [key, readSection(text, section)]));
}

export function buildLongMemoryContent(fields) {
    return longMemoryFields(fields).flatMap(([key, section]) => [`[${section}]`, String(fields[key] ?? '').trim()
        || (['longMemory', 'updatedFacts', 'retiredFacts'].includes(key) ? '无' : '')]).join('\n');
}

export function aggregateLengthStatus(baseStatus, record, sections) {
    if (record.status === 'failed' || !String(record.content ?? '').trim()) return baseStatus;
    const count = sections.map(section => section.text).filter(Boolean).join('\n').length;
    return count ? `${baseStatus} · ${count} 字` : baseStatus;
}

const AGGREGATE_READING_LABELS = new Map([
    ...LONG_MEMORY_SECTIONS.map(([, section, label]) => [section.toLowerCase(), label]),
    ['checkpoint', '阶段概述'], ['events', '阶段事件'], ['keep', '持续事项'],
]);
const AGGREGATE_INTERNAL_SECTIONS = new Set(['resolved_keep', 'superseded_keep', 'state_resolutions']);

// Reading is tolerant of imported and custom formats. The editor still uses
// its stricter parser so saving cannot discard unfamiliar sections.
export function aggregateReadingSections(content, { long = false } = {}) {
    const parts = String(content ?? '').replace(/\r\n?/g, '\n').split(/^[ \t]*\[([^\][\n{}"]+)\][ \t]*$/m);
    const sections = [];
    const story = [];
    if (parts[0].trim()) sections.push({ label: '', text: parts[0].trim() });
    for (let index = 1; index < parts.length; index += 2) {
        const heading = parts[index].trim();
        const name = heading.toLowerCase();
        if (AGGREGATE_INTERNAL_SECTIONS.has(name)) continue;
        const label = AGGREGATE_READING_LABELS.get(name);
        const text = parts[index + 1].trim();
        if (label && (!text || isEmptyAggregateSection(text))) continue;
        const destination = long && name === 'story_arc' ? story : sections;
        destination.push({ label: label ?? heading, text });
    }
    return [...story, ...sections];
}
