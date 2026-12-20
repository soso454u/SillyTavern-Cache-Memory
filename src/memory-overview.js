import { INJECTION_MODES } from './defaults.js?v=1.27.70';
import { isTrackedActive } from './active-state.js?v=1.27.70';
import { collectKeepItems, isUsableMemory, projectLongFacts } from './continuity.js?v=1.27.70';
import { currentSummaryHealth, indexSummaries, memoryHealth, summaryForEntry } from './memory-store.js?v=1.27.70';
import { estimateTokenCount } from './injection-budget.js?v=1.27.70';

export { estimateTokenCount };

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

export function compactRanges(ranges) {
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

export function memoryOverviewStats(store, assistants, settings, { includeCollections = true } = {}) {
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
    const usableCount = entries.length - currentIssues.length;
    const generatedSummaries = entries.filter(entry => {
        const row = summaryForEntry(safeStore, entry, byFloor);
        return isUsableMemory(row);
    });
    const missingCheckpointRanges = checkpointRanges.filter(([start, end]) => !checkpoints.some(item => item.startFloor === start && item.endFloor === end));
    const missingLongRanges = longRanges.filter(([start, end]) => !longMemories.some(item => item.startFloor === start && item.endFloor === end));
    const issues = [];
    if (currentIssues.length) {
        issues.push(`Summary 待处理：${currentIssues.length} 层（${currentIssues.slice(0, 8).map(item => `第${shownFloor(item.floor)}层${item.isOpening ? '（开场白）' : ''}：${item.label}`).join('；')}）。`);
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
    const estimatedTokens = estimateTokenCount(injectionValue);
    const tokenBreakdown = { long: 0, checkpoint: 0, summary: 0, continuity: 0, other: 0 };
    for (const block of safeStore.injectionSnapshot?.blocks ?? []) {
        const group = block.type === 'long-story' ? 'long' : block.type === 'checkpoint' ? 'checkpoint'
            : block.type === 'summary-story' ? 'summary' : ['continuity', 'table', 'snapshot'].includes(block.type) ? 'continuity' : 'other';
        if (group !== 'other') tokenBreakdown[group] += estimateTokenCount(block.text);
    }
    // Include the wrapper and any unclassified legacy text in the total.
    const { long, checkpoint, summary, continuity } = tokenBreakdown;
    tokenBreakdown.other = Math.max(0, estimatedTokens - long - checkpoint - summary - continuity);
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
        summaries: { actual: usableCount, generated: generatedSummaries.length, expected: entries.length },
        checkpoints: { actual: checkpoints.length, expected: checkpointRanges.length },
        longMemories: { actual: longMemories.length, expected: longRanges.length },
        ...(includeCollections ? {
            activeLongFacts: projectLongFacts(safeStore).facts.filter(isTrackedActive).length,
            activeKeeps: collectKeepItems(safeStore).filter(isTrackedActive).length,
        } : {}),
        injectedCheckpoints: safeStore.injectionSnapshot?.blocks?.length ? blockCount : textCount,
        injectedLongMemories: safeStore.injectionSnapshot?.blocks?.length ? longBlockCount : longTextCount,
        injectedSummaries: (safeStore.injectionSnapshot?.blocks ?? []).filter(block => block.type === 'summary-story').length,
        injectedTables: (safeStore.injectionSnapshot?.blocks ?? []).filter(block => ['table', 'snapshot'].includes(block.type)).length,
        injectionExplanation: shortHistory
            ? `CP／Long 作为冻结前缀。本次请求用楼层摘要接续尚未覆盖的旧剧情，保留最近 ${settings.recentRawFloors} 层 char 正文。此处只统计冻结部分。`
            : rolling
            ? `最多发送最近 ${settings.recentRawFloors} 层 char 正文，开场白也计入此上限。更早剧情由长期总结／阶段总结和楼层摘要接续；缺少摘要时，旧正文仍会按上限省略。`
            : [!checkpoints.length ? (usableCount < checkpointInterval
            ? `当前仅有 ${usableCount} 条可用摘要，尚未凑齐 ${checkpointInterval} 层阶段总结；重新注入不会自动生成。`
            : '已有摘要但阶段总结尚未生成，可在概览补齐。')
            : !blockCount && !textCount ? '已有阶段总结尚未进入冻结快照；可手动重新注入，或等待原有发布边界。' : '', missingLongExplanation].filter(Boolean).join(' '),
        estimatedTokens, tokenBreakdown,
        recentBodyWindow: rolling ? `最多最近 ${settings.recentRawFloors} 层 char`
            : shortHistory ? `最近${settings.recentRawFloors}层 char（缺记忆时额外保留）` : '由 SillyTavern 上下文设置控制',
        storedSummaryRecords: Object.keys(safeStore.summaries).length,
        summaryDetails, aggregateDetails,
        repairExplanation: currentIssues.length ? '可点击「一键补全所有记忆」，从现有聊天正文生成缺少的摘要，再补齐阶段／长期总结。若补全失败，请在「模型接口」检查独立接口的连接测试，并在「高级生成设置 → 生成日志」查看原因。' : '',
        issues,
    };
}
