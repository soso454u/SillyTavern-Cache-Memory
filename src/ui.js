import { CHARACTER_TABLES, CHARACTER_COLUMNS, normalizeCharacterTables, tableForRecord, characterTablesEnabled } from './character-tables.js?v=1.27.67';
import { referenceCandidates, referenceSignature } from './character-sources.js?v=1.27.67';
import { applyUITheme } from './ui-theme.js?v=1.27.67';
import { stageStartLabel, getSummaryEntries, getSummaryEntryAt, captureTimeline, displayFloor, sourceFloor } from './opening-source.js?v=1.27.67';
import { generationPrompt } from './generation-prompts.js?v=1.27.67';
import { bindDialogViewport, resolveUIRoot, viewportSize } from './ui-context.js?v=1.27.67';
import { effectiveInjectionMode, refreshSnapshot } from './cache-control.js?v=1.27.67';
import { API_PROVIDERS, memoryGenerationSettings, modePromptDefaults, globalPromptText, GENERATION_TRANSPORTS, INJECTION_MODES, PLUGIN_VERSION, THINKING_MODES } from './defaults.js?v=1.27.67';
import { HistoryBackfill, parseFloorSelection } from './history-backfill.js?v=1.27.67';
import { chatFloorOffset, chatInheritedThrough, downloadJson, downloadText, formatDate, getAssistantMessages } from './utils.js?v=1.27.67';
import { collectKeepItems, isUsableMemory, projectLongFacts, readSection } from './continuity.js?v=1.27.67';
import { buildStructuredSummary } from './summary-format.js?v=1.27.67';
import { SUMMARY_FILTER_MODES } from './summary-source.js?v=1.27.67';
import { parseFloorSummary } from './summarizer.js?v=1.27.67';
import { projectActiveState, isTrackedActive } from './active-state.js?v=1.27.67';

import { memoryHealth, summaryForEntry, summaryVersion, indexSummaries, currentSummaryHealth, mergeMemoryStores, memoryContentDigest } from './memory-store.js?v=1.27.67';
import { inspectMemoryImport, prepareMemoryImport } from './memory-import.js?v=1.27.67';

const STYLE_ID = 'cache-memory-parent-style';
const OWNER_KEY = '__cacheMemoryUIOwner';
const ROOT_ID = 'cache-memory-settings';
const CONFIG_ID = 'cache-memory-config';
const MANAGER_ID = 'cache-memory-manager';
const WAND_CONTAINER_ID = 'cache-memory-wand-container';
const WAND_ENTRY_ID = 'cache-memory-wand-entry';
const CHARACTER_WORKSHEETS = [
    ...CHARACTER_TABLES,
    { key: 'details', label: '补充资料' },
    { key: 'history', label: '旧值历史' },
    { key: 'sources', label: '设定来源' },
];
const isEmptyAggregateSection = text => /^(?:[-*•]\s*)?(?:无|暂无|无新增|无变化|none|\[none\]|\[\])[。.]?$/iu.test(text);

const CHECKPOINT_SECTIONS = Object.freeze([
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

const longMemoryFields = fields => [...LONG_MEMORY_SECTIONS.filter(([key]) => key === 'storyArc' && Object.hasOwn(fields, key)),
    ...LONG_MEMORY_SECTIONS.filter(([key], index) => key !== 'storyArc' && (index < 3 || Object.hasOwn(fields, key)))];
export function hasLongStory(content) {
    const text = readSection(content, 'STORY_ARC');
    return Boolean(text.trim()) && !/^(?:[-*•]\s*)?(?:无|none|无新增)[。.]?$/iu.test(text.trim());
}
const isLegacyLong = memory => !hasLongStory(memory.content) && (memory.memoryKind === 'facts'
    || /\[(?:LONG_MEMORY|UPDATED_FACTS|RETIRED_FACTS)\]/iu.test(String(memory.content ?? '')));

const trackedStatusLabel = status => ({ active: '有效', published: '已发布', ready: '待结算', unclaimed: '待领取', completed: '已完成', failed: '失败', cancelled: '已取消', expired: '已结束' }[status] || status);

export function estimateTokenCount(value) {
    let tokens = 0;
    let asciiLength = 0;
    const flushAscii = () => {
        tokens += Math.ceil(asciiLength / 4);
        asciiLength = 0;
    };
    for (const character of String(value ?? '')) {
        if (character.codePointAt(0) <= 0x7f) {
            if (!/\s/.test(character)) asciiLength += 1;
        } else {
            flushAscii();
            if (!/\s/u.test(character)) tokens += 1;
        }
    }
    flushAscii();
    return tokens;
}

// Diagnostics only. Matching source fingerprints cannot prove factual fidelity.
export function summarySourceAudit(store, assistants) {
    const { byFloor } = indexSummaries(store);
    return (assistants ?? []).map(entry => {
        const record = summaryForEntry(store, entry, byFloor);
        let status = 'matched', label = '正文版本一致';
        if (!record) { status = 'missing'; label = '没有已保存摘要'; }
        else if (record.status === 'failed') { status = 'failed'; label = '摘要生成失败'; }
        else if (!isUsableMemory(record)) { status = 'unknown'; label = '摘要状态待核对'; }
        else if (record.sourceContentFingerprint) {
            if (record.sourceContentFingerprint !== entry.contentFingerprint) {
                status = 'changed'; label = '当前正文与摘要来源版本不同';
            }
        } else if (!record.sourceFingerprint || record.sourceFingerprint !== entry.fingerprint) {
            status = 'unknown'; label = '来源无法确认（旧记录或消息身份变化）';
        }
        return { floor: entry.floor, entry, record, status, label };
    });
}

function completedRanges(latestFloor, interval) {
    const ranges = [];
    for (let startFloor = 1; startFloor + interval - 1 <= latestFloor; startFloor += interval) {
        ranges.push([startFloor, startFloor + interval - 1]);
    }
    return ranges;
}

function compactRanges(ranges) {
    const labels = ranges.slice(0, 4).map(([start, end]) => `第${start}–${end}层`);
    return `${labels.join('、')}${ranges.length > labels.length ? ` 等 ${ranges.length} 段` : ''}`;
}

export function summaryHealthDetails(store, assistants, byFloor = indexSummaries(store).byFloor) {
    const summaries = store?.summaries && typeof store.summaries === 'object' ? store.summaries : {};
    const entries = Array.isArray(assistants) ? assistants : [];
    const matched = new Set();
    const details = [];
    for (const entry of entries) {
        const record = summaryForEntry(store, entry, byFloor);
        if (record) matched.add(record);
        const health = currentSummaryHealth(record, entry);
        if (health.code !== 'valid') details.push({ floor: entry.floor, messageId: entry.messageId, isOpening: Boolean(entry.isOpening),
            reason: health.code, label: health.code === 'missing' ? '尚未生成摘要，可补全' : health.label, current: true });
    }
    for (const [key, record] of Object.entries(summaries)) {
        if (matched.has(record)) continue;
        if (store?.autoSummarizeOpening === false && Number(record?.floor) === 0) { matched.add(record); continue; }
        const id = String(record?.messageId || key);
        const related = entries.find(entry => entry.relatedMessageIds?.includes(key)
            || record.sourceMessageKey && record.sourceMessageKey === entry.sourceMessageKey
            || entry.messageId === id);
        const reason = related ? 'old-version' : 'source-unloaded';
        const label = reason === 'old-version'
            ? '当前消息的旧版本 / 重复存储记录，未参与整理' : '来源消息当前未加载；摘要保留且不自动判定 orphaned';
        const floor = record?.floor;
        details.push({ floor: Number.isSafeInteger(floor) && floor >= 0 ? floor : null, messageId: id, reason, label, current: false });
    }
    return details.sort((a, b) => (a.floor ?? Infinity) - (b.floor ?? Infinity) || a.messageId.localeCompare(b.messageId));
}

export function memoryOverviewStats(store, assistants, settings) {
    const safeStore = {
        summaries: {}, checkpoints: [], longMemories: [], keepRegistry: {},
        ...(store && typeof store === 'object' ? store : {}),
    };
    const entries = (Array.isArray(assistants) ? assistants : [])
        .filter(entry => !(entry.isOpening && safeStore.autoSummarizeOpening === false));
    const floorOffset = entries.some(entry => entry.isOpening) ? 1 : 0;
    const shownFloor = floor => floor + floorOffset;
    const shownRangeStart = floor => floorOffset && floor === 1 ? 1 : shownFloor(floor);
    const checkpointInterval = Math.max(1, Number(settings?.checkpointInterval) || 5);
    const longMemoryInterval = Math.ceil(Math.max(checkpointInterval, Number(settings?.longMemoryInterval) || 50) / checkpointInterval) * checkpointInterval;
    const checkpoints = safeStore.checkpoints.filter(isUsableMemory);
    const longMemories = safeStore.longMemories.filter(isUsableMemory);
    const latestFloor = Math.max(entries.at(-1)?.floor ?? 0, ...checkpoints.map(row => row.endFloor), ...longMemories.map(row => row.endFloor), 0);
    const checkpointRanges = completedRanges(latestFloor, checkpointInterval);
    const longRanges = completedRanges(latestFloor, longMemoryInterval);
    const { byFloor } = indexSummaries(safeStore);
    const summaryDetails = summaryHealthDetails(safeStore, entries, byFloor);
    const currentIssues = summaryDetails.filter(item => item.current);
    const usableSummaries = entries.filter(entry => currentSummaryHealth(summaryForEntry(safeStore, entry, byFloor), entry).code === 'valid');
    const generatedSummaries = entries.filter(entry => {
        const row = summaryForEntry(safeStore, entry, byFloor);
        return isUsableMemory(row);
    });
    const missingCheckpointRanges = checkpointRanges.filter(([start, end]) => !checkpoints.some(item => item.startFloor === start && item.endFloor === end));
    const missingSummaryFloors = currentIssues.map(item => item.floor);
    const missingLongRanges = longRanges.filter(([start, end]) => !longMemories.some(item => item.startFloor === start && item.endFloor === end));
    const longDueThrough = longRanges.at(-1)?.[1] ?? 0;
    const checkpointGapsBlockingLong = missingCheckpointRanges.filter(([, end]) => end <= longDueThrough);
    const issues = [];
    if (missingSummaryFloors.length) {
        issues.push(`Summary 待处理：${missingSummaryFloors.length} 层（${currentIssues.slice(0, 8).map(item => `第${shownFloor(item.floor)}层${item.isOpening ? '（开场白）' : ''}：${item.label}`).join('；')}）。`);
    }
    const aggregateDetails = [];
    for (const [type, ranges, list] of [['Checkpoint', missingCheckpointRanges, safeStore.checkpoints], ['Long Memory', missingLongRanges, safeStore.longMemories]]) {
        for (const [start, end] of ranges) {
            const item = list.find(row => row.startFloor === start && row.endFloor === end);
            aggregateDetails.push({ type, id: item?.id, startFloor: start, endFloor: end, ...memoryHealth(item) });
        }
        const details = aggregateDetails.filter(row => row.type === type);
        if (details.length) issues.push(`${type} 待处理 ${details.length} 段（${details.slice(0, 8).map(row => `${row.id || '未生成'} 第${shownRangeStart(row.startFloor)}–${shownFloor(row.endFloor)}层：${row.label}`).join('；')}）。`);
    }
    const injectionValue = String(safeStore.injectionSnapshot?.value ?? '');
    const blockCount = (safeStore.injectionSnapshot?.blocks ?? []).filter(block => block.type === 'checkpoint'
        || block.type === 'story' && /^(?:story:cp:|story:legacy:)/u.test(block.id ?? '')).length;
    // Count outer injection blocks, not their inner [CHECKPOINT] format header.
    const textCount = injectionValue.match(/^\[(?:LATEST_CHECKPOINT|CHECKPOINT_[^\]\n]+|CHECKPOINT\s*\|[^\]\n]+)\]/gm)?.length ?? 0;
    const longBlockCount = (safeStore.injectionSnapshot?.blocks ?? []).filter(block => block.type === 'long-story'
        || block.type === 'story' && String(block.id ?? '').startsWith('story:long:')).length;
    const longTextCount = injectionValue.match(/^\[LONG_STORY_[^\]\n]+\]/gm)?.length ?? 0;
    const missingLongExplanation = checkpoints.length && missingLongRanges.length
        ? `尚缺大总结：${compactRanges(missingLongRanges.map(([start, end]) => [shownRangeStart(start), shownFloor(end)]))}。目前保留相应小总结；可到“长期总结”页生成，需调用模型。` : '';
    const shortHistory = settings?.injectionMode === INJECTION_MODES.CHECKPOINT_SHORT_HISTORY;
    const rolling = settings?.injectionMode === INJECTION_MODES.ROLLING;
    return {
        summaries: { actual: usableSummaries.length, generated: generatedSummaries.length, expected: entries.length },
        checkpoints: { actual: checkpoints.length, expected: checkpointRanges.length },
        longMemories: { actual: longMemories.length, expected: longRanges.length },
        activeLongFacts: projectLongFacts(safeStore).facts.filter(item => isTrackedActive(item)).length,
        activeKeeps: collectKeepItems(safeStore).filter(item => isTrackedActive(item)).length,
        injectedCheckpoints: safeStore.injectionSnapshot?.blocks?.length ? blockCount : textCount,
        injectedLongMemories: safeStore.injectionSnapshot?.blocks?.length ? longBlockCount : longTextCount,
        injectedSummaries: (safeStore.injectionSnapshot?.blocks ?? []).filter(block => block.type === 'summary-story').length,
        injectedTables: (safeStore.injectionSnapshot?.blocks ?? []).filter(block => ['table', 'snapshot'].includes(block.type)).length,
        injectionExplanation: shortHistory
            ? `CP／Long 作为冻结前缀。本次请求用楼层摘要接续尚未覆盖的旧剧情，保留最近 ${settings.recentRawFloors} 层 char 正文。此处只统计冻结部分。`
            : rolling
            ? `最多发送最近 ${settings.recentRawFloors} 层 char 正文，开场白也计入此上限。更早剧情由长期总结／阶段总结和楼层摘要接续；缺少摘要时，旧正文仍会按上限省略。`
            : [!checkpoints.length ? (usableSummaries.length < checkpointInterval
            ? `当前仅有 ${usableSummaries.length} 条可用摘要，尚未凑齐 ${checkpointInterval} 层阶段总结；重新注入不会自动生成。`
            : '已有摘要但阶段总结尚未生成，可在概览补齐。')
            : !blockCount && !textCount ? '已有阶段总结尚未进入冻结快照；可手动重新注入，或等待原有发布边界。' : '', missingLongExplanation].filter(Boolean).join(' '),
        estimatedTokens: estimateTokenCount(injectionValue),
        recentBodyWindow: rolling ? `最多最近 ${settings.recentRawFloors} 层 char`
            : shortHistory ? `最近${settings.recentRawFloors}层 char（缺记忆时额外保留）` : '由 SillyTavern 上下文设置控制',
        storedSummaryRecords: Object.keys(safeStore.summaries).length,
        summaryDetails, aggregateDetails,
        repairExplanation: currentIssues.length ? '可点击「一键补全所有记忆」，从现有聊天正文生成缺少的摘要，再补齐阶段／长期总结。若补全失败，请在「模型接口」检查独立接口的连接测试，并在「高级生成设置 → 生成日志」查看原因。' : '',
        issues,
    };
}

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

function aggregateLengthStatus(baseStatus, record, sections) {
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
function aggregateReadingSections(content, { long = false } = {}) {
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

function appendAggregateReading(ui, body, sections) {
    if (!sections.length) {
        body.append(ui.element('p', 'cache-memory-empty', '暂无总结正文'));
        return;
    }
    const reading = ui.element('div', 'cache-memory-structured-sections');
    for (const { label, text } of sections) {
        const section = ui.element('section', 'cache-memory-structured-section');
        if (label) section.append(ui.element('h5', '', label));
        for (const paragraph of text.split(/\n(?:[ \t]*\n)+|\n(?=[ \t]*[-*•][ \t]+时间[：:])/u).filter(Boolean)) {
            const [first, ...lines] = paragraph.split('\n');
            const scene = first.match(/^[ \t]*[-*•][ \t]+(时间[：:].+)$/u);
            if (scene) section.append(ui.element('p', 'cache-memory-scene-time', scene[1]));
            const prose = scene ? lines.join('\n').trim() : paragraph;
            if (prose) section.append(ui.element('p', '', prose));
        }
        reading.append(section);
    }
    body.append(reading);
}

const NOTIFICATION_TIMEOUT_OPTIONS = {
    timeOut: 3000,
    extendedTimeOut: 0,
    closeOnHover: false,
    hideDuration: 0,
    tapToDismiss: true,
};

function notify(type, message) {
    const root = resolveUIRoot();
    const owner = root.window?.[OWNER_KEY] ?? root[OWNER_KEY];
    if (owner?.config && !owner.config.hidden) {
        owner.setStatus(type === 'error' ? 'error' : type === 'warning' ? 'warning' : 'success', message);
        return;
    }
    const toaster = root.toastr;
    if (toaster?.[type]) toaster[type](message, 'Cache Memory', NOTIFICATION_TIMEOUT_OPTIONS);
    else console[type === 'error' ? 'error' : 'info']('[Cache Memory]', message);
}

export function formatModelListFailure(result) {
    const diagnostics = result?.diagnostics ?? {};
    const lines = [
        '模型列表获取失败',
        `URL: ${diagnostics.endpoint || '未知'}`,
        `状态: ${diagnostics.upstream && !diagnostics.upstream.startsWith('未提供') ? diagnostics.upstream : diagnostics.proxy || '未知'}`,
    ];
    const responseBody = diagnostics.proxyBody || diagnostics.directBody;
    const exception = diagnostics.proxyException || diagnostics.directException;
    if (responseBody) lines.push(`响应（前 500 字）: ${responseBody}`);
    if (exception) lines.push(`错误: ${exception}`);
    lines.push('疑似 CORS: 否（请求由 SillyTavern 同源后端转发）');
    if (diagnostics.proxyEndpoint) lines.push(`代理 URL: ${diagnostics.proxyEndpoint}`);
    if (diagnostics.proxy && diagnostics.proxy !== '未请求') lines.push(`代理状态: ${diagnostics.proxy}`);
    const repeatedBody = /^HTTP \d+:/.test(result?.error ?? '')
        && [diagnostics.directBody, diagnostics.proxyBody].some(body => body && result.error.endsWith(body));
    if (result?.error && !repeatedBody && result.error !== exception) {
        lines.push(`错误: ${result.error}`);
    }
    return lines.join('\n');
}

export function formatConnectionFailure(error) {
    const d = error.diagnostics ?? {};
    const upstream = String(d.upstream || '未提供').replace(/^HTTP\s+/i, '');
    const categoryLabels = {
        authentication_error: 'API Key / 鉴权错误', permission_error: '权限错误', endpoint_error: 'Endpoint / 路径错误',
        rate_limit_error: '限流', upstream_error: '上游服务异常', timeout: '请求超时',
        proxy_error: 'SillyTavern 后端代理错误', network_error: '服务端网络错误', cancelled: '请求已取消', invalid_response: '响应无可用内容',
    };
    return [error.category === 'invalid_response' ? '测试未获得有效输出' : error.category === 'cancelled' ? '测试已取消' : '连接失败', `URL: ${d.endpoint || '未知'}`, `代理状态：${d.proxy || '未请求'}`,
        `上游 HTTP：${upstream}`, `错误类型：${categoryLabels[error.category] || '未知错误'}`,
        `响应前 500 字：${d.proxyBody || '无可读取响应'}`, `错误：${error.message}`].join('\n');
}

export function formatSummaryFailure(record) {
    const d = record.errorDiagnostics;
    if (!d) return record.error || '未知错误';
    const upstream = d.upstream?.match(/^HTTP (\d+)/)?.[1];
    const category = record.errorCode === 'REQUEST_TIMEOUT' ? '客户端超时（达到插件超时设置）'
        : upstream === '504' ? '上游 HTTP 504（网关超时）'
        : record.errorCategory === 'proxy_error' ? 'SillyTavern 后端或其网关失败'
        : upstream ? `上游 HTTP ${upstream}` : 'SillyTavern 后端返回失败（上游状态未提供）';
    return `${category}\n${record.error || '未知错误'}\n代理状态：${d.proxy || '未知'}\n上游状态：${d.upstream || '未提供'}`;
}

// Measure after mounting: one line for short content, a bounded scroll area for long text.
export function resizeMemoryTextarea(input) {
    const view = input.ownerDocument?.defaultView;
    if (!view || !input.getClientRects().length) return;
    const style = view.getComputedStyle(input);
    const border = (parseFloat(style.borderTopWidth) || 0) + (parseFloat(style.borderBottomWidth) || 0);
    const expanded = input.dataset?.memoryExpanded === 'true';
    const limit = expanded ? Math.min(480, view.innerHeight * 0.55)
        : input.dataset?.memoryCompact === 'true' ? Math.min(136, view.innerHeight * 0.24) : Math.min(240, view.innerHeight * 0.35);
    input.style.height = 'auto';
    input.style.height = `${expanded ? limit : Math.min(limit, input.scrollHeight + border)}px`;
}

function settingsHost(doc) {
    return doc.querySelector('#extensions_settings2')
        ?? doc.querySelector('#extensions_settings')
        ?? doc.querySelector('#extensions_settings_block');
}

function memoryConflictPolicySelect() {
    return `<select data-setting="memoryConflictPolicy">
        <option value="ask">每次手动处理</option>
        <option value="local">自动以本机为准</option>
        <option value="server">自动以服务器为准</option>
    </select>`;
}

function settingsTemplate() {
    return `
        <div id="${ROOT_ID}" class="inline-drawer cache-memory-settings">
            <div class="inline-drawer-toggle inline-drawer-header">
                <b>缓存记忆</b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content">
                <div class="cache-memory-launcher-options">
                    <label class="checkbox_label"><input type="checkbox" data-setting="enabled"><span>启用缓存记忆</span></label>
                    <label class="checkbox_label"><input type="checkbox" data-setting="showWandButton"><span>在魔法棒菜单中显示</span></label>
                </div>
                <label class="cache-memory-launcher-policy"><span>记忆同步冲突默认处理</span>${memoryConflictPolicySelect()}</label>
                <div class="cache-memory-actions cache-memory-launcher-actions">
                    <button type="button" class="menu_button" data-open-settings><i class="fa-solid fa-sliders"></i> 打开设置</button>
                    <button type="button" class="menu_button" data-open-manager><i class="fa-solid fa-box-archive"></i> 记忆管理</button>
                </div>
                <div class="cache-memory-launcher-footer">
                    <div class="cache-memory-status" data-cache-status data-state="idle" role="status">等待生成</div>
                    <small class="cache-memory-version">v${PLUGIN_VERSION}</small>
                </div>
            </div>
        </div>`;
}

function managerPanelTemplate() {
    return `
        <section id="${MANAGER_ID}" class="cache-memory-tab-panel cache-memory-manager-panel" role="tabpanel" data-settings-panel="manager">
            <nav class="cache-memory-manager-tabs" aria-label="记忆管理页面">
                <button type="button" data-manager-view="overview">概览</button><button type="button" data-manager-view="summaries">楼层摘要</button><button type="button" data-manager-view="checkpoints">阶段总结</button><button type="button" data-manager-view="long">长期总结</button><button type="button" data-manager-view="tables">角色表格</button>
            </nav>
            <div class="cache-memory-save-state" data-memory-save-box data-state="unknown"><strong>保存</strong><span data-memory-save-status>状态未知</span></div>
            <div class="cache-memory-conflict-tools">
                <div class="cache-memory-actions" data-memory-conflict-actions hidden>
                    <button type="button" class="menu_button" data-memory-conflict="merge">合并双方</button>
                    <button type="button" class="menu_button" data-memory-conflict="export">导出冲突副本</button>
                    <button type="button" class="menu_button cache-memory-danger" data-memory-conflict="server">以服务器为准</button>
                    <button type="button" class="menu_button cache-memory-danger" data-memory-conflict="local">以本机为准</button>
                </div>
                <div data-conflict-details></div>
            </div>
            <div class="cache-memory-manager-content" data-manager-content></div>
            <div class="cache-memory-manager-tools">
                <p class="cache-memory-action-status" data-manager-action-status role="status" aria-live="polite" hidden></p>
                <section class="cache-memory-maintenance" data-manager-overview-only>
                    <h4>备份、导入与恢复</h4>
                    <div class="cache-memory-actions" role="group" aria-label="文件与聊天">
                        <button type="button" class="menu_button" data-export>下载记忆 JSON</button>
                        <button type="button" class="menu_button" data-export-chat>下载聊天＋记忆</button>
                        <button type="button" class="menu_button" data-import-merge>导入记忆 JSON</button>
                        <button type="button" class="menu_button" data-create-branch>创建平行线聊天</button>
                        <input type="file" accept="application/json,.json" data-import-merge-file hidden>
                    </div>
                    <div class="cache-memory-actions cache-memory-maintenance-secondary" role="group" aria-label="服务器与恢复副本">
                        <button type="button" class="menu_button" data-save-memory title="以当前本机记忆为准上传，覆盖前备份服务器原数据">上传记忆到服务器</button>
                        <button type="button" class="menu_button" data-read-server>从服务器恢复记忆</button>
                        <button type="button" class="menu_button" data-upload-backup hidden>下载上传前服务器备份</button>
                        <button type="button" class="menu_button" data-pending-backup hidden>下载待保存副本</button>
                        <button type="button" class="menu_button" data-find-recovery>查找恢复副本</button>
                    </div>
                    <div data-recovery-candidates hidden></div>
                </section>
                <section class="cache-memory-maintenance" data-manager-overview-only>
                    <h4>检查与修复</h4>
                    <p class="cache-memory-maintenance-status" data-memory-diagnostics></p>
                    <div class="cache-memory-actions">
                        <button type="button" class="menu_button" data-validate-memory>检查记忆状态</button>
                        <button type="button" class="menu_button" data-audit-open>对照原文和摘要</button>
                        <button type="button" class="menu_button" data-reinject>重新注入</button>
                        <button type="button" class="menu_button" data-reparse-summaries>重新解析摘要</button>
                        <button type="button" class="menu_button" data-cleanup-summaries title="清理已确认归属且已有当前摘要的旧 Swipe 和重复记录">清理旧摘要</button>
                        <button type="button" class="menu_button" data-trim-chat-memory>记忆只保留到第 N 层</button>
                        <button type="button" class="menu_button cache-memory-danger" data-clear-current-chat>清空当前聊天记忆</button>
                    </div>
                    <div class="cache-memory-summary-audit" data-summary-audit hidden></div>
                </section>
                <details class="cache-memory-advanced-records"><summary>高级资料与旧版记录</summary>
                    <div class="cache-memory-actions"><button type="button" data-manager-view="facts">长期事实</button><button type="button" data-manager-view="keeps">KEEP</button><button type="button" data-manager-view="threads">旧版任务记录</button><button type="button" data-manager-view="states">旧版角色状态</button></div>
                </details>
            </div>
        </section>`;
}

export function configTemplate() {
    return `
        <div id="${CONFIG_ID}" class="cache-memory-overlay" hidden>
            <div class="cache-memory-config-frame">
            <div class="cache-memory-config-panel" role="dialog" aria-modal="true" aria-labelledby="cache-memory-config-title">
                <div class="cache-memory-pinned">
                <header class="cache-memory-dialog-header">
                    <div class="cache-memory-dialog-title" title="拖动标题栏移动弹窗">
                        <i class="fa-solid fa-brain" aria-hidden="true"></i>
                        <div><h3 id="cache-memory-config-title">缓存记忆</h3><small class="cache-memory-auto-save" data-settings-save-state data-state="saved" role="status">已自动保存</small></div>
                    </div>
                    <div class="cache-memory-header-actions"><div class="cache-memory-theme-controls" role="group" aria-label="界面主题"><button type="button" data-theme-mode="light" aria-label="日间模式" title="日间模式" aria-pressed="false"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5"/></svg></button><button type="button" data-theme-mode="dark" aria-label="夜间模式" title="夜间模式" aria-pressed="false"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20.5 13A8.5 8.5 0 0 1 11 3.5 8.5 8.5 0 1 0 20.5 13Z"/></svg></button><button type="button" data-theme-mode="system" aria-label="跟随系统深浅色" title="跟随系统深浅色" aria-pressed="false"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8m-4-4v4M12 4v13"/></svg></button></div><button type="button" class="menu_button cache-memory-icon-button" data-settings-close title="关闭" aria-label="关闭"><span aria-hidden="true">×</span></button></div>
                </header>
                <nav class="cache-memory-tabs" role="tablist" aria-label="Cache Memory 设置">
                    <button type="button" class="cache-memory-tab is-active" role="tab" aria-selected="true" data-settings-tab="manager"><i class="fa-solid fa-box-archive"></i><span>记忆管理</span></button>
                    <button type="button" class="cache-memory-tab" role="tab" aria-selected="false" data-settings-tab="general"><i class="fa-solid fa-layer-group"></i><span>常规</span></button>
                    <button type="button" class="cache-memory-tab" role="tab" aria-selected="false" data-settings-tab="api"><i class="fa-solid fa-key"></i><span>模型接口</span></button>
                    <button type="button" class="cache-memory-tab" role="tab" aria-selected="false" data-settings-tab="injection"><i class="fa-solid fa-syringe"></i><span>记忆注入</span></button>
                    <button type="button" class="cache-memory-tab" role="tab" aria-selected="false" data-settings-tab="prompts"><i class="fa-solid fa-file-lines"></i><span>提示词</span></button>
                    <button type="button" class="cache-memory-tab" role="tab" aria-selected="false" data-settings-tab="tools"><i class="fa-solid fa-list-check"></i><span>功能区</span></button>
                </nav>
                <div class="cache-memory-task-feedback cache-memory-status" data-cache-status data-state="idle" role="status" aria-live="polite" hidden></div>
                </div>
                <div class="cache-memory-config-content is-manager-view">
                    ${managerPanelTemplate()}
                    <section class="cache-memory-tab-panel" role="tabpanel" data-settings-panel="tools" hidden>
                        <h4>其他聊天后台总结</h4>
                        <p class="cache-memory-help">点击聊天名称选择，右侧可先查看原文。选好后，一键补全各自聊天的记忆。</p>
                        <div class="cache-memory-background-source">
                        <label class="cache-memory-field">角色<select data-background-character></select></label>
                        <button type="button" class="menu_button" data-background-refresh>读取聊天列表</button>
                        </div>
                        <div class="cache-memory-background-list-heading"><strong>选择聊天</strong><span data-background-selection role="status" aria-live="polite">已选 0 / 共 0 份聊天</span></div>
                        <div class="cache-memory-background-list" data-background-chats role="group" aria-label="选择要后台总结的聊天">请先读取聊天列表。</div>
                        <div class="cache-memory-background-toolbar"><div class="cache-memory-actions"><button type="button" class="menu_button" data-background-all>全选</button><button type="button" class="menu_button" data-background-none>清空选择</button></div><div class="cache-memory-actions"><button type="button" class="menu_button cache-memory-primary" data-background-start>一键后台总结</button><button type="button" class="menu_button" data-background-stop disabled>停止任务</button></div></div>
                        <p data-background-status role="status" aria-live="polite">尚未启动后台任务。</p>
                        <details class="cache-memory-help"><summary>后台总结说明</summary><p>依次补全楼层摘要、阶段记忆和长期记忆，分别保存回各自聊天；已有记忆不重做。使用启动时的独立接口配置。可关闭设置、切换其他卡继续玩，需保持酒馆页面打开。打开正在总结的目标聊天会停止任务。</p></details>
                        <section class="cache-memory-background-preview" data-background-preview hidden aria-label="聊天内容预览"></section>
                    </section>
                    <section class="cache-memory-tab-panel" role="tabpanel" data-settings-panel="general" hidden>
                        <div class="cache-memory-section-heading"><div><h4>插件运行</h4></div></div>
                        <div class="cache-memory-switches">
                            <label class="cache-memory-toggle"><span><strong>启用插件</strong><small>显示楼层记忆并启用处理流程</small></span><input type="checkbox" data-setting="enabled"></label>
                            <label class="cache-memory-toggle"><span><strong>自动生成小总结</strong><small>回复后自动总结。打开聊天、回到前台或恢复联网时，会检查并补齐缺失的摘要、阶段和长期总结。</small></span><input type="checkbox" data-setting="autoSummarize"></label>
                            <label class="cache-memory-toggle"><span><strong>魔法棒菜单入口</strong><small>在输入框旁的扩展菜单中显示</small></span><input type="checkbox" data-setting="showWandButton"></label>
                        </div>
                        <label class="cache-memory-field cache-memory-conflict-policy"><span>记忆同步冲突默认处理</span>${memoryConflictPolicySelect()}<small>自动处理时先备份双方。同一条记忆按所选来源处理，双方独有的记录都会保留。</small></label>
                        <div class="cache-memory-section-heading"><h4>摘要与分层</h4></div>
                        <div class="cache-memory-grid">
                            <label>过滤策略<select data-setting="summaryFilterMode"><option value="${SUMMARY_FILTER_MODES.DEFAULT}">默认（推荐）</option><option value="${SUMMARY_FILTER_MODES.CUSTOM}">自定义标签</option><option value="${SUMMARY_FILTER_MODES.FULL}">不过滤（完整正文）</option></select></label>
                            <label data-custom-filter>正文标签（按优先级，用逗号或换行分隔）<textarea rows="1" data-setting="summaryFilterTags" placeholder="content, context, story"></textarea></label>
                            <label>阶段记忆间隔（层）<input type="number" min="1" max="1000" data-setting="checkpointInterval"></label>
                            <label>长期记忆间隔（层）<input type="number" min="1" max="10000" data-setting="longMemoryInterval"></label>
                            <label>小总结目标长度<input type="number" min="50" data-setting="summaryMaxLength"></label>
                            <label>阶段总结目标长度<input type="number" min="100" data-setting="checkpointMaxLength"></label>
                            <label>长期总结目标长度<input type="number" min="200" data-setting="longMemoryMaxLength"></label>
                        </div>
                        <small class="cache-memory-help">默认每 5 层生成阶段总结，每 50 层生成长期总结。</small>
                    </section>

                    <section class="cache-memory-tab-panel" role="tabpanel" data-settings-panel="api" hidden>
                        <div class="cache-memory-section-heading"><div><h4>模型接口</h4><p>统一使用 OpenAI 兼容接口。</p></div></div>
                        <label class="cache-memory-toggle"><span><strong>使用独立模型接口</strong><small>不占用 SillyTavern 当前聊天模型</small></span><input type="checkbox" data-setting="independentApi"></label>
                        <div class="cache-memory-profile-controls">
                            <label>接口配置<select data-api-profile aria-label="选择接口配置"></select></label>
                            <button type="button" class="menu_button" data-profile-action="add">新增</button>
                            <button type="button" class="menu_button" data-profile-action="rename">重命名</button>
                            <button type="button" class="menu_button" data-profile-action="delete">删除</button>
                        </div>
                        <div class="cache-memory-grid">
                            <label>接口地址<input type="url" data-setting="apiBaseUrl" placeholder="例如：https://example.com/v1"></label>
                            <label>API 密钥<input type="password" data-api-key autocomplete="off" placeholder="未配置"></label>
                            <label>摘要模型<input type="text" data-setting="model" placeholder="可手动填写模型名称"><select data-model-list data-model-select aria-label="从完整模型列表选择"><option value="">获取列表后可在此选择模型</option></select></label>
                        </div>
                        <div class="cache-memory-actions">
                            <button type="button" class="menu_button cache-memory-primary" data-list-models><i class="fa-solid fa-arrows-rotate"></i> 刷新模型列表</button>
                            <button type="button" class="menu_button" data-test-api="stream"><i class="fa-solid fa-bolt"></i> 极速流式测试</button>
                            <button type="button" class="menu_button" data-test-api="non-stream"><i class="fa-solid fa-stopwatch"></i> 非流式诊断测试</button>
                            <button type="button" class="menu_button" data-clear-api-key><i class="fa-solid fa-trash"></i> 清除密钥</button>
                        </div>
                        <small class="cache-memory-key-state" data-api-key-state></small>
                        <small class="cache-memory-help">密钥保存在当前浏览器。请求由 SillyTavern 后端转发。</small>
                        <details class="cache-memory-setting-details">
                            <summary>高级生成设置</summary>
                            <div class="cache-memory-grid">
                                <label>创造性（0 更稳定）<input type="number" min="0" max="2" step="0.05" data-setting="temperature"></label>
                                <label>输出上限<select data-setting="limitOutputTokens"><option value="false">由模型接口决定（默认）</option><option value="true">手动设置</option></select></label>
                                <label>生成传输<select data-setting="generationTransport"><option value="${GENERATION_TRANSPORTS.AUTO}">自动（推荐，优先流式）</option><option value="${GENERATION_TRANSPORTS.STREAM}">流式</option><option value="${GENERATION_TRANSPORTS.NON_STREAM}">非流式</option></select></label>
                                <details class="cache-memory-generation-log">
                                    <summary>生成日志</summary>
                                    <p class="cache-memory-help">完整记录当前聊天最近六次生成的发送请求、原始响应、接口返回的思考内容和错误，密钥与认证信息脱敏。每次实际发送分别保留；日志只在当前页面，随聊天切换清空。</p>
                                    <button type="button" class="menu_button" data-export-generation-log>下载完整日志</button><button type="button" class="menu_button" data-clear-generation-log>清空日志</button>
                                    <pre data-generation-log aria-label="记忆生成日志">暂无生成记录</pre>
                                </details>
                                <label>思考模式<select data-setting="thinkingMode"><option value="${THINKING_MODES.DISABLED}">关闭思考（推荐）</option><option value="${THINKING_MODES.AUTO}">自动</option><option value="${THINKING_MODES.ENABLED}">开启思考</option></select></label>
                                <label data-manual-token-limit hidden>小总结 max tokens<input type="number" min="1" placeholder="留空由接口决定" data-setting="summaryMaxTokens"></label>
                                <label data-manual-token-limit hidden>Checkpoint max tokens<input type="number" min="1" placeholder="留空由接口决定" data-setting="checkpointMaxTokens"></label>
                                <label data-manual-token-limit hidden>Long Memory max tokens<input type="number" min="1" placeholder="留空由接口决定" data-setting="longMemoryMaxTokens"></label>
                                <label data-manual-token-limit hidden>输出上限参数<select data-setting="tokenLimitParameter"><option value="max_tokens">max_tokens（默认）</option><option value="max_completion_tokens">max_completion_tokens</option></select></label>
                            </div>
                        </details>
                    </section>

                    <section class="cache-memory-tab-panel" role="tabpanel" data-settings-panel="injection" hidden>
                        <div class="cache-memory-section-heading"><div><h4>记忆注入</h4><p>选择正文保留层数与历史记忆的发送方式。</p></div></div>
                        <label class="cache-memory-toggle" data-boundary-injection><span><strong>严格缓存模式</strong><small>旧阶段模式可选冻结。短正文策略始终冻结 CP／Long 前缀。</small></span><input type="checkbox" data-setting="strictCacheMode"></label>
                        <label class="cache-memory-field">注入范围<select data-setting="injectionMode"><option value="${INJECTION_MODES.ROLLING}">最近正文＋每层更新记忆（默认）</option><option value="${INJECTION_MODES.CHECKPOINT_SHORT_HISTORY}">Checkpoint 边界＋短正文（动态摘要尾部）</option><option value="${INJECTION_MODES.NONE}">不注入记忆（旧剧情不会通过记忆发送）</option><option value="${INJECTION_MODES.CHECKPOINT_BOUNDARY}">Checkpoint 边界（保留旧策略）</option><option value="${INJECTION_MODES.LONG_BOUNDARY}">Long Memory 边界</option><option value="${INJECTION_MODES.LONG}">仅长期记忆</option><option value="${INJECTION_MODES.LONG_CHECKPOINT}">长期记忆 + 阶段记忆</option><option value="${INJECTION_MODES.LONG_CHECKPOINT_RECENT}">旧版近期模式（按阶段总结发送）</option></select></label>
                        <label class="cache-memory-field">保留最近几层 char 正文<input type="number" min="1" max="100" step="1" data-setting="recentRawFloors"></label>
                        <small class="cache-memory-help">默认 3 层，按正常 char 回复计数。Rolling 将其作为上限，记忆覆盖不足时提示。Checkpoint 短正文在覆盖不足时保留相关原文。开场在首段记忆接管前单独保留。</small>
                        <div class="cache-memory-note" data-boundary-injection><i class="fa-solid fa-shield-halved"></i><span>以下冻结规则仅用于旧阶段模式：严格模式不注入逐层小总结；Checkpoint / Long Memory 提交后更新一次，其余楼层逐字冻结。Long Memory 边界可替换其覆盖的阶段注入，原始记录仍保留。</span></div>
                        <p class="cache-memory-warning" data-cache-mode-warning></p>
                        <label class="cache-memory-toggle" data-boundary-injection><span><strong>旧阶段模式：正文与记忆自动衔接</strong><small>正常续聊至少保留最近5层原文，较早原文由已发送的阶段剧情接管</small></span><input type="checkbox" data-setting="historyHandoff"></label>
                        <small class="cache-memory-help" data-boundary-injection>启用后请停用原来按深度清空 char 的正则。默认CP5时通常发送最近5–9层正常回复。第0条开场白与1–5层一并总结为首段0–5，之后仍为6–10；长期总结继续接管首段，不常驻独立开场块。只有已发送记忆接管后才移除开场原文。旧聊天请重新生成第一份阶段总结，已有首段大总结时也需重新生成该段。不会删除聊天或更改原正则。</small>
                        <label class="cache-memory-toggle"><span><strong>只发送最后一条 user</strong><small>默认关闭；开启后过滤更早的user输入，可独立于正文衔接使用</small></span><input type="checkbox" data-setting="lastUserOnly"></label>
                        <small class="cache-memory-help">关闭时沿用现有user历史发送方式；开启后只保留最后一条非开场白user输入。第0条在首段记忆接管前暂时保留，避免初始背景丢失。原“不发送用户”正则可以保留，开启此开关后也可停用；继续生成时旧深度正则可能清空最后一条user。开关不改写已冻结记忆。</small>
                        <small class="cache-memory-help">仅把“替换为”留空才表示删除匹配内容，“查找”不能为空。酒馆深度按消息计数：普通一问一答、末尾为新user时，char最小深度9清空通常只留4条回复，11才留5条。固定深度仍可能与CP重叠或出现缺口。</small>
                        <label class="cache-memory-toggle"><span><strong>Cache Debug / 缓存诊断</strong><small>显示设置事件与浏览器请求的脱敏指纹及跨请求变化。</small></span><input type="checkbox" data-setting="cacheDebug"></label>
                        <pre class="cache-memory-continuity" data-cache-debug hidden></pre>
                    </section>

                    <section class="cache-memory-tab-panel" role="tabpanel" data-settings-panel="prompts" hidden>
                        <div class="cache-memory-section-heading"><div><h4>提示词</h4><p>基础摘要、阶段总结、长期总结共用一套剧情模板；角色表格规则单独设置。</p></div></div>
                        <small class="cache-memory-help" data-prompt-mode-help></small>
                        <details class="cache-memory-global-prompt"><summary>全局提示词</summary><label class="cache-memory-field">使用方式<select data-setting="globalPromptMode"><option value="blank">空白</option><option value="default">叙事记忆架构（Selene）</option><option value="custom">自定义</option></select></label><textarea rows="1" data-global-prompt aria-label="全局提示词内容"></textarea></details>
                        <details><summary>小总结提示词</summary><textarea rows="1" data-prompt="summary"></textarea><button type="button" class="menu_button" data-reset-prompt="summary"><i class="fa-solid fa-arrow-rotate-left"></i> 恢复默认</button><details class="cache-memory-prompt-preview"><summary>查看实际完整提示词</summary><textarea rows="16" readonly data-effective-prompt="summary" aria-label="实际完整提示词"></textarea></details></details>
                        <details><summary>状态提取提示词（小总结）</summary><p class="cache-memory-help">持续状态开启时，普通模式随小总结发送此提示词。进阶模式用它维护勾选的角色表格。</p><textarea rows="1" data-prompt="state"></textarea><button type="button" class="menu_button" data-reset-prompt="state"><i class="fa-solid fa-arrow-rotate-left"></i> 恢复默认</button><details class="cache-memory-prompt-preview"><summary>查看完整提取规则</summary><textarea rows="16" readonly data-effective-prompt="state" aria-label="状态追踪提示词"></textarea></details></details>
                        <details><summary>阶段记忆提示词</summary><textarea rows="1" data-prompt="checkpoint"></textarea><button type="button" class="menu_button" data-reset-prompt="checkpoint"><i class="fa-solid fa-arrow-rotate-left"></i> 恢复默认</button><details class="cache-memory-prompt-preview"><summary>查看实际完整提示词</summary><textarea rows="16" readonly data-effective-prompt="checkpoint" aria-label="实际完整提示词"></textarea></details></details>
                        <details><summary>长期记忆提示词</summary><textarea rows="1" data-prompt="longMemory"></textarea><button type="button" class="menu_button" data-reset-prompt="longMemory"><i class="fa-solid fa-arrow-rotate-left"></i> 恢复默认</button><details class="cache-memory-prompt-preview"><summary>查看实际完整提示词</summary><textarea rows="16" readonly data-effective-prompt="longMemory" aria-label="实际完整提示词"></textarea></details></details>
                    </section>
                </div>
            </div>
            </div>
        </div>`;
}

export class CacheMemoryUI {
    constructor({ getSettings, updateSettings, persistSettings, apiClient, store, summarizer, getChat, getCharacterCards = () => [], getCharacterReferences = () => [], saveChat, trimChatMemory, getBackgroundTasks, captureChat, exportChat, createChatBranch, updateInjection, prepareInjection, persistence }) {
        this.root = resolveUIRoot();
        this.doc = this.root.document;
        this.getSettings = getSettings;
        this.updateSettings = updateSettings;
        this.persistSettings = persistSettings;
        this.apiClient = apiClient;
        this.generationLog = [];
        this.generationLogChatId = null;
        this.store = store;
        this.summarizer = summarizer;
        this.getChat = getChat;
        this.getCharacterCards = getCharacterCards;
        this.getCharacterReferences = getCharacterReferences;
        this.saveChat = saveChat;
        this.trimChatMemory = trimChatMemory;
        this.getBackgroundTasks = getBackgroundTasks;
        this.captureChat = captureChat;
        this.exportChat = exportChat;
        this.createChatBranch = createChatBranch;
        this.updateInjection = updateInjection;
        this.prepareInjection = prepareInjection;
        this.persistence = persistence;
        this.manager = null;
        this.config = null;
        this.wandObserver = null;
        this.wandSyncQueued = false;
        this.chatObserver = null;
        this.observedChat = null;
        this.messageRenderTargets = new Set();
        this.messageExpanded = new Set();
        this.messageEditing = null;
        this.messageChatId = null;
        this.lastFocusedElement = null;
        this.controller = new (this.root.AbortController ?? AbortController)();
        this.destroyed = false;
        this.modelOptions = [];
        this.modelOptionsIdentity = '';
        this.modelLists = new Map();
        this.modelListRequests = new Map();
        this.apiFormRevision = 0;
        this.apiKeySaveTimer = null;
        this.modelListTimer = null;
        this.managerView = 'overview';
        this.managerState = { summaryStatus: 'all', summaryQuery: '', summaryPage: 1, checkpointPage: 1, factStatus: 'active', factPage: 1, keepStatus: 'active', keepQuery: '', keepPage: 1 };
        this.keepSelection = new Set();
        this.managerExpanded = { summaries: new Set(), checkpoints: new Set(), facts: new Set(), keeps: new Set() };
        this.managerEditing = null;
        this.keepBatchMode = false;
        this.settingsDirty = false;
        this.settingsSaveRevision = 0;
        this.settingsSaveTimer = null;
        this.settingInputTimer = null;
        this.pendingSettingInput = null;
        this.showSummaryHealthDetails = false;
        this.summaryAuditVisible = false;
        this.summaryAuditFloor = 0;
        this.summaryAuditChatId = null;
        this.summaryAuditSections = { issues: false, original: true, saved: true };
        this.summaryAuditRun = null;
        this.lastMergeReport = null;
        this.missingCheckpointController = null;
        this.missingCheckpointRunId = 0;
        this.missingCheckpointState = { status: 'idle', total: 0, processed: 0, created: 0, skipped: 0, failed: 0, currentRange: null, blocked: [], errors: [] };
        if (summarizer && store && getChat) this.backfill = new HistoryBackfill({
            summarizer, store, getChat, onProgress: state => { this.showTaskProgress({ ...state, phase: '批量楼层摘要' }); this.renderBackfillProgress(); },
        });
    }

    mountStyles() {
        if (this.root[OWNER_KEY] && this.root[OWNER_KEY] !== this) this.root[OWNER_KEY].destroy();
        this.root[OWNER_KEY] = this;
        if (this.style?.isConnected) return;
        this.doc.getElementById(STYLE_ID)?.remove();
        this.style = this.doc.createElement('link');
        this.style.id = STYLE_ID;
        this.style.rel = 'stylesheet';
        this.style.href = new URL('../style.css?v=1.27.67', import.meta.url).href;
        this.doc.head.append(this.style);
        this.themeQuery = this.root.matchMedia?.('(prefers-color-scheme: dark)');
        const changeTheme = () => this.applyTheme();
        if (this.themeQuery?.addEventListener) {
            this.themeQuery.addEventListener('change', changeTheme);
            this.controller.signal.addEventListener('abort', () => this.themeQuery.removeEventListener('change', changeTheme), { once: true });
        } else if (this.themeQuery?.addListener) {
            this.themeQuery.addListener(changeTheme);
            this.controller.signal.addEventListener('abort', () => this.themeQuery.removeListener(changeTheme), { once: true });
        }
        let textareaFrame = null;
        const resizeEditors = () => {
            textareaFrame = null;
            for (const input of this.doc.querySelectorAll('.cache-memory-inline-editor textarea, .cache-memory-modal-panel textarea, .cache-memory-tracked-form textarea, #cache-memory-config textarea')) if (input !== this.doc.activeElement) resizeMemoryTextarea(input);
        };
        this.root.addEventListener('resize', () => { if (textareaFrame === null) textareaFrame = this.root.requestAnimationFrame(resizeEditors); }, { signal: this.controller.signal });
        this.controller.signal.addEventListener('abort', () => { if (textareaFrame !== null) this.root.cancelAnimationFrame(textareaFrame); }, { once: true });
    }

    mountSettings() {
        const host = settingsHost(this.doc);
        if (!host) return false;
        this.doc.getElementById(ROOT_ID)?.remove();
        host.insertAdjacentHTML('beforeend', settingsTemplate());
        const root = this.doc.getElementById(ROOT_ID);
        this.createConfig();
        this.populateSettings();
        this.bindSettings(root);
        this.bindSettings(this.config);
        this.watchWandMenu();
        return true;
    }

    createConfig() {
        if (!this.apiProfilesInitialized && this.apiClient?.listProfiles) {
            const index = this.apiClient.listProfiles();
            this.updateSettings(this.apiClient.selectProfile(index.activeId));
            this.apiProfilesInitialized = true;
        }
        this.mountStyles();
        this.config = this.doc.getElementById(CONFIG_ID);
        if (this.config) return;
        this.doc.body.insertAdjacentHTML('beforeend', configTemplate());
        this.config = this.doc.getElementById(CONFIG_ID);
        this.manager = this.config.querySelector(`#${MANAGER_ID}`);
        this.resetConfigDrag = this.bindDialogDrag(this.config);
        this.manager.addEventListener('click', event => this.handleManagerClick(event).catch(error => notify('error', error.message)), { signal: this.controller.signal });
        this.manager.addEventListener('toggle', event => {
            const name = event.target?.dataset?.auditSection;
            if (name && Object.hasOwn(this.summaryAuditSections, name)) this.summaryAuditSections[name] = event.target.open;
        }, { capture: true, signal: this.controller.signal });
        this.manager.addEventListener('input', event => this.handleManagerInput(event), { signal: this.controller.signal });
        this.manager.addEventListener('change', event => this.handleManagerInput(event), { signal: this.controller.signal });
        this.manager.addEventListener('keydown', event => this.handleManagerKeydown(event), { signal: this.controller.signal });
        this.manager.querySelector('[data-import-merge-file]').addEventListener('change', event => this.importMergeFile(event), { signal: this.controller.signal });
        this.doc.addEventListener('keydown', event => {
            if (event.key === 'Escape' && !event.isComposing && event.keyCode !== 229 && this.config && !this.config.hidden) this.closeSettings();
        }, { signal: this.controller.signal });
    }

    bindDialogDrag(overlay, signal = this.controller.signal) {
        const panel = overlay.querySelector('.cache-memory-config-frame') ?? overlay.querySelector('.cache-memory-config-panel, .cache-memory-manager-panel, .cache-memory-modal-panel');
        const handle = panel.querySelector('.cache-memory-dialog-header, .cache-memory-modal-header');
        const root = this.root;
        let drag = null;
        let frame = null;
        let x = 0, y = 0;
        const paint = () => {
            frame = null;
            panel.style.transform = `translate3d(${x}px, ${y}px, 0)`;
        };
        const queuePaint = () => { if (frame === null) frame = root.requestAnimationFrame(paint); };
        const stop = () => {
            if (frame !== null) { root.cancelAnimationFrame(frame); paint(); }
            if (drag) {
                const id = drag.id;
                const target = drag.target ?? handle;
                drag = null;
                if (target.hasPointerCapture(id)) target.releasePointerCapture(id);
            }
            handle.classList.remove('is-dragging');
            overlay.classList.remove('is-dragging');
            panel.style.removeProperty('will-change');
        };
        const reset = () => { stop(); x = y = 0; panel.style.removeProperty('transform'); };
        handle.addEventListener('pointerdown', event => {
            if (drag || event.button !== 0 || event.target.closest('button, input, select, textarea, a')) return;
            const view = viewportSize(root);
            const rect = panel.getBoundingClientRect();
            drag = { id: event.pointerId, pointerX: event.clientX, pointerY: event.clientY, x, y,
                minX: view.left - rect.left + x, maxX: view.left + view.width - rect.right + x,
                minY: view.top - rect.top + y, maxY: view.top + view.height - rect.bottom + y };
            if (rect.height > view.height) drag.maxY = drag.minY + Math.max(0, view.height - handle.getBoundingClientRect().height);
            handle.setPointerCapture(event.pointerId);
            handle.classList.add('is-dragging');
            overlay.classList.add('is-dragging');
            panel.style.willChange = 'transform';
            event.preventDefault();
        }, { signal });
        handle.addEventListener('pointermove', event => {
            if (drag?.id !== event.pointerId) return;
            x = Math.max(drag.minX, Math.min(drag.maxX, drag.x + event.clientX - drag.pointerX));
            y = Math.max(drag.minY, Math.min(drag.maxY, drag.y + event.clientY - drag.pointerY));
            queuePaint();
        }, { signal });
        for (const name of ['pointerup', 'pointercancel', 'lostpointercapture']) handle.addEventListener(name, stop, { signal });
        signal.addEventListener('abort', stop, { once: true });
        return reset;
    }

    settingsScopes() {
        return [this.doc.getElementById(ROOT_ID), this.config].filter(Boolean);
    }

    resizeTextareas(root) {
        for (const input of root?.querySelectorAll?.('textarea') ?? []) resizeMemoryTextarea(input);
    }

    applyTheme() {
        const mode = this.getSettings().uiThemeMode ?? 'system';
        for (const overlay of [this.config, this.activeDialog]) applyUITheme(overlay, mode, this.themeQuery?.matches);
        for (const button of this.config?.querySelectorAll('button[data-theme-mode]') ?? []) {
            button.setAttribute('aria-pressed', String(button.dataset.themeMode === mode));
        }
    }

    generationSettings() {
        return memoryGenerationSettings(this.getSettings(), this.store?.current().summaryMode);
    }

    clearGenerationLog(chatId = this.store.current().chatId) {
        if (this.noticeChatId !== chatId) {
            clearTimeout(this.saveNoticeTimer);
            for (const toast of this.noticeToasts ?? []) this.root.toastr?.clear?.(toast, { force: true });
            this.noticeToasts = []; this.noticeKeys = new Set(); this.noticeChatId = chatId;
        }
        this.generationLogChatId = chatId;
        this.generationLog = [];
        this.renderGenerationLog();
    }

    recordGeneration({ type, chatId, label, text, stream, requestedStream, status, totalMs, parameterRetry, waitMs, attempt, maxRetries,
        endpoint, proxyEndpoint, payload, body, headers, contentType, statusText, reasoning, finishReason, message, code, diagnostics, replace }) {
        if (this.destroyed || chatId !== this.store.current().chatId) return;
        if (chatId !== this.generationLogChatId) this.clearGenerationLog(chatId);
        let entry = this.generationLog.findLast(item => item.label === label);
        if (type === 'start' || !entry) {
            entry = { label, time: new Date().toLocaleTimeString(), events: ['开始生成'], output: '', attempts: [] };
            this.generationLog.push(entry);
            if (this.generationLog.length > 6) this.generationLog.shift();
        }
        if (type === 'transport') {
            entry.events.push(parameterRetry ? '更换输出上限参数后重发' : stream ? '请求流式传输' : '请求非流式传输');
        }
        if (type === 'fallback') {
            entry.events.push('接口拒绝流式请求，回退到非流式');
        }
        if (type === 'request') entry.attempts.push({ endpoint, proxyEndpoint, payload, output: '' });
        let sent = entry.attempts.at(-1);
        if (!sent && ['chunk', 'response', 'response-body', 'request-error'].includes(type)) {
            sent = { output: '' }; entry.attempts.push(sent);
        }
        if (type === 'chunk' || type === 'response') {
            sent.output = type === 'chunk' && !replace ? sent.output + (text ?? '') : text ?? '';
            entry.output = sent.output;
        }
        if (type === 'response-body') Object.assign(sent, { body, headers, contentType, status, statusText });
        if (type === 'request-error') {
            sent.error = { message, code, status, diagnostics };
            entry.events.push(`请求失败：${message}`);
        }
        if (type === 'response') {
            Object.assign(sent, { reasoning, finishReason, stream, status, totalMs });
            entry.events.push(`${stream ? '收到流式响应' : requestedStream ? '接口返回整段 JSON' : '收到非流式响应'} · HTTP ${status} · ${totalMs} ms`);
        }
        if (type === 'validated') entry.events.push('记忆格式已通过检查');
        if (type === 'retry') entry.events.push(`本次生成未通过，${waitMs / 1000} 秒后重试 ${attempt}/${maxRetries}${message ? '：' + message : ''}`);
        if (type === 'failed') entry.events.push(`生成未完成${message ? '：' + message : ''}`);
        if (type === 'saved') entry.events.push('记忆已保存');
        if (type === 'save-pending') entry.events.push('保存尚未确认');
        if (this.generationLogFrame != null) return;
        this.generationLogFrame = this.root.requestAnimationFrame(() => {
            this.generationLogFrame = null;
            this.renderGenerationLog();
        });
    }

    generationLogText() {
        return this.generationLog.map(entry => [`[${entry.time}] ${entry.label}`, entry.events.join(' · '),
            ...entry.attempts.map((sent, index) => [
                `── 实际请求 ${index + 1} ──`, sent.endpoint ? `模型接口：${sent.endpoint}` : '',
                sent.proxyEndpoint ? `酒馆代理：${sent.proxyEndpoint}` : '',
                '[发送请求 JSON（插件 → 酒馆代理）]', sent.payload ?? '没有捕获到发送记录',
                '[响应状态与响应头]', JSON.stringify({ status: sent.status, statusText: sent.statusText,
                    contentType: sent.contentType, headers: sent.headers, finishReason: sent.finishReason, totalMs: sent.totalMs }, null, 2),
                '[接口原始响应（JSON / SSE）]', sent.body ?? '尚未收到完整响应',
                sent.reasoning ? '[接口返回的思考内容]\n' + sent.reasoning : '',
                sent.output ? '[模型正文（未经剧情清理）]\n' + sent.output : '',
                sent.error ? '[请求错误]\n' + JSON.stringify(sent.error, null, 2) : '',
            ].filter(Boolean).join('\n')),
        ].filter(Boolean).join('\n')).join('\n\n') || '暂无生成记录';
    }

    renderGenerationLog(scope = this.config) {
        const panel = scope?.querySelector('[data-generation-log]');
        if (!panel || !panel.closest('details')?.open) return;
        const follow = panel.scrollHeight - panel.scrollTop - panel.clientHeight < 24;
        panel.textContent = this.generationLogText();
        if (follow) panel.scrollTop = panel.scrollHeight;
    }

    renderPromptPreviews(scope) {
        const previews = [...scope.querySelectorAll('[data-effective-prompt]')].filter(element => element.closest('details')?.open);
        if (!previews.length) return;
        const settings = this.generationSettings();
        for (const element of previews) element.value = generationPrompt(settings, element.dataset.effectivePrompt);
    }

    refreshSummaryMode(root = this.config) {
        if (!root) return;
        const current = this.store?.current();
        const mode = current?.summaryMode === 'advanced' ? 'ensemble' : 'normal';
        if (root.dataset.currentSummaryMode !== mode || root.dataset.summaryChatAvailable !== String(Boolean(current?.chatId))) this.populateSettings(root);
    }

    populateSettings(root) {
        const settings = this.generationSettings();
        const hasChat = Boolean(this.store?.current().chatId);
        const scopes = root ? [root] : this.settingsScopes();
        for (const scope of scopes) {
            scope.dataset.currentSummaryMode = settings.summaryMode;
            scope.dataset.summaryChatAvailable = String(hasChat);
            const profileSelect = scope.querySelector('[data-api-profile]');
            if (profileSelect && this.apiClient?.listProfiles) {
                const index = this.apiClient.listProfiles();
                profileSelect.replaceChildren(...index.profiles.map(profile => {
                    const option = this.element('option', '', profile.name); option.value = profile.id; return option;
                }));
                profileSelect.value = index.activeId;
                const remove = scope.querySelector('[data-profile-action="delete"]');
                if (remove) remove.disabled = index.profiles.length <= 1;
            }
            const modeHelp = scope.querySelector('[data-prompt-mode-help]');
            if (modeHelp) modeHelp.textContent = '基础摘要、阶段总结、长期总结共用一套规则；可在「记忆管理 → 角色表格」选择要自动维护的资料。';
            this.renderPromptPreviews(scope);
            const warning = scope.querySelector('[data-cache-mode-warning]');
            const rolling = settings.injectionMode === INJECTION_MODES.ROLLING;
            const shortHistory = settings.injectionMode === INJECTION_MODES.CHECKPOINT_SHORT_HISTORY;
            if (warning) warning.textContent = shortHistory
                ? `当前：冻结 CP／Long 前缀＋动态摘要尾部。保留最近 ${settings.recentRawFloors} 层 char 正文。较早且未被前缀覆盖的楼层用已有摘要接续，无法核实则暂留原文。适用于 Chat Completion 的 chatHistory 标记。动态尾部会随楼层变化。`
                : rolling
                ? `当前：最多发送最近 ${settings.recentRawFloors} 层 char 正文＋每层更新记忆。更早剧情由 Long／CP 和楼层摘要接续。旧正文即使缺少可核实记忆也会按上限省略，覆盖不足时显示提示。`
                : settings.strictCacheMode
                ? `近期小总结会每轮改变 Prompt，不适合严格缓存模式。当前实际策略：${effectiveInjectionMode(settings)}；近期模式会自动降级到 Checkpoint 边界。`
                : '严格缓存模式已关闭：当前长期事实、KEEP 等动态内容可能改变 Prompt Prefix。';
            for (const element of scope.querySelectorAll('[data-boundary-injection]')) element.hidden = rolling || shortHistory;
            for (const element of scope.querySelectorAll('[data-legacy-setting]')) element.hidden = settings.memoryStrategy !== 'legacy';
            for (const element of scope.querySelectorAll('[data-custom-filter]')) element.hidden = settings.summaryFilterMode !== SUMMARY_FILTER_MODES.CUSTOM;
            for (const element of scope.querySelectorAll('[data-manual-token-limit]')) element.hidden = !settings.limitOutputTokens;
            for (const element of scope.querySelectorAll('[data-setting]')) {
                if (element === this.pendingSettingInput) continue;
                const key = element.dataset.setting;
                if (element.type === 'checkbox') element.checked = Boolean(settings[key]);
                else if (key === 'limitOutputTokens') element.value = String(settings.limitOutputTokens === true);
                else element.value = settings[key] ?? '';
                if (['strictCacheMode', 'historyHandoff'].includes(key)) element.disabled = rolling || shortHistory;
                if (key === 'recentRawFloors') element.disabled = !rolling && !shortHistory;
            }
            for (const element of scope.querySelectorAll('[data-prompt]')) {
                element.value = settings.prompts[element.dataset.prompt] ?? '';
            }
            const globalPrompt = scope.querySelector('[data-global-prompt]');
            if (globalPrompt) {
                globalPrompt.value = globalPromptText(settings);
                globalPrompt.readOnly = settings.globalPromptMode !== 'custom';
                globalPrompt.placeholder = settings.globalPromptMode === 'blank' ? '不添加全局提示词' : '填写自定义全局提示词';
            }
            const keyState = scope.querySelector('[data-api-key-state]');
            if (keyState) keyState.textContent = this.apiClient.hasApiKey() ? 'API 密钥已保存在本浏览器' : '尚未保存 API 密钥';
            const keyInput = scope.querySelector('[data-api-key]');
            if (keyInput) keyInput.placeholder = this.apiClient.hasApiKey() ? '已保存，留空表示不更改' : '未配置';
        }
        for (const scope of scopes) this.resizeTextareas(scope);
        this.applyTheme();
        this.renderSettingsSaveState();
    }

    renderSettingsSaveState() {
        for (const output of this.config?.querySelectorAll?.('[data-settings-save-state]') ?? []) {
            output.dataset.state = this.settingsSaveFailed ? 'failed' : this.settingsDirty ? 'saving' : 'saved';
            output.textContent = this.settingsSaveFailed ? '自动保存失败' : this.settingsDirty ? '正在自动保存…' : '已自动保存';
        }
    }

    markSettingsDirty() {
        this.settingsDirty = true;
        this.settingsSaveFailed = false;
        this.settingsSaveRevision++;
        try { this.apiClient?.saveProfileSettings?.(); }
        catch { this.settingsSaveFailed = true; this.setStatus('error', '接口配置保存失败，请检查浏览器本地存储权限。'); }
        this.renderSettingsSaveState();
        clearTimeout(this.settingsSaveTimer);
        this.settingsSaveTimer = setTimeout(() => {
            void this.saveSettingsNow().catch(() => {});
        }, 400);
    }

    async saveSettingsNow() {
        clearTimeout(this.settingsSaveTimer);
        this.settingsSaveTimer = null;
        const revision = this.settingsSaveRevision;
        try {
            this.apiClient?.saveProfileSettings?.();
            if (this.persistSettings) await this.persistSettings();
            else this.updateSettings?.({});
            if (revision === this.settingsSaveRevision) {
                this.settingsDirty = false;
                this.settingsSaveFailed = false;
            }
        } catch (error) {
            this.settingsSaveFailed = true;
            this.setStatus('error', '设置自动保存失败，请检查连接后重新修改设置。');
            throw error;
        } finally { this.renderSettingsSaveState(); }
    }

    flushSettingInput() {
        clearTimeout(this.settingInputTimer);
        this.settingInputTimer = null;
        const input = this.pendingSettingInput;
        this.pendingSettingInput = null;
        if (input?.isConnected && input.validity?.valid !== false) input.dispatchEvent(new this.root.Event('change', { bubbles: true }));
    }

    async switchApiProfile(id, root = this.config, { remove = false } = {}) {
        this.flushSettingInput();
        await this.saveInputApiKey(root);
        this.apiClient.saveProfileSettings();
        const settings = remove ? this.apiClient.deleteProfile(id) : this.apiClient.selectProfile(id);
        clearTimeout(this.apiKeySaveTimer);
        clearTimeout(this.modelListTimer);
        this.apiFormRevision++;
        const keyInput = root?.querySelector('[data-api-key]');
        if (keyInput) keyInput.value = '';
        this.updateSettings(settings);
        this.markSettingsDirty();
        this.populateSettings();
        this.modelOptionsIdentity = this.currentModelListIdentity();
        this.renderModelOptions(this.modelLists.get(this.modelOptionsIdentity) ?? []);
        this.scheduleModelList(root);
    }

    persistConnectionModel(model) {
        try { this.apiClient.saveConnectionModel?.(model); }
        catch { this.setStatus('warning', '模型的浏览器保存失败，请检查本地存储权限。'); }
    }

    async saveInputApiKey(root = this.config) {
        clearTimeout(this.apiKeySaveTimer);
        this.apiKeySaveTimer = null;
        const revision = this.apiFormRevision;
        const input = root?.querySelector('[data-api-key]');
        const value = String(input?.value ?? '').trim();
        if (!value) return;
        try {
            const saved = await this.apiClient.saveApiKey(value);
            if (!saved) {
                this.setStatus('warning', '请先填写接口地址，密钥尚未保存。');
                return;
            }
            if (this.destroyed || revision !== this.apiFormRevision) return;
            if (this.summarizer?.recovery?.paused && !this.summarizer.recovery.stopped) this.summarizer.resetRecovery();
            if (input.value.trim() === value && this.doc?.activeElement !== input) input.value = '';
            this.populateSettings();
            this.scheduleModelList(root);
        } catch {
            this.setStatus('error', 'API 密钥保存失败，请检查浏览器本地存储权限。');
        }
    }

    currentModelListIdentity() {
        return this.apiClient.modelListIdentity?.() ?? this.getSettings?.().apiBaseUrl ?? '';
    }

    scheduleModelList(root = this.config) {
        clearTimeout(this.modelListTimer);
        if (this.destroyed || this.config?.hidden || this.apiKeySaveTimer || !this.apiClient.hasApiKey?.()) return;
        try {
            const url = new URL(this.getSettings().apiBaseUrl);
            if (!['https:', 'http:'].includes(url.protocol)) return;
        } catch { return; }
        const identity = this.currentModelListIdentity();
        if (this.modelOptionsIdentity !== identity) {
            this.modelOptionsIdentity = identity;
            this.renderModelOptions(this.modelLists.get(identity) ?? []);
        }
        if (this.modelListRequests.has(identity)) return;
        this.modelListTimer = setTimeout(() => { this.modelListTimer = null; void this.refreshModelList(root); }, 400);
    }

    async refreshModelList(root = this.config, manual = false) {
        clearTimeout(this.modelListTimer);
        const identity = this.currentModelListIdentity();
        const previous = this.modelListRequests.get(identity);
        if (previous && (!manual || previous.pending)) return previous.promise;
        const revision = this.apiFormRevision;
        const button = root?.querySelector('[data-list-models]');
        if (button) button.disabled = true;
        this.setStatus('busy', '正在获取模型列表…');
        const state = { pending: true };
        this.modelListRequests.set(identity, state);
        state.promise = (async () => {
            try {
                const result = await this.apiClient.listModels();
                if (this.destroyed || revision !== this.apiFormRevision || identity !== this.currentModelListIdentity()) {
                    if (this.modelListRequests.get(identity) === state) this.modelListRequests.delete(identity);
                    this.scheduleModelList(root);
                    return;
                }
                if (result.source !== 'unavailable' && result.models.length) {
                    this.modelLists.set(identity, [...result.models]);
                    this.modelOptionsIdentity = identity;
                    this.renderModelOptions(result.models);
                    const modelInput = root?.querySelector('[data-setting="model"]');
                    if (manual && modelInput && !modelInput.value.trim()) {
                        modelInput.value = result.models[0];
                        this.updateSettings({ model: modelInput.value });
                        this.persistConnectionModel(modelInput.value);
                        this.markSettingsDirty();
                    }
                }
                this.setStatus(result.source === 'unavailable' ? 'warning' : 'success', result.source === 'unavailable'
                    ? formatModelListFailure(result) : `已从 SillyTavern 代理获取 · 共 ${result.models.length} 个`);
            } catch (error) {
                if (!this.destroyed && revision === this.apiFormRevision && identity === this.currentModelListIdentity()) {
                    this.setStatus('error', formatModelListFailure({ diagnostics: error.diagnostics, error: error.message }));
                }
            } finally {
                state.pending = false;
                if (button) button.disabled = false;
            }
        })();
        return state.promise;
    }

    bindSettings(root) {
        if (!root || root.dataset.cacheMemoryBound === 'true') return;
        root.dataset.cacheMemoryBound = 'true';
        root.addEventListener('toggle', event => {
            if (!event.target.open) return;
            if (event.target.matches?.('.cache-memory-generation-log')) this.renderGenerationLog(root);
            if (event.target.matches?.('.cache-memory-prompt-preview')) this.renderPromptPreviews(event.target);
            this.resizeTextareas(event.target);
        }, { capture: true, signal: this.controller.signal });
        root.addEventListener('focusout', event => {
            if (event.target.closest('[data-api-key]')) void this.saveInputApiKey(root);
        }, { signal: this.controller.signal });
        root.addEventListener('change', event => {
            if (event.target.matches('[data-background-check]')) { this.updateBackgroundSelection(); return; }
            if (event.target.matches('[data-background-character]')) {
                this.clearBackgroundPreview();
                const chats = this.config?.querySelector('[data-background-chats]');
                chats?.replaceChildren(this.element('p', '', '角色已切换，请重新读取聊天列表。'));
                if (chats) delete chats.dataset.avatar;
                this.backgroundListRevision = (this.backgroundListRevision ?? 0) + 1;
                this.updateBackgroundSelection();
                return;
            }
            if (this.pendingSettingInput && event.target !== this.pendingSettingInput) {
                const { value, checked } = event.target;
                this.flushSettingInput();
                event.target.value = value;
                if (event.target.type === 'checkbox') event.target.checked = checked;
            }
            const profile = event.target.closest('[data-api-profile]');
            if (profile) {
                const id = profile.value;
                void this.switchApiProfile(id, root).catch(() => this.setStatus('error', '接口配置切换失败，当前输入已保留。'));
                return;
            }
            if (event.target === this.pendingSettingInput) { clearTimeout(this.settingInputTimer); this.pendingSettingInput = null; }
            if (event.target.closest('[data-api-key]')) { void this.saveInputApiKey(root); return; }
            const modelSelect = event.target.closest('[data-model-select]');
            if (modelSelect) {
                if (!modelSelect.value) return;
                const input = root.querySelector('[data-setting="model"]');
                input.value = modelSelect.value;
                this.updateSettings({ model: input.value });
                this.persistConnectionModel(input.value);
                this.markSettingsDirty();
                modelSelect.value = '';
                return;
            }
            const tableToggle = event.target.closest('[data-character-table]');
            if (tableToggle) {
                const prior=characterTablesEnabled(this.store.current(),this.getSettings())?normalizeCharacterTables(this.getSettings().characterTables):Object.fromEntries(CHARACTER_TABLES.map(table=>[table.key,false]));
                const characterTables = { ...prior, [tableToggle.dataset.characterTable]: tableToggle.checked };
                const enabled=Object.values(characterTables).some(Boolean);
                this.updateSettings({ characterTables, ...(enabled?{activeStateEnabled:true}:{}) });
                this.store.setSummaryMode(enabled?'advanced':'normal'); this.markSettingsDirty(); this.renderManager();
                this.manager?.querySelector(`[data-character-table="${tableToggle.dataset.characterTable}"]`)?.focus({ preventScroll: true });
                return;
            }
            const element = event.target.closest('[data-setting]');
            if (!element) return;
            const key = element.dataset.setting;
            const numeric = ['recentRawFloors', 'checkpointInterval', 'longMemoryInterval', 'summaryMaxLength', 'checkpointMaxLength', 'longMemoryMaxLength', 'recentSummaryCount', 'recentCheckpointCount', 'temperature', 'summaryMaxTokens', 'checkpointMaxTokens', 'longMemoryMaxTokens'];
            const value = key === 'limitOutputTokens' ? element.value === 'true'
                : element.type === 'checkbox' ? element.checked
                : numeric.includes(key) ? Number(element.value) : element.value;
            const previousApiBaseUrl = this.getSettings().apiBaseUrl;
            if (key === 'apiBaseUrl') {
                if (previousApiBaseUrl.trim()) void this.saveInputApiKey(root);
                else { clearTimeout(this.apiKeySaveTimer); this.apiKeySaveTimer = null; }
                this.persistConnectionModel(this.getSettings().model);
                this.apiFormRevision++;
                if (previousApiBaseUrl.trim()) root.querySelector('[data-api-key]').value = '';
            }
            this.updateSettings({ [key]: value, ...(key === 'apiBaseUrl' ? { provider: API_PROVIDERS.OPENAI_COMPATIBLE } : {}) });
            if (key === 'apiBaseUrl') {
                this.updateSettings({ model: this.apiClient.savedConnectionModel?.() ?? '' });
                if (!previousApiBaseUrl.trim()) void this.saveInputApiKey(root);
                this.scheduleModelList(root);
            }
            if (key === 'model') this.persistConnectionModel(value);
            this.markSettingsDirty();
            this.populateSettings();
            if (key === 'showWandButton') this.syncWandEntry();
            const changeWindowOnly = key === 'recentRawFloors' && this.getSettings().injectionMode === INJECTION_MODES.CHECKPOINT_SHORT_HISTORY;
            if (!changeWindowOnly && ['enabled', 'strictCacheMode', 'historyHandoff', 'injectionMode', 'recentRawFloors', 'recentSummaryCount', 'recentCheckpointCount', 'memoryStrategy'].includes(key)) this.updateInjection('settings changed');
            this.renderMessageMemories();
        }, { signal: this.controller.signal });
        root.addEventListener('input', event => {
            if (event.target.tagName === 'TEXTAREA') resizeMemoryTextarea(event.target);
            if (event.target.closest('[data-api-key]')) {
                this.apiFormRevision++;
                clearTimeout(this.apiKeySaveTimer);
                clearTimeout(this.modelListTimer);
                this.apiKeySaveTimer = setTimeout(() => { void this.saveInputApiKey(root); }, 700);
                return;
            }
            const globalPrompt = event.target.closest('[data-global-prompt]');
            if (globalPrompt) {
                if (this.getSettings().globalPromptMode === 'custom') {
                    this.updateSettings({ globalPromptCustom: globalPrompt.value });
                    this.renderPromptPreviews(root);
                    this.markSettingsDirty();
                }
                return;
            }
            const setting = event.target.closest('[data-setting="model"]');
            if (setting) {
                this.updateSettings({ model: setting.value });
                this.persistConnectionModel(setting.value);
                this.markSettingsDirty();
                return;
            }
            const settingInput = event.target.closest('[data-setting]');
            if (settingInput && !['checkbox', 'select-one'].includes(settingInput.type)) {
                clearTimeout(this.settingInputTimer);
                this.pendingSettingInput = settingInput;
                this.settingInputTimer = setTimeout(() => this.flushSettingInput(), 400);
                return;
            }
            const element = event.target.closest('[data-prompt]');
            if (!element) return;
            const key = 'prompts';
            this.updateSettings({ [key]: { ...this.getSettings()[key], [element.dataset.prompt]: element.value } });
            this.renderPromptPreviews(root);
            this.markSettingsDirty();
        }, { signal: this.controller.signal });
        root.addEventListener('click', async event => {
            if (event.target.closest('[data-export-generation-log]')) {
                downloadText(`cache-memory-generation-log-${Date.now()}.txt`, this.generationLogText(), 'text/plain;charset=utf-8', this.doc);
                return;
            }
            if (event.target.closest('[data-clear-generation-log]')) {
                this.clearGenerationLog();
                return;
            }
            if (event.target.closest('button[data-settings-close]')) {
                this.closeSettings();
                return;
            }
            const theme = event.target.closest('button[data-theme-mode]');
            if (theme) {
                this.updateSettings({ uiThemeMode: theme.dataset.themeMode });
                this.applyTheme();
                this.markSettingsDirty();
                return;
            }
            if (event.target === this.config) {
                this.closeSettings();
                return;
            }
            if (event.target.closest('[data-open-settings]')) {
                this.openSettings();
                return;
            }
            const tab = event.target.closest('[data-settings-tab]');
            if (tab) {
                this.activateSettingsTab(tab.dataset.settingsTab);
                return;
            }
            const backgroundAction = event.target.closest('[data-background-refresh], [data-background-all], [data-background-none], [data-background-start], [data-background-stop], [data-background-view], [data-background-preview-close], [data-background-preview-page]');
            if (backgroundAction) {
                void this.handleBackgroundAction(backgroundAction).catch(error => this.renderBackgroundState({ status: 'failed', message: error.message }));
                return;
            }
            const profileAction = event.target.closest('[data-profile-action]');
            if (profileAction) {
                this.flushSettingInput();
                const index = this.apiClient.listProfiles();
                const current = index.profiles.find(item => item.id === index.activeId);
                const action = profileAction.dataset.profileAction;
                try {
                    if (action === 'delete') {
                        if (!await this.showPluginDialog({ title: '删除接口配置', message: `删除「${current.name}」及其在本浏览器保存的密钥？`, confirmLabel: '删除', danger: true })) return;
                        await this.switchApiProfile(current.id, root, { remove: true });
                    } else {
                        const values = await this.showPluginDialog({ title: action === 'add' ? '新增接口配置' : '重命名接口配置', fields: [{ key: 'name', label: '配置名称', value: action === 'add' ? '' : current.name }] });
                        if (!values) return;
                        if (action === 'add') {
                            await this.saveInputApiKey(root);
                            this.apiClient.saveProfileSettings();
                            await this.switchApiProfile(this.apiClient.addProfile(values.name), root);
                        } else this.apiClient.renameProfile(values.name);
                        this.populateSettings();
                    }
                } catch { this.setStatus('error', '配置操作失败，请填写名称并检查浏览器本地存储权限。'); }
                return;
            }
            const reset = event.target.closest('[data-reset-prompt]');
            if (reset) {
                const name = reset.dataset.resetPrompt;
                const mode = this.generationSettings().summaryMode;
                const defaults = modePromptDefaults(this.getSettings(), mode);
                const key = 'prompts';
                this.updateSettings({ [key]: { ...this.getSettings()[key], [name]: defaults[name] } });
                this.markSettingsDirty();
                this.populateSettings();
                return;
            }
            if (event.target.closest('[data-clear-api-key]')) {
                if (!await this.showPluginDialog({ title: '清除 API 密钥', message: '清除当前接口在本浏览器保存的密钥？', confirmLabel: '确认清除', danger: true })) return;
                clearTimeout(this.apiKeySaveTimer);
                clearTimeout(this.modelListTimer);
                this.apiFormRevision++;
                root.querySelector('[data-api-key]').value = '';
                this.apiClient.clearApiKey();
                this.populateSettings();
                notify('success', '当前接口的 API 密钥已清除');
                return;
            }
            if (event.target.closest('[data-list-models]')) {
                await this.saveInputApiKey(root);
                await this.refreshModelList(root, true);
                return;
            }
            const testButton = event.target.closest('[data-test-api]');
            if (testButton) {
                const button = testButton;
                const stream = button.dataset.testApi === 'stream';
                button.disabled = true;
                this.setStatus('busy', `正在进行${stream ? '极速流式' : '非流式诊断'}测试…`);
                try {
                    await this.saveInputApiKey(root);
                    const result = await this.apiClient.test({ stream });
                    if (!result.warning && this.summarizer?.recovery?.paused && !this.summarizer.recovery.stopped) this.summarizer.resetRecovery();
                    const firstChunk = result.ttfcMs == null ? '不适用' : `${result.ttfcMs} ms`;
                    this.setStatus(result.warning ? 'warning' : 'success', `${stream ? '极速流式' : '非流式诊断'}${result.warning ? '：' + result.warning : '测试成功'}\n模型：${result.model}\nHTTP：${result.status}\n响应类型：${result.contentType || '未提供'}\n首包时间：${result.ttfbMs} ms\n首 chunk：${firstChunk}\n总耗时：${result.totalMs} ms\n最终文本：${result.content}`);
                } catch (error) {
                    this.setStatus('error', formatConnectionFailure(error));
                } finally {
                    button.disabled = false;
                }
                return;
            }
            if (event.target.closest('[data-open-manager]')) {
                this.openManager();
            }
        }, { signal: this.controller.signal });
    }

    renderModelOptions(models) {
        this.modelOptions = [...models];
        for (const list of this.doc.querySelectorAll('[data-model-list]')) {
            const placeholder = this.doc.createElement('option');
            placeholder.value = '';
            placeholder.textContent = models.length ? `选择模型（共 ${models.length} 个，显示完整列表）` : '获取列表后可在此选择模型';
            list.replaceChildren(placeholder, ...models.map(model => {
                const option = this.doc.createElement('option');
                option.value = model;
                option.textContent = model;
                return option;
            }));
            list.value = '';
        }
    }

    openSettings() {
        this.createConfig();
        this.lastFocusedElement = this.doc.activeElement;
        this.populateSettings();
        this.renderModelOptions(this.modelOptions);
        this.config.hidden = false;
        this.stopConfigViewport?.();
        this.stopConfigViewport = bindDialogViewport(this.config, this.root, this.controller.signal);
        if (this.config.querySelector('[data-settings-tab="manager"]')?.getAttribute('aria-selected') === 'true') this.activateSettingsTab('manager');
        this.resizeTextareas(this.config);
        if (this.debugSnapshot) this.setCacheDebug(this.debugSnapshot);
        this.doc.body.classList.add('cache-memory-config-open');
        this.config.querySelector('[data-settings-close]')?.focus();
        if (this.config.querySelector('[data-settings-tab="api"]')?.getAttribute('aria-selected') === 'true') this.scheduleModelList();
    }

    closeSettings() {
        if (!this.config || this.config.hidden) return;
        this.clearBackgroundPreview();
        this.flushSettingInput();
        void this.saveInputApiKey();
        if (this.settingsDirty) void this.saveSettingsNow().catch(() => {});
        clearTimeout(this.modelListTimer);
        this.stopConfigViewport?.();
        this.stopConfigViewport = null;
        this.resetConfigDrag?.();
        this.config.hidden = true;
        this.doc.body.classList.remove('cache-memory-config-open');
        this.lastFocusedElement?.focus?.();
    }

    activateSettingsTab(name) {
        if (!this.config) return;
        for (const tab of this.config.querySelectorAll('[data-settings-tab]')) {
            const active = tab.dataset.settingsTab === name;
            tab.classList.toggle('is-active', active);
            tab.setAttribute('aria-selected', String(active));
        }
        for (const panel of this.config.querySelectorAll('[data-settings-panel]')) {
            panel.hidden = panel.dataset.settingsPanel !== name;
        }
        const managerActive = name === 'manager';
        this.config.querySelector('.cache-memory-config-content')?.classList.toggle('is-manager-view', managerActive);
        this.config.querySelector('.cache-memory-config-panel')?.classList.toggle('is-manager-view', managerActive);
        this.resizeTextareas(this.config);
        if (managerActive) this.renderManager();
        if (name === 'api') this.scheduleModelList();
        if (name === 'tools') this.populateBackgroundCharacters();
    }

    populateBackgroundCharacters() {
        const tasks = this.getBackgroundTasks?.(), select = this.config?.querySelector('[data-background-character]');
        if (!tasks || !select) return;
        const previous = select.value;
        select.replaceChildren(...tasks.characters().map(row => {
            const option = this.element('option', '', row.name); option.value = row.avatar; return option;
        }));
        if ([...select.options].some(option => option.value === previous)) select.value = previous;
        this.renderBackgroundState(tasks.state);
    }

    renderBackgroundState(state) {
        const panel = this.config?.querySelector('[data-settings-panel="tools"]');
        if (!panel) return;
        panel.querySelector('[data-background-status]').textContent = state.message;
        const running = state.status === 'running';
        for (const element of panel.querySelectorAll('button, select, [data-background-check]')) {
            if (element.matches('[data-background-view], [data-background-preview-close], [data-background-preview-page]')) continue;
            element.disabled = running;
        }
        panel.querySelector('[data-background-stop]').disabled = !running;
        this.updateBackgroundSelection();
    }

    updateBackgroundSelection() {
        const panel = this.config?.querySelector('[data-settings-panel="tools"]');
        if (!panel) return;
        const checks = [...panel.querySelectorAll('[data-background-check]')];
        for (const check of checks) {
            const row = check.closest('.cache-memory-background-chat');
            row.classList.toggle('is-selected', check.checked);
            row.querySelector('[data-background-selected-label]').textContent = check.checked ? '已选' : '点击选择';
        }
        const selected = checks.filter(check => check.checked).length;
        panel.querySelector('[data-background-selection]').textContent = `已选 ${selected} / 共 ${checks.length} 份聊天`;
        panel.querySelector('[data-background-start]').disabled = !selected || Boolean(this.getBackgroundTasks?.().active)
            || panel.querySelector('[data-background-stop]').disabled === false;
    }

    renderBackgroundChats(files, avatar) {
        const chats = this.config.querySelector('[data-background-chats]');
        chats.replaceChildren(...files.map(file => {
            const row = this.element('div', 'cache-memory-background-chat');
            const label = this.element('label', 'cache-memory-background-choice');
            const check = this.element('input'); check.type = 'checkbox'; check.dataset.backgroundCheck = ''; check.value = file;
            const mark = this.element('span', 'cache-memory-background-mark', '✓'); mark.setAttribute('aria-hidden', 'true');
            const name = this.element('span', 'cache-memory-background-filename', file);
            const selected = this.element('span', 'cache-memory-background-selected', '点击选择'); selected.dataset.backgroundSelectedLabel = '';
            const text = this.element('span', 'cache-memory-background-chat-text'); text.append(name, selected);
            label.append(check, mark, text);
            const view = this.element('button', 'menu_button cache-memory-background-view'); view.type = 'button'; view.dataset.backgroundView = file;
            const icon = this.element('i', 'fa-regular fa-eye'); icon.setAttribute('aria-hidden', 'true');
            view.append(icon, this.element('span', '', '查看原文'));
            view.setAttribute('aria-label', `查看聊天原文：${file}`);
            row.append(label, view); return row;
        }));
        if (!files.length) chats.append(this.element('p', '', '该角色暂无聊天记录。'));
        chats.dataset.avatar = avatar;
        this.updateBackgroundSelection();
    }

    clearBackgroundPreview() {
        this.backgroundPreviewController?.abort();
        this.backgroundPreview = null;
        const preview = this.config?.querySelector('[data-background-preview]');
        if (preview) { preview.replaceChildren(); preview.hidden = true; }
    }

    renderBackgroundPreview() {
        const preview = this.config?.querySelector('[data-background-preview]'), state = this.backgroundPreview;
        if (!preview || !state) return;
        preview.hidden = false; preview.replaceChildren();
        const header = this.element('div', 'cache-memory-actions');
        header.append(this.element('h4', '', '原文预览'));
        const close = this.element('button', 'menu_button', '关闭预览'); close.type = 'button'; close.dataset.backgroundPreviewClose = '';
        header.append(close); preview.append(header, this.element('p', 'cache-memory-background-preview-name', state.file));
        if (!state.messages) { preview.append(this.element('p', '', state.error || '正在读取聊天内容…')); return; }
        const total = state.messages.length, pageSize = 20, pages = Math.max(1, Math.ceil(total / pageSize));
        state.page = Math.max(0, Math.min(state.page, pages - 1));
        const start = state.page * pageSize, end = Math.min(start + pageSize, total);
        const nav = this.element('div', 'cache-memory-actions');
        for (const [label, target] of [['上一页', state.page - 1], ['下一页', state.page + 1]]) {
            const button = this.element('button', 'menu_button', label); button.type = 'button';
            button.dataset.backgroundPreviewPage = String(target); button.disabled = target < 0 || target >= pages; nav.append(button);
        }
        nav.append(this.element('span', '', `第 ${state.page + 1}/${pages} 页 · 消息 ${total ? start + 1 : 0}–${end} / 共 ${total} 条`));
        preview.append(nav);
        const body = this.element('div', 'cache-memory-background-preview-body');
        preview.append(body);
        for (let index = start; index < end; index++) {
            const message = state.messages[index], article = this.element('article', 'cache-memory-background-message');
            article.append(this.element('strong', '', `${message.name} · 第 ${index + 1} 条消息`), this.element('p', '', message.text));
            body.append(article);
        }
        if (!total) body.append(this.element('p', '', '该聊天暂无消息。'));
    }

    async previewBackgroundChat(file) {
        const chats = this.config.querySelector('[data-background-chats]'), avatar = chats.dataset.avatar;
        if (avatar !== this.config.querySelector('[data-background-character]').value
            || ![...chats.querySelectorAll('[data-background-view]')].some(button => button.dataset.backgroundView === file))
            throw new Error('聊天列表已变化，请重新读取');
        this.clearBackgroundPreview();
        const controller = this.backgroundPreviewController = new (this.root.AbortController ?? AbortController)();
        const state = this.backgroundPreview = { file, page: 0 };
        this.renderBackgroundPreview();
        try { state.messages = await this.getBackgroundTasks().previewChat(avatar, file, { signal: controller.signal }); }
        catch (error) { state.error = `无法读取聊天：${error.message}`; }
        if (controller.signal.aborted || this.destroyed || this.backgroundPreview !== state) return;
        this.renderBackgroundPreview();
    }

    async handleBackgroundAction(button) {
        const tasks = this.getBackgroundTasks(), panel = button.closest('[data-settings-panel="tools"]');
        const character = panel.querySelector('[data-background-character]'), chats = panel.querySelector('[data-background-chats]');
        if (button.hasAttribute('data-background-preview-close')) { this.clearBackgroundPreview(); return; }
        if (button.hasAttribute('data-background-preview-page')) {
            if (this.backgroundPreview?.messages) { this.backgroundPreview.page = Number(button.dataset.backgroundPreviewPage); this.renderBackgroundPreview(); }
            return;
        }
        if (button.hasAttribute('data-background-view')) { await this.previewBackgroundChat(button.dataset.backgroundView); return; }
        if (button.hasAttribute('data-background-stop')) { tasks.cancel(); return; }
        if (tasks.active) throw new Error('后台任务正在运行');
        if (button.hasAttribute('data-background-refresh')) {
            const avatar = character.value;
            this.clearBackgroundPreview();
            const revision = this.backgroundListRevision = (this.backgroundListRevision ?? 0) + 1;
            button.disabled = true;
            try {
                const files = await tasks.listChats(avatar);
                if (revision !== this.backgroundListRevision || character.value !== avatar || this.destroyed) return;
                this.renderBackgroundChats(files, avatar);
                this.renderBackgroundState({ status: 'idle', message: `已读取 ${files.length} 份聊天，请选择后开始。` });
            } finally { if (button.isConnected && !tasks.active) button.disabled = false; }
        } else if (button.hasAttribute('data-background-all') || button.hasAttribute('data-background-none')) {
            for (const check of chats.querySelectorAll('[data-background-check]')) check.checked = button.hasAttribute('data-background-all');
            this.updateBackgroundSelection();
        } else {
            if (chats.dataset.avatar !== character.value) throw new Error('请先读取所选角色的聊天列表');
            const files = [...chats.querySelectorAll('[data-background-check]:checked')].map(check => check.value);
            if (!files.length) throw new Error('请至少选择一份聊天');
            this.renderBackgroundState({ status: 'running', message: '正在核对所选聊天…' });
            const result = await tasks.start(character.value, files);
            this.renderBackgroundState(result);
        }
    }

    watchWandMenu() {
        this.syncWandEntry();
        if (this.wandObserver || !this.doc.body) return;
        this.wandObserver = new this.root.MutationObserver(() => {
            if (this.wandSyncQueued) return;
            this.wandSyncQueued = true;
            this.wandFrame = this.root.requestAnimationFrame(() => {
                this.wandFrame = null;
                this.wandSyncQueued = false;
                this.watchChatMessages();
                this.syncWandEntry();
            });
        });
        this.wandObserver.observe(this.doc.body, { childList: true, subtree: true });
    }

    syncWandEntry() {
        if (this.destroyed) return;
        const existing = this.doc.getElementById(WAND_CONTAINER_ID);
        if (!this.getSettings().showWandButton) {
            existing?.remove();
            return;
        }
        if (existing?.isConnected) return;
        const host = this.doc.getElementById('extensionsMenu');
        if (!host) return;
        const container = this.doc.createElement('div');
        container.id = WAND_CONTAINER_ID;
        container.className = 'extension_container';
        const entry = this.doc.createElement('div');
        entry.id = WAND_ENTRY_ID;
        entry.className = 'list-group-item flex-container flexGap5 interactable';
        entry.role = 'button';
        entry.tabIndex = 0;
        entry.innerHTML = '<div class="fa-fw fa-solid fa-brain extensionsMenuExtensionButton" aria-hidden="true"></div><span>缓存记忆</span>';
        const open = () => this.openSettings();
        entry.addEventListener('click', open, { signal: this.controller.signal });
        entry.addEventListener('keydown', event => {
            if (event.key !== 'Enter' && event.key !== ' ') return;
            event.preventDefault();
            open();
        }, { signal: this.controller.signal });
        container.append(entry);
        host.append(container);
    }

    setCacheDebug(snapshot) {
        this.debugSnapshot = snapshot;
        for (const output of this.doc.querySelectorAll('[data-cache-debug]')) {
            output.hidden = !this.getSettings().cacheDebug;
            output.textContent = `CACHE DEBUG\n${JSON.stringify(snapshot, null, 2)}`;
        }
    }

    setStatus(state, text, error) {
        if (this.destroyed) return;
        if (error?.diagnostics) text += `\n${formatSummaryFailure({ errorCategory: error.category, errorCode: error.code, errorDiagnostics: error.diagnostics, error: error.message })}`;
        if (error?.recovery === 'done') {
            this.noticeKeys?.delete('recovery:retry');
            this.noticeKeys?.delete('recovery:paused');
            if (this.missingCheckpointState?.kind === 'all' && this.missingCheckpointState.status === 'failed')
                this.missingCheckpointState.status = 'idle';
        }
        if (state === 'error' || state === 'warning') this.notifyOutside(state, text,
            error?.recovery ? `recovery:${error.recovery}` : text);
        for (const output of this.doc.querySelectorAll('[data-cache-status]')) {
            output.dataset.state = state;
            output.textContent = text;
            output.removeAttribute('title');
            if (output.closest?.('.cache-memory-config-panel')) {
                output.hidden = !text || state === 'success' && /^第.*层摘要已冻结$/.test(text);
            }
        }
    }

    notifyOutside(type, text, key = text) {
        const chatId = this.store.current().chatId;
        if (this.noticeChatId !== chatId) {
            this.noticeChatId = chatId; this.noticeKeys = new Set();
            for (const toast of this.noticeToasts ?? []) this.root.toastr?.clear?.(toast, { force: true });
            this.noticeToasts = [];
        }
        if (!text || this.noticeKeys?.has(key) || !this.root.toastr?.[type]) return;
        this.noticeKeys ??= new Set();
        this.noticeKeys.add(key);
        if (this.noticeKeys.size > 48) this.noticeKeys.delete(this.noticeKeys.values().next().value);
        const toast = this.root.toastr[type](text, 'Cache Memory · 点击关闭', {
            ...NOTIFICATION_TIMEOUT_OPTIONS, closeButton: true, escapeHtml: true,
        });
        if (!toast) return;
        this.noticeToasts ??= [];
        this.noticeToasts.push(toast);
        if (this.noticeToasts.length > 3) this.root.toastr.clear?.(this.noticeToasts.shift(), { force: true });
    }

    notifySaveState(chatId, status) {
        if (this.destroyed || chatId !== this.store.current().chatId) return;
        clearTimeout(this.saveNoticeTimer);
        if (status.state === 'conflict' && ['local', 'server'].includes(this.getSettings().memoryConflictPolicy)) return;
        if (status.state === 'confirmed') {
            if (this.noticeKeys?.has('save:failed') || this.noticeKeys?.has('save:conflict') || this.noticeKeys?.has('save:unknown'))
                this.root.toastr?.success?.('记忆已从服务器读回确认。', 'Cache Memory', {
                    ...NOTIFICATION_TIMEOUT_OPTIONS, escapeHtml: true,
                });
            this.noticeKeys?.delete('save:failed'); this.noticeKeys?.delete('save:conflict'); this.noticeKeys?.delete('save:unknown');
            return;
        }
        const show = () => this.notifyOutside(status.state === 'failed' ? 'error' : 'warning',
            `记忆${({ failed: '保存失败', conflict: '存在跨设备冲突', unknown: '尚未确认保存' })[status.state]}：${status.detail || '请打开记忆管理检查保存状态'}。可在记忆管理重试保存或处理冲突。`, `save:${status.state}`);
        if (['failed', 'conflict'].includes(status.state)) show();
        else if (status.state === 'unknown') this.saveNoticeTimer = setTimeout(() => {
            if (!this.destroyed && this.store.current().chatId === chatId && this.persistence?.getState(chatId).state === 'unknown') show();
        }, 8000);
    }

    async confirmMemoryEdit(chatId) {
        if (!this.persistence) return;
        try {
            // enqueue also waits for journal ownership; don't mistake an empty
            // queue before startup completes for confirmation of the new edit.
            await this.persistence.ready;
            if (this.destroyed || this.store.current().chatId !== chatId) return;
            const status = await this.persistence.flush(chatId);
            if (this.destroyed || this.store.current().chatId !== chatId) return;
            this.setStatus(status.state === 'confirmed' ? 'success' : 'warning', status.state === 'confirmed'
                ? '修改已从服务器读回确认；冻结注入仍按原边界更新，可用“立即重新注入”应用本次修改。'
                : `修改尚未确认保存：${status.detail || status.state}。请在记忆管理查看保存状态。`);
        } catch (error) { if (!this.destroyed && this.store.current().chatId === chatId) this.setStatus('error', `修改保存失败：${error.message}`); }
    }

    queueMessageRender(messageIndex) {
        if (this.destroyed) return;
        if (Number.isInteger(messageIndex) && messageIndex >= 0) this.messageRenderTargets?.add(messageIndex);
        else this.messageRenderTargets = null;
        if (this.messageFrame != null) return;
        this.messageFrame = this.root.requestAnimationFrame(() => {
            this.messageFrame = null;
            this.renderMessageMemories(this.messageRenderTargets);
        });
    }

    watchChatMessages({ queue = true } = {}) {
        const chat = this.doc.getElementById('chat');
        if (this.destroyed || chat === this.observedChat) return false;
        this.chatObserver?.disconnect();
        this.observedChat = chat;
        if (!chat) return true;
        this.chatObserver ??= new this.root.MutationObserver(records => {
            for (const record of records) {
                const { target } = record;
                // The widget sits next to .mes_text. Typing, streaming and our
                // own DOM updates inside either element cannot move that anchor.
                if (target.closest?.('.mes_text, .cache-memory-message')) continue;
                if (record.type === 'attributes') {
                    if (target.matches('.mes')) this.queueMessageRender();
                    continue;
                }
                const nodes = [...record.addedNodes, ...record.removedNodes]
                    .filter(node => node.nodeType === 1 && !node.matches('.cache-memory-message'));
                if (nodes.some(node => node.matches('.mes') || node.querySelector('.mes'))) {
                    this.queueMessageRender();
                } else if (nodes.some(node => node.matches('.mes_text') || node.querySelector('.mes_text'))) {
                    const message = target.closest?.('.mes[mesid]');
                    if (message) this.queueMessageRender(Number(message.getAttribute('mesid')));
                }
            }
        });
        this.chatObserver.observe(chat, { childList: true, subtree: true, attributes: true, attributeFilter: ['mesid'] });
        if (queue) this.queueMessageRender();
        return true;
    }

    renderMessageMemories(indices = null) {
        if (this.destroyed) return;
        if (this.messageFrame != null) this.root.cancelAnimationFrame(this.messageFrame);
        this.messageFrame = null;
        this.messageRenderTargets = new Set();
        if (this.watchChatMessages({ queue: false })) indices = null;
        const chat = this.observedChat;
        if (!chat) return;
        if (!this.getSettings().enabled) {
            if (!indices) chat.querySelectorAll('.cache-memory-message').forEach(element => element.remove());
            return;
        }
        const store = this.store.current();
        if (this.messageChatId !== store.chatId) {
            this.messageChatId = store.chatId;
            this.messageExpanded.clear();
            this.messageEditing = null;
            indices = null;
        }
        const sourceChat = this.getChat(), floorOffset = displayFloor(sourceChat, 0);
        const entries = indices?.size === 1 ? null : new Map(getSummaryEntries(sourceChat).map(entry => [entry.messageIndex, entry]));
        const messages = indices ? [...indices].flatMap(index => [...chat.querySelectorAll(`.mes[mesid="${index}"]`)])
            : chat.querySelectorAll('.mes[mesid]');
        let summaryIndex = indices ? null : indexSummaries(store);
        const versions = new Map();
        for (const message of messages) {
            const index = Number(message.getAttribute('mesid'));
            const entry = entries ? entries.get(index) : getSummaryEntryAt(sourceChat, index);
            const anchor = message.querySelector('.mes_text');
            let widget = message.querySelector('.cache-memory-message');
            if (!entry || !anchor) { widget?.remove(); continue; }
            if (!store.summaries[entry.messageId]) summaryIndex ??= indexSummaries(store);
            const record = summaryForEntry(store, entry, summaryIndex?.byFloor);
            const summaryId = summaryIndex?.keys.get(record) ?? entry.messageId;
            const busy = this.summarizer.isSummarizing(entry.messageId, store.chatId);
            if (widget && (widget.dataset.messageId !== entry.messageId || widget.dataset.chatId !== store.chatId)) {
                widget.remove(); widget = null;
            }
            if (!widget) {
                widget = this.element('details', 'cache-memory-message');
                widget.dataset.messageId = entry.messageId;
                widget.dataset.chatId = store.chatId;
                widget.open = this.messageExpanded.has(entry.messageId);
            }
            widget.dataset.summaryId = summaryId;
            if (widget.cacheMemoryOwner !== this) {
                widget.cacheMemoryOwner = this;
                widget.addEventListener('toggle', () => {
                    if (this.store.current().chatId !== widget.dataset.chatId || !widget.isConnected) return;
                    if (widget.open) this.messageExpanded.add(entry.messageId);
                    else this.messageExpanded.delete(entry.messageId);
                }, { signal: this.controller.signal });
            }
            const editing = this.messageEditing?.chatId === store.chatId && this.messageEditing.messageId === entry.messageId;
            const shownFloor = entry.floor + floorOffset;
            // Exact record bytes detect in-place edits without stable-cloning
            // and hashing every Summary on every render. Nothing is persisted.
            if (record && !versions.has(record)) versions.set(record, JSON.stringify(record));
            const version = JSON.stringify([versions.get(record), busy, editing, entry.floor, entry.isOpening,
                shownFloor]);
            if (widget.cacheMemoryVersion !== version) {
                const summary = this.element('summary', '', busy ? `第${shownFloor}层记忆 · 正在生成…`
                    : !record ? `第${shownFloor}层记忆 · 尚未生成`
                    : record.status === 'failed' ? `第${shownFloor}层记忆 · 生成失败` : `第${shownFloor}层记忆${entry.isOpening ? ' · 开场白' : ''} · ${record.title || '未命名摘要'}`);
                const body = this.element('div', 'cache-memory-message-body');
                if (editing) {
                    this.inlineEditor(body, this.summaryEditorFields(this.messageEditing.values, { includeLegacy: false }), 'message');
                } else {
                    if (record?.status === 'failed') body.append(this.line('错误', formatSummaryFailure(record)));
                    else if (record) body.append(this.line('剧情日期/时间｜地点', `${record.storyTime || '未提供'}｜${record.location || '未提供'}`),
                        this.line('人物', record.characters), this.line('事件', record.event));
                    const actions = this.element('div', 'cache-memory-actions');
                    actions.innerHTML = `
                        <button type="button" class="menu_button" data-memory-action="regenerate" ${busy ? 'disabled' : ''}>${!record ? '生成本层记忆' : record.status === 'failed' ? '重试' : '重新生成'}</button>
                        ${record && record.status !== 'failed' ? `<button type="button" class="menu_button" data-memory-action="edit" ${busy ? 'disabled' : ''}>编辑</button>` : ''}
                        ${record ? `<button type="button" class="menu_button" data-memory-action="delete" ${busy ? 'disabled' : ''}>删除</button>` : ''}`;
                    body.append(actions);
                }
                widget.replaceChildren(summary, body);
                widget.cacheMemoryVersion = version;
            }
            if (anchor.nextElementSibling !== widget) anchor.insertAdjacentElement('afterend', widget);
        }
    }

    line(label, value) {
        const line = this.doc.createElement('p');
        const strong = this.doc.createElement('strong');
        strong.textContent = `${label}：`;
        line.append(strong, this.doc.createTextNode(value || '未提供'));
        return line;
    }

    bindChatActions() {
        if (this.chatActionsBound) return;
        this.chatActionsBound = true;
        this.watchChatMessages();
        // Delegate from the document so replacing #chat does not lose handlers.
        this.doc.addEventListener('input', event => {
            const input = event.target.closest('#chat .cache-memory-message [data-edit-field]');
            const widget = input?.closest('.cache-memory-message');
            const draft = this.messageEditing;
            if (input && draft?.messageId === widget.dataset.messageId && draft.chatId === widget.dataset.chatId) draft.values[input.dataset.editField] = input.value;
        }, { signal: this.controller.signal });
        this.doc.addEventListener('click', async event => {
            const button = event.target.closest('#chat .cache-memory-message button');
            const widget = button?.closest('.cache-memory-message');
            if (!button || !widget || widget.dataset.chatId !== this.store.current().chatId) return;
            const { messageId } = widget.dataset;
            if (button.hasAttribute('data-message-edit-save')) this.saveMessageEdit(widget);
            else if (button.hasAttribute('data-message-edit-cancel')) this.messageEditing = null;
            else if (button.dataset.memoryAction === 'delete') {
                const confirmed = await this.showPluginDialog({ title: '删除楼层摘要', message: '删除这条小总结？历史 assistant 正文不会被修改。', confirmLabel: '确认删除', danger: true });
                if (confirmed && widget.dataset.chatId === this.store.current().chatId) this.store.deleteSummary(widget.dataset.summaryId || messageId);
            } else if (button.dataset.memoryAction === 'edit') {
                this.editSummary(messageId);
            } else if (button.dataset.memoryAction === 'regenerate') {
                const record = this.store.getSummary(widget.dataset.summaryId || messageId);
                if (record && record.status !== 'failed' && !await this.showPluginDialog({ title: '重新生成楼层摘要', message: '重新生成会替换这条摘要，但不会修改原始 assistant 正文。', confirmLabel: '确认重新生成' })) return;
                if (widget.dataset.chatId !== this.store.current().chatId) return;
                button.disabled = true;
                try { await this.summarizer.summarizeMessage(messageId, { overwrite: true }); } catch {}
                button.disabled = false;
            } else return;
            this.renderMessageMemories();
            this.renderManager();
        }, { signal: this.controller.signal });
    }

    showPluginDialog({ title, message = '', fields = [], confirmLabel = '确认', danger = false, expandedEditor = false }) {
        return new Promise(resolve => {
            this.cancelActiveDialog?.();
            this.activeDialog?.remove();
            const overlay = this.element('div', 'cache-memory-modal-overlay');
            const form = this.element('form', 'cache-memory-modal-panel');
            if (expandedEditor) form.classList.add('cache-memory-expanded-editor');
            form.setAttribute('role', 'dialog');
            form.setAttribute('aria-modal', 'true');
            const header = this.element('header', 'cache-memory-modal-header');
            header.append(this.element('h3', '', title));
            const close = this.element('button', 'menu_button cache-memory-icon-button', '×');
            close.type = 'button'; close.dataset.dialogClose = '';
            close.title = '关闭'; close.setAttribute('aria-label', '关闭');
            header.append(close);
            const content = this.element('div', 'cache-memory-modal-content');
            if (message) content.append(this.element('p', 'cache-memory-modal-message', message));
            for (const field of fields) {
                const label = this.element('label', 'cache-memory-modal-field');
                label.append(this.element('span', '', field.label));
                const input = this.element(field.options ? 'select' : field.multiline ? 'textarea' : 'input');
                if (field.options) for (const [value, text] of field.options) { const option = this.element('option', '', text); option.value = value; input.append(option); }
                else if (!field.multiline) input.type = field.type || 'text';
                else input.rows = 1;
                if (expandedEditor && field.multiline) input.dataset.memoryExpanded = 'true';
                if (field.min != null) input.min = field.min;
                if (field.max != null) input.max = field.max;
                if (field.type === 'number') input.step = '1';
                input.name = field.key;
                input.value = String(field.value ?? '');
                label.append(input);
                content.append(label);
            }
            const actions = this.element('div', 'cache-memory-modal-actions');
            const cancel = this.element('button', 'menu_button', '取消');
            cancel.type = 'button'; cancel.dataset.dialogCancel = '';
            const confirm = this.element('button', `menu_button cache-memory-primary${danger ? ' cache-memory-danger' : ''}`, confirmLabel);
            confirm.type = 'submit';
            actions.append(cancel, confirm);
            form.append(header, content, actions);
            const syncFields = () => {
                for (const field of fields.filter(field => field.visibleWhen)) {
                    const input = form.elements.namedItem(field.key);
                    const { key, value } = field.visibleWhen;
                    const selected = form.elements.namedItem(key)?.value;
                    const visible = Array.isArray(value) ? value.includes(selected) : selected === value;
                    input.closest('label').hidden = !visible;
                    input.disabled = !visible;
                }
            };
            content.addEventListener('change', syncFields);
            syncFields();
            overlay.append(form);
            this.doc.body.append(overlay);
            const anchor = this.config && !this.config.hidden ? this.config.querySelector('.cache-memory-config-frame') : null;
            const dialogController = new (this.root.AbortController ?? AbortController)();
            bindDialogViewport(overlay, this.root, dialogController.signal, anchor);
            this.bindDialogDrag(overlay, dialogController.signal);
            this.activeDialog = overlay;
            this.applyTheme();
            let settled = false;
            const finish = value => {
                if (settled) return;
                settled = true;
                if (this.activeDialog === overlay) this.activeDialog = null;
                if (this.cancelActiveDialog === cancelDialog) this.cancelActiveDialog = null;
                this.controller.signal.removeEventListener('abort', cancelDialog);
                dialogController.abort();
                overlay.remove();
                resolve(value);
            };
            const cancelDialog = () => finish(null);
            this.cancelActiveDialog = cancelDialog;
            this.controller.signal.addEventListener('abort', cancelDialog, { once: true });
            cancel.addEventListener('click', () => finish(null), { once: true });
            close.addEventListener('click', () => finish(null), { once: true });
            overlay.addEventListener('click', event => { if (event.target === overlay) finish(null); });
            form.addEventListener('submit', event => {
                event.preventDefault();
                finish(Object.fromEntries(new this.root.FormData(form).entries()));
            });
            overlay.addEventListener('keydown', event => {
                if (event.key !== 'Escape') return;
                event.stopPropagation();
                if (!event.isComposing && event.keyCode !== 229) finish(null);
            });
            (form.querySelector('input, textarea, select') ?? close).focus({ preventScroll: true });
        });
    }

    summaryEditorFields(record, { includeLegacy = true } = {}) {
        return [
            { key: 'title', label: '标题', value: record.title },
            { key: 'storyTime', label: '剧情日期/时间', value: record.storyTime },
            { key: 'location', label: '地点', value: record.location },
            ...[['characters', '人物', 3], ['event', '事件', 7], ['state', '状态', 5], ['open', '未解决事项', 5], ['quote', '原话', 4], ['keep', 'KEEP', 5]]
                .map(([key, label, rows]) => ({ key, label, rows, multiline: true, value: record[key] })),
        ].filter(field => includeLegacy || !['state', 'open', 'quote', 'keep'].includes(field.key));
    }

    editSummary(messageId) {
        const entry = getSummaryEntries(this.getChat()).find(item => item.messageId === messageId);
        const record = entry && this.store.getSummaryForEntry(entry);
        if (!record || !entry || record.status === 'failed') return;
        const summaryId = Object.keys(this.store.current().summaries).find(id => this.store.getSummary(id) === record);
        this.messageEditing = { chatId: this.store.current().chatId, messageId, summaryId,
            source: entry.contentFingerprint, version: JSON.stringify([summaryVersion(record), record.quote]),
            values: Object.fromEntries(this.summaryEditorFields(record).map(field => [field.key, String(field.value ?? '')])),
        };
        this.messageExpanded.add(messageId);
        const widget = [...this.doc.querySelectorAll('#chat .cache-memory-message')].find(item => item.dataset.messageId === messageId);
        if (widget) widget.open = true;
    }

    saveMessageEdit(widget) {
        const draft = this.messageEditing;
        if (!draft || draft.messageId !== widget.dataset.messageId || draft.chatId !== this.store.current().chatId) return;
        const record = this.store.getSummary(draft.summaryId || draft.messageId);
        const entry = getSummaryEntries(this.getChat()).find(item => item.messageId === draft.messageId);
        if (!entry || entry.contentFingerprint !== draft.source || !record || this.store.getSummaryForEntry(entry) !== record
            || JSON.stringify([summaryVersion(record), record.quote]) !== draft.version) {
            notify('warning', '该消息或摘要已发生变化，请取消编辑后重新打开。草稿尚未保存。');
            return;
        }
        // Only five fields are visible below a message. Preserve the legacy
        // values in both the record and its rebuilt structured raw payload.
        const values = { ...draft.values, ...this.inlineEditValues(widget) };
        this.messageEditing = null;
        this.saveSummaryValues(draft.summaryId || draft.messageId, values);
    }

    saveSummaryValues(id, values) {
        values.title ||= '未命名摘要';
        const source = getSummaryEntries(this.getChat()).find(item => item.messageId === id);
        this.store.updateSummary(id, { ...values, raw: buildStructuredSummary(values), format: 'structured',
            manualEdited: true, frozen: true, status: 'manual-edited', editedAt: new Date().toISOString(),
            ...(source ? { sourceFingerprint: source.fingerprint, sourceValidity: 'valid' } : {}),
            stateChangesNeedsReview: true,
        });
        void this.confirmMemoryEdit(this.store.current().chatId);
    }

    openManager() {
        this.openSettings();
        this.activateSettingsTab('manager');
    }

    queueManagerRender() {
        if (this.destroyed || this.managerFrame != null || this.config?.hidden || !this.manager || this.manager.hidden) return;
        this.managerFrame = this.root.requestAnimationFrame(() => {
            this.managerFrame = null;
            this.renderManager();
        });
    }

    renderManager() {
        if (this.config?.hidden || !this.manager || this.manager.hidden) return;
        if (this.managerFrame != null) {
            this.root.cancelAnimationFrame(this.managerFrame);
            this.managerFrame = null;
        }
        for (const section of this.manager.querySelectorAll('[data-manager-overview-only]')) section.hidden = this.managerView !== 'overview';
        this.renderMemorySaveState();
        for (const tab of this.manager.querySelectorAll('[data-manager-view]')) {
            const active = tab.dataset.managerView === this.managerView;
            tab.classList.toggle('is-active', active);
            tab.setAttribute('aria-current', active ? 'page' : 'false');
        }
        const content = this.manager.querySelector('[data-manager-content]');
        // Compare exact presentation inputs, not a mutable Store reference or a
        // lossy hash. Status/backup controls above remain live on every refresh.
        const timeline = captureTimeline(this.getChat());
        const renderKey = JSON.stringify([
            this.store.current(), this.getSettings(), timeline.signature,
            chatFloorOffset(timeline.chat), chatInheritedThrough(timeline.chat),
            timeline.chat.map(message => [message.extra?.type, message.extra?.isSmallSys, Array.isArray(message.extra?.tool_invocations)]),
            timeline.entries.map(({ messageId, floor, messageIndex, relatedMessageIds, sourceMessageKey, isOpening }) =>
                [messageId, floor, messageIndex, relatedMessageIds, sourceMessageKey, isOpening]),
            this.managerView, this.managerState, this.managerEditing,
            Object.entries(this.managerExpanded).map(([key, values]) => [key, [...values]]),
            this.keepBatchMode, [...this.keepSelection],
            this.characterTableView,
            this.managerView === 'tables' ? [this.characterSourceReading, this.characterSourcePreview?.chatId,
                this.characterSourcePreview?.parsed, this.characterSourcePreview?.rows,
                (this.characterSourcePreview?.references ?? this.getCharacterReferences?.() ?? []).map(source => [source.id, referenceSignature(source)])] : null,
            this.showSummaryHealthDetails, this.lastMergeReport, this.backfillDraft, this.backfill?.state, this.backfill?.active,
            this.missingCheckpointState, this.isMissingCheckpointBackfillActive(),
            this.summarizer?.recovery, Boolean(this.summarizer?.automaticBackfill),
            this.importingMemory, this.restoringServerMemory, this.uploadingMemory, this.regeneratingLongId,
            this.summaryAuditVisible, this.summaryAuditFloor, this.summaryAuditSections, this.summaryAuditRun,
        ]);
        if (renderKey === this.managerRenderKey && content.firstChild === this.managerRenderedPage && content.firstChild) {
            this.renderBackfillProgress();
            return;
        }
        content.replaceChildren();
        if (this.managerView === 'overview') content.append(this.renderOverview());
        else if (this.managerView === 'summaries') content.append(this.renderSummaryPage());
        else if (this.managerView === 'checkpoints') content.append(this.renderCheckpointPage());
        else if (this.managerView === 'long') content.append(this.renderLongMemoryPage());
        else if (this.managerView === 'facts') content.append(this.renderFactPage());
        else if (this.managerView === 'tables') content.append(this.renderCharacterTablesPage());
        else if (['threads', 'states'].includes(this.managerView)) content.append(this.renderTrackedPage(this.managerView === 'threads' ? 'thread' : 'state'));
        else content.append(this.renderKeepPage());
        this.renderSummaryAudit();
        this.renderBackfillProgress();
        this.managerRenderKey = renderKey;
        this.managerRenderedPage = content.firstChild;
    }

    renderSummaryAudit() {
        const panel = this.manager?.querySelector('[data-summary-audit]');
        if (!panel) return;
        panel.hidden = !this.summaryAuditVisible;
        panel.replaceChildren();
        if (!this.summaryAuditVisible) return;
        const rows = summarySourceAudit(this.store.current(), getSummaryEntries(this.getChat()));
        if (!rows.length) { panel.append(this.element('p', '', '当前没有已加载的 assistant 正文。')); return; }
        const chatId = this.store.current().chatId;
        if (this.summaryAuditChatId !== chatId) {
            this.summaryAuditChatId = chatId;
            this.summaryAuditFloor = rows.at(-1).floor;
            this.summaryAuditSections = { issues: false, original: true, saved: true };
        }
        const selected = rows.find(row => row.floor === this.summaryAuditFloor) ?? rows.at(-1);
        this.summaryAuditFloor = selected.floor;
        const review = rows.filter(row => row.status !== 'matched');
        // Only source-version mismatches are safe targets for the one-click
        // correction. Missing/failed floors already have a separate backfill.
        // Legacy/unknown source rows must be reviewed rather than guessed.
        const correctable = rows.filter(row => row.status === 'changed');
        panel.append(this.element('h4', '', '按楼层查看原文与摘要'),
            this.element('p', '', `当前已加载 ${rows.length} 层 · ${review.length} 层待核对（其中 ${correctable.length} 层正文版本不一致）。检查只读，不自动修改任何记忆。`));
        const controls = this.element('div', 'cache-memory-audit-controls');
        const label = this.element('label', '', '查看楼层');
        const picker = this.element('select');
        picker.dataset.auditFloor = '';
        picker.setAttribute('aria-label', '选择要查看的 assistant 楼层');
        for (const row of rows) {
            const option = this.element('option', '', `第 ${row.floor} 层${row.status === 'matched' ? '' : ' · ' + row.label}`);
            option.value = String(row.floor);
            picker.append(option);
        }
        picker.value = String(selected.floor);
        label.append(picker);
        controls.append(label);
        for (const [delta, labelText] of [[-1, '上一层'], [1, '下一层']]) {
            const button = this.element('button', 'menu_button', labelText);
            button.type = 'button'; button.dataset.auditStep = String(delta);
            button.disabled = !rows.some(row => row.floor === selected.floor + delta);
            controls.append(button);
        }
        panel.append(controls);
        if (review.length) {
            const issues = this.element('details', 'cache-memory-audit-fold');
            issues.dataset.auditSection = 'issues';
            issues.open = this.summaryAuditSections.issues;
            issues.append(this.element('summary', '', `待核对楼层（${review.length} 层，点击展开／收起）`));
            const choices = this.element('div', 'cache-memory-audit-choices');
            for (const row of review) {
                const button = this.element('button', 'menu_button', `第${this.shownFloor(row.floor)}层 · ${row.label}`);
                button.type = 'button'; button.dataset.auditSelectFloor = String(row.floor);
                choices.append(button);
            }
            issues.append(choices); panel.append(issues);
        }
        const run = this.summaryAuditRun;
        if (run?.chatId === chatId && run.running) {
            panel.append(this.element('p', 'cache-memory-audit-progress', `正在逐层修正：${run.done}/${run.total} · 成功 ${run.success} · 失败 ${run.failed}${run.current ? ' · 第 ' + run.current + ' 层' : ''}`));
            const stop = this.element('button', 'menu_button', run.stop ? '正在安全停止…' : '停止批量修正');
            stop.type = 'button'; stop.dataset.auditStop = ''; stop.disabled = run.stop;
            panel.append(stop);
        } else if (run?.chatId === chatId && run.done) {
            panel.append(this.element('p', 'cache-memory-audit-progress', `上次批量修正：完成 ${run.done}/${run.total}，成功 ${run.success}，失败 ${run.failed}${run.stop ? '（已停止）' : ''}。`));
        }
        const batch = this.element('button', 'menu_button', `一键修正摘要（${correctable.length} 层）`);
        batch.type = 'button'; batch.dataset.auditBatch = '';
        batch.disabled = !correctable.length || Boolean(run?.running || this.importingMemory || this.restoringServerMemory || this.uploadingMemory || this.backfill?.active || this.isMissingCheckpointBackfillActive());
        panel.append(batch);
        panel.append(this.element('p', '', '一键修正只针对明确记录了不同正文版本的楼层；来源无法确认的旧摘要不会自动重做。点击并确认后，逐层调用当前摘要模型，产生相应费用；不重算阶段记忆。'));
        panel.append(this.element('strong', '', `第 ${this.shownFloor(selected.floor)} 层 · ${selected.label}`));
        const columns = this.element('div', 'cache-memory-audit-columns');
        const record = selected.record;
        const saved = record ? String(record.raw ?? '').trim() || [
            `标题：${record.title ?? ''}`, `人物：${record.characters ?? ''}`,
            `事件：${record.event ?? ''}`, `状态：${record.state ?? ''}`,
            `未解决：${record.open ?? ''}`, `原话：${record.quote ?? ''}`, `KEEP：${record.keep ?? ''}`
        ].join('\n') : '当前楼层没有已保存摘要。';
        for (const [name, heading, content] of [
            ['original', '当前选中版本的完整原文', String(selected.entry.message?.mes ?? '')],
            ['saved', '当前保存的 Summary', saved]
        ]) {
            const fold = this.element('details', 'cache-memory-audit-fold cache-memory-audit-column');
            fold.dataset.auditSection = name; fold.open = this.summaryAuditSections[name];
            fold.append(this.element('summary', '', `${heading}（点击展开／收起）`),
                this.element('pre', 'cache-memory-audit-text', content));
            columns.append(fold);
        }
        panel.append(columns);
        const fix = this.element('button', 'menu_button cache-memory-primary', '修正本层摘要（重新生成）');
        fix.type = 'button'; fix.dataset.auditRegenerate = String(selected.floor);
        fix.disabled = Boolean(run?.running || this.summarizer?.isSummarizing?.(selected.entry.messageId) || this.importingMemory || this.restoringServerMemory);
        panel.append(fix);
    }

    async correctAuditSummaries() {
        if (this.summaryAuditRun?.running) return;
        if (this.importingMemory || this.restoringServerMemory || this.uploadingMemory
            || this.backfill?.active || this.isMissingCheckpointBackfillActive()
            || this.summarizer?.inFlight?.size || this.summarizer?.pendingSummaries?.size) {
            throw new Error('请先等待当前记忆生成、导入或同步结束，再开始批量修正');
        }
        const chatId = this.store.current().chatId;
        const entries = summarySourceAudit(this.store.current(), getSummaryEntries(this.getChat()))
            .filter(row => row.status === 'changed').map(row => ({ floor: row.floor, fingerprint: row.entry.fingerprint }));
        if (!entries.length) {
            this.setManagerActionStatus('success', '没有检测到明确的正文版本不一致；未调用模型。');
            return;
        }
        const confirmation = await this.showPluginDialog({
            title: '一键修正待核对摘要',
            message: `将按楼层顺序重新生成 ${entries.length} 条「正文版本不同」的 Summary。每层会调用一次已配置的摘要模型，可能产生 ${entries.length} 次费用。来源未知及正常楼层不处理；CP、Long 不重新生成。确认开始？`,
            confirmLabel: `开始修正 ${entries.length} 层`
        });
        if (!confirmation) { this.setManagerActionStatus('warning', '已取消批量修正，没有调用模型。'); return; }
        if (this.store.current().chatId !== chatId) throw new Error('聊天已切换，取消批量修正');
        const run = { chatId, total: entries.length, done: 0, success: 0, failed: 0, current: 0, running: true, stop: false };
        this.summaryAuditRun = run;
        try {
            for (const target of entries) {
                if (run.stop || this.store.current().chatId !== chatId) break;
                const entry = getSummaryEntries(this.getChat()).find(row => row.floor === target.floor);
                if (!entry || entry.fingerprint !== target.fingerprint) {
                    run.failed++; run.done++; continue;
                }
                // Another window may already have repaired this row.
                if (summarySourceAudit(this.store.current(), [entry])[0].status !== 'changed') {
                    run.done++; continue;
                }
                run.current = target.floor;
                this.renderSummaryAudit();
                try {
                    await this.summarizer.summarizeMessage(entry.messageId, {
                        overwrite: true, deferAggregates: true, expectedFingerprint: entry.fingerprint
                    });
                    run.success++;
                } catch (error) {
                    run.failed++;
                    console.warn('[Cache Memory] Summary audit correction failed', target.floor, error);
                }
                run.done++;
                this.renderSummaryAudit();
            }
        } finally {
            run.running = false; run.current = 0;
            this.renderSummaryAudit(); this.renderManager(); this.renderMessageMemories();
            const stopped = run.stop || this.store.current().chatId !== chatId;
            this.setManagerActionStatus(run.failed ? 'warning' : 'success',
                `批量修正${stopped ? '已停止' : '完成'}：成功 ${run.success} 层、失败／跳过 ${run.failed} 层；共处理 ${run.done}/${run.total} 层。其他历史与阶段记忆未重算。`);
        }
    }

    renderMemorySaveState() {
        if (!this.manager) return;
        const current = this.store.current();
        const status = this.persistence?.getState?.(this.store?.current?.().chatId) ?? { state: 'unknown', detail: '' };
        const labels = {
            pending: '待保存', saving: '保存中', confirmed: '已确认保存', failed: '保存失败',
            unknown: '状态未知', conflict: '跨设备冲突',
        };
        const messages = {
            pending: '联网后自动同步', saving: '正在同步…', confirmed: '已同步',
            failed: '暂时无法同步，记忆已保留；联网后会自动重试',
            unknown: '正在确认同步状态', conflict: '两边都有修改，双方记忆均已保留，请选择处理方式',
        };
        const box = this.manager.querySelector('[data-memory-save-box]');
        const output = this.manager.querySelector('[data-memory-save-status]');
        if (box) box.dataset.state = status.state;
        if (output) {
            output.textContent = `${labels[status.state] ?? '状态未知'} · ${status.detail || messages[status.state] || '请稍后重试'}`;
            output.title = [status.detail, status.at ? `最后更新：${formatDate(status.at)}` : ''].filter(Boolean).join('\n');
        }
        const upload = this.manager.querySelector('[data-save-memory]');
        if (upload) upload.disabled = Boolean(this.uploadingMemory || this.restoringServerMemory || this.importingMemory);
        const backup = this.manager.querySelector('[data-upload-backup]');
        if (backup) backup.hidden = !this.persistence?.uploadBackup?.(this.store.current().chatId);
        const pendingBackup = this.manager.querySelector('[data-pending-backup]');
        if (pendingBackup) pendingBackup.hidden = !this.persistence?.pending?.has(current.chatId);
        const conflictActions = this.manager.querySelector('[data-memory-conflict-actions]');
        if (conflictActions) conflictActions.hidden = status.state !== 'conflict';
        const details = this.manager.querySelector('[data-conflict-details]');
        const diagnosticState = JSON.stringify([current.chatId, status.state, status.at]);
        if (details && this.conflictDetailState !== diagnosticState) {
            this.conflictDetailState = diagnosticState;
            details.replaceChildren();
            const bundle = this.persistence?.conflictBundle?.(this.store.current().chatId);
            if (bundle && status.state === 'conflict') {
                const report = mergeMemoryStores(bundle.local, bundle.remote, bundle.chatId);
                for (const row of bundle.recordConflicts ?? []) if (!report.conflicts.some(item => item.type === row.type && item.id === row.id)) report.conflicts.push(row);
                const root = this.element('details', 'cache-memory-card');
                root.append(this.element('summary', '', `冲突差异 · ${report.conflicts.length} 个同 ID；无冲突记录可合并`));
                root.append(this.element('p', '', '以本机为准会上传当前窗口的完整记忆，先备份服务器原数据；合并双方保留无冲突记录。普通 ST 接口无原子版本校验，同时写入仍有竞态风险。'));
                for (const row of report.conflicts) {
                    const diff = this.element('details'); diff.append(this.element('summary', '', `${row.type} · ${row.id} · 来源 ${row.current?.floor || row.current?.sourceFloor || row.current?.startFloor || '?'} / ${row.incoming?.floor || row.incoming?.sourceFloor || row.incoming?.startFloor || '?'} 层`));
                    diff.append(this.element('pre', '', `本机：\n${JSON.stringify(row.current, null, 2)}\n服务器：\n${JSON.stringify(row.incoming, null, 2)}`)); root.append(diff);
                }
                details.append(root);
            }
        }
    }

    element(tag, className = '', text = '') {
        const element = this.doc.createElement(tag);
        if (className) element.className = className;
        if (text !== '') element.textContent = text;
        if (tag === 'textarea') {
            element.rows = 1;
            element.addEventListener('input', () => resizeMemoryTextarea(element), { signal: this.controller.signal });
            this.doc.defaultView?.requestAnimationFrame(() => {
                if (!this.controller.signal.aborted) resizeMemoryTextarea(element);
            });
        }
        return element;
    }

    statusLabel(item) {
        return memoryHealth(item).label;
    }

    renderOverview() {
        const root = this.element('div', 'cache-memory-manager-page');
        const assistants = getSummaryEntries(this.getChat());
        const store = this.store.current();
        const settings = this.getSettings();
        const overview = memoryOverviewStats(store, assistants, settings);
        const openingToggle = this.element('label', 'cache-memory-toggle');
        const openingCopy = this.element('span');
        openingCopy.append(this.element('strong', '', '自动生成开场白摘要'));
        openingCopy.append(this.element('small', '', assistants.some(entry => entry.isOpening)
            ? '新聊天沿用此选择。关闭后仍可手动补摘要，已有记忆不受影响。'
            : '当前聊天没有独立开场白。'));
        const openingInput = this.element('input');
        openingInput.type = 'checkbox'; openingInput.dataset.openingAutosummary = '';
        openingInput.checked = store.autoSummarizeOpening !== false;
        openingInput.disabled = !assistants.some(entry => entry.isOpening);
        openingInput.setAttribute('aria-label', '自动生成开场白摘要');
        openingToggle.append(openingCopy, openingInput);
        const stats = [
            ['摘要：已生成 / 应有', `${overview.summaries.generated} / ${overview.summaries.expected}`],
            ['阶段记忆：已生成 / 应有', `${overview.checkpoints.actual} / ${overview.checkpoints.expected}`],
            ['长期记忆：已生成 / 应有', `${overview.longMemories.actual} / ${overview.longMemories.expected}`],
        ];
        const grid = this.element('div', 'cache-memory-stats');
        for (const [label, value] of stats) {
            const card = this.element('div', 'cache-memory-stat');
            card.append(this.element('strong', '', String(value)), this.element('span', '', label));
            grid.append(card);
        }
        const health = this.element('section', 'cache-memory-health');
        health.dataset.state = overview.issues.length ? 'incomplete' : 'healthy';
        health.append(this.element('strong', '', overview.issues.length ? '有待处理的记忆' : '记忆正常'));
        if (overview.issues.length) {
            const details = this.element('details');
            details.append(this.element('summary', '', `查看 ${overview.issues.length} 类问题`));
            const list = this.element('ul');
            for (const issue of overview.issues) list.append(this.element('li', '', issue));
            details.append(list); health.append(details);
        }
        const diagnostics = this.manager.querySelector('[data-memory-diagnostics]');
        if (diagnostics) diagnostics.textContent = `已存 ${overview.storedSummaryRecords} 条楼层摘要 · 已注入 ${overview.injectedLongMemories} 份长期、${overview.injectedCheckpoints} 份阶段、${overview.injectedSummaries} 份楼层摘要 · 约 ${overview.estimatedTokens} tokens`;
        if (overview.issues.length && overview.injectionExplanation) health.append(this.element('p', '', overview.injectionExplanation));
        if (overview.repairExplanation) health.append(this.element('p', '', overview.repairExplanation));
        if (this.showSummaryHealthDetails) {
            const detailSection = this.element('div', 'cache-memory-summary-health-details');
            detailSection.append(this.element('h5', '', '摘要异常明细'));
            if (!overview.summaryDetails.length) detailSection.append(this.element('p', '', '没有发现缺失、失败、过期或孤立摘要。'));
            else {
                const list = this.element('ul');
                for (const item of overview.summaryDetails) list.append(this.element('li', '',
                    `${item.floor === null ? '楼层未定位' : `第 ${this.shownFloor(item.floor)} 层`}${item.isOpening ? ' · 开场白' : ''} · ${item.label}`));
                detailSection.append(list);
            }
            health.append(detailSection);
        }
        if (this.lastMergeReport) {
            const report = this.element('div', 'cache-memory-merge-report');
            report.append(this.element('strong', '', `最近合并：新增 ${this.lastMergeReport.added.total} 条；冲突 ${this.lastMergeReport.conflicts.length} 条。`));
            for (const conflict of this.lastMergeReport.conflicts.slice(0, 10)) report.append(this.element('p', '', `${conflict.type} ${conflict.id}：同 ID 内容不同，未覆盖当前记录。`));
            health.append(report);
        }
        const quick = this.element('div', 'cache-memory-actions');
        quick.innerHTML = '<button type="button" class="menu_button" data-view-summary-health>查看楼层问题</button><button type="button" class="menu_button" data-update-checkpoints>更新待处理的阶段总结</button>';
        const filling = this.isMissingCheckpointBackfillActive();
        const automatic = Boolean(this.summarizer?.automaticBackfill);
        const recovery = this.summarizer?.recovery;
        const plan = this.summarizer?.getMissingMemoryPlan?.({ includeOpening: store.autoSummarizeOpening !== false });
        const gaps = [plan?.summaries?.length ?? Math.max(0, overview.summaries.expected - overview.summaries.generated),
            plan?.checkpoints?.length ?? Math.max(0, overview.checkpoints.expected - overview.checkpoints.actual),
            plan?.longMemories?.length ?? Math.max(0, overview.longMemories.expected - overview.longMemories.actual)];
        const pending = gaps.map((count, i) => count ? `${['楼层摘要', '阶段总结', '长期总结'][i]} ${count} 项` : '').filter(Boolean);
        const repair = this.element('section', 'cache-memory-health cache-memory-recovery');
        repair.setAttribute('role', 'status');
        const busy = filling || automatic || this.backfill?.active;
        if (pending.length || busy) {
            repair.dataset.state = busy ? 'healthy' : 'incomplete';
            const label = busy ? '正在补齐记忆' : recovery?.paused ? '自动补齐已暂停' : '还有记忆待补';
            repair.append(this.element('strong', '', [label, ...pending].join(' · ')));
            const saveState = this.persistence?.getState?.(store.chatId)?.state;
            const help = busy ? '可以继续聊天，已保存的内容会保留。'
                : !settings.enabled || !settings.autoSummarize ? '要自动补齐，请在「常规」开启插件和「自动生成小总结」。'
                : !settings.independentApi ? '请在「模型接口」开启独立模型接口并测试连接。'
                : saveState === 'conflict' ? '请先在上方处理保存冲突，避免覆盖已有记忆。'
                : saveState === 'failed' ? '正在等待保存确认。请检查网络和上方的保存状态。'
                : recovery?.message ?? '联网并确认保存后会自动补齐，也可以现在开始。';
            repair.append(this.element('p', '', help));
        }
        const actions = this.element('div', 'cache-memory-actions');
        actions.innerHTML = `<button type="button" class="menu_button cache-memory-primary" data-fill-all-memories ${busy || this.importingMemory || this.restoringServerMemory ? 'disabled' : ''}>一键补全所有记忆</button><button type="button" class="menu_button" data-cancel-missing-checkpoints ${filling || automatic ? '' : 'hidden'}>安全停止补全</button>`;
        if (pending.length || busy) repair.append(actions);
        else quick.append(actions);
        if (this.missingCheckpointState.kind === 'all' && !['idle', 'waiting'].includes(this.missingCheckpointState.status) && !automatic) {
            const state = this.missingCheckpointState;
            const labels = { running: '正在补全', cancelling: '正在停止', completed: '补全完成', cancelled: '已停止', failed: '补全未完成' };
            const range = state.currentRange;
            quick.append(this.element('p', '', `${labels[state.status] ?? state.status} · ${state.phase ?? ''}${range ? ` 第 ${this.shownFloor(range.startFloor)}–${this.shownFloor(range.endFloor)} 层` : ''} · ${state.processed}/${state.total} · 已生成 ${state.created}${state.errors?.length ? `\n${state.errors.at(-1)}` : ''}`));
        }
        const tools = this.element('div', 'cache-memory-aggregate-tools');
        tools.append(this.aggregationPanel(), this.longMemoryControls());
        root.append(openingToggle, grid);
        if (pending.length || busy) root.append(repair);
        root.append(this.backfillPanel(), quick);
        if (this.showSummaryHealthDetails || this.lastMergeReport) root.append(health);
        root.append(tools);
        return root;
    }

    longMemoryControls() {
        const section = this.element('section', 'cache-memory-maintenance cache-memory-long-controls');
        const plan = this.summarizer.getMissingMemoryPlan?.({ onlyLong: true });
        const ready = plan?.longMemories ?? [], blocked = plan?.blockedLongMemories ?? [];
        section.append(this.element('h4', '', '长期总结'));
        const message = ready.length ? `可补齐第 ${compactRanges(ready.map(row => [row.startFloor, row.endFloor]))} 层的长期总结。`
            : blocked.length ? '待补齐来源摘要。' : '暂无待补齐的长期总结。';
        section.append(this.element('p', 'cache-memory-maintenance-status', message));
        const legacy = this.store.current().longMemories.filter(row => isUsableMemory(row) && isLegacyLong(row));
        if (legacy.length) section.append(this.element('p', '', `有 ${legacy.length} 份旧格式记录，没有独立的新版剧情段。可展开记录逐份重新生成；不会自动覆盖。`));
        if (blocked.length) section.append(this.element('p', '', `来源小总结缺口：${blocked.map(row => `${row.startFloor}–${row.endFloor}层（从第${row.missingFrom}层缺起）`).join('；')}。可先到阶段总结页检查。`));
        const actions = this.element('div', 'cache-memory-actions');
        const generate = this.element('button', 'menu_button', `补齐缺失长期总结${ready.length ? `（${ready.length} 段）` : ''}`);
        generate.dataset.fillLongMemories = ''; generate.type = 'button';
        generate.disabled = !ready.length || Boolean(this.regeneratingLongId) || this.isMissingCheckpointBackfillActive() || this.backfill?.active || this.importingMemory || this.restoringServerMemory;
        generate.title = '调用摘要模型，仅使用已有小总结；不生成或重写楼层摘要、阶段总结。';
        const stop = this.element('button', 'menu_button', '安全停止'); stop.type = 'button'; stop.dataset.cancelMissingCheckpoints = ''; stop.hidden = !this.isMissingCheckpointBackfillActive();
        actions.append(generate, stop); section.append(actions);
        const state = this.missingCheckpointState;
        if (state?.kind === 'all' && state.phase === 'Long Memory') section.append(this.element('p', '', `${state.status === 'running' ? '正在合成' : state.status === 'completed' ? '合成完成' : state.status === 'cancelled' ? '已停止' : '合成状态'}：${state.processed}/${state.total} · 已生成${state.created}${state.errors?.length ? ` · ${state.errors.at(-1)}` : ''}`));
        return section;
    }

    renderCharacterTablesPage() {
        const root = this.element('div', 'cache-memory-manager-page cache-memory-character-tables');
        const settings = this.getSettings();
        const selected = normalizeCharacterTables(settings.characterTables);
        const rows = projectActiveState(this.store.effectiveStore(this.getChat()));
        const active = CHARACTER_WORKSHEETS.find(sheet => sheet.key === this.characterTableView) ?? CHARACTER_WORKSHEETS[0];

        const controls = this.element('div', 'cache-memory-workbook-controls');
        const master = this.element('label', 'cache-memory-table-option');
        const toggle = this.element('input');
        toggle.type = 'checkbox';
        toggle.dataset.roleTablesToggle = '';
        toggle.checked = characterTablesEnabled(this.store.current(), settings) && Object.values(selected).some(Boolean);
        master.append(toggle, this.element('strong', '', '自动记录'));
        controls.append(master);
        for (const table of CHARACTER_TABLES) {
            const label = this.element('label', 'cache-memory-table-option');
            const check = this.element('input');
            check.type = 'checkbox';
            check.checked = toggle.checked && selected[table.key];
            check.dataset.characterTable = table.key;
            check.setAttribute('aria-label', `自动记录${table.label}`);
            label.append(check, this.element('span', '', table.label));
            controls.append(label);
        }
        root.append(controls);

        const workbook = this.element('div', 'cache-memory-workbook');
        const nav = this.element('nav', 'cache-memory-workbook-nav');
        nav.setAttribute('aria-label', '记忆工作表');
        for (const sheet of CHARACTER_WORKSHEETS) {
            const button = this.element('button', 'cache-memory-workbook-tab', sheet.label);
            button.type = 'button';
            button.dataset.viewCharacterTable = sheet.key;
            button.setAttribute('aria-pressed', String(sheet === active));
            nav.append(button);
        }
        workbook.append(nav);

        const characters = CHARACTER_TABLES[0];
        if (active === characters) {
            workbook.append(this.renderCharacterSheet(rows.filter(row => tableForRecord(row) === characters.key)));
        } else if (active.key === 'sources') {
            workbook.append(this.renderCharacterSourcesSheet());
        } else if (active.key === 'history') {
            const history = rows.filter(row => row.category !== 'appearance').flatMap(row =>
                (row.history ?? []).map(prior => ({ kind: row.kind, category: row.category, ...prior })));
            history.sort((a, b) => (b.sourceFloor ?? 0) - (a.sourceFloor ?? 0));
            workbook.append(this.renderRecordSheet(active, history, { historical: true }));
        } else if (active.key === 'details') {
            const details = rows.filter(row => tableForRecord(row) === characters.key && row.category !== 'appearance');
            workbook.append(this.renderRecordSheet(active, details, { editTable: characters }));
        } else {
            workbook.append(this.renderRecordSheet(active, rows.filter(row => tableForRecord(row) === active.key)));
        }
        root.append(workbook);
        return root;
    }

    worksheetPage(key, count, pageSize = 40) {
        this.characterRecordPages ??= {};
        const pages = Math.max(1, Math.ceil(count / pageSize));
        const page = Math.min(this.characterRecordPages[key] ?? 0, pages - 1);
        const start = page * pageSize;
        const toolbar = this.element('div', 'cache-memory-workbook-toolbar');
        toolbar.append(this.element('span', '', pages === 1 ? `${count} 行` : `${start + 1}–${Math.min(start + pageSize, count)} / ${count}`));
        if (pages > 1) {
            for (const [text, offset] of [['上一页', -1], ['下一页', 1]]) {
                const button = this.element('button', 'menu_button', text);
                button.type = 'button';
                button.dataset.worksheetPage = String(offset);
                button.disabled = page + offset < 0 || page + offset >= pages;
                button.addEventListener('click', () => {
                    this.characterRecordPages[key] = page + offset;
                    this.managerRenderKey = null;
                    this.renderManager();
                    const selector = `[data-worksheet-page="${offset}"]:not(:disabled)`;
                    (this.manager?.querySelector(selector) ?? this.manager?.querySelector('[data-view-character-table][aria-pressed="true"]'))?.focus({ preventScroll: true });
                }, { signal: this.controller.signal });
                toolbar.append(button);
            }
        }
        return { start, end: start + pageSize, toolbar };
    }

    clearCharacterSourcePreview() {
        this.characterSourceController?.abort();
        this.characterSourcePreview = null;
        this.characterStructuredCache = null;
        this.characterSourceReading = false;
    }

    characterEvidenceFloor() {
        const source = getSummaryEntries(this.getChat()).filter(entry => {
            const record = this.store.getSummaryForEntry(entry);
            return record && !['failed', 'stale', 'orphaned'].includes(record.status) && record.frozen !== false;
        }).at(-1);
        if (!source) throw new Error('请先生成至少一层有效摘要，人物资料将沿用该聊天的记忆保存与失效规则');
        return source.floor;
    }

    async saveCharacterCandidates(rows) {
        const chatId = this.store.current().chatId;
        try {
            const sourceFloor = this.characterEvidenceFloor();
            const known = projectActiveState(this.store.effectiveStore(this.getChat()));
            const candidates = referenceCandidates(rows, known).filter(row => !row.sourceConflict);
            if (!candidates.length) { this.setStatus('warning', '没有可直接补充的字段；已有资料保留，来源冲突请点击对应单元格确认。'); return; }
            let changed = false;
            try {
                for (const row of candidates) {
                    const { id: _id, sourceConflict: _conflict, ...item } = row;
                    this.store.editTrackedState({ ...item, sourceFloor }, this.getChat(), { persist: false }); changed = true;
                }
            } finally { if (changed) this.store.persist('state management'); }
            this.renderManager();
            await this.confirmMemoryEdit(chatId);
        } catch (error) { this.setStatus('error', error.message); }
    }

    async editCharacterCell(entity, key, record, candidate) {
        if (record && !projectActiveState(this.store.effectiveStore(this.getChat())).some(row => row.id === record.id)) { candidate=record; record=null; }
        const chatId = this.store.current().chatId, digest = memoryContentDigest(this.store.current());
        const preview = this.characterSourcePreview;
        const result = await this.showPluginDialog({ title: `${entity} · ${key}`,
            message: [record?.referenceLabel || candidate?.referenceLabel || '手动确认资料',
                record?.evidence || candidate?.evidence || '', candidate?.sourceConflict ? '多份来源不一致，请核对后明确填写。' : '保存后沿用当前聊天的同步及缓存边界。'].filter(Boolean).join('\n'),
            fields: [{ key: 'value', label: key, value: record?.value ?? candidate?.value ?? '', multiline: true }], confirmLabel: '保存此字段' });
        if (!result) return;
        try {
            if (this.destroyed || this.store.current().chatId !== chatId || memoryContentDigest(this.store.current()) !== digest
                || preview !== this.characterSourcePreview) throw new Error('编辑期间聊天、资料或记忆已变化，请重新打开单元格；原资料保留');
            const sourceFloor = this.characterEvidenceFloor();
            this.store.editTrackedState({ ...record, kind: 'state', entity, key, value: result.value,
                category: record?.category ?? (/能力|技能/iu.test(key) ? 'skill' : 'identity'),
                status: 'active', lifetime: record?.lifetime ?? 'permanent', acquisition: 'obtained', sourceFloor,
                referenceLabel: '用户手动确认',
                displayOnly: Boolean(record?.displayOnly || candidate?.displayOnly || ['world-info','character-card'].includes(record?.evidenceOrigin)), evidenceOrigin: 'manual', evidence: '用户核对确认' }, this.getChat());
            this.renderManager(); await this.confirmMemoryEdit(chatId);
        } catch (error) { this.setStatus('error', error.message); }
    }

    renderCharacterSheet(tableRows) {
        const profiles = tableRows.filter(row => row.kind === 'state' && !row.needsReview && (
            ['identity', 'profile', 'personality', 'preference', 'skill'].includes(row.category) || CHARACTER_COLUMNS.some(([, pattern]) => pattern.test(row.key))));
        const appearances = new Map(tableRows.filter(row => row.category === 'appearance' && !row.needsReview).map(row => [row.entity, row]));
        const grouped = new Map([...appearances.keys()].map(name => [name, []]));
        for (const profile of profiles) {
            if (!grouped.has(profile.entity)) grouped.set(profile.entity, []);
            grouped.get(profile.entity).push(profile);
        }
        const names = [...grouped.keys()].sort((a, b) =>
            (appearances.get(b)?.sourceFloor ?? 0) - (appearances.get(a)?.sourceFloor ?? 0) || a.localeCompare(b));
        const root = this.element('section', 'cache-memory-worksheet');
        root.dataset.recordTable = 'characters';
        const { start, end, toolbar } = this.worksheetPage('characters', names.length);
        const add = this.element('button', 'menu_button cache-memory-workbook-add', '添加人物');
        add.type = 'button';
        add.addEventListener('click', () => void this.editTableRecord(CHARACTER_TABLES[0], { key: '身份' }), { signal: this.controller.signal });
        toolbar.append(add);
        root.append(toolbar);

        const table = this.element('table', 'cache-memory-sheet-table cache-memory-profile-table');
        table.setAttribute('aria-label', '人物档案');
        const head = this.element('thead'), titles = this.element('tr'), body = this.element('tbody');
        for (const label of ['人物', ...CHARACTER_COLUMNS.map(([label]) => label)]) {
            const heading = this.element('th', '', label);
            heading.setAttribute('scope', 'col');
            titles.append(heading);
        }
        head.append(titles);
        for (const name of names.slice(start, end)) {
            const row = this.element('tr'), owner = this.element('th');
            owner.setAttribute('scope', 'row');
            owner.append(this.element('strong', '', name));
            if (appearances.has(name)) owner.append(this.element('small', '', `第 ${this.shownFloor(appearances.get(name).sourceFloor)} 层出场`));
            row.append(owner);
            for (const [label, pattern] of CHARACTER_COLUMNS) {
                const cell = this.element('td');
                const saved = grouped.get(name).filter(item => pattern.test(item.key) && isTrackedActive(item));
                for (const item of saved.length ? saved : [null]) {
                    const key = item?.key ?? label;
                    const button = this.element('button', `cache-memory-sheet-cell${item ? '' : ' is-empty'}`, item?.value || '—');
                    button.type = 'button';
                    button.dataset.profileCell = `${name}:${key}`;
                    button.setAttribute('aria-label', `${name}的${key}：${item?.value || '暂无资料'}，点击编辑`);
                    button.title = item ? [item.referenceLabel, item.evidence].filter(Boolean).join('\n') : `补充 ${name} 的${label}`;
                    button.addEventListener('click', () => void this.editCharacterCell(name, key, item), { signal: this.controller.signal });
                    cell.append(button);
                }
                row.append(cell);
            }
            body.append(row);
        }
        table.append(head, body);
        root.append(table);
        if (!names.length) root.append(this.element('p', 'cache-memory-workbook-empty', '暂无人物记录'));
        return root;
    }

    renderCharacterSourcesSheet() {
        const references = this.getCharacterReferences?.() ?? [];
        const root = this.element('section', 'cache-memory-worksheet');
        root.dataset.recordTable = 'sources';
        const { start, end, toolbar } = this.worksheetPage('sources', references.length, 10);
        const table = this.element('table', 'cache-memory-sheet-table cache-memory-source-table');
        table.setAttribute('aria-label', '设定来源');
        const head = this.element('thead'), body = this.element('tbody'), titles = this.element('tr');
        for (const label of ['来源', '原文']) {
            const heading = this.element('th', '', label);
            heading.setAttribute('scope', 'col');
            titles.append(heading);
        }
        head.append(titles);
        for (const source of references.slice(start, end)) {
            const row = this.element('tr');
            row.append(this.element('td', '', source.label), this.element('td', '', source.text));
            body.append(row);
        }
        table.append(head, body);
        root.append(toolbar, table);
        if (!references.length) root.append(this.element('p', 'cache-memory-workbook-empty', '暂无设定来源'));
        return root;
    }

    async editTableRecord(table, record = {}, field) {
        if (record.id && !projectActiveState(this.store.effectiveStore(this.getChat())).some(row=>row.id===record.id)) { record={...record}; delete record.id; }
        const chatId=this.store.current().chatId, digest=memoryContentDigest(this.store.current());
        const kind=record.kind || (table.key==='tasks'?'thread':'state');
        const statusOptions=(kind==='thread'?['published','active','ready','unclaimed','completed','failed','cancelled']:['active','expired']).map(value=>[value,kind==='thread'&&value==='active'?'进行中':trackedStatusLabel(value)]);
        const specs={entity:{label:'主体 / 负责人'},key:{label:'资料或任务名称'},value:{label:'当前值 / 进展',multiline:true},status:{label:'状态',options:statusOptions},condition:{label:'完成条件',multiline:true},actors:{label:'关联人物（逗号分隔）'},acquisition:{label:'奖励领取',options:[['obtained','已获得 / 不适用'],['pending','尚未领取']]}};
        const keys=field?[field]:table.key==='tasks'?['entity','key','value','status','condition','actors','acquisition']:['entity','key','value','status','actors'];
        const result=await this.showPluginDialog({title:record.id?'编辑表格记录':'添加'+table.label,fields:keys.map(key=>({key,...specs[key],value:key==='actors'?(record.actors??[]).join('，'):record[key]??(key==='status'?'active':key==='acquisition'?'obtained':'')})),confirmLabel:'保存'});
        if(!result)return;
        try {
            if(this.store.current().chatId!==chatId||memoryContentDigest(this.store.current())!==digest)throw new Error('编辑期间记忆已变化，请重新打开；原记录保留');
            const updates={...record,...result,kind,category:record.category||({characters:'identity',relationships:'relationship',knowledge:'knowledge',tasks:'task'})[table.key],
                sourceFloor:this.characterEvidenceFloor(),status:result.status||record.status||'active',lifetime:record.lifetime||'permanent',acquisition:result.acquisition||record.acquisition||'obtained',
                displayOnly:record.displayOnly||['world-info','character-card'].includes(record.evidenceOrigin),evidenceOrigin:'manual',referenceLabel:'用户手动确认'};
            if(result.actors!==undefined)updates.actors=result.actors.split(/[,，]/u).map(value=>value.trim()).filter(Boolean);
            this.store.editTrackedState(updates,this.getChat());this.renderManager();await this.confirmMemoryEdit(chatId);
        }catch(error){this.setStatus('error',error.message);}
    }

    renderRecordSheet(sheet, rows, { editTable = sheet, historical = false } = {}) {
        const root = this.element('section', 'cache-memory-worksheet');
        root.dataset.recordTable = sheet.key;
        const { start, end, toolbar } = this.worksheetPage(sheet.key, rows.length);
        if (!historical) {
            const add = this.element('button', 'menu_button cache-memory-workbook-add', '添加记录');
            add.type = 'button';
            add.addEventListener('click', () => void this.editTableRecord(editTable), { signal: this.controller.signal });
            toolbar.append(add);
        }
        root.append(toolbar);

        const table = this.element('table', 'cache-memory-sheet-table cache-memory-record-table');
        table.setAttribute('aria-label', sheet.label);
        const head = this.element('thead'), titles = this.element('tr'), body = this.element('tbody');
        for (const label of ['主体', '资料 / 事项', historical ? '旧值' : '当前值 / 进展', historical ? '楼层' : '来源 / 状态']) {
            const heading = this.element('th', '', label);
            heading.setAttribute('scope', 'col');
            titles.append(heading);
        }
        head.append(titles);
        for (const item of rows.slice(start, end)) {
            const row = this.element('tr');
            const cell = (text, field) => {
                const td = this.element('td');
                const content = this.element(historical ? 'span' : 'button', 'cache-memory-sheet-cell', text || '—');
                if (!historical) {
                    content.type = 'button';
                    content.dataset.recordCell = `${editTable.key}:${item.id}:${field ?? 'all'}`;
                    content.addEventListener('click', () => void this.editTableRecord(editTable, item, field), { signal: this.controller.signal });
                }
                td.append(content);
                return td;
            };
            const value = cell(item.value, 'value');
            const extra = [item.condition && `条件：${item.condition}`,
                item.kind === 'thread' && item.acquisition === 'pending' && '奖励未领取',
                item.actors?.some(actor => actor !== item.entity) && `关联：${item.actors.join('、')}`].filter(Boolean);
            if (extra.length) value.append(this.element('small', 'cache-memory-record-detail', extra.join(' · ')));
            const floor = item.sourceFloor == null ? '—' : `第 ${this.shownFloor(item.sourceFloor)} 层`;
            const origin = item.displayOnly || ['world-info', 'character-card'].includes(item.evidenceOrigin)
                ? (item.referenceLabel || '设定资料') : floor;
            const status = item.previousEra ? (item.kind === 'thread' ? '旧阶段 · 结算待核对' : '旧阶段资料')
                : item.kind === 'thread' && item.status === 'active' ? '进行中' : trackedStatusLabel(item.status);
            const source = this.element('td');
            source.append(this.element('small', '', historical ? floor : `${origin} · ${status}`));
            source.title = item.evidence || '';
            row.append(cell(item.entity, 'entity'), cell(`${item.needsReview ? '待核对 · ' : ''}${item.key || '—'}`), value, source);
            body.append(row);
        }
        table.append(head, body);
        root.append(table);
        if (!rows.length) root.append(this.element('p', 'cache-memory-workbook-empty', historical ? '暂无旧值历史' : '暂无记录'));
        return root;
    }

    renderTrackedPage(kind, tableSection = null, tableRows = null) {
        const root = this.element('div', tableSection ? 'cache-memory-table-records' : 'cache-memory-manager-page');
        if (!tableSection) root.append(this.element('p', '', '来源变更的记录标为待核对，不参与当前状态整理。结束事项保留历史；长时间未提及不会自动结束。手动操作不调用模型，原冻结快照在下个既有边界更新。'));
        const rows = tableRows ?? projectActiveState(this.store.effectiveStore(this.getChat()))
            .filter(item => (kind === 'all' || item.kind === kind) && (!tableSection || tableForRecord(item) === tableSection));
        if (tableSection && !rows.length) root.append(this.element('p', 'cache-memory-empty', '这张表暂无已存资料。可以手动添加；启用后从新剧情记录，不会自动重做历史。'));
        const active = rows.filter(item => !item.needsReview && isTrackedActive(item));
        const isExperience = item => tableSection && item.category === 'milestone';
        const experiences = active.filter(isExperience);
        const archived = rows.filter(item => !item.needsReview && !isTrackedActive(item));
        const review = rows.filter(item => item.needsReview);
        const formFor = (item = {}) => {
            const recordKind = item.kind || (tableSection === 'tasks' || kind === 'thread' ? 'thread' : 'state');
            const form = this.element('form', 'cache-memory-tracked-form cache-memory-editor-layout');
            const originalValues = [];
            const core = this.element('div', 'cache-memory-editor-grid');
            const extra = this.element('details', 'cache-memory-editor-extra');
            const extraGrid = this.element('div', 'cache-memory-editor-grid');
            extra.append(this.element('summary', '', '补充信息 · 条件、关联人物与持续类型'), extraGrid);
            const fields = [
                ['entity', '人物完整身份', item.entity ?? ''], ['key', recordKind === 'thread' ? '事项名称' : tableSection ? '资料名称' : '技能/属性/道具名称', item.key ?? ''],
                ['value', recordKind === 'thread' ? '当前进度 / 结算结果' : '最新确认值', item.value ?? ''],
                ['condition', '完成 / 结束条件', item.condition ?? ''], ['actors', '关联人物（逗号分隔）', (item.actors ?? []).join(', ')],
                ['sourceFloor', '来源楼层（必须已有有效摘要）', item.sourceFloor ?? getAssistantMessages(this.getChat()).at(-1)?.floor ?? 1],
            ];
            for (const [name, title, value] of fields) {
                const input = this.element(name === 'value' || name === 'condition' ? 'textarea' : 'input');
                input.name = name; input.value = String(name === 'sourceFloor' ? this.shownFloor(value) : value); if (name === 'sourceFloor') { input.type = 'number'; input.min = '1'; }
                originalValues.push([input, input.value]);
                const field = this.editorField(input, title, { wide: name === 'value' || name === 'condition' });
                (['condition', 'actors'].includes(name) ? extraGrid : core).append(field);
            }
            for (const [name, title, options] of [['status', '状态', recordKind === 'thread' ? [['published', '已发布'], ['active', '进行中'], ['ready', '条件满足待结算'], ['unclaimed', '结算后待领取奖励'], ['completed', '已完成'], ['failed', '失败'], ['cancelled', '已取消']] : [['active', '有效'], ['expired', '已失效']]], ['lifetime', '持续类型', [['permanent', '长期'], ['temporary', '临时']]], ['acquisition', '奖励领取', [['obtained', '已获得 / 不适用'], ['pending', '尚未领取']]]]) {
                const select = this.element('select'); select.name = name;
                for (const [value, text] of options) { const option = this.element('option', '', text); option.value = value; select.append(option); }
                select.value = item[name] ?? (name === 'status' ? 'active' : name === 'acquisition' ? 'obtained' : recordKind === 'thread' ? 'temporary' : 'permanent');
                originalValues.push([select, select.value]);
                (name === 'status' ? core : extraGrid).append(this.editorField(select, title));
            }
            const actions = this.element('div', 'cache-memory-actions cache-memory-inline-actions');
            const button = this.element('button', 'menu_button cache-memory-primary', item.id ? '保存修改' : '添加记录'); button.type = 'submit';
            const cancel = this.element('button', 'menu_button', '取消'); cancel.type = 'button';
            actions.append(button, cancel); form.append(core, extra, actions);
            cancel.addEventListener('click', () => {
                for (const [input, value] of originalValues) input.value = value;
                const card = form.closest('details'); if (card) card.open = false;
            }, { signal: this.controller.signal });
            form.addEventListener('submit', event => {
                event.preventDefault();
                const updates = Object.fromEntries([...form.querySelectorAll('[name]')].map(input => [input.name, input.value]));
                try {
                    this.store.editTrackedState({ ...updates, id: item.id, kind: recordKind,
                        category: item.category || ({ characters: 'identity', relationships: 'relationship', knowledge: 'knowledge', tasks: 'task' }[tableSection]),
                        actors: updates.actors.split(/[,，]/).map(text => text.trim()).filter(Boolean), sourceFloor: this.originalFloor(updates.sourceFloor) }, this.getChat());
                    this.renderManager();
                    void this.confirmMemoryEdit(this.store.current().chatId);
                }
                catch (error) { notify('error', error.message); }
            }, { signal: this.controller.signal });
            return form;
        };
        const add = this.element('details', 'cache-memory-card'); add.append(this.element('summary', '', tableSection ? '手动添加记录' : '手动添加 / 从旧 Open 字段登记'), formFor()); root.append(add);
        const advanced = Boolean(tableSection) || kind === 'state' && this.store.current().summaryMode === 'advanced';
        const people = new Map();
        const personBody = (name, section = '当前记录') => {
            const groupKey = `${section}:${name}`;
            if (!people.has(groupKey)) {
                const group = this.element('details', 'cache-memory-card cache-memory-person');
                group.open = Boolean(tableSection) && section === '当前记录' && rows.every(item => item.entity === name);
                group.append(this.element('summary', '', `${name} · ${section}`));
                const table = this.element('table', 'cache-memory-person-table');
                const head = this.element('thead'); head.innerHTML = '<tr><th>资料</th><th>当前值 / 历史结果</th><th>来源</th></tr>';
                const body = this.element('tbody'); table.append(head, body); group.append(table); root.append(group);
                people.set(groupKey, body);
            }
            return people.get(groupKey);
        };
        for (const [sectionTitle, items] of [['当前记录', active.filter(item => !isExperience(item))], ['已确认经历', experiences], ['已结束 / 历史结果', archived], ['待核对', review]]) {
            if (!advanced && sectionTitle !== '已确认经历') root.append(this.element('h4', '', `${sectionTitle} · ${items.length}`));
            for (const item of items) {
                const sourceLabel = item.evidenceStartFloor < item.sourceFloor
                    ? `第 ${this.shownFloor(item.evidenceStartFloor)} 至 ${this.shownFloor(item.sourceFloor)} 层` : `第 ${this.shownFloor(item.sourceFloor)} 层`;
                const card = this.element('details', 'cache-memory-card');
                card.append(this.element('summary', '', `${item.needsReview ? '⚠ 待核对 · ' : ''}${item.entity} · ${item.key} · ${item.value}`));
                card.append(this.element('p', 'cache-memory-record-meta', `${sourceLabel} · ${trackedStatusLabel(item.status)} · ${item.lifetime === 'temporary' ? '临时' : '长期'}`));
                const history = this.element('details', 'cache-memory-record-history');
                history.append(this.element('summary', '', '查看来源与历史'), this.element('p', '', `${item.id} · 证据：${item.evidence || '用户确认'}；条件：${item.condition || '未提供'}`));
                for (const prior of item.history) history.append(this.element('small', 'cache-memory-state-history', `第 ${this.shownFloor(prior.sourceFloor)} 层：${prior.value} (${prior.status})`));
                for (const conflict of item.reviewConflicts ?? []) history.append(this.element('small', 'cache-memory-state-history',
                    `待核对 · ${conflict.sourceId}（截至第 ${this.shownFloor(conflict.sourceFloor)} 层）：${conflict.value}。证据：${conflict.evidence}`));
                card.append(history, formFor(item));
                if (advanced) {
                    const row = this.element('tr');
                    const detail = this.element('td');
                    const title = `${item.needsReview || item.reviewConflicts?.length ? '⚠ 待核对 · ' : ''}${item.key}`;
                    card.querySelector('summary').textContent = title;
                    const button = this.element('button', 'cache-memory-person-field', title);
                    button.type = 'button'; button.dataset.personField = item.id; button.setAttribute('aria-expanded', 'false');
                    detail.append(button);
                    const statusLabel = sectionTitle === '已确认经历' ? '历史事实' : trackedStatusLabel(item.status);
                    row.append(detail, this.element('td', '', item.value), this.element('td', '', `${sourceLabel} · ${statusLabel}`));
                    const editorRow = this.element('tr'); editorRow.hidden = true;
                    const editorCell = this.element('td'); editorCell.colSpan = 3; editorCell.append(card); editorRow.append(editorCell);
                    button.addEventListener('click', () => { editorRow.hidden = false; card.open = !card.open; this.resizeTextareas(card); }, { signal: this.controller.signal });
                    card.addEventListener('toggle', () => { editorRow.hidden = !card.open; button.setAttribute('aria-expanded', String(card.open)); }, { signal: this.controller.signal });
                    personBody(item.entity, sectionTitle).append(row, editorRow);
                } else root.append(card);
            }
        }
        if (advanced && !tableSection) {
            for (const fact of projectLongFacts(this.store.current()).facts.filter(item => item.status === 'active')) {
                if (rows.some(item => fact.stateId === item.id)) continue;
                const tracked = fact.text.match(/^(.+?)\s·\s([^：:]+)[：:]\s*(.*)$/s);
                const parts = tracked ? { subject: tracked[1], category: tracked[2], detail: tracked[3] } : this.factParts(fact.text);
                const row = this.element('tr');
                row.append(this.element('td', '', parts.category || '长期事实'), this.element('td', '', parts.detail), this.element('td', '', 'Long Facts'));
                personBody(parts.subject || '长期事实（未标人物）').append(row);
            }
        }
        return root;
    }

    backfillPanel() {
        const section = this.element('section', 'cache-memory-backfill');
        section.innerHTML = `<div class="cache-memory-batch-heading"><h4>批量处理楼层摘要</h4><p data-backfill-range></p></div>
            <div class="cache-memory-batch-fields">
                <label>处理模式<select data-backfill-mode><option value="missing-failed">补齐缺失与失败</option><option value="missing">仅补齐缺失</option><option value="failed">仅重试失败</option><option value="selected">重新生成所选楼层</option><option value="selected-list">重新生成不连续楼层</option><option value="all">重生成并补齐分层</option></select></label>
                <div class="cache-memory-batch-range" data-backfill-range-fields><label>开始楼层<input type="number" min="1" step="1" data-backfill-start></label><label>结束楼层<input type="number" min="1" step="1" data-backfill-end></label></div>
                <label data-backfill-selection-field hidden>指定楼层<input type="text" data-backfill-selection placeholder="例如 61–64、66" aria-describedby="cache-memory-selection-hint"><small id="cache-memory-selection-hint">支持单层、范围和组合。仅替换选中的楼层摘要。</small></label>
            </div>
            <div class="cache-memory-actions"><button type="button" class="menu_button cache-memory-primary" data-backfill-action="start">开始补齐</button><button type="button" class="menu_button" data-backfill-action="pause" hidden>暂停</button><button type="button" class="menu_button" data-backfill-action="resume" hidden>继续</button><button type="button" class="menu_button" data-backfill-action="cancel" hidden>停止</button><button type="button" class="menu_button" data-backfill-action="latest">总结最新层</button></div>
            <progress data-backfill-progress max="1" value="0" aria-label="批量处理进度" hidden></progress><p data-backfill-status role="status" aria-live="polite" hidden></p>`;
        return section;
    }

    aggregationPanel() {
        const section = this.element('section', 'cache-memory-maintenance cache-memory-aggregation');
        const latest = getAssistantMessages(this.getChat()).at(-1)?.floor ?? 0;
        const range = this.summarizer.getNextCheckpointRange();
        const failed = this.store.current().checkpoints.find(item => item.status === 'failed' && item.startFloor === range.startFloor && item.endFloor === range.endFloor);
        section.append(this.element('h4', '', '阶段总结'));
        const coverage = range.startFloor > 1 ? `已汇总至第 ${range.startFloor - 1} 层` : '尚无连续阶段总结';
        section.append(this.element('p', 'cache-memory-maintenance-status', range.endFloor <= latest
            ? `${coverage} · 下一段第 ${this.shownFloor(range.startFloor)}–${this.shownFloor(range.endFloor)} 层${failed ? '（上次失败）' : ''}`
            : `${coverage} · 下一个生成点为第 ${this.shownFloor(range.endFloor)} 层`));
        const plan = this.summarizer.getMissingCheckpointPlan();
        const filling = this.isMissingCheckpointBackfillActive();
        const actions = this.element('div', 'cache-memory-actions cache-memory-aggregate-controls');
        actions.innerHTML = `<label>起始楼层<input type="number" min="1" max="${Math.max(1, latest)}" value="${range.startFloor}" data-aggregate-start></label><button type="button" class="menu_button" data-aggregate-continue ${range.endFloor > latest || filling || this.backfill?.active ? 'disabled' : ''}>继续生成</button><button type="button" class="menu_button" data-fill-missing-checkpoints title="扫描并补齐当前聊天中缺失的阶段总结。" ${!plan.candidates.length || filling || this.backfill?.active ? 'disabled' : ''}>补齐缺失阶段总结</button><button type="button" class="menu_button" data-cancel-missing-checkpoints ${filling ? '' : 'hidden'}>安全停止</button>`;
        const blocked = plan.blocked.map(item => `第 ${this.shownFloor(item.startFloor)}–${this.shownFloor(item.endFloor)} 层缺少第 ${item.missingFloors.join('、')} 层摘要`).join('\n');
        const state = this.missingCheckpointState;
        const status = this.element('p', 'cache-memory-checkpoint-backfill-status');
        if (filling || ['completed', 'cancelled', 'failed'].includes(state.status)) {
            const labels = { running: '正在补齐', cancelling: '正在取消', completed: state.created ? '生成成功' : '扫描完成，无需生成', cancelled: '已取消', failed: '补齐失败' };
            const current = state.currentRange ? ` · 当前：第 ${state.currentRange.startFloor}–${state.currentRange.endFloor} 层` : '';
            status.textContent = `${labels[state.status] ?? state.status} · ${state.processed} / ${state.total}${current}\n新增：${state.created} · 跳过：${state.skipped} · 失败：${state.failed}${state.errors?.length ? `\n${state.errors.join('\n')}` : ''}`;
        } else if (plan.candidates.length) {
            status.textContent = `可补齐 ${plan.candidates.length} 段。`;
        }
        if (blocked) status.textContent = [status.textContent, blocked].filter(Boolean).join('\n');
        section.append(actions);
        if (status.textContent) section.append(status);
        return section;
    }

    isMissingCheckpointBackfillActive() {
        return Boolean(this.missingCheckpointController) || ['running', 'cancelling'].includes(this.missingCheckpointState.status);
    }

    cancelMissingCheckpointBackfill({ discard = false } = {}) {
        if (!this.isMissingCheckpointBackfillActive()) return;
        const controller = this.missingCheckpointController;
        if (discard) {
            this.missingCheckpointRunId++;
            this.missingCheckpointController = null;
            this.missingCheckpointState = { status: 'idle', total: 0, processed: 0, created: 0, skipped: 0, failed: 0, currentRange: null, blocked: [], errors: [] };
        } else {
            if (this.missingCheckpointState.kind === 'all') this.summarizer?.pauseAutomaticBackfill?.();
            this.missingCheckpointState.status = 'cancelling';
        }
        controller?.abort();
        if (discard) this.setStatus('idle', '');
        else { this.showTaskProgress(this.missingCheckpointState); this.renderManager(); }
    }

    async startCheckpointUpdate(ids = null) {
        if (this.isMissingCheckpointBackfillActive() || this.backfill?.active) return;
        if (this.persistence?.getState().state === 'conflict') throw new Error('请先处理跨设备冲突');
        this.store.revalidate(this.getChat());
        const plan = this.summarizer.getCheckpointUpdatePlan(ids);
        if (!plan.length) { this.renderManager(); notify('success', '没有需要处理的阶段记忆；可自行选择记录重新生成'); return; }
        const chatId = this.store.current().chatId, epoch = this.persistence?.epoch;
        const digest = memoryContentDigest(this.store.current());
        if (!await this.showPluginDialog({ title: '更新阶段记忆',
            message: `将更新 ${plan.length} 条阶段记忆（第 ${plan[0].startFloor}–${plan.at(-1).endFloor} 层）。按你的选择替换，失败时停止。`, confirmLabel: '确认更新' })) return;
        if (this.store.current().chatId !== chatId || this.persistence?.epoch !== epoch || memoryContentDigest(this.store.current()) !== digest) throw new Error('确认期间记忆已变化，请重新校验');
        const controller = new AbortController(), runId = ++this.missingCheckpointRunId;
        this.missingCheckpointController = controller;
        this.missingCheckpointState = { status: 'running', total: plan.length, processed: 0, created: 0, skipped: 0, failed: 0, errors: [] };
        this.showTaskProgress(this.missingCheckpointState);
        this.renderManager();
        try {
            const result = await this.summarizer.enqueueForCurrentChat(() => this.summarizer.updateCheckpoints({ ids: plan.map(row => row.id), signal: controller.signal,
                onProgress: progress => { if (runId !== this.missingCheckpointRunId) return; this.missingCheckpointState = { ...progress, status: controller.signal.aborted ? 'cancelling' : 'running' }; this.showTaskProgress(this.missingCheckpointState); this.renderManager(); } }));
            if (runId === this.missingCheckpointRunId) this.missingCheckpointState = { ...result, status: result.failed ? 'failed' : 'completed' };
        } catch (error) {
            if (runId === this.missingCheckpointRunId) this.missingCheckpointState = { ...this.missingCheckpointState, status: ['REQUEST_ABORTED', 'CHAT_CHANGED'].includes(error.code) ? 'cancelled' : 'failed', errors: [...this.missingCheckpointState.errors, error.message] };
        } finally {
            if (runId === this.missingCheckpointRunId) { this.missingCheckpointController = null; this.showTaskProgress(this.missingCheckpointState); this.renderManager(); }
        }
    }

    async startMissingMemoryBackfill({ onlyLong = false } = {}) {
        if (this.isMissingCheckpointBackfillActive() || this.backfill?.active || this.importingMemory || this.restoringServerMemory) return;
        if (this.summarizer.automaticBackfill || this.summarizer.inFlight?.size || this.summarizer.pendingSummaries?.size) {
            this.setStatus('busy', '记忆正在生成，请稍候，无需重复点击。');
            return;
        }
        if (!onlyLong) this.summarizer.resetRecovery?.();
        const controller = new AbortController(), runId = ++this.missingCheckpointRunId;
        const chatId = this.store.current().chatId, epoch = this.persistence?.epoch;
        this.missingCheckpointController = controller;
        this.missingCheckpointState = { kind: 'all', status: 'running', total: 0, processed: 0, created: 0, failed: 0, skipped: 0, phase: 'Summary', errors: [] };
        this.renderManager();
        try {
            if (runId !== this.missingCheckpointRunId || chatId !== this.store.current().chatId || epoch !== this.persistence?.epoch || controller.signal.aborted) return;
            const result = await this.summarizer.fillMissingMemories({ signal: controller.signal, onlyLong,
                onProgress: progress => {
                    if (runId !== this.missingCheckpointRunId) return;
                    this.missingCheckpointState = { ...progress, kind: 'all', status: controller.signal.aborted ? 'cancelling' : 'running' };
                    this.showTaskProgress(this.missingCheckpointState); this.renderManager();
                } });
            if (runId === this.missingCheckpointRunId) {
                this.missingCheckpointState = { ...result, kind: 'all', status: result.failed ? 'failed' : 'completed' };
                const remaining = this.summarizer.getMissingMemoryPlan({ onlyLong });
                const incomplete = remaining.summaries.length + remaining.checkpoints.length + remaining.longMemories.length;
                const blocked = remaining.blockedLongMemories?.length ?? 0;
                if (!onlyLong && (result.failed || incomplete) && this.getSettings().enabled
                    && this.getSettings().autoSummarize && this.getSettings().independentApi && this.summarizer.noteRecovery) {
                    this.summarizer.noteRecovery(result.issue, incomplete);
                    this.missingCheckpointState.status = 'waiting';
                    return;
                }
                if (!result.failed && incomplete) {
                    this.missingCheckpointState.status = 'failed';
                    this.missingCheckpointState.errors = [`仍有 ${incomplete} 条记忆未补齐，请查看对应分类`];
                }
                notify(result.failed || incomplete ? 'error' : blocked ? 'warning' : 'success', result.failed ? result.errors.at(-1) : incomplete ? this.missingCheckpointState.errors[0]
                    : `${onlyLong ? '大总结合成' : '补全'}完成：新增 ${result.created} 条记忆，并已从服务器读回确认${blocked ? `；另有 ${blocked} 段缺少来源小总结，未请求模型` : ''}`);
            }
        } catch (error) {
            if (runId === this.missingCheckpointRunId) this.missingCheckpointState = { ...this.missingCheckpointState,
                status: ['REQUEST_ABORTED', 'CHAT_CHANGED'].includes(error.code) ? 'cancelled' : 'failed', errors: [error.message] };
        } finally {
            if (runId === this.missingCheckpointRunId) {
                if (controller.signal.aborted) this.missingCheckpointState.status = 'cancelled';
                this.missingCheckpointController = null;
                this.showTaskProgress(this.missingCheckpointState); this.renderManager(); this.renderMessageMemories();
            }
        }
    }

    async startMissingCheckpointBackfill() {
        if (this.isMissingCheckpointBackfillActive() || this.backfill?.active) return;
        const plan = this.summarizer.getMissingCheckpointPlan();
        if (!plan.candidates.length) return;
        const controller = new AbortController();
        const runId = ++this.missingCheckpointRunId;
        this.missingCheckpointController = controller;
        this.missingCheckpointState = { status: 'running', total: plan.candidates.length, processed: 0, created: 0, skipped: 0, failed: 0, currentRange: null, blocked: plan.blocked, errors: [] };
        this.showTaskProgress(this.missingCheckpointState);
        this.renderManager();
        try {
            const result = await this.summarizer.enqueueForCurrentChat(() => this.summarizer.fillMissingCheckpoints({
                signal: controller.signal,
                onProgress: progress => {
                    if (runId !== this.missingCheckpointRunId) return;
                    if (this.missingCheckpointState.status !== 'cancelling') this.missingCheckpointState = { ...progress, status: 'running' };
                    this.showTaskProgress(this.missingCheckpointState); this.renderManager();
                },
            }));
            if (runId !== this.missingCheckpointRunId) return;
            this.missingCheckpointState = { ...result, status: result.failed ? 'failed' : 'completed' };
            notify(result.failed ? 'error' : 'success', `阶段记忆${result.failed ? '部分生成失败' : result.created ? '生成成功' : '扫描完成，无需生成'}：新增 ${result.created} 条，跳过 ${result.skipped} 条，失败 ${result.failed} 条。`);
        } catch (error) {
            if (runId !== this.missingCheckpointRunId) return;
            if (['REQUEST_ABORTED', 'CHAT_CHANGED'].includes(error.code)) this.missingCheckpointState.status = 'cancelled';
            else {
                this.missingCheckpointState.status = 'failed';
                this.missingCheckpointState.errors = [...(this.missingCheckpointState.errors ?? []), error.message];
                notify('error', `阶段记忆补齐失败：${error.message}`);
            }
        } finally {
            if (runId === this.missingCheckpointRunId) {
                if (this.missingCheckpointController === controller) this.missingCheckpointController = null;
                this.showTaskProgress(this.missingCheckpointState); this.renderManager();
            }
        }
    }

    renderSummaryPage() {
        const root = this.element('div', 'cache-memory-manager-page');
        const controls = this.element('div', 'cache-memory-list-controls');
        controls.innerHTML = '<select data-summary-status aria-label="摘要状态"><option value="all">全部</option><option value="success">成功</option><option value="failed">失败</option><option value="missing">缺失</option></select><input type="search" data-summary-query placeholder="搜索楼层或标题"><button type="button" class="menu_button" data-fold-page="collapse">全部折叠</button><button type="button" class="menu_button" data-fold-page="expand">全部展开</button>';
        controls.querySelector('[data-summary-status]').value = this.managerState.summaryStatus;
        controls.querySelector('[data-summary-query]').value = this.managerState.summaryQuery;
        root.append(controls);
        const store = this.store.current();
        const chat = this.getChat(), entries = getSummaryEntries(chat);
        const { byFloor, keys } = indexSummaries(store);
        let items = entries.map(entry => {
            const record = summaryForEntry(store, entry, byFloor);
            return { entry, record, summaryId: keys.get(record) ?? entry.messageId };
        });
        if (chatFloorOffset(chat) || chatInheritedThrough(chat)) {
            const loadedFloors = new Set(entries.map(entry => entry.floor));
            for (const record of this.store.currentSummaries(chat)) {
                if (!loadedFloors.has(record.floor)) items.push({ entry: record, record, summaryId: keys.get(record) ?? record.messageId, sourceAvailable: false });
            }
        }
        items.sort((a, b) => a.entry.floor - b.entry.floor);
        items = items.filter(({ record }) => this.managerState.summaryStatus === 'all'
            || (this.managerState.summaryStatus === 'missing' && !record)
            || (this.managerState.summaryStatus === 'failed' && ['failed', 'invalid-response'].includes(memoryHealth(record).code))
            || (this.managerState.summaryStatus === 'success' && isUsableMemory(record)));
        const query = this.managerState.summaryQuery.trim().toLowerCase();
        if (query) items = items.filter(({ entry, record }) => `${this.shownFloor(entry.floor)} ${record?.title ?? ''} ${record?.storyTime ?? ''} ${record?.location ?? ''} ${this.statusLabel(record)}`.toLowerCase().includes(query));
        const page = this.paginate(items, this.managerState.summaryPage, 20);
        this.managerState.summaryPage = page.page;
        const list = this.element('div', 'cache-memory-card-list');
        const limit = memoryGenerationSettings(this.getSettings(), store.summaryMode).summaryMaxLength;
        for (const item of page.items) list.append(this.summaryCard(item, limit));
        if (!page.items.length) list.append(this.element('p', 'cache-memory-empty', '暂无记忆'));
        root.append(list, this.pagination('summaryPage', page));
        return root;
    }

    renderCheckpointPage() {
        const root = this.element('div', 'cache-memory-manager-page');
        const controls = this.element('div', 'cache-memory-list-controls');
        controls.innerHTML = '<button type="button" class="menu_button" data-fold-page="collapse">全部折叠</button><button type="button" class="menu_button" data-fold-page="expand">全部展开</button>';
        root.append(controls);
        const items = [...this.store.current().checkpoints].sort((a, b) => b.startFloor - a.startFloor);
        const page = this.paginate(items, this.managerState.checkpointPage, 15);
        this.managerState.checkpointPage = page.page;
        const list = this.element('div', 'cache-memory-card-list');
        for (const item of page.items) list.append(this.checkpointCard(item));
        if (!page.items.length) list.append(this.element('p', 'cache-memory-empty', '暂无记忆'));
        root.append(list, this.pagination('checkpointPage', page));
        return root;
    }

    renderFactPage() {
        const root = this.element('div', 'cache-memory-manager-page');
        root.append(this.subtabs('factStatus', [['active', '有效事实'], ['retired', '已退休事实']], this.managerState.factStatus));
        const controls = this.element('div', 'cache-memory-list-controls');
        controls.innerHTML = '<button type="button" class="menu_button" data-fold-page="collapse">全部折叠</button><button type="button" class="menu_button" data-fold-page="expand">全部展开</button>';
        root.append(controls);
        const projection = projectLongFacts(this.store.current(), Infinity, { includeTracked: this.getSettings().activeStateEnabled });
        let items = [...projection.facts, ...projection.legacy.map(item => ({ id: item.id, text: item.content, status: 'active',
            floor: item.endFloor, sourceId: item.id, startFloor: item.startFloor, endFloor: item.endFloor,
            storyStartTime: item.storyStartTime ?? '', storyEndTime: item.storyEndTime ?? '', legacy: true }))];
        items = items.filter(item => this.managerState.factStatus === 'active' ? isTrackedActive(item) : !isTrackedActive(item));
        const page = this.paginate(items.sort((a, b) => (b.floor ?? 0) - (a.floor ?? 0)), this.managerState.factPage, 15);
        this.managerState.factPage = page.page;
        const list = this.element('div', 'cache-memory-card-list');
        for (const item of page.items) list.append(this.factCard(item));
        if (!page.items.length) list.append(this.element('p', 'cache-memory-empty', '暂无记忆'));
        root.append(list, this.pagination('factPage', page));
        return root;
    }

    renderLongMemoryPage() {
        const root = this.element('div', 'cache-memory-manager-page');
        root.append(this.longMemoryControls());
        if (!this.store.current().longMemories.length) root.append(this.element('p', 'cache-memory-empty', '暂无已存大总结。'));
        for (const memory of [...this.store.current().longMemories].sort((a, b) => b.startFloor - a.startFloor)) {
            const sections = aggregateReadingSections(memory.content, { long: true });
            const baseStatus = `${memoryHealth(memory).label}${hasLongStory(memory.content) ? ' · 剧情大总结' : isLegacyLong(memory) ? ' · 旧格式记录' : ''}`;
            root.append(this.foldCard({ key: `long:${memory.id}`, group: 'facts', type: 'long', id: memory.id,
                title: `${memory.id}｜${this.shownFloor(stageStartLabel(memory))}–${this.shownFloor(memory.endFloor)}层`, status: aggregateLengthStatus(baseStatus, memory, sections),
                renderBody: body => {
                    body.append(this.line('剧情时间', memory.storyStartTime && memory.storyEndTime ? `${memory.storyStartTime} → ${memory.storyEndTime}` : memory.storyStartTime || memory.storyEndTime));
                    if (isLegacyLong(memory)) body.append(this.element('p', 'cache-memory-help', '这是已保存的旧格式记录，没有独立的新版剧情段。下方“重新生成本段”按本区间的小总结和当前大总结提示词调用模型整理；“生成缺失”会跳过已有记录。'));
                    if (this.isEditing('long', memory.id)) {
                        const fields = parseLongMemorySections(memory.content);
                        this.inlineEditor(body, fields ? longMemoryFields(fields).map(([key, , label]) => ({
                            key, label, value: fields[key], multiline: true, rows: 5,
                        })) : [{ key: 'rawContent', label: '原始 Long Memory（自定义或旧格式）', value: memory.content, multiline: true, rows: 14 }]);
                        return;
                    }
                    if (memory.status === 'failed') body.append(this.element('pre', '', memory.error || memory.content));
                    else appendAggregateReading(this, body, sections);
                    const actions = this.element('div', 'cache-memory-actions');
                    actions.innerHTML = '<button type="button" class="menu_button" data-manager-action="edit">编辑</button>';
                    const regenerate = this.element('button', 'menu_button', this.regeneratingLongId === memory.id ? '正在重新生成…' : '重新生成本段');
                    regenerate.type = 'button'; regenerate.dataset.managerAction = 'regenerate';
                    regenerate.disabled = Boolean(this.regeneratingLongId) || this.isMissingCheckpointBackfillActive() || this.backfill?.active || this.importingMemory || this.restoringServerMemory;
                    regenerate.title = `调用摘要模型，仅重新生成第${this.shownFloor(memory.startFloor)}–${this.shownFloor(memory.endFloor)}层大总结`;
                    actions.append(regenerate);
                    if (memory.checkpointIds?.length) {
                        const button = this.element('button', 'menu_button', '查看来源阶段记忆');
                        button.dataset.locateType = 'Checkpoint'; button.dataset.locateId = memory.checkpointIds[0]; actions.append(button);
                    }
                    body.append(actions);
                } }));
        }
        return root;
    }

    renderKeepPage() {
        const root = this.element('div', 'cache-memory-manager-page');
        root.append(this.subtabs('keepStatus', [['active', '有效'], ['resolved', '已解决'], ['superseded', '已替代'], ['invalid', '无效']], this.managerState.keepStatus));
        const controls = this.element('div', 'cache-memory-list-controls');
        controls.innerHTML = `<input type="search" data-keep-query placeholder="搜索 KEEP ID、内容或来源"><button type="button" class="menu_button${this.keepBatchMode ? ' cache-memory-primary' : ''}" data-keep-batch-mode>${this.keepBatchMode ? '退出批量编辑' : '批量编辑'}</button>${this.keepBatchMode ? '<button type="button" class="menu_button" data-keep-select-page>全选当前页</button><button type="button" class="menu_button" data-keep-clear-selection>清空选择</button>' : ''}<button type="button" class="menu_button" data-fold-page="collapse">全部折叠</button><button type="button" class="menu_button" data-fold-page="expand">全部展开</button><button type="button" class="menu_button" data-keep-organize>整理 KEEP</button>`;
        controls.querySelector('[data-keep-query]').value = this.managerState.keepQuery;
        root.append(controls);
        let items = collectKeepItems(this.store.current()).filter(item => item.status === this.managerState.keepStatus);
        const query = this.managerState.keepQuery.trim().toLowerCase();
        if (query) items = items.filter(item => `${item.id} ${item.text} ${item.sourceId} ${item.sourceFloor}`.toLowerCase().includes(query));
        items.sort((a, b) => (b.sourceFloor ?? 0) - (a.sourceFloor ?? 0));
        const page = this.paginate(items, this.managerState.keepPage, 15);
        this.managerState.keepPage = page.page;
        const selectPage = controls.querySelector('[data-keep-select-page]');
        if (selectPage) selectPage.dataset.keepIds = page.items.map(item => item.id).join(',');
        if (this.keepBatchMode) {
            const batch = this.element('div', 'cache-memory-actions cache-memory-keep-batch');
            batch.innerHTML = '<span data-keep-selection-count></span><button type="button" class="menu_button" data-keep-batch="resolved">标记已解决</button><button type="button" class="menu_button" data-keep-batch="superseded">标记已替代</button><button type="button" class="menu_button" data-keep-batch="invalid">标记无效</button><button type="button" class="menu_button" data-keep-batch="active">恢复有效</button>';
            batch.querySelector('[data-keep-selection-count]').textContent = `已选择 ${this.keepSelection.size} 条`;
            root.append(batch);
        }
        const list = this.element('div', 'cache-memory-card-list');
        for (const item of page.items) list.append(this.keepCard(item));
        if (!page.items.length) list.append(this.element('p', 'cache-memory-empty', '暂无记忆'));
        root.append(list, this.pagination('keepPage', page));
        return root;
    }

    subtabs(key, options, selected) {
        const tabs = this.element('div', 'cache-memory-subtabs');
        for (const [value, label] of options) {
            const button = this.element('button', value === selected ? 'is-active' : '', label);
            button.type = 'button';
            button.dataset.managerFilter = key;
            button.dataset.value = value;
            tabs.append(button);
        }
        return tabs;
    }

    paginate(items, requestedPage, pageSize) {
        const pages = Math.max(1, Math.ceil(items.length / pageSize));
        const page = Math.min(pages, Math.max(1, Number(requestedPage) || 1));
        return { items: items.slice((page - 1) * pageSize, page * pageSize), page, pages, total: items.length };
    }

    pagination(key, page) {
        if (!page.total) return this.doc.createDocumentFragment();
        const nav = this.element('div', 'cache-memory-pagination');
        const first = this.element('button', 'menu_button', '首页');
        first.type = 'button'; first.dataset.pageKey = key; first.dataset.pageValue = '1'; first.disabled = page.page <= 1;
        const previous = this.element('button', 'menu_button', '上一页');
        previous.type = 'button'; previous.dataset.pageKey = key; previous.dataset.pageValue = String(page.page - 1); previous.disabled = page.page <= 1;
        const next = this.element('button', 'menu_button', '下一页');
        next.type = 'button'; next.dataset.pageKey = key; next.dataset.pageValue = String(page.page + 1); next.disabled = page.page >= page.pages;
        const last = this.element('button', 'menu_button', '末页');
        last.type = 'button'; last.dataset.pageKey = key; last.dataset.pageValue = String(page.pages); last.disabled = page.page >= page.pages;
        const jump = this.element('label', 'cache-memory-page-jump');
        jump.append(this.doc.createTextNode('跳到 '));
        const input = this.element('input');
        input.type = 'number'; input.min = '1'; input.max = String(page.pages); input.value = String(page.page);
        input.dataset.pageJumpKey = key;
        input.setAttribute('aria-label', `跳到第几页，共 ${page.pages} 页`);
        jump.append(input, this.doc.createTextNode(' 页 '));
        const go = this.element('button', 'menu_button', '跳转');
        go.type = 'button'; go.dataset.pageJump = key;
        jump.append(go);
        nav.append(first, previous, this.element('span', 'cache-memory-page-status', `第 ${page.page} / ${page.pages} 页 · 共 ${page.total} 条`), next, last, jump);
        return nav;
    }

    foldCard({ key, group, title, status, type, id, renderBody }) {
        const card = this.element('details', 'cache-memory-card cache-memory-fold-card');
        card.dataset.cardKey = key; card.dataset.cardGroup = group;
        if (type) card.dataset.memoryType = type;
        if (id) card.dataset.memoryId = id;
        card.open = this.managerExpanded[group].has(key);
        const summary = this.element('summary', 'cache-memory-card-summary');
        summary.append(this.element('span', 'cache-memory-card-arrow', '▶'), this.element('strong', 'cache-memory-card-title', title), this.element('span', 'cache-memory-card-status', status));
        card.append(summary);
        const materialize = () => {
            card.querySelector('.cache-memory-card-body')?.remove();
            if (!card.open) return;
            const body = this.element('div', 'cache-memory-card-body');
            renderBody(body);
            card.append(body);
        };
        card.addEventListener('toggle', () => {
            if (card.open) this.managerExpanded[group].add(key); else this.managerExpanded[group].delete(key);
            materialize();
        }, { signal: this.controller.signal });
        materialize();
        return card;
    }

    isEditing(type, id) {
        return this.managerEditing?.type === type && this.managerEditing?.id === id;
    }

    shownFloor(floor) { return displayFloor(this.getChat?.() ?? [], floor); }

    originalFloor(floor) { return sourceFloor(this.getChat?.() ?? [], floor); }

    editorField(input, title, { wide = false } = {}) {
        const field = this.element('div', `cache-memory-inline-field${wide ? ' is-wide' : ''}`);
        const heading = this.element('div', 'cache-memory-editor-field-heading');
        const label = this.element('label', '', title);
        this.editorFieldSequence = (this.editorFieldSequence ?? 0) + 1;
        input.id = `cache-memory-edit-field-${this.editorFieldSequence}`;
        label.htmlFor = input.id;
        heading.append(label);
        if (input.tagName === 'TEXTAREA') {
            input.dataset.memoryCompact = 'true';
            const expand = this.element('button', 'menu_button cache-memory-expand-editor', '展开编辑');
            expand.type = 'button'; expand.dataset.expandEditor = '';
            expand.setAttribute('aria-label', `展开编辑：${title}`);
            expand.addEventListener('click', event => {
                event.preventDefault(); event.stopPropagation();
                void this.expandEditorField(input, title).catch(error => notify('error', error.message));
            }, { signal: this.controller.signal });
            heading.append(expand);
        }
        field.append(heading, input);
        return field;
    }

    async expandEditorField(input, title) {
        const original = input.value, chatId = this.store?.current().chatId;
        const result = await this.showPluginDialog({ title: `编辑 · ${title}`, expandedEditor: true,
            message: '在这里查看和修改完整内容。应用后返回草稿，最后点击编辑区的“保存”生效。', confirmLabel: '应用到草稿',
            fields: [{ key: 'text', label: title, multiline: true, value: original }] });
        if (!result) return;
        if (input.isConnected === false || input.value !== original || this.destroyed || this.store?.current().chatId !== chatId) {
            this.setStatus('warning', '原编辑区已变化，本次展开内容未覆盖草稿。'); return;
        }
        input.value = String(result.text ?? '');
        input.dispatchEvent(new (this.root.Event ?? Event)('input', { bubbles: true }));
        resizeMemoryTextarea(input);
        input.focus({ preventScroll: true });
    }

    inlineEditor(body, fields, target = 'manager') {
        const form = this.element('div', 'cache-memory-inline-editor');
        const grid = this.element('div', 'cache-memory-editor-grid');
        const summary = fields.some(field => field.key === 'event') && fields.some(field => field.key === 'title');
        const optional = this.element('details', 'cache-memory-editor-extra');
        const extra = this.element('div', 'cache-memory-editor-grid');
        optional.append(this.element('summary', '', '补充字段 · 状态、未解决事项、原话与 KEEP'), extra);
        for (const field of fields) {
            let input;
            if (field.options) {
                input = this.element('select');
                for (const [value, text] of field.options) {
                    const option = this.element('option', '', text);
                    option.value = value;
                    input.append(option);
                }
            } else if (field.multiline) {
                input = this.element('textarea');
                input.rows = 1;
            } else {
                input = this.element('input');
                input.type = 'text';
            }
            input.dataset.editField = field.key;
            input.value = String(field.value ?? '');
            const wrapper = this.editorField(input, field.label, { wide: Boolean(field.multiline && field.key !== 'characters') });
            if (summary && ['state', 'open', 'quote', 'keep'].includes(field.key)) {
                extra.append(wrapper);
                if (input.value.trim() && !isEmptyAggregateSection(input.value)) optional.open = true;
            } else grid.append(wrapper);
        }
        form.append(grid);
        if (extra.children.length) form.append(optional);
        const actions = this.element('div', 'cache-memory-actions cache-memory-inline-actions');
        actions.innerHTML = `<button type="button" class="menu_button cache-memory-primary" data-${target}-edit-save>保存</button><button type="button" class="menu_button" data-${target}-edit-cancel>取消</button>`;
        form.append(actions);
        body.append(form);
    }

    checkpointDisplay(body, item, sections = aggregateReadingSections(item.content)) {
        if (item.status === 'failed') body.append(this.element('pre', '', item.error || item.content));
        else appendAggregateReading(this, body, sections);
    }

    summaryCard({ entry, record, sourceAvailable = true, summaryId: indexedId }, limit = this.generationSettings().summaryMaxLength) {
        const summaryId = indexedId ?? indexSummaries(this.store.current()).keys.get(record) ?? entry.messageId;
        const baseStatus = this.statusLabel(record);
        const count = record && record.status !== 'failed' ? [record.title, record.characters, record.event, record.state, record.open, record.quote, record.keep]
            .map(value => String(value ?? '').trim()).filter(Boolean).join('\n').length : 0;
        const status = count ? `${baseStatus} · ${count}/${limit} 字${count > limit * 1.15 ? ' · 偏长' : ''}` : baseStatus;
        const card = this.foldCard({ key: summaryId, group: 'summaries', type: 'summary', id: summaryId,
            title: `第${(this.shownFloor?.(entry.floor) ?? entry.floor)}层${entry.isOpening ? " · 开场白" : ""}｜${record?.title ?? status}`, status, renderBody: body => {
                if (!sourceAvailable) body.append(this.element('p', 'cache-memory-help', '继承的楼层摘要，正文未随分支保留。'));
                if (!record) body.append(this.element('p', '', '该楼层尚未生成 Summary。'));
                else if (record.status === 'failed') body.append(this.element('pre', '', formatSummaryFailure(record)));
                else if (this.isEditing('summary', summaryId)) this.inlineEditor(body, this.summaryEditorFields(record));
                else {
                    body.append(this.line('标题', record.title), this.line('剧情日期/时间｜地点', `${record.storyTime || '未提供'}｜${record.location || '未提供'}`), this.line('人物', record.characters), this.line('事件', record.event));
                    const extra = [['旧版状态', record.state], ['旧版待办', record.open], ['旧版原话', record.quote], ['KEEP', record.keep]]
                        .filter(([, text]) => text && !/^(?:无|none)[。.]?$/iu.test(text.trim()));
                    if (extra.length) {
                        const legacy = this.element('details', 'cache-memory-legacy-summary');
                        legacy.append(this.element('summary', '', '查看旧版附加资料（原文保留）'));
                        for (const [label, text] of extra) legacy.append(this.line(label, text)); body.append(legacy);
                    }
                }
                if (this.isEditing('summary', summaryId)) return;
                const actions = this.element('div', 'cache-memory-actions');
                const regenerate = sourceAvailable ? `<button type="button" class="menu_button" data-manager-action="regenerate">${record?.status === 'failed' ? '重试' : record ? '重新生成' : '生成本层记忆'}</button>` : '';
                actions.innerHTML = `${regenerate}${record && record.status !== 'failed' ? '<button type="button" class="menu_button" data-manager-action="edit">编辑</button>' : ''}${record ? '<button type="button" class="menu_button" data-manager-action="delete">删除</button>' : ''}`;
                body.append(actions);
            } });
        card.dataset.messageId = entry.messageId;
        return card;
    }

    checkpointCard(item) {
        const sections = aggregateReadingSections(item.content);
        return this.foldCard({ key: item.id, group: 'checkpoints', type: 'checkpoint', id: item.id,
            title: `${String(item.id).replace(/^checkpoint-/i, 'CP-').toUpperCase()}｜${this.shownFloor(stageStartLabel(item))}–${this.shownFloor(item.endFloor)}层`, status: aggregateLengthStatus(this.statusLabel(item), item, sections), renderBody: body => {
                body.append(this.line('剧情时间', item.storyStartTime && item.storyEndTime ? `${item.storyStartTime} → ${item.storyEndTime}` : item.storyStartTime || item.storyEndTime),
                    this.line('最新场景', [item.currentStoryTime, item.currentLocation].filter(Boolean).join('｜')));
                if (this.isEditing('checkpoint', item.id)) {
                    const fields = parseCheckpointSections(item.content);
                    this.inlineEditor(body, fields ? CHECKPOINT_SECTIONS.filter(([key]) => Object.hasOwn(fields, key)).map(([key, , label]) => ({
                        key, label, value: fields[key], multiline: true, rows: 5,
                    })) : [{ key: 'rawContent', label: '原始 Checkpoint（旧格式）', value: item.content, multiline: true, rows: 14 }]);
                    return;
                }
                this.checkpointDisplay(body, item, sections);
                const actions = this.element('div', 'cache-memory-actions');
                actions.innerHTML = '<button type="button" class="menu_button" data-update-checkpoint>更新本条</button><button type="button" class="menu_button" data-manager-action="edit">编辑</button><button type="button" class="menu_button" data-manager-action="delete">删除</button>';
                body.append(actions);
            } });
    }

    factParts(text) {
        const match = String(text ?? '').match(/^【([^|｜】]+)[|｜]([^】]+)】\s*(.*)$/s);
        return match ? { subject: match[1].trim(), category: match[2].trim(), detail: match[3].trim() }
            : { subject: '未分类', category: '长期事实', detail: String(text ?? '').trim() };
    }

    factCard(item) {
        const parts = this.factParts(item.text);
        return this.foldCard({ key: item.id, group: 'facts', type: 'fact', id: item.id, title: `${String(item.id).toUpperCase()}｜${parts.subject}｜${parts.category}`,
            status: isTrackedActive(item) ? '有效' : item.status === 'retired' ? '已退休' : '已替代', renderBody: body => {
                if (this.isEditing('fact', item.id)) {
                    this.inlineEditor(body, item.legacy
                        ? [{ key: 'rawContent', label: '长期记忆原始内容（旧格式）', value: item.text, multiline: true, rows: 14 }]
                        : [{ key: 'subject', label: '事实标题 / 人物 / 主题', value: parts.subject },
                            { key: 'category', label: '类别', value: parts.category },
                            { key: 'detail', label: '事实正文', value: parts.detail, multiline: true, rows: 7 }]);
                    return;
                }
                if (item.legacy) appendAggregateReading(this, body, aggregateReadingSections(item.text, { long: true }));
                else body.append(this.line('事实', parts.detail));
                body.append(this.line('来源', `${item.sourceId ?? '未知'}${item.startFloor ? ` · 第${this.shownFloor(item.startFloor)}–${this.shownFloor(item.endFloor)}层` : ''}`));
                body.append(this.line('剧情日期/时间范围', item.storyStartTime && item.storyEndTime ? `${item.storyStartTime} → ${item.storyEndTime}` : item.storyStartTime || item.storyEndTime));
                if (item.reason) body.append(this.line('变更原因', item.reason));
                if (item.evidence) body.append(this.line('证据', item.evidence));
                const actions = this.element('div', 'cache-memory-actions');
                actions.innerHTML = item.tracked ? '<button type="button" class="menu_button" data-manager-view="states">查看 / 纠正角色状态</button>' : '<button type="button" class="menu_button" data-manager-action="edit">编辑</button>';
                body.append(actions);
            } });
    }

    keepCategory(text) {
        const value = String(text ?? '');
        if (/秘密|隐瞒|不知道|误以为/.test(value)) return '长期秘密/认知差';
        if (/承诺|答应|约定|誓言/.test(value)) return '重要承诺';
        if (/计划|任务|伏笔/.test(value)) return '长期计划/伏笔';
        if (/物品|伤|债|责任|边界/.test(value)) return '持续影响';
        return '长期事项';
    }

    keepCard(item) {
        const category = this.keepCategory(item.text);
        const short = item.text.length > 32 ? `${item.text.slice(0, 32)}…` : item.text;
        const labels = { active: '有效', resolved: '已解决', superseded: '已替代', invalid: '无效' };
        const wrapper = this.element('div', 'cache-memory-keep-row');
        wrapper.dataset.memoryType = 'keep';
        wrapper.dataset.memoryId = item.id;
        const select = this.element('input', 'cache-memory-keep-select');
        select.type = 'checkbox'; select.checked = this.keepSelection.has(item.id); select.dataset.keepSelect = item.id;
        select.setAttribute('aria-label', `选择 ${item.id}`);
        const card = this.foldCard({ key: item.id, group: 'keeps', type: 'keep', id: item.id, title: `${String(item.id).toUpperCase()}｜${category}｜${short}`,
            status: labels[item.status] ?? item.status, renderBody: body => {
                if (this.isEditing('keep', item.id)) {
                    const status = this.managerEditing?.presetStatus ?? item.status;
                    this.inlineEditor(body, [
                        { key: 'text', label: 'KEEP 内容', value: item.text, multiline: true, rows: 6 },
                        { key: 'status', label: '状态', value: status, options: Object.entries(labels) },
                        { key: 'reason', label: '状态备注 / 原因', value: item.reason, multiline: true, rows: 3 },
                        { key: 'evidence', label: '证据备注', value: item.evidence, multiline: true, rows: 3 },
                        { key: 'replacedBy', label: '替代 KEEP ID', value: item.replacedBy },
                    ]);
                    return;
                }
                body.append(this.line('内容', item.text),
                    this.line('来源', `${item.sourceFloor ? `第 ${this.shownFloor(item.sourceFloor)} 层` : '未知'} · 剧情日期/时间 ${item.sourceStoryTime || '未提供'}｜${item.sourceLocation || '未提供'}`),
                    this.line('来源 ID', item.sourceId || '未知'), this.line('状态', labels[item.status] ?? item.status));
                if (item.resolvedStoryTime) body.append(this.line('解决剧情日期/时间', item.resolvedStoryTime));
                if (item.reason) body.append(this.line('原因', item.reason));
                if (item.evidence) body.append(this.line('证据', item.evidence));
                if (item.replacedBy) body.append(this.line('替代项', item.replacedBy));
                const actions = this.element('div', 'cache-memory-actions');
                actions.innerHTML = '<button type="button" class="menu_button" data-manager-action="edit">编辑</button><button type="button" class="menu_button" data-keep-single-status="resolved">标记已解决</button><button type="button" class="menu_button" data-keep-single-status="superseded">标记已替代</button><button type="button" class="menu_button" data-keep-single-status="invalid">标记无效</button><button type="button" class="menu_button" data-keep-single-status="active">恢复有效</button>';
                body.append(actions);
            } });
        if (!this.keepBatchMode) return card;
        wrapper.append(select, card);
        return wrapper;
    }

    showTaskProgress(state) {
        if (!state || ['idle', 'waiting'].includes(state.status)) return;
        const generated = state.created ?? state.success ?? 0;
        const done = ['completed', 'failed', 'cancelled'].includes(state.status);
        const failed = state.status === 'failed' || Boolean(state.failed);
        const label = state.status === 'cancelled' ? '已停止' : failed && done ? generated ? '部分生成失败' : '生成失败'
            : done ? generated ? '生成成功' : '扫描完成，无需生成'
            : ({ paused: '已暂停', pausing: '正在暂停', cancelling: '正在停止' }[state.status] ?? '正在处理');
        this.setStatus(done ? failed ? 'error' : 'success' : 'busy', `${label}${state.phase ? ` · ${state.phase}` : ''} · ${state.processed ?? 0}/${state.total ?? 0}\n生成 ${generated} · 跳过 ${state.skipped ?? 0} · 失败 ${state.failed ?? 0}${state.errors?.length ? `\n${state.errors.at(-1)}` : state.error ? `\n${state.error}` : ''}`);
    }

    renderBackfillProgress() {
        if (!this.manager || !this.backfill || this.destroyed) return;
        for (const button of this.manager.querySelectorAll('[data-manager-action], [data-fill-missing], [data-continue-checkpoint], [data-import-merge], [data-fill-missing-checkpoints], [data-aggregate-continue]')) {
            const messageId = button.closest('[data-memory-type="summary"]')?.dataset.messageId;
            const blocked = this.backfill.active || this.isMissingCheckpointBackfillActive()
                || Boolean(messageId && this.summarizer.isSummarizing(messageId));
            if (blocked && !button.disabled) {
                button.disabled = true;
                button.dataset.batchLocked = '';
            } else if (!blocked && 'batchLocked' in button.dataset) {
                delete button.dataset.batchLocked;
                button.disabled = false;
            }
        }
        const panel = this.manager.querySelector('.cache-memory-backfill');
        if (!panel) return;
        const assistants = getSummaryEntries(this.getChat());
        const latest = assistants.at(-1)?.floor ?? 0;
        const chatId = this.store.current().chatId;
        if (this.backfill.active && this.backfill.chatId !== chatId) this.backfill.cancel({ discard: true });
        const s = this.backfill.state;
        panel.querySelector('[data-backfill-range]').textContent = assistants.length
            ? `可用楼层 ${this.shownFloor(assistants[0].floor)}–${this.shownFloor(latest)} · ${assistants.length} 层` : '当前聊天没有可总结的楼层';
        if (this.backfillDraft?.chatId !== chatId) this.backfillDraft = { chatId, start: String(this.shownFloor(assistants[0]?.floor ?? 1)), end: null, mode: 'missing-failed', selection: '' };
        const { mode, start, end, selection } = this.backfillDraft;
        const busy = this.backfill.active || this.isMissingCheckpointBackfillActive();
        for (const [key, value] of Object.entries({ mode, start, end: end ?? (assistants.length ? String(this.shownFloor(latest)) : ''), selection })) {
            const field = panel.querySelector(`[data-backfill-${key}]`);
            if (field.value !== value) field.value = value;
            if (field.type === 'number') field.max = String(this.shownFloor(latest));
            field.disabled = busy;
        }
        panel.querySelector('[data-backfill-selection-field]').hidden = mode !== 'selected-list';
        panel.querySelector('[data-backfill-range-fields]').hidden = mode === 'selected-list';
        const labels = { running: '处理中', pausing: '当前请求结束后暂停', paused: '已暂停', cancelling: '正在停止', aggregating: '正在生成阶段总结', completed: '已完成', cancelled: '已停止' };
        const status = panel.querySelector('[data-backfill-status]');
        status.hidden = s.status === 'idle';
        status.textContent = s.status === 'idle' ? '' : `${labels[s.status]} · ${s.processed} / ${s.total}${s.currentFloor != null ? ` · 第 ${this.shownFloor(s.currentFloor)} 层` : ''}\n成功 ${s.success} · 失败 ${s.failed} · 跳过 ${s.skipped}${s.retries ? ` · 重试 ${s.retries}` : ''}${s.error ? `\n${s.error}` : ''}`;
        const progress = panel.querySelector('[data-backfill-progress]');
        progress.hidden = s.status === 'idle';
        progress.max = s.total || 1;
        progress.value = s.processed;
        for (const button of panel.querySelectorAll('[data-backfill-action]')) {
            const action = button.dataset.backfillAction;
            if (action === 'start') button.textContent = ['selected', 'selected-list', 'all'].includes(mode) ? '重新生成摘要' : '开始补齐';
            if (action === 'pause' || action === 'resume' || action === 'cancel') {
                button.hidden = action === 'pause' ? s.status !== 'running' : action === 'resume' ? !['paused', 'pausing'].includes(s.status)
                    : !['running', 'pausing', 'paused'].includes(s.status);
                button.disabled = button.hidden;
            } else button.disabled = busy || !assistants.length;
        }
    }

    async startBackfill(options) {
        if (this.backfill.active || this.isMissingCheckpointBackfillActive() || this.importingMemory || this.restoringServerMemory) return;
        const chatId = this.store.current().chatId;
        try {
            if (options.mode === 'selected') {
                const { startFloor, endFloor, selection } = options;
                const byRange = selection === undefined;
                if (byRange && (!Number.isSafeInteger(startFloor) || !Number.isSafeInteger(endFloor) || startFloor < 1 || endFloor < startFloor)) {
                    throw new Error('请填写有效的开始楼层和结束楼层，结束楼层需大于或等于开始楼层');
                }
                const floors = parseFloorSelection(byRange ? `${startFloor}-${endFloor}` : selection, getSummaryEntries(this.getChat()).map(entry => this.shownFloor(entry.floor)));
                const preview = byRange && startFloor !== endFloor ? `${startFloor} 至 ${endFloor}`
                    : floors.slice(0, 12).join('、') + (floors.length > 12 ? '等' : '');
                if (!await this.showPluginDialog({ title: '重新生成所选楼层', message: `将重新生成第 ${preview} 层，共 ${floors.length} 条楼层摘要。已有摘要会被替换，阶段与长期总结保留。`, confirmLabel: '确认重新生成' })) return;
                options = { ...options, selection: floors.map(floor => this.originalFloor(floor)).join(',') };
            }
            if (options.mode === 'all' && !await this.showPluginDialog({ title: '重生成并补齐分层', message: `将重新生成第 ${options.startFloor} 至 ${options.endFloor} 层的摘要，完成后补齐可生成的阶段与长期总结。`, confirmLabel: '确认重新生成' })) return;
            if (chatId !== this.store.current().chatId) return;
            await this.backfill.start({ ...options, startFloor: this.originalFloor(options.startFloor), endFloor: this.originalFloor(options.endFloor) });
        }
        catch (error) { notify('error', error.message); }
        this.renderManager();
        this.renderMessageMemories();
    }

    async handleManagerClick(event) {
        const button = event.target.closest('[data-audit-open], [data-audit-step], [data-audit-select-floor], [data-audit-regenerate], [data-audit-batch], [data-audit-stop], [data-validate-memory], [data-cleanup-summaries], [data-reinject], [data-reparse-summaries], [data-export], [data-export-chat], [data-create-branch], [data-pending-backup], [data-upload-backup], [data-save-memory], [data-read-server], [data-import-merge], [data-clear-current-chat], [data-trim-chat-memory]');
        if (!button) return this.performManagerClick(event);
        if (button.matches('[data-audit-stop]')) {
            if (this.summaryAuditRun?.running) this.summaryAuditRun.stop = true;
            this.renderSummaryAudit();
            this.setManagerActionStatus('warning', '已请求停止；正在执行的本层保存完成后停止。');
            return;
        }
        if (this.activeManagerAction) return;
        this.activeManagerAction = button;
        const label = button.textContent.trim(), html = button.innerHTML, disabled = button.disabled;
        button.disabled = true;
        button.setAttribute('aria-busy', 'true');
        button.textContent = `${label}…`;
        this.setManagerActionStatus('busy', `正在${label}…`);
        try {
            // The original click can target an icon removed by the busy label.
            await this.performManagerClick({ target: button });
            if (this.managerActionState === 'busy') this.setManagerActionStatus('warning', '操作已取消或未执行。');
        } catch (error) {
            this.setManagerActionStatus('error', error.message);
            throw error;
        } finally {
            button.innerHTML = html;
            button.disabled = disabled;
            button.removeAttribute('aria-busy');
            this.activeManagerAction = null;
            this.renderMemorySaveState();
        }
    }

    setManagerActionStatus(state, message) {
        this.managerActionState = state;
        const toolbar = this.activeManagerAction?.closest('.cache-memory-manager-toolbar');
        const output = toolbar?.nextElementSibling?.matches('[data-manager-action-status]')
            ? toolbar.nextElementSibling : this.manager?.querySelector('[data-manager-action-status]');
        if (output) { output.hidden = false; output.dataset.state = state; output.textContent = message; }
        if (this.config && this.doc) this.setStatus(state, message);
        else notify(state === 'busy' ? 'info' : state, message);
    }

    async cleanupOldSummaries() {
        if (this.uploadingMemory || this.restoringServerMemory || this.importingMemory || this.isMissingCheckpointBackfillActive()
            || this.backfill?.active || this.summarizer.inFlight?.size || this.summarizer.pendingSummaries?.size) throw new Error('请先停止正在进行的生成、导入或上传，再清理旧摘要');
        const chatId = this.store.current().chatId;
        const sources = () => JSON.stringify(getAssistantMessages(this.getChat()).map(({ messageId, floor, messageIndex, fingerprint }) => [messageId, floor, messageIndex, fingerprint]));
        const expected = sources();
        const assertActive = () => {
            if (this.store.current().chatId !== chatId || sources() !== expected) throw new Error('聊天或正文已变化，未采用清理结果，请重试');
            if (expected === '[]') throw new Error('当前聊天尚未加载，未清理任何记录');
        };
        assertActive();
        if (!this.persistence?.commitReplacement) throw new Error('记忆保存尚未就绪，请稍后重试');
        const removed = await this.persistence.commitReplacement(this.store, () => {
            const current = this.store.current();
            const before = Object.keys(current.summaries).length;
            this.store.cleanupSuperseded(this.getChat());
            refreshSnapshot(current, this.getSettings(), 'manual reinject', this.store.effectiveStore(this.getChat()));
            return before - Object.keys(current.summaries).length;
        }, assertActive);
        assertActive();
        this.updateInjection('manual reinject');
        this.renderManager(); this.renderMessageMemories();
        this.setManagerActionStatus('success', `清理完成：删除 ${removed} 条旧版／重复摘要，已由服务器保存并读回确认。未加载或归属不明、尚无当前摘要的记录保留；未调用模型。`);
    }

    async performManagerClick(event) {
        if (event.target.closest('[data-audit-open]')) {
            this.summaryAuditVisible = true;
            this.renderSummaryAudit();
            this.setManagerActionStatus('success', '已打开逐层原文／摘要对照。仅检查，不调用模型。');
            return;
        }
        if (event.target.closest('[data-audit-step], [data-audit-select-floor]')) {
            const item = event.target.closest('[data-audit-select-floor]');
            const floor = item ? Number(item.dataset.auditSelectFloor)
                : this.summaryAuditFloor + Number(event.target.closest('[data-audit-step]').dataset.auditStep);
            if (!getSummaryEntries(this.getChat()).some(row => row.floor === floor)) return;
            this.summaryAuditFloor = floor;
            this.summaryAuditVisible = true;
            this.renderSummaryAudit();
            this.setManagerActionStatus('success', `正在查看第 ${floor} 层；未修改记忆。`);
            return;
        }
        if (event.target.closest('[data-audit-batch]')) return this.correctAuditSummaries();
        if (event.target.closest('[data-audit-regenerate]')) {
            const floor = Number(event.target.closest('[data-audit-regenerate]').dataset.auditRegenerate);
            const chatId = this.store.current().chatId;
            const entry = getSummaryEntries(this.getChat()).find(row => row.floor === floor);
            if (!entry) throw new Error('本层正文尚未加载，无法修正');
            const confirmed = await this.showPluginDialog({
                title: `修正第 ${this.shownFloor(floor)} 层摘要`,
                message: '点击确认后，只调用一次现有摘要模型重做本层 Summary（可能产生模型费用）。服务器确认后替换本层摘要；不会修改原始正文、CP、Long、KEEP 或注入。',
                confirmLabel: '确认重新生成'
            });
            if (!confirmed) { this.setManagerActionStatus('warning', '已取消修正，没有调用模型。'); return; }
            if (chatId !== this.store.current().chatId
                || getSummaryEntries(this.getChat()).find(row => row.floor === floor)?.fingerprint !== entry.fingerprint)
                throw new Error('聊天或正文已变化，取消本次修正');
            await this.summarizer.summarizeMessage(entry.messageId,
                { overwrite: true, deferAggregates: true, expectedFingerprint: entry.fingerprint });
            this.summaryAuditFloor = floor;
            this.renderManager(); this.renderMessageMemories();
            this.setManagerActionStatus('success', `第 ${this.shownFloor(floor)} 层摘要重新生成完成，其他层及 CP、Long、KEEP 未改动。`);
            return;
        }
        if (event.target.closest('[data-fill-long-memories]')) return this.startMissingMemoryBackfill({ onlyLong: true });
        if (event.target.closest('[data-fill-all-memories]')) return this.startMissingMemoryBackfill();
        if (event.target.closest('[data-read-server]')) {
            if (this.restoringServerMemory || this.uploadingMemory) return;
            if (this.importingMemory || this.isMissingCheckpointBackfillActive() || this.backfill?.active
                || this.summarizer.inFlight?.size || this.summarizer.pendingSummaries?.size) throw new Error('请先停止正在进行的记忆生成或导入，再从服务器恢复');
            const id = this.store.current().chatId, epoch = this.persistence.epoch;
            this.restoringServerMemory = true;
            const resumeSaves = this.persistence.pauseSaves(id);
            try {
                const prepared = await this.persistence.prepareRestore(id, { requireSaved: true });
                if (this.store.current().chatId !== id || this.persistence.epoch !== epoch) return;
                if (memoryContentDigest(prepared.remote) !== prepared.localDigest || prepared.pending || prepared.conflict) {
                    if (!await this.showPluginDialog({ title: '从服务器恢复记忆',
                        message: `服务器已保存 ${Object.keys(prepared.remote.summaries).length} 条摘要。确认后使用服务器版本替换本机当前记忆及未上传修改。`, confirmLabel: '确认恢复' })) return;
                }
                await this.persistence.rememberSnapshot(id, this.store.current(), '手动恢复前的页面副本');
                const restored = this.persistence.restoreServerSnapshot(prepared);
                if (restored.state !== 'confirmed') {
                    this.setManagerActionStatus('warning', restored.detail); return;
                }
                this.summarizer.invalidateContext();
                this.lastMergeReport = null;
                this.updateInjection('chat changed');
                this.renderManager(); this.renderMessageMemories();
                this.setManagerActionStatus('success', '已从服务器恢复当前聊天记忆'); return;
            } finally {
                resumeSaves();
                this.restoringServerMemory = false;
            }
        }
        if (event.target.closest('[data-validate-memory]')) {
            const rows = this.store.revalidate(this.getChat());
            this.summaryAuditVisible = true;
            this.renderManager();
            const audit = summarySourceAudit(this.store.current(), getSummaryEntries(this.getChat()));
            const changed = audit.filter(row => row.status === 'changed').length;
            const unknown = audit.filter(row => row.status === 'unknown').length;
            const missing = audit.filter(row => ['missing', 'failed'].includes(row.status)).length;
            this.setManagerActionStatus('success', `检查完成：${changed} 层正文版本不同、${unknown} 层来源待确认、${missing} 层摘要缺失／失败；阶段待处理 ${rows.length} 条。已展开逐层查看，未调用模型或自动修复。`);
            return;
        }
        if (event.target.closest('[data-cleanup-summaries]')) return this.cleanupOldSummaries();
        if (event.target.closest('[data-find-recovery]')) {
            const id = this.store.current().chatId;
            this.setManagerActionStatus('info', '正在只读查找服务器、本机快照及其他窗口待保存日志…');
            const report = await this.persistence.inspectRecovery(id);
            if (this.store.current().chatId !== id) return;
            this.recoveryReport = report;
            const root = this.manager.querySelector('[data-recovery-candidates]');
            root.replaceChildren(); root.hidden = false;
            root.append(this.element('p', '', '以下副本只供下载核对；下载后可用现有 JSON 导入。查找不会覆盖、清空或合并。旧聊天身份必须另行核对。'));
            report.candidates.forEach((candidate, index) => {
                const row = this.element('p');
                row.append(this.element('span', '', `${candidate.source} · ${Object.entries(candidate.counts).map(([key, count]) => `${key} ${count}`).join(' / ')}${candidate.identityMatches ? '' : ' · 旧身份，需核对'}${candidate.warning ? ` · ${candidate.warning}` : ''} `));
                const button = this.element('button', 'menu_button', '下载此副本');
                button.type = 'button'; button.dataset.recoveryDownload = String(index); row.append(button); root.append(row);
            });
            for (const error of report.errors) root.append(this.element('p', '', `未能检查：${error}`));
            this.setManagerActionStatus(report.errors.length ? 'warning' : 'success', `找到 ${report.candidates.length} 份不同内容的候选副本；未修改记忆。`);
            return;
        }
        const recoveryDownload = event.target.closest('[data-recovery-download]');
        if (recoveryDownload) {
            const candidate = this.recoveryReport?.chatId === this.store.current().chatId
                ? this.recoveryReport.candidates[Number(recoveryDownload.dataset.recoveryDownload)] : null;
            if (!candidate) throw new Error('聊天已变化，请重新查找恢复副本');
            downloadJson('cache-memory-recovery-candidate.json', candidate.store, this.doc);
            return;
        }
        const update = event.target.closest('[data-update-checkpoints], [data-update-checkpoint]');
        if (update) {
            const id = update.closest('[data-memory-id]')?.dataset.memoryId;
            await this.startCheckpointUpdate(id ? [id] : null); return;
        }
        const locate = event.target.closest('[data-locate-type]');
        if (locate) {
            const type = locate.dataset.locateType, id = locate.dataset.locateId, floor = Number(locate.dataset.locateFloor);
            this.managerView = type === 'Summary' ? 'summaries' : type === 'Checkpoint' ? 'checkpoints' : 'long';
            if (type === 'Summary') {
                this.managerState.summaryQuery = String(floor); this.managerState.summaryStatus = 'all'; this.managerState.summaryPage = 1;
                if (id) this.managerExpanded.summaries.add(id);
            } else if (type === 'Checkpoint') {
                const items = [...this.store.current().checkpoints].sort((a, b) => b.startFloor - a.startFloor);
                this.managerState.checkpointPage = Math.floor(Math.max(0, items.findIndex(item => item.id === id)) / 15) + 1;
                if (id) this.managerExpanded.checkpoints.add(id);
            } else if (id) this.managerExpanded.facts.add(`long:${id}`);
            this.renderManager();
            this.root.requestAnimationFrame(() => [...this.manager.querySelectorAll('[data-memory-id]')].find(card => card.dataset.memoryId === id)?.scrollIntoView({ block: 'start' }));
            return;
        }
        if (event.target.closest('[data-view-summary-health]')) {
            this.showSummaryHealthDetails = !this.showSummaryHealthDetails;
            this.renderManager();
            return;
        }
        if (event.target.closest('[data-pending-backup]')) {
            const pending = this.persistence?.pending.get(this.store.current().chatId);
            if (!pending) throw new Error('没有待保存副本');
            downloadJson('cache-memory-pending.json', pending.snapshot, this.doc);
            this.setManagerActionStatus('success', '已发起待保存副本下载，请在浏览器下载列表查看。');
            return;
        }
        if (event.target.closest('[data-upload-backup]')) {
            const backup = await (this.persistence?.readUploadBackup?.(this.store.current().chatId) ?? this.persistence?.uploadBackup?.(this.store.current().chatId));
            if (!backup) throw new Error('当前浏览器没有此聊天的上传前备份');
            downloadJson(`cache-memory-before-upload-${backup.revision}.json`, backup.store, this.doc);
            this.setManagerActionStatus('success', '已发起上传前服务器备份下载，请在浏览器下载列表查看。');
            return;
        }
        if (event.target.closest('[data-save-memory]') || event.target.closest('[data-memory-conflict="local"]')) {
            if (this.uploadingMemory || this.restoringServerMemory || this.importingMemory) return;
            const chatId = this.store.current().chatId;
            const sources = () => getAssistantMessages(this.getChat()).map(({ messageId, floor, fingerprint }) => [messageId, floor, fingerprint]);
            const expected = JSON.stringify(sources());
            const assertActive = () => {
                if (!chatId || this.store.current().chatId !== chatId) throw new Error('聊天身份已变化，未上传');
                if (!sources().length || JSON.stringify(sources()) !== expected) throw new Error('当前聊天有效消息尚未加载或已发生变化，未上传');
                // The current chat/body list is the source identity check.
                // Archived swipe records are handled by the effective projection;
                // they must not veto the user's explicit selection of this copy.
            };
            assertActive();
            this.uploadingMemory = true;
            this.renderMemorySaveState();
            try {
                const status = await this.persistence.uploadCurrentChat(chatId, { assertActive });
                if (this.store.current().chatId !== chatId) return;
                this.renderManager(); this.renderMessageMemories();
                this.setManagerActionStatus(status.state === 'confirmed' ? 'success' : 'warning', status.state === 'confirmed'
                    ? '已同步：记忆已上传服务器并读回确认'
                    : (status.state === 'conflict'
                        ? '另一设备也修改了记忆，双方版本均已保留；请在冲突处理中选择'
                        : '暂时无法同步，记忆已保留；联网后可自动重试'));
            } finally { this.uploadingMemory = false; this.renderMemorySaveState(); }
            return;
        }
        if (event.target.closest('[data-import-merge]')) {
            this.manager.querySelector('[data-import-merge-file]').click();
            this.setManagerActionStatus('success', '请选择记忆 JSON；选定文件后将显示导入检查结果。');
            return;
        }
        const conflictAction = event.target.closest('[data-memory-conflict]');
        if (conflictAction) {
            const chatId = this.store.current().chatId, epoch = this.persistence.epoch;
            const bundle = this.persistence?.conflictBundle(chatId);
            if (!bundle) return;
            const action = conflictAction.dataset.memoryConflict;
            if (action === 'export') { downloadJson('cache-memory-conflict.json', bundle, this.doc); return; }
            if (this.isMissingCheckpointBackfillActive() || this.backfill?.active) throw new Error('请先安全停止正在运行的维护');
            if (!await this.showPluginDialog({ title: '确认恢复冲突记忆', message: `将按${action === 'server' ? '服务器' : '本机'}副本处理差异，替换冲突项，并重新核对服务器。`, confirmLabel: '确认恢复', danger: true })) return;
            if (this.store.current().chatId !== chatId || this.persistence.epoch !== epoch) return;
            const result = await (action === 'merge' ? this.persistence.resolveConflictByMerge(chatId) : this.persistence.resolveConflict(chatId, action));
            if (!result) return;
            this.lastMergeReport = result;
            this.store.syncMessages(this.getChat());
            this.renderManager(); this.renderMessageMemories();
            const state = this.persistence.getState(chatId);
            notify(state.state === 'confirmed' ? 'success' : 'warning', state.state === 'confirmed' ? '冲突选择已保存并读回确认' : state.detail);
            return;
        }
        if (event.target.closest('[data-cancel-missing-checkpoints]')) {
            if (this.summarizer.automaticBackfill && !this.isMissingCheckpointBackfillActive()) {
                const task = this.summarizer.automaticBackfill;
                this.summarizer.pauseAutomaticBackfill();
                await task;
                if (!this.destroyed && this.summarizer.recovery?.stopped) {
                    this.setStatus('idle', this.summarizer.recovery.message);
                    this.renderManager();
                }
            } else this.cancelMissingCheckpointBackfill();
            return;
        }
        if (event.target.closest('[data-fill-missing-checkpoints]')) {
            await this.startMissingCheckpointBackfill();
            return;
        }
        if (event.target.closest('[data-reinject]')) {
            const chatId = this.store?.current().chatId;
            const result = await this.prepareInjection?.();
            if (this.store && this.store.current().chatId !== chatId) return;
            this.updateInjection('manual reinject');
            this.setManagerActionStatus(result?.remaining || result?.failed ? 'warning' : 'success', result?.remaining || result?.failed
                ? `Cache Memory 已重新注入；仍有 ${result.remaining ?? 0} 项待补全，下次注入继续重试。`
                : 'Cache Memory 已检查补全并重新注入；下方诊断已更新。');
            this.renderManager();
            return;
        }
        const editCard = event.target.closest('[data-memory-type]');
        if (editCard && event.target.closest('[data-manager-edit-cancel]')) {
            this.managerEditing = null;
            this.renderManager();
            return;
        }
        if (editCard && event.target.closest('[data-manager-edit-save]')) {
            this.saveInlineEdit(editCard);
            return;
        }
        if (event.target.closest('[data-trim-chat-memory]')) {
            const chatId = this.store.current().chatId, digest = memoryContentDigest(this.store.current());
            const transcript = JSON.stringify(this.getChat());
            const latest = this.shownFloor(Math.max(getAssistantMessages(this.getChat()).at(-1)?.floor ?? 0, chatInheritedThrough(this.getChat())));
            const values = await this.showPluginDialog({ title: '清理已混入的后续记忆', danger: true,
                message: '例如只保留到第5层：将清理第6层起的摘要、包含后续剧情的阶段／长期记忆及注入快照；早期 KEEP 按保留摘要恢复。聊天正文保留，仍有原文的楼层可以重新总结。填0则清空记忆并从现有正文第1层重新计数。',
                confirmLabel: '确认清理后续记忆', fields: [{ key: 'keepFloor', label: '记忆保留到第几层', type: 'number', value: latest, min: 0, max: latest }] });
            if (!values) return;
            if (this.store.current().chatId !== chatId || memoryContentDigest(this.store.current()) !== digest || JSON.stringify(this.getChat()) !== transcript)
                throw new Error('选择期间聊天或记忆已变化，请重新选择');
            await this.trimChatMemory(Number(values.keepFloor) ? this.originalFloor(values.keepFloor) : -1);
            this.renderMessageMemories(); this.renderManager();
            this.setManagerActionStatus('success', `记忆已清理并确认保存：${Number(values.keepFloor) ? `只保留到第${values.keepFloor}层` : '已清空并重置计层'}。`);
            return;
        }
        const clearButton = event.target.closest('[data-clear-current-chat]');
        if (clearButton) {
            const chatId = this.store.current().chatId;
            const confirmed = await this.showPluginDialog({
                title: '清空当前聊天记忆',
                message: '清空当前聊天的全部记忆，并取消平行线继承楼层编号。现有正文从第1层重新计数；后续总结按实际保留正文继续。清空后不能撤销。',
                confirmLabel: '确认清空',
                danger: true,
            });
            if (!confirmed) return;
            if (this.store.current().chatId !== chatId) throw new Error('聊天已切换，未清空记忆');
            clearButton.disabled = true;
            try {
                this.backfill?.cancel({ discard: true });
                this.cancelMissingCheckpointBackfill({ discard: true });
                this.summarizer.invalidateContext();
                this.apiClient.abortAll();
                this.store.clearCurrentChat(this.getChat());
                this.backfill?.reset();
                this.resetManagerTransientState();
                this.updateInjection('current chat cleared');
                await this.saveChat?.();
                const saved = await this.persistence?.flush(chatId);
                if (saved && saved.state !== 'confirmed') throw new Error(saved.detail || '服务器尚未确认保存，请重试上传');
                this.setStatus('success', '当前聊天记忆已清空，保留正文从第1层重新计数。');
                this.renderMessageMemories();
                this.renderManager();
                this.setManagerActionStatus('success', '当前聊天记忆已清空。需要时可手动“补齐缺失摘要”。');
            } catch (error) {
                this.setManagerActionStatus('error', `清空失败：${error.message}`);
            } finally {
                if (clearButton.isConnected) clearButton.disabled = false;
            }
            return;
        }
        const selectPage = event.target.closest('[data-keep-select-page]');
        if (selectPage) {
            for (const id of selectPage.dataset.keepIds.split(',').filter(Boolean)) this.keepSelection.add(id);
            this.renderManager();
            return;
        }
        if (event.target.closest('[data-keep-batch-mode]')) {
            this.keepBatchMode = !this.keepBatchMode;
            this.keepSelection.clear();
            this.renderManager();
            return;
        }
        if (event.target.closest('[data-keep-clear-selection]')) {
            this.keepSelection.clear();
            this.renderManager();
            return;
        }
        if (event.target.closest('[data-keep-organize]')) {
            if (!await this.showPluginDialog({ title: '整理 KEEP', message: '仅在本地规范化 KEEP 文本，并把完全相同的重复项标记为无效；不会调用模型或删除记录。', confirmLabel: '确认整理' })) return;
            const result = this.store.organizeKeepRegistry();
            notify('success', `整理完成：规范化 ${result.normalized} 条，标记精确重复/空白 ${result.duplicates} 条。`);
            this.renderManager();
            return;
        }
        const keepBatch = event.target.closest('[data-keep-batch]');
        if (keepBatch) {
            if (!this.keepSelection.size) { notify('warning', '请先选择 KEEP。'); return; }
            if (this.applyKeepStatus([...this.keepSelection], keepBatch.dataset.keepBatch)) {
                this.keepSelection.clear();
                this.renderManager();
            }
            return;
        }
        const keepRow = event.target.closest('[data-memory-type="keep"]');
        const keepStatus = event.target.closest('[data-keep-single-status]');
        if (keepRow && keepStatus) {
            this.beginInlineEdit('keep', keepRow.dataset.memoryId, { presetStatus: keepStatus.dataset.keepSingleStatus });
            this.renderManager();
            return;
        }
        const tableView = event.target.closest('[data-view-character-table]');
        if (tableView) {
            if (!CHARACTER_WORKSHEETS.some(sheet => sheet.key === tableView.dataset.viewCharacterTable)) return;
            this.characterTableView = tableView.dataset.viewCharacterTable;
            this.renderManager();
            this.manager?.querySelector(`[data-view-character-table="${this.characterTableView}"]`)?.focus({ preventScroll: true });
            return;
        }
        const view = event.target.closest('[data-manager-view]');
        if (view) {
            if (this.managerView === view.dataset.managerView) return;
            this.managerView = view.dataset.managerView; this.queueManagerRender(); return;
        }
        const filter = event.target.closest('[data-manager-filter]');
        if (filter) {
            this.managerState[filter.dataset.managerFilter] = filter.dataset.value;
            this.managerState[filter.dataset.managerFilter === 'factStatus' ? 'factPage' : 'keepPage'] = 1;
            this.renderManager();
            return;
        }
        const pageButton = event.target.closest('[data-page-key]');
        if (pageButton && !pageButton.disabled) {
            this.managerState[pageButton.dataset.pageKey] = Number(pageButton.dataset.pageValue);
            this.renderManager();
            return;
        }
        const pageJump = event.target.closest('[data-page-jump]');
        if (pageJump) {
            this.jumpToManagerPage(pageJump.dataset.pageJump);
            return;
        }
        const fold = event.target.closest('[data-fold-page]');
        if (fold) {
            for (const card of this.manager.querySelectorAll('[data-card-key][data-card-group]')) {
                const set = this.managerExpanded[card.dataset.cardGroup];
                if (fold.dataset.foldPage === 'expand') set.add(card.dataset.cardKey); else set.delete(card.dataset.cardKey);
            }
            this.renderManager();
            return;
        }
        if (event.target.closest('[data-reparse-summaries]')) {
            const count = this.store.reparseStructuredSummaries(raw => parseFloorSummary(raw, this.getSettings().summaryMaxLength, { preserveFull: true }));
            this.setManagerActionStatus('success', count ? `已在本地重新解析 ${count} 条结构化摘要，未调用 API。` : '没有可重新解析的结构化摘要。');
            this.renderManager();
            return;
        }
        if (event.target.closest('[data-aggregate-continue]')) {
            if (this.isMissingCheckpointBackfillActive() || this.backfill?.active) return;
            const start = Number(this.manager.querySelector('[data-aggregate-start]')?.value);
            event.target.closest('[data-aggregate-continue]').disabled = true;
            try { await this.summarizer.enqueueForCurrentChat(() => this.summarizer.generateAggregatesFrom(start)); }
            catch (error) { notify('error', error.message); }
            this.renderManager();
            return;
        }
        if (event.target.closest('[data-export-chat]')) {
            const file = this.exportChat(this.captureChat());
            downloadText(file.filename, file.content, 'application/x-ndjson', this.doc);
            this.setManagerActionStatus('success', '已发起聊天＋记忆 JSONL 下载，可直接导入酒馆聊天管理。');
            return;
        }
        if (event.target.closest('[data-create-branch]')) {
            const rows = this.captureChat(), entries = getSummaryEntries(rows.slice(1)), latest = entries.at(-1)?.floor;
            if (!entries.length) throw new Error('当前聊天没有可选择的正文');
            const values = await this.showPluginDialog({ title: '创建平行线聊天',
                message: `按正常 char 回复计层，当前原文为第 ${this.shownFloor(entries[0].floor)}–${this.shownFloor(latest)} 层。可以保留全部已保存记忆、按楼层截断记忆，或完全不继承记忆。创建后默认留在原聊天。`,
                confirmLabel: '创建独立聊天', fields: [
                    { key: 'name', label: '新聊天名称', value: '平行线' },
                    { key: 'mode', label: '选择方式', value: 'through', options: [
                        ['through', '从开头保留到第 N 层＋全部记忆'],
                        ['recent', '只带最近 N 层正文＋全部记忆'],
                        ['cutoff', '正文和记忆都保留到第 N 层'],
                        ['empty', '正文保留到第 N 层，不继承聊天记忆（从1计层）'],
                    ] },
                    { key: 'count', label: `保留多少层正文（1–${entries.length}）`, value: Math.min(3, entries.length), type: 'number', min: 1, max: entries.length, visibleWhen: { key: 'mode', value: 'recent' } },
                    { key: 'endFloor', label: `截至第几层（${this.shownFloor(entries[0].floor)}–${this.shownFloor(latest)}）`, value: this.shownFloor(latest), type: 'number', min: this.shownFloor(entries[0].floor), max: this.shownFloor(latest), visibleWhen: { key: 'mode', value: ['through', 'cutoff', 'empty'] } },
                    { key: 'switch', label: '创建后的操作', value: 'stay', options: [['stay', '只创建，暂不切换'], ['open', '创建后立即切换']] },
                ] });
            if (!values) return;
            const result = await this.createChatBranch(rows, { name: values.name, mode: values.mode, count: Number(values.count),
                endFloor: this.originalFloor(values.endFloor), openAfterCreate: values.switch === 'open' });
            this.setManagerActionStatus('success', `已创建「${result.filename}」。${result.switched ? '已切换到新聊天。' : '当前聊天保留，可稍后从酒馆聊天列表打开。'}`);
            return;
        }
        if (event.target.closest('[data-export]')) {
            const chatId = this.store.current().chatId || 'chat';
            downloadJson(`cache-memory-${chatId}.json`, this.store.current(), this.doc);
            this.setManagerActionStatus('success', '已发起记忆 JSON 下载，请在浏览器下载列表查看。');
            return;
        }
        const batchButton = event.target.closest('[data-backfill-action]');
        if (batchButton) {
            const action = batchButton.dataset.backfillAction;
            if (['pause', 'resume', 'cancel'].includes(action)) return this.backfill[action]();
            const latest = getSummaryEntries(this.getChat()).at(-1);
            if (!latest || this.backfill.active || this.isMissingCheckpointBackfillActive()) return;
            if (action === 'latest') {
                const record = this.store.getSummaryForEntry(latest);
                if (record && record.status !== 'failed' && !await this.showPluginDialog({ title: '重新生成最新摘要', message: '重新生成当前最新层摘要？', confirmLabel: '确认重新生成' })) return;
                batchButton.disabled = true;
                try { await this.summarizer.summarizeMessage(latest.messageId, { overwrite: true }); }
                catch (error) { notify('error', error.message); }
                this.renderManager();
                return;
            }
            const panel = batchButton.closest('.cache-memory-backfill');
            const mode = panel.querySelector('[data-backfill-mode]').value;
            if (mode === 'selected-list') return this.startBackfill({ mode: 'selected', selection: panel.querySelector('[data-backfill-selection]').value });
            return this.startBackfill({
                startFloor: panel.querySelector('[data-backfill-start]').valueAsNumber,
                endFloor: panel.querySelector('[data-backfill-end]').valueAsNumber,
                mode,
            });
        }
        const fill = event.target.closest('[data-fill-missing]');
        if (fill) {
            const floors = fill.dataset.fillMissing.split(',').map(Number);
            return this.startBackfill({ startFloor: Math.min(...floors), endFloor: Math.max(...floors), mode: 'missing-failed' });
        }
        const continuation = event.target.closest('[data-continue-checkpoint]');
        if (continuation) {
            const [start, end] = continuation.dataset.continueCheckpoint.split(':').map(Number);
            continuation.disabled = true;
            try {
                await this.summarizer.enqueueForCurrentChat(async () => {
                    await this.summarizer.generateCheckpoint(start, end, { allowMissing: true });
                    await this.summarizer.generateDueLongMemories();
                });
            } catch (error) { notify('error', error.message); }
            this.renderManager();
            return;
        }
        const button = event.target.closest('[data-manager-action]');
        const card = button?.closest('[data-memory-type]');
        if (!button || !card) return;
        const type = card.dataset.memoryType;
        const id = card.dataset.memoryId;
        const action = button.dataset.managerAction;
        if (action === 'delete') {
            if (!await this.showPluginDialog({ title: '删除记忆', message: '删除这条记忆？聊天正文不会被修改。', confirmLabel: '确认删除', danger: true })) return;
            if (type === 'summary') this.store.deleteSummary(id);
            else this.store.deleteAggregate(type, id);
        } else if (action === 'edit') {
            this.beginInlineEdit(type, id);
        } else if (action === 'regenerate') {
            const existing = type === 'summary' ? this.store.getSummary(id) : type === 'long' ? this.store.current().longMemories.find(row => row.id === id) : true;
            const chatId = type === 'long' ? this.store.current().chatId : null;
            const version = type === 'long' ? JSON.stringify(existing) : '';
            if (existing && existing.status !== 'failed' && !await this.showPluginDialog({ title: type === 'long' ? '重新生成本段大总结' : '重新生成记忆',
                message: type === 'long' ? `将调用摘要模型，按第${existing.startFloor}–${existing.endFloor}层已有小总结重新生成并替换本条${existing.manualEdited ? '（含人工编辑内容）' : ''}。其他区间保持。`
                    : '仅按该条记忆的固定来源重新生成并替换它。继续？', confirmLabel: '确认重新生成' })) return;
            if (type === 'long' && (chatId !== this.store.current().chatId || version !== JSON.stringify(this.store.current().longMemories.find(row => row.id === id)))) throw new Error('确认期间聊天或本段记忆已变化，请重新操作');
            button.disabled = true;
            try { await this.regenerate(type, type === 'summary' ? card.dataset.messageId || id : id); } catch (error) { notify('error', error.message); }
        }
        this.renderMessageMemories();
        this.renderManager();
    }

    resetManagerTransientState() {
        this.managerView = 'overview';
        this.managerState = { summaryStatus: 'all', summaryQuery: '', summaryPage: 1, checkpointPage: 1, factStatus: 'active', factPage: 1, keepStatus: 'active', keepQuery: '', keepPage: 1 };
        this.keepSelection.clear();
        this.keepBatchMode = false;
        for (const expanded of Object.values(this.managerExpanded)) expanded.clear();
        this.managerEditing = null;
        this.backfillDraft = null;
        this.characterTableView = 'characters';
        this.characterRecordPages = {};
        if (this.summaryAuditRun?.running) this.summaryAuditRun.stop = true;
    }

    handleManagerInput(event) {
        if (event.type === 'change' && event.target.matches('[data-opening-autosummary]')) {
            const enabled = event.target.checked;
            this.store.setAutoSummarizeOpening(enabled);
            this.updateSettings({ defaultAutoSummarizeOpening: enabled });
            this.renderManager();
            this.setManagerActionStatus('success', enabled ? '已开启开场白自动摘要，新聊天也会开启。' : '已关闭开场白自动摘要，新聊天也会关闭。原文和已有记忆不会删除。');
            if (enabled && this.summarizer && this.getSettings().enabled && this.getSettings().autoSummarize && this.getSettings().independentApi) {
                const opening = getSummaryEntries(this.getChat()).find(entry => entry.isOpening);
                if (opening && this.summarizer.summaryNeedsUpdate(opening)) {
                    void this.summarizer.summarizeMessage(opening.messageId,
                        { recoverPending: true, expectedFingerprint: opening.fingerprint }).catch(error => notify('warning', error.message));
                }
            }
            return;
        }
        if (event.type === 'change' && event.target.matches('[data-role-tables-toggle]')) {
            if (!this.store.current().chatId) return;
            const enabled = event.target.checked;
            this.store.setSummaryMode(enabled ? 'advanced' : 'normal');
            this.updateSettings({ ...(enabled ? { activeStateEnabled: true } : {}),
                characterTables: Object.fromEntries(CHARACTER_TABLES.map(table=>[table.key,enabled])) });
            this.markSettingsDirty();
            this.updateInjection('settings changed');
            this.populateSettings();
            this.renderManager();
            this.manager.querySelector('[data-role-tables-toggle]')?.focus({ preventScroll: true });
            return;
        }
        const batch = ['start', 'end', 'mode', 'selection'].find(key => event.target.matches(`[data-backfill-${key}]`));
        if (batch && this.backfillDraft) {
            this.backfillDraft[batch] = event.target.value;
            this.renderBackfillProgress();
            return;
        }
        if (event.target.matches('[data-audit-floor]')) {
            if (event.type !== 'change') return;
            const floor = Number(event.target.value);
            if (!getSummaryEntries(this.getChat()).some(row => row.floor === floor)) return;
            this.summaryAuditFloor = floor;
            this.renderSummaryAudit();
            this.setManagerActionStatus('success', `已切换至第 ${floor} 层；未修改记忆。`);
            return;
        }
        if (event.target.matches('[data-keep-select]')) {
            if (event.target.checked) this.keepSelection.add(event.target.dataset.keepSelect);
            else this.keepSelection.delete(event.target.dataset.keepSelect);
            const count = this.manager.querySelector('[data-keep-selection-count]');
            if (count) count.textContent = `已选择 ${this.keepSelection.size} 条`;
            return;
        }
        if (event.target.matches('[data-keep-query]')) {
            this.managerState.keepQuery = event.target.value;
            this.managerState.keepPage = 1;
            if (event.type === 'input') {
                this.renderManager();
                const input = this.manager.querySelector('[data-keep-query]');
                input?.focus();
                input?.setSelectionRange?.(input.value.length, input.value.length);
            }
            return;
        }
        if (event.target.matches('[data-summary-status]')) {
            this.managerState.summaryStatus = event.target.value;
            this.managerState.summaryPage = 1;
            this.renderManager();
            return;
        }
        if (event.target.matches('[data-summary-query]')) {
            this.managerState.summaryQuery = event.target.value;
            this.managerState.summaryPage = 1;
            if (event.type === 'input') {
                this.renderManager();
                const input = this.manager.querySelector('[data-summary-query]');
                input?.focus();
                input?.setSelectionRange?.(input.value.length, input.value.length);
            }
        }
    }

    handleManagerKeydown(event) {
        if (event.key !== 'Enter' || !event.target.matches('[data-page-jump-key]')) return;
        event.preventDefault();
        this.jumpToManagerPage(event.target.dataset.pageJumpKey);
    }

    jumpToManagerPage(key) {
        const input = this.manager?.querySelector(`[data-page-jump-key="${key}"]`);
        if (!input) return;
        const minimum = Number(input.min) || 1;
        const maximum = Math.max(minimum, Number(input.max) || minimum);
        const requested = Math.round(Number(input.value) || minimum);
        this.managerState[key] = Math.min(maximum, Math.max(minimum, requested));
        this.renderManager();
    }

    applyKeepStatus(ids, status) {
        const labels = { active: '恢复有效', resolved: '标记已解决', superseded: '标记已替代', invalid: '标记无效' };
        if (!labels[status]) return false;
        const reason = status === 'active' ? '' : status === 'invalid' ? '人工整理：不应作为长期 KEEP' : `人工${labels[status]}`;
        this.store.setKeepStatus(ids, status, { reason });
        notify('success', `${labels[status]} ${ids.length} 条 KEEP。`);
        return true;
    }

    beginInlineEdit(type, id, extra = {}) {
        const groups = { summary: 'summaries', checkpoint: 'checkpoints', long: 'facts', fact: 'facts', keep: 'keeps' };
        const group = groups[type];
        if (!group) return;
        this.managerExpanded[group].add(type === 'long' ? `long:${id}` : id);
        this.managerEditing = { type, id, ...extra };
    }

    inlineEditValues(card) {
        return Object.fromEntries([...card.querySelectorAll('[data-edit-field]')]
            .map(input => [input.dataset.editField, String(input.value ?? '').trim()]));
    }

    saveInlineEdit(card) {
        const type = card.dataset.memoryType;
        const id = card.dataset.memoryId;
        if (!this.isEditing(type, id)) return;
        const values = this.inlineEditValues(card);
        const edited = { manualEdited: true, frozen: true, status: 'manual-edited', editedAt: new Date().toISOString() };
        if (type === 'summary') {
            this.saveSummaryValues(id, values);
        } else if (type === 'checkpoint') {
            const content = Object.hasOwn(values, 'rawContent') ? values.rawContent : buildCheckpointContent(values);
            this.store.updateAggregate('checkpoint', id, { content, ...edited });
        } else if (type === 'long') {
            const content = Object.hasOwn(values, 'rawContent') ? values.rawContent : buildLongMemoryContent(values);
            this.store.updateAggregate('long', id, { content, ...edited });
        } else if (type === 'fact') {
            const legacy = this.store.current().longMemories.find(item => item.id === id && item.memoryKind !== 'facts');
            if (legacy) this.store.updateAggregate('long', id, { content: values.rawContent, ...edited });
            else {
                const subject = values.subject || '未分类';
                const category = values.category || '长期事实';
                const detail = values.detail || '无';
                if (this.store.updateFact(id, `【${subject}｜${category}】${detail}`) === null) {
                    notify('warning', '找不到这条事实的可编辑来源，草稿仍保留。');
                    return;
                }
            }
        } else if (type === 'keep') {
            if (!values.text) {
                notify('warning', 'KEEP 内容不能为空。');
                return;
            }
            const updates = {
                text: values.text,
                status: values.status,
                reason: values.status === 'active' ? '' : values.reason,
                evidence: values.status === 'active' ? '' : values.evidence,
                replacedBy: values.status === 'active' ? '' : values.replacedBy,
            };
            this.store.updateKeep(id, updates);
        }
        this.managerEditing = null;
        this.renderMessageMemories();
        this.renderManager();
    }

    async regenerate(type, id) {
        if (type === 'summary') return this.summarizer.summarizeMessage(id, { overwrite: true });
        if (type === 'checkpoint') {
            const item = this.store.current().checkpoints.find(entry => entry.id === id);
            return this.summarizer.enqueueForCurrentChat(() => this.summarizer.generateCheckpoint(item.startFloor, item.endFloor, { overwrite: true, allowMissing: true }));
        }
        if (this.regeneratingLongId) throw new Error('已有大总结正在重新生成，请等待完成');
        const item = this.store.current().longMemories.find(entry => entry.id === id);
        if (!item) throw new Error('未找到这份大总结，原记忆保留');
        const expected = JSON.stringify(item);
        this.regeneratingLongId = id; this.renderManager?.();
        try {
            return await this.summarizer.enqueueForCurrentChat(() => {
                if (JSON.stringify(this.store.current().longMemories.find(entry => entry.id === id)) !== expected) throw new Error('排队期间本段记忆已变化，原记忆保留');
                // Fixed range is authoritative. Older records may have no IDs,
                // stale IDs, or an incomplete source list; never shrink a Long
                // to whichever linked CP happens to remain.
                const checkpoints = this.store.current().checkpoints.filter(entry => isUsableMemory(entry)
                    && entry.startFloor >= item.startFloor && entry.endFloor <= item.endFloor).sort((a, b) => a.startFloor - b.startFloor);
                let next = item.startFloor;
                for (const checkpoint of checkpoints) {
                    if (checkpoint.startFloor !== next) throw new Error('本段来源小总结有缺口或重叠，未请求模型，原记忆保留');
                    next = checkpoint.endFloor + 1;
                }
                if (next !== item.endFloor + 1) throw new Error('本段来源小总结尚未完整，未请求模型，原记忆保留');
                return this.summarizer.generateLongMemory(checkpoints, { overwrite: true });
            });
        } finally {
            this.regeneratingLongId = null; this.renderManager?.();
        }
    }

    async importMergeFile(event) {
        const file = event.target.files?.[0]; event.target.value = '';
        if (!file || this.importingMemory || this.restoringServerMemory || this.uploadingMemory) return;
        this.importingMemory = true;
        const chatId = this.store.current().chatId, epoch = this.persistence?.epoch;
        const active = () => this.store.current().chatId === chatId && this.persistence?.epoch === epoch;
        try {
            if (!chatId || !this.persistence) throw new Error('请先打开要恢复的聊天');
            if (this.isMissingCheckpointBackfillActive() || this.backfill?.active || (this.summarizer.inFlight?.size || this.summarizer.pendingSummaries?.size)) throw new Error('请先停止维护队列，再导入');
            const inspected = inspectMemoryImport(JSON.parse(await file.text()), chatId, { assistants: getAssistantMessages(this.getChat()) });
            if (!active()) return;
            const prepared = await this.persistence.prepareRestore(chatId);
            if (!active()) return;
            const before = structuredClone(this.store.current());
            const digest = memoryContentDigest(before);
            if (!await this.showPluginDialog({
                title: '导入记忆 JSON',
                message: `文件与当前聊天匹配。\n${Object.entries(inspected.counts).map(([name, count]) => `${name}：${count}`).join('\n')}\n${inspected.warnings.join('\n')}\n确认后按此文件替换当前聊天记忆。`,
                confirmLabel: '确认导入',
            })) return;
            if (!active()) return;
            if (memoryContentDigest(this.store.current()) !== digest) throw new Error('确认期间当前记忆发生变化，请重新选择文件');
            const result = prepareMemoryImport(before, inspected);
            this.persistence.acceptRestoreBase(prepared);
            // Enqueue with restore intent; persistence checks this exact server
            // baseline again before writing and retains both sides on a race.
            this.summarizer.invalidateContext();
            this.store.replace(result.merged, 'memory import');
            this.store.syncMessages(this.getChat());
            this.lastMergeReport = null;
            const status = await this.persistence.flush(chatId);
            if (!active()) return;
            this.renderManager(); this.renderMessageMemories();
            this.setManagerActionStatus(status.state === 'confirmed' ? 'success' : 'warning', status.state === 'confirmed' ? '导入完成并已从服务器读回确认' : `导入尚未确认，已停止后续写入：${status.detail}`);
        } catch (error) { this.setManagerActionStatus('error', `导入未完成：${error.message}；请检查保存状态后重试`); }
        finally { this.importingMemory = false; }
    }

    destroy() {
        if (this.destroyed) return;
        this.clearBackgroundPreview();
        this.flushSettingInput();
        void this.saveInputApiKey();
        if (this.settingsDirty) void this.saveSettingsNow().catch(() => {});
        this.destroyed = true;
        this.clearCharacterSourcePreview();
        clearTimeout(this.saveNoticeTimer);
        for (const toast of this.noticeToasts ?? []) this.root.toastr?.clear?.(toast, { force: true });
        clearTimeout(this.settingsSaveTimer);
        clearTimeout(this.settingInputTimer);
        clearTimeout(this.apiKeySaveTimer);
        clearTimeout(this.modelListTimer);
        this.backfill?.cancel({ discard: true });
        this.cancelMissingCheckpointBackfill({ discard: true });
        this.controller.abort();
        if (this.wandFrame != null) this.root.cancelAnimationFrame(this.wandFrame);
        this.style?.remove();
        if (this.root[OWNER_KEY] === this) delete this.root[OWNER_KEY];
        this.chatObserver?.disconnect();
        if (this.generationLogFrame != null) this.root.cancelAnimationFrame(this.generationLogFrame);
        if (this.messageFrame != null) this.root.cancelAnimationFrame(this.messageFrame);
        if (this.managerFrame != null) this.root.cancelAnimationFrame(this.managerFrame);
        this.wandObserver?.disconnect();
        this.wandObserver = null;
        this.doc.getElementById(ROOT_ID)?.remove();
        this.doc.getElementById(CONFIG_ID)?.remove();
        this.doc.getElementById(WAND_CONTAINER_ID)?.remove();
        this.activeDialog?.remove();
        this.doc.querySelectorAll('.cache-memory-message').forEach(element => element.remove());
        this.doc.body.classList.remove('cache-memory-config-open');
        this.config = null;
        this.manager = null;
        this.managerRenderKey = null;
        this.managerRenderedPage = null;
    }
}
