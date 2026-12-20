import { hasAggregateContent, isUsableMemory } from './continuity.js?v=1.27.74';
import { indexSummaries, summaryForEntry } from './memory-store.js?v=1.27.74';
import { getSummaryEntries } from './opening-source.js?v=1.27.74';
import { summaryUserSource } from './summary-source.js?v=1.27.74';
import { chatInheritedThrough } from './utils.js?v=1.27.74';

export function needsSummary(entry, record, chat, getChat) {
    return !isUsableMemory(record) || Object.hasOwn(record, 'userSourceFingerprint')
        && record.userSourceFingerprint !== summaryUserSource(chat ?? getChat(), entry).fingerprint;
}

function missingRanges(items, interval, latestFloor) {
    // A frozen range stays present even after its sources change. Updating
    // existing ranges is a separate, explicit operation.
    const present = new Set(items.filter(item => Number.isInteger(item.startFloor) && Number.isInteger(item.endFloor) && isUsableMemory(item))
        .map(item => `${item.startFloor}:${item.endFloor}`));
    const ranges = [];
    for (let startFloor = 1; startFloor + interval - 1 <= latestFloor; startFloor += interval) {
        const endFloor = startFloor + interval - 1;
        if (!present.has(`${startFloor}:${endFloor}`)) ranges.push({ startFloor, endFloor });
    }
    return ranges;
}

export function checkpointsInRange(checkpoints, { startFloor, endFloor }) {
    return checkpoints.filter(item => item.startFloor >= startFloor && item.endFloor <= endFloor && isUsableMemory(item))
        .sort((a, b) => a.startFloor - b.startFloor);
}

export function nextUncoveredFloor(sources, startFloor) {
    let next = startFloor;
    for (const source of sources) {
        if (source.startFloor !== next) break;
        next = source.endFloor + 1;
    }
    return next;
}

export function planMissingMemories(store, settings, chat, { onlyLong = false, includeOpening = true, timeline, throughFloor = Infinity } = {}) {
    const entries = timeline?.entries ?? getSummaryEntries(chat);
    const latest = Math.min(throughFloor, Math.max(entries.at(-1)?.floor ?? 0, chatInheritedThrough(chat)));
    const latestFloor = onlyLong ? Math.max(latest, ...store.checkpoints.filter(isUsableMemory).map(row => row.endFloor)) : latest;
    const interval = Math.max(1, Number(settings.checkpointInterval) || 5);
    const longSpan = Math.ceil(Math.max(interval, Number(settings.longMemoryInterval) || 50) / interval) * interval;
    const longMemories = missingRanges(store.longMemories, longSpan, latestFloor);
    if (onlyLong) {
        // Long-only can use saved CPs even when the original replies are unloaded.
        const blockedLongMemories = [], ready = [];
        for (const range of longMemories) {
            const sources = checkpointsInRange(store.checkpoints, range);
            const next = nextUncoveredFloor(sources, range.startFloor);
            if (next !== range.endFloor + 1) blockedLongMemories.push({ ...range, missingFrom: next });
            else ready.push(range);
        }
        return { latestFloor, summaries: [], checkpoints: [], longMemories: ready, blockedLongMemories };
    }
    const { byFloor } = indexSummaries(store);
    const summaries = entries.filter(entry => entry.floor <= throughFloor && (includeOpening || !entry.isOpening)
        && needsSummary(entry, summaryForEntry(store, entry, byFloor), chat));
    return { latestFloor, summaries, checkpoints: missingRanges(store.checkpoints, interval, latestFloor), longMemories };
}

export function planMissingCheckpoints(store, interval, chat, entries = getSummaryEntries(chat)) {
    const latestFloor = Math.max(entries.at(-1)?.floor ?? 0, chatInheritedThrough(chat));
    const checkpoints = new Map();
    for (const item of store.current().checkpoints) {
        if (item.endFloor === item.startFloor + interval - 1 && !checkpoints.has(item.startFloor)) checkpoints.set(item.startFloor, item);
    }
    let byFloor, summaries;
    const candidates = [], blocked = [], existing = [];
    for (let startFloor = 1; startFloor + interval - 1 <= latestFloor; startFloor += interval) {
        const endFloor = startFloor + interval - 1;
        const range = { startFloor, endFloor };
        const checkpoint = checkpoints.get(startFloor);
        if (checkpoint && hasAggregateContent(checkpoint)) {
            existing.push({ ...range, checkpointId: checkpoint.id });
            continue;
        }
        byFloor ??= new Map(entries.map(entry => [entry.floor, entry]));
        summaries ??= new Map(store.currentSummaries(chat, entries).map(record => [record.floor, record]));
        const missingFloors = [];
        for (let floor = startFloor; floor <= endFloor; floor++) {
            const entry = byFloor.get(floor);
            const summary = summaries.get(floor);
            if (!summary || (entry && needsSummary(entry, summary, chat))) missingFloors.push(floor);
        }
        if (missingFloors.length) blocked.push({ ...range, missingFloors });
        else candidates.push(range);
    }
    return { interval, latestFloor, candidates, blocked, existing };
}

export function planCheckpointUpdates(store, ids, getChat) {
    const { checkpoints } = store.current();
    const selected = new Set(ids ?? checkpoints.filter(item => !isUsableMemory(item) || item.factCorrection).map(item => item.id));
    const ranges = checkpoints.filter(item => selected.has(item.id)).sort((a, b) => a.startFloor - b.startFloor);
    if (!ranges.length) return [];
    const available = new Set(store.currentSummaries(getChat()).map(item => item.floor));
    return ranges.map(({ id, startFloor, endFloor }) => {
        const missingFloors = [];
        for (let floor = startFloor; floor <= endFloor; floor++) {
            if (!available.has(floor)) missingFloors.push(floor);
        }
        return { id, startFloor, endFloor, missingFloors };
    });
}
