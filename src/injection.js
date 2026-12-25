import { budgetRollingBlocks, renderInjectionBlocks } from './injection-budget.js?v=1.27.79';
import { mergeStateRows, pastStateSelector } from './injection-state.js?v=1.27.79';
import { characterTablesEnabled, selectedTableRecords, CHARACTER_TABLES, tableForRecord } from './character-tables.js?v=1.27.79';
import { INJECTION_MODES } from './defaults.js?v=1.27.79';
import { checkpointHistoricalFacts, collectKeepItems, formatKeepItems, formatLongFacts, isUsableMemory, projectLongFacts, readSection } from './continuity.js?v=1.27.79';
import { stripStructuredSections } from './summary-format.js?v=1.27.79';
import { hasLastingResult, isContinuityChange, isPriorityContinuityFact, isTrackedActive, isAtomicTrackedEntry, matchesTrackedFact, matchesTrackedHistory, matchesTrackedValue, pendingReward, projectActiveState, reconcileTrackedCheckpoint } from './active-state.js?v=1.27.79';
import { historyPublicationLimit } from './history-handoff.js?v=1.27.79';
import { stageStartLabel } from './opening-source.js?v=1.27.79';
import { storyReferenceTime, summaryStoryBlock } from './summary-source.js?v=1.27.79';
import { aggregateVersion } from './memory-store.js?v=1.27.79';
import { anchorStoryTime, storyDateIndex, storyTimeRangeLabel } from './story-metadata.js?v=1.27.79';

export function memoryReadingRules() { return '历史事件用于继承，不要求重演；当前结果以明确的新证据为准，任务完成与奖励领取分别判断。人物列表只是各场景出场索引，绝不代表共同在场或共同知情；逐人按实际目睹、听到、认出、被告知的证据确定知情范围。旁白、内心独白、私聊、他人秘密及未选中的备选剧情不自动成为角色知识；同伴关系、隔墙喊话或同时出场不证明知情。未证实知情的人不得写成已经知道或据此行动；仅在明确获悉后更新认知，区别见过外貌、知道称呼、认出真实身份。本聊天平行线的已确认玩家设定（包括明确未发生的经历）优先于矛盾的世界书／原线与角色误解，不得反转否定事实。以最后已知剧情时间及其后更晚的原文或玩家明确时间跳跃为基准；历史相对时间仅对应来源场景，不能按当前日期重新解释。按事件发生时间判断间隔，无法确定则不编造，不把过去数月或数年的旧事称作昨天。'; }

export function referenceSafeSnapshot(snapshot, store, sourceRows = []) {
    if (!snapshot) return snapshot;
    const rows = [...Object.values(store.summaries ?? {}).flatMap(row => row.stateChanges ?? []), ...Object.values(store.stateOverrides ?? {}), ...sourceRows]
        .filter(row => row.displayOnly || ['world-info','character-card'].includes(row.evidenceOrigin) || sourceRows.includes(row));
    if (!rows.length) return snapshot;
    const lines=new Set(rows.flatMap(row=>{const base=`${row.entity} · ${row.key}：${row.value}`;return [`- ${base}`,`- ${base}${row.condition?`；条件：${row.condition}`:''}${row.acquisition==='pending'?'（未领取）':''}`];}));
    const clean = text => String(text ?? '').split('\n').filter(line => {
        const bare = line.trim().replace(/（玩家明确设定）$/u, '');
        return !lines.has(bare) && !lines.has(bare.replace(/(?:（来源剧情(?:时间|区间)：[^\n]*）| \[\d{4}\/[^\]]+\]|（第\d+层）)$/u, ''));
    }).join('\n');
    let value=snapshot.value;
    const blocks=snapshot.blocks?.map(block=>{
        if(block.coversHistory)return block;
        const text=clean(block.text);if(text!==block.text)value=value.replace(block.text,text);return text===block.text?block:{...block,text};
    });
    // Legacy snapshots without block metadata: only the labelled table section.
    if(!blocks)value=String(value??'').replace(/\[CHARACTER_TABLES[^\n]*\n[\s\S]*?(?=\n\[|\n<\/CACHE_MEMORY>|$)/gu,clean);
    return value===snapshot.value?snapshot:{...snapshot,value,blocks};
}

// Original CP5 / Long50 coverage. Never inject all per-floor Summary Events.
const storyRangeLine = item => { const range = storyTimeRangeLabel(item.storyStartTime, item.storyEndTime); return range ? '来源剧情区间：' + range + '\n' : ''; };

export function historicalStoryBlocks(store, throughFloor, includeCP = true, floorOffset = 0) {
    const valid = item => isUsableMemory(item) && item.endFloor <= throughFloor;
    const meaningful = text => Boolean(text?.trim()) && !/^(?:无|无新增|none)[。.!]?$/iu.test(text.trim());
    const arcKeys = new Set();
    const arcs = store.longMemories.filter(valid).map(memory => ({ memory, story: readSection(memory.content, 'STORY_ARC') || (memory.memoryKind !== 'facts' ? stripStructuredSections(memory.content, hiddenSections) : '') }))
        .filter(row => {
            const key = JSON.stringify([row.memory.startFloor, row.memory.endFloor, row.story?.trim()]);
            if (!meaningful(row.story) || arcKeys.has(key)) return false; arcKeys.add(key); return true;
        });
    const result = arcs.map(({ memory, story }) => ({ id: `story:long:${memory.id}`, type: 'long-story', coversHistory: true,
        ...(memory.openingContentFingerprint ? { openingContentFingerprint: memory.openingContentFingerprint } : {}),
        startFloor: memory.startFloor, endFloor: memory.endFloor,
        text: `[LONG_STORY_${stageStartLabel(memory) + floorOffset}_${memory.endFloor + floorOffset}]\n${storyRangeLine(memory)}${story.trim()}` }));
    if (!includeCP) return result.sort((a, b) => a.startFloor - b.startFloor);
    const seen = new Set();
    for (const cp of store.checkpoints.filter(valid).sort((a, b) => a.startFloor - b.startFloor || a.endFloor - b.endFloor)) {
        const key = `${cp.startFloor}:${cp.endFloor}`;
        if (seen.has(key) || arcs.some(({ memory }) => memory.startFloor <= cp.startFloor && memory.endFloor >= cp.endFloor)) continue;
        seen.add(key);
        const story = readSection(cp.content, 'Stage Story') || readSection(cp.content, 'Events') || readSection(cp.content, 'Story So Far');
        // Every uncovered CP keeps its own place in the timeline, including old
        // cumulative formats. Remove repeated role sheets, never whole stages.
        const prose = stripStructuredSections(cp.content,
            [...hiddenSections, 'Characters', 'Current State', 'Secrets & Knowledge', 'Open Threads', 'Continuity Locks']);
        // Some very old CPs have no story field at all. Their only record is
        // retained as dated history instead of silently losing the whole range.
        const narrative = story || (meaningful(prose.replace(/^\s*\[CHECKPOINT\]\s*/iu, '')) ? prose
            : stripStructuredSections(cp.content, hiddenSections).replace(/\[(Characters|Current State|Secrets & Knowledge|Open Threads|Continuity Locks)\]/gu, '[历史记录 · $1]'));
        const block = { id: `checkpoint:${cp.id}`, type: 'checkpoint', startFloor: cp.startFloor, endFloor: cp.endFloor,
            coversHistory: Boolean(story || meaningful(prose.replace(/^\s*\[CHECKPOINT\]\s*/iu, ''))),
            ...(cp.openingContentFingerprint ? { openingContentFingerprint: cp.openingContentFingerprint } : {}),
            text: `[CHECKPOINT_${String(cp.id).split('-').at(-1)} | 第${stageStartLabel(cp) + floorOffset}–${cp.endFloor + floorOffset}层 · 历史剧情]\n${storyRangeLine(cp)}${narrative}` };
        if (meaningful(narrative.replace(/^\s*\[CHECKPOINT\]\s*/iu, ''))) result.push(block);
    }
    return result.sort((a, b) => a.startFloor - b.startFloor || a.endFloor - b.endFloor);
}

export function compactInjectionBlocks(blocks, store, { published = new Set(), compactPublished = false } = {}) {
    const through = Math.max(0, ...blocks.map(block => Number(block.endFloor) || 0));
    const rows = projectActiveState(store, through, { forMemory: true }).filter(row => !row.needsReview && row.category !== 'history');
    const facts = projectLongFacts(store, through).facts;
    const rendered = blocks.flatMap(block => block.text.split('\n').map(line => line.replace(/^\s*-\s*/, '')
        .replace(/^(?:ADD|REPLACE)\s+\S+(?:\s+\(supersedes [^)]+\))?:\s*/, '')));
    const seen = new Set(), wholeBlocks = new Set();
    return blocks.filter(block => {
        if (!['long', 'checkpoint'].includes(block.type)) return true;
        const key = JSON.stringify([block.type, block.startFloor, block.endFloor, block.text.replace(/^\[[^\n]+\]\n/, '')]);
        if (wholeBlocks.has(key) && (compactPublished || !published.has(block.id))) return false;
        wholeBlocks.add(key); return true;
    }).map(block => {
        const mutable = compactPublished || !published.has(block.id);
        let section = '', nestedCharacter = false;
        const lines = block.text.split('\n');
        const record = block.type === 'long' ? store.longMemories.find(item => `long:${item.id}` === block.id) : null;
        const text = lines.filter((line, index) => {
            const marker = line.match(/^\s*\[([^\]\n]+)\]\s*$/)?.[1];
            if (marker) { section = marker; nestedCharacter = false; return true; }
            const body = line.replace(/^\s*-\s*/, '').trim();
            if (section === 'Characters' && /^[^：:]+[：:]$/.test(body)) nestedCharacter = true;
            const delta = section === 'FACT_DELTA' ? body.match(/^(ADD|REPLACE)\s+(\S+)(?:\s+\(supersedes [^)]+\))?:\s*(.+)$/) : null;
            if (mutable && delta) {
                const update = record?.factUpdates?.find(item => item.id === delta[2] && item.text === delta[3]);
                // Only structured current state has a safe replacement identity.
                // Untyped facts may contain historical causes and stay intact.
                if (update && rows.some(row => row.kind === 'state' && matchesTrackedFact(update, row)
                    && row.evidence && matchesTrackedHistory(update.text, row)
                    && (rendered.some(text => matchesTrackedValue(text, row, row.value))
                        || !facts.some(fact => fact.status === 'active' && fact.id === update.id && fact.text === update.text)))) return false;
            }
            const current = ['Characters', 'Current State', 'Secrets & Knowledge', 'Open Threads', 'Continuity Locks'].includes(section);
            if (mutable && current) {
                const row = rows.find(item => matchesTrackedFact({ text: body }, item) || matchesTrackedHistory(body, item));
                if (row?.evidence && row.sourceFloor > block.endFloor
                    && (isAtomicTrackedEntry(body, row) || matchesTrackedHistory(body, row))
                    && (!isTrackedActive(row) || !matchesTrackedValue(body, row, row.value))) return false;
            }
            // Flat, complete entries only. A nested field or continuation needs
            // its surrounding context, even when its words match another entry.
            const complete = !lines[index + 1]?.trim() || /^\s*(?:-|\[)/.test(lines[index + 1]);
            const candidate = !nestedCharacter && /^-\s+/.test(line) && complete
                && (delta || section === 'KEEP' || current || ['Story So Far', 'Major Events', 'LONG_MEMORY'].includes(section));
            const factText = section === 'LONG_MEMORY' ? facts.find(item => body === `${item.id} | ${item.text}`)?.text : null;
            const key = (delta ? delta[3].trim() : factText ?? body.replace(/^(?:KEEP-\d+|fact-[^\s|]+)\s*\|\s*/i, ''))
                .replace(/\((completed|failed|cancelled)，仅作历史结果\)$/u, '($1，历史结果)');
            if (!candidate || !key) return true;
            if (mutable && seen.has(key)) return false;
            seen.add(key);
            return true;
        }).join('\n');
        return text === block.text ? block : { ...block, text };
    });
}
const checkpointModes = [INJECTION_MODES.ROLLING, INJECTION_MODES.CHECKPOINT_BOUNDARY, INJECTION_MODES.CHECKPOINT_SHORT_HISTORY, INJECTION_MODES.LONG_CHECKPOINT, INJECTION_MODES.LONG_CHECKPOINT_RECENT];
const hiddenSections = ['KEEP', 'RESOLVED_KEEP', 'SUPERSEDED_KEEP', 'STATE_RESOLUTIONS'];
const canonical = text => String(text).replace(/^\s*[-*•]\s*/u, '')
    .replace(/^(?:KEEP-\d+\s*\|\s*)+/iu, '')
    .replace(/^【([^｜】]+)｜([^】]+)】/u, '$1 · $2：').replace(/（设定纠正，以此为准）$/u, '').replace(/\s+/gu, ' ').trim();

function continuityLine(row) {
    if (row.category !== 'milestone') return `${row.entity} · ${row.key}：${row.value}`;
    // Older milestone values sometimes include a separate unfinished step.
    // Leave it in its dated story without promoting it to durable history.
    const provisional = /^(?:(?:拨片|开关|电源)?(?:尚|还)?未(?:扳|开启|安装|接通)|(?:\S{0,12})待(?:取|安装|试用|启动))$/u;
    if (/(?:方案已定|计划已定)$/u.test(row.key) && /待(?:取|安装|试用|启动)/u.test(row.value)) return '';
    const value = row.value.split(/[；;]/u).map(part => part.trim()).filter(part => !provisional.test(part)).join('；');
    return value ? `${row.entity} · ${row.key}：${value}` : '';
}

// One read-only projection for strict boundary publication and non-strict mode.
// Old CPs and Longs stay in the store; only uncovered durable facts are sent.
// Publish only real enduring/relevant deltas. Never turn routine temporary
// states into an ever-growing role sheet in the cache prompt.
export function relevantSnapshotRows(store, throughFloor, tracked = projectActiveState(store, throughFloor, { forMemory: true })) {
    const durable = /^(?:identity|relationship|knowledge|skill|attribute|reward|history|personality|preference)$/u;
    const important = /(?:伤|疾病|毒|昏迷|限制|禁令|身份|关系|认知|秘密|调查|证据|能力|技能|等级|积分|点数|余额|股份|股权|债务|契约|承诺|禁忌|任务|计划|线索|物品归属|监控|药效|影响|危险|异能)/u;
    const trivialDone = /(?:行李箱密码|便签位置|便利贴位置|临时站位|当前姿势|普通衣着|已成功开箱|已收拾完毕)/u;
    return tracked.filter(item => {
        if (item.needsReview || !isTrackedActive(item) || (item.category === 'history' && !isPriorityContinuityFact(item)) || isContinuityChange(item)) return false;
        if (item.kind === 'thread') return !/^(?:普通消息|随手问候|等待回复)$/u.test(item.key);
        if (trivialDone.test(item.key + item.value) && item.lifetime === 'temporary') return false;
        return durable.test(item.category ?? '') || important.test(item.key + ' ' + item.value);
    });
}

function anchoredStateLine(row, text) {
    return anchorStoryTime(text, { time: row.sourceStoryTime, start: row.sourceStoryStartTime,
        end: row.sourceStoryEndTime, always: isPriorityContinuityFact(row) || row.category === 'milestone' });
}

function hasSameNarrativeFact(row, lines) {
    const value = canonical(row.value).replace(/[。！？]$/u, '');
    if (value.length < 4) return false;
    const subject = canonical(row.entity);
    return lines.some(line => {
        const fact = line.replace(/^(?:事件|当前状态)[:：]\s*/u, '').replace(/[。！？]$/u, '');
        const exact = [subject + value, subject + '：' + value, canonical(continuityLine(row))].includes(fact);
        return exact && !row.condition && row.acquisition !== 'pending';
    });
}

// Selection is frozen with the existing publication boundary, never per turn.
export function tableMemoryInjectionRows(store, through, narrative = '', settings) {
    const current=projectActiveState(store,through);
    const recent=new Set(current.filter(row=>row.category==='appearance'&&!row.needsReview&&row.sourceFloor>through-5).map(row=>row.entity));
    const critical=row=>row.kind==='thread'||['relationship','knowledge','effect','restriction'].includes(row.category)
        || /伤|疾病|毒|昏迷|限制|禁令|债务|契约|承诺|禁忌|线索|监控|药效|危险/u.test(row.key);
    const printed=narrative.split(/[。！？\n]/u).map(canonical),seen=new Set();let budget=2400;
    const candidates=relevantSnapshotRows(store,through);
    return (settings?selectedTableRecords(candidates,settings):candidates).filter(row => !isPriorityContinuityFact(row)).filter(critical)
        .filter(row=>row.kind==='thread'||!recent.size||recent.has(row.entity)||(row.actors??[]).some(name=>recent.has(name)))
        .sort((a,b)=>Number(b.kind==='thread')-Number(a.kind==='thread')||(b.sourceFloor||0)-(a.sourceFloor||0)||a.id.localeCompare(b.id))
        .filter(row=>{
            const key = JSON.stringify([row.entity, row.key, row.value, row.condition, row.acquisition].map(canonical));
            const value = canonical(row.value);
            if(seen.has(key)||value.length>=4&&printed.some(line=>line.includes(canonical(row.entity))&&line.includes(value)
                &&(!row.condition||line.includes(canonical(row.condition)))
                &&(row.acquisition!=='pending'||/未领取|尚未领取|未领/.test(line))))return false;
            const size=row.entity.length+row.key.length+row.value.length+(row.condition?.length||0);
            if(size>budget)return false;budget-=size;seen.add(key);return true;
        }).slice(0,8);
}

function freezeStorySources(blocks, store) {
    const checkpoints = new Map(store.checkpoints.map(record => [`checkpoint:${record.id}`, record]));
    const longs = new Map(store.longMemories.map(record => [`story:long:${record.id}`, record]));
    for (const block of blocks) {
        if (!block.coversHistory) continue;
        const checkpoint = checkpoints.get(block.id);
        const long = longs.get(block.id);
        if (checkpoint) {
            block.sourceVersions = { ...checkpoint.sourceVersions };
            block.missingFloors = [...(checkpoint.missingFloors ?? [])];
        } else if (long) {
            const cpSources = store.checkpoints.filter(record => isUsableMemory(record)
                && record.startFloor >= long.startFloor && record.endFloor <= long.endFloor
                && !(record.createdAt && long.createdAt && record.createdAt > long.createdAt)
                && long.checkpointVersions?.[record.id] === aggregateVersion(record));
            block.sourceVersions = Object.assign({}, ...cpSources.map(record => record.sourceVersions),
                long.memoryKind === 'facts' ? long.sourceVersions : undefined);
        }
    }
}

export function currentInjectionBlocks(store, settings, mode = settings.injectionMode) {
    if (settings.sourceOnlyFacts?.length) {
        const keys=new Set(settings.sourceOnlyFacts.map(row=>JSON.stringify([row.kind,row.entity,row.key,row.value])));
        const filter=rows=>(rows??[]).filter(row=>!keys.has(JSON.stringify([row.kind,row.entity,row.key,row.value])));
        store={...store,summaries:Object.fromEntries(Object.entries(store.summaries).map(([id,row])=>[id,{...row,stateChanges:filter(row.stateChanges)}])),
            stateOverrides:Object.fromEntries(Object.entries(store.stateOverrides??{}).filter(([,row])=>filter([row]).length))};
    }
    const floorOffset = settings.summaryFloorOffset ?? (Object.values(store.summaries ?? {}).some(row => row.floor === 0) ? 1 : 0);
    const useCP = checkpointModes.includes(mode);
    const rolling = mode === INJECTION_MODES.ROLLING;
    const completed = settings.injectionFloor ?? Math.max(0,
        ...Object.values(store.summaries ?? {}).filter(isUsableMemory).map(row => row.floor),
        ...store.checkpoints.filter(isUsableMemory).map(row => row.endFloor),
        ...store.longMemories.filter(isUsableMemory).map(row => row.endFloor));
    const shortHistory = mode === INJECTION_MODES.CHECKPOINT_SHORT_HISTORY;
    const limit = rolling || shortHistory ? Math.max(0, settings.inheritedThrough ?? 0, completed - settings.recentRawFloors)
        : settings.historyHandoff ? historyPublicationLimit(store, isUsableMemory) : Infinity;
    const eligible = item => isUsableMemory(item) && item.endFloor <= limit;
    const latest = useCP ? store.checkpoints.filter(eligible)
        .sort((a, b) => a.endFloor - b.endFloor || a.startFloor - b.startFloor).at(-1) : null;
    const through = rolling ? limit : Math.max(latest?.endFloor || 0, ...store.longMemories.filter(eligible).map(row => row.endFloor), 0);
    // One CP5/Long50 story per uncovered range; never all per-floor Summary.
    const blocks = historicalStoryBlocks(store, through, useCP, floorOffset);
    if (shortHistory) freezeStorySources(blocks, store);
    if (rolling) {
        const covered = floor => blocks.some(block => block.coversHistory && block.startFloor <= floor && block.endFloor >= floor);
        const seen = new Set();
        for (const row of Object.values(store.summaries ?? {}).filter(isUsableMemory).sort((a, b) => a.floor - b.floor)) {
            if (!Number.isInteger(row.floor) || row.floor < 0 || row.floor > limit || covered(row.floor) || seen.has(row.floor)) continue;
            if (row.floor === 0 && (completed < settings.recentRawFloors && !settings.inheritedThrough
                || blocks.some(block => block.openingContentFingerprint && block.openingContentFingerprint === row.sourceContentFingerprint))) continue;
            const block = summaryStoryBlock(row, floorOffset);
            if (!block) continue;
            seen.add(row.floor);
            blocks.push(block);
        }
        blocks.sort((a, b) => a.startFloor - b.startFloor || a.endFloor - b.endFloor);
    }
    // Old CPs contain repeated role sheets in addition to plot. Keep their
    // latest current context once, alongside ALL uncovered stage stories.
    if (latest) {
        const names = [...(readSection(latest.content, 'Stage Story') ? ['Story So Far'] : []),
            'Characters', 'Current State', 'Secrets & Knowledge', 'Open Threads', 'Continuity Locks']
            .filter(name => { const text = readSection(latest.content, name); return text && !/^(?:无|none)[。.]?$/iu.test(text.trim()); });
        const projected = names.length ? reconcileTrackedCheckpoint(latest.content, store, through, latest.startFloor) : '';
        const latestStory = canonical(blocks.find(block => block.id === `checkpoint:${latest.id}`)?.text ?? '');
        const contextNames = names.length ? [...new Set([...names,
            'Characters', 'Current State', 'Secrets & Knowledge', 'Open Threads', 'Continuity Locks'])] : [];
        const context = contextNames.flatMap(name => {
            // Keep the original historical causes, but reconcile current fields
            // against explicit results. Do not append a new role sheet to a
            // story-only CP or add repeated historical task rows here.
            const text = readSection(name === 'Story So Far' ? latest.content : projected, name);
            return text && !/^(?:无|none)[。.]?$/iu.test(text.trim()) && !latestStory.includes(canonical(text)) ? [`[${name}]\n${text}`] : [];
        });
        if (context.length) blocks.push({ id: 'legacy:latest-context', type: 'legacy-context', startFloor: latest.startFloor,
            endFloor: latest.endFloor, text: '[LEGACY_CONTEXT]\n' + storyRangeLine(latest) + context.join('\n') });
    }
    const projection = projectLongFacts(store, through, { includeTracked: 'existing' });
    const tracked = projectActiveState(store, through, { forMemory: true });
    // Player source may be removed by lastUserOnly even in the recent raw
    // window. Publish core facts through the available Rolling floor; frozen
    // modes continue to respect their existing publication boundary.
    const prioritySource = rolling && completed > through ? projectActiveState(store, completed, { forMemory: true }) : tracked;
    const priorityIds = new Set(settings.activeStateEnabled !== false
        ? [...tracked, ...prioritySource].filter(row => !row.needsReview && isPriorityContinuityFact(row)).map(row => row.id) : []);
    const priorityById = new Map(prioritySource.map(row => [row.id, row]));
    const trackedById = new Map(tracked.map(row => [row.id, row]));
    // A newer value in the raw window supersedes an older current-state line.
    // The raw turns still carry the update; don't publish those summaries early.
    const superseded = new Set();
    for (const row of prioritySource) {
        const old = trackedById.get(row.id);
        if (old && !row.needsReview && row.sourceFloor > through && (row.value !== old.value
            || row.status !== old.status || row.condition !== old.condition || row.acquisition !== old.acquisition))
            superseded.add(row.id);
    }
    const currentTrackedValue = row => !superseded.has(row.id) && !projection.facts.some(fact => fact.status === 'active'
        && fact.floor > row.sourceFloor && (fact.stateId === row.id || isAtomicTrackedEntry(fact.text, row))
        && !matchesTrackedValue(fact.text, row, row.value));
    const priority = prioritySource.filter(row => priorityIds.has(row.id) && !row.needsReview && isTrackedActive(row) && row.acquisition !== 'pending');
    const displayedStates = new Map();
    // Tables are optional, separately labelled, and frozen at the same CP/Long
    // boundary. Never append their rows into Summary, CP or Long prose.
    if (characterTablesEnabled(store, settings)) {
        const records = selectedTableRecords(tableMemoryInjectionRows(store, through, blocks.map(block=>block.text).join('\n'),settings).filter(row => !priorityIds.has(row.id) && currentTrackedValue(row)), settings);
        const tables = CHARACTER_TABLES.flatMap(table => {
            const lines = records.filter(row => tableForRecord(row) === table.key).map(row => {
                displayedStates.set(row.id, row);
                return '- ' + anchoredStateLine(row, `${row.entity} · ${row.key}：${row.value}${row.condition ? `；条件：${row.condition}` : ''}${pendingReward(row) ? '（未领取）' : ''}`);
            });
            return lines.length ? [`【${table.label}】`, ...lines] : [];
        });
        if (tables.length) blocks.push({ id: 'tables:current', type: 'table', startFloor: through, endFloor: through,
            text: `[CHARACTER_TABLES | 截至第${through + floorOffset}层]\n${tables.join('\n')}` });
    }
    const printed = blocks.map(row => row.text).join('\n');
    const narrativeFacts = blocks.filter(block => block.coversHistory)
        .map(block => ({ endFloor: block.endFloor, lines: block.text.split(/\n|(?<=[。！？])/u).map(canonical) }));
    const alreadyWritten = row => narrativeFacts.some(block => block.endFloor >= row.sourceFloor && hasSameNarrativeFact(row, block.lines));
    const seen = new Set(printed.split('\n').map(canonical));
    const uncovered = text => {
        const key = canonical(text);
        if (!key || seen.has(key)) return false;
        seen.add(key); return true;
    };
    if (priority.length) {
        const lines = priority.map(row => {
            displayedStates.set(row.id, row);
            const base = continuityLine(row) + (row.condition ? `；条件：${row.condition}` : '');
            uncovered(base); // suppress exact older duplicates in the Long/KEEP projection
            return '- ' + anchoredStateLine(row, base) + (row.playerEstablished ? '（玩家明确设定）' : '');
        });
        blocks.push({ id: 'continuity:player-facts', type: 'continuity', startFloor: through, endFloor: through,
            text: '[CONFIRMED_CONTINUITY_FACTS | 当前平行线的长期边界、已确认经历及明确知情范围]\n' + lines.join('\n') });
    }
    const summaries = Object.values(store.summaries ?? {}).filter(row => isUsableMemory(row) && row.floor <= completed);
    const times = [
        ...summaries.map(row => ({ floor: row.floor, time: storyReferenceTime(row) })),
        ...[...store.checkpoints, ...store.longMemories].filter(row => isUsableMemory(row) && row.endFloor <= completed && (row.currentStoryTime || row.storyEndTime))
            .map(row => ({ floor: row.endFloor, time: row.currentStoryTime || row.storyEndTime })),
    ].filter(row => row.time && !/^(?:无|未知|不详|none|null)[。.]?$/iu.test(row.time.trim())).sort((a, b) => b.floor - a.floor);
    const latestTime = times[0];
    const compact = rolling && settings.compactRollingMemory !== false;
    const correctedHistory = row => row.category === 'milestone' && (row.playerCorrection || row.manual && row.history.length);
    const continuity = tracked.filter(row => !priorityIds.has(row.id) && isContinuityChange(row) && !row.needsReview
        && (isTrackedActive(row) || correctedHistory(row)) && currentTrackedValue(row));
    const relevant = !['advanced', 'ensemble'].includes(store.summaryMode) && settings.activeStateEnabled !== false
        ? relevantSnapshotRows(store, through, tracked).filter(row => !priorityIds.has(row.id) && currentTrackedValue(row) && !alreadyWritten(row)) : [];
    for (const row of relevant) displayedStates.set(row.id, row);
    const rows = compact ? mergeStateRows(relevant) : relevant;
    const pastRows = new Set(compact ? [...continuity, ...rows].filter(pastStateSelector(summaries, latestTime)) : []);
    const trackedLine = row => continuityLine(row) + (pendingReward(row) ? '（尚未领取）' : '')
        + (row.condition ? `；条件：${row.condition}` : '');
    for (const [historical, id, heading] of [
        [true, 'continuity:history', '[CONFIRMED_HISTORY | 已确认经历，缺记不等于未发生]'],
        [false, 'continuity:current', '[CURRENT_CONTINUITY | 截至此处已确认的持续状态]'],
    ]) {
        const lines = continuity.filter(row => !pastRows.has(row) && (row.category === 'milestone') === historical)
            .map(row => {
                const line = continuityLine(row);
                if (line) displayedStates.set(row.id, row);
                return line && anchoredStateLine(row, correctedHistory(row) ? line + '（设定纠正，以此为准）' : line);
            }).filter(Boolean).filter(line => {
                // An identical value in dated history does not say it is still current.
                const newText = uncovered(line);
                return !historical || newText;
            });
        if (lines.length) blocks.push({ id, type: 'continuity', startFloor: through, endFloor: through,
            text: heading + '\n' + lines.map(line => '- ' + line).join('\n') });
    }
    if (pastRows.size) {
        const lines = Array.from(pastRows, row => {
            displayedStates.set(row.id, row);
            const line = trackedLine(row);
            const dated = anchorStoryTime(line, { time: row.sourceStoryTime, start: row.sourceStoryStartTime,
                end: row.sourceStoryEndTime, always: true });
            return dated !== line ? dated : line + `（第${row.sourceFloor + floorOffset}层）`;
        }).filter(uncovered);
        if (lines.length) blocks.push({ id: 'continuity:past', type: 'continuity', startFloor: through, endFloor: through,
            text: '[PAST_STATE | 仅为当时记录，年龄、职务和进度以较新证据为准，勿推定已完成或失效]\n' + lines.map(line => '- ' + line).join('\n') });
    }
    if (rows.length) {
        const lines = rows.filter(row => !pastRows.has(row)).map(row => anchoredStateLine(row, trackedLine(row))).filter(uncovered);
        if (lines.length) blocks.push({ id: 'continuity:tracked', type: 'continuity', startFloor: through, endFloor: through,
            text: `[TRACKED_STATE | 截至第${through + floorOffset}层]\n${lines.map(line => '- ' + line).join('\n')}` });
    }
    const tableIds = characterTablesEnabled(store,settings) ? new Set(tracked.filter(row=>!isContinuityChange(row)).map(row=>row.id)) : new Set();
    const oldEraIds = new Set(tracked.filter(row => row.previousEra).map(row => row.id));
    const facts = projection.facts.filter(row => !row.stateId || (!tableIds.has(row.stateId) && !oldEraIds.has(row.stateId) && !superseded.has(row.stateId)))
        .filter(row => row.status === 'active'
        || row.status === 'superseded' && /(?:永久|不可逆|终身|失去.{0,8}(?:右臂|左臂|双腿|视力)|摧毁|重大损失|重大债务)/u.test(row.text))
        .filter(fact => {
            const state = displayedStates.get(fact.stateId);
            if (priorityIds.has(fact.stateId) && (state && matchesTrackedValue(fact.text, state, state.value)
                || (priorityById.has(fact.stateId) && (matchesTrackedHistory(fact.text, priorityById.get(fact.stateId)) || !isTrackedActive(priorityById.get(fact.stateId)))))) return false;
            return (!state || !matchesTrackedValue(fact.text, state, state.value)) && uncovered(fact.text);
        }).map(row => {
            // Free-text plans in old Long records have no stable state ID.
            // Their status was recorded at that floor and may need newer evidence.
            const date = !row.stateId && !row.asOfFloor && /(?:尚未|仍有效|目前|当前)/u.test(row.text) ? `截至第${row.floor}层：` : '';
            const source = priorityById.get(row.stateId) ?? trackedById.get(row.stateId);
            return '- ' + row.id + ' | ' + date + anchorStoryTime(row.text, { time: source?.sourceStoryTime || row.sourceStoryTime,
                start: source?.sourceStoryStartTime || row.storyStartTime, end: source?.sourceStoryEndTime || row.storyEndTime, always: Boolean(source?.sourceStoryTime || row.sourceStoryTime) });
        });
    if (latest && !readSection(latest.content, 'Stage Story')) {
        for (const text of checkpointHistoricalFacts(store, through, printed)) if (uncovered(text)) facts.push('- ' + text);
        // Preserve lasting settlement results once when separating legacy CP
        // history from its current fields; ordinary finished actions stay out.
        for (const row of tracked.filter(row => !row.previousEra && !row.needsReview && !isTrackedActive(row) && hasLastingResult(row))) {
            const text = `${row.entity} · ${row.key}：${row.value}`;
            if (uncovered(text)) facts.push(`- ${text}（已结束，长期结果）`);
        }
    }
    // Legacy Long formats may contain important durable history.
    for (const memory of projection.legacy) {
        const lines = stripStructuredSections(memory.content, hiddenSections).split('\n');
        for (const line of lines) if (line.trim() && !/^\s*\[/.test(line) && uncovered(line)) facts.push('- ' + anchorStoryTime(line.trim(), { start: memory.storyStartTime, end: memory.storyEndTime }));
    }
    if (facts.length) blocks.push({
        id: 'long:current-facts', type: 'long', startFloor: 1, endFloor: through,
        text: '[LONG_MEMORY]\n' + facts.join('\n')
    });
    const keepThrough = Math.max(through, ...Object.values(store.summaries ?? {}).filter(isUsableMemory).map(row => row.floor), 0);
    const keeps = collectKeepItems(store, keepThrough).filter(row => row.status === 'active' && uncovered(row.text));
    const formatted = formatKeepItems(keeps);
    if (formatted !== '无') blocks.push({
        id: 'keep:active', type: 'keep', startFloor: 0, endFloor: through,
        keepIds: keeps.map(row => row.id), text: '[KEEP]\n' + formatted
    });
    if (blocks.length) {
        blocks.push({ id: 'continuity:reading-rules', type: 'continuity', startFloor: through, endFloor: through,
            text: '[STORY_TIME_REFERENCE]\n' + (latestTime ? `最后已知剧情时间（截至第${latestTime.floor + floorOffset}层）：${latestTime.time}。\n` : '最后已知剧情时间：未知。\n')
                + storyDateIndex(blocks, latestTime?.time) + memoryReadingRules() });
    }
    return compact ? budgetRollingBlocks(blocks, store, tracked) : blocks;
}

export { renderInjectionBlocks };

export function buildInjection(store, settings) {
    if (!settings.enabled || settings.injectionMode === INJECTION_MODES.NONE) return '';
    if (settings.strictCacheMode || settings.injectionMode === INJECTION_MODES.CHECKPOINT_SHORT_HISTORY) return referenceSafeSnapshot(store.injectionSnapshot,store,settings.sourceOnlyFacts)?.value ?? '';
    const blocks = currentInjectionBlocks(store, settings);
    return renderInjectionBlocks(blocks, store);
}
