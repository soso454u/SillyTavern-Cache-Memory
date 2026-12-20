export const ROLLING_TOKEN_TARGET = 18000;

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

export function renderInjectionBlocks(blocks) {
    return blocks.length ? `<CACHE_MEMORY>\n${blocks.map(block => block.text).join('\n\n')}\n</CACHE_MEMORY>` : '';
}

// Only shorten labelled event prose. Dates, explicit details, quotes,
// current state and manual edits have no expendable token budget.
const LONG_SUMMARY_CHARS = 600;
const numericDate = text => text.replace(/(\d{4})年(\d{1,2})月(\d{1,2})日/gu, '$1/$2/$3');
const eventLine = /^(\s*(?:[-*] )?)关键事件[（(]([^）)]+)[）)][:：](.+)$/u;
const protectedFact = /从未|未曾|不知情|并不知|仍不知|尚不知|误以为|误认|未告知|不知晓|不知道|隐瞒|保密|承诺|约定|发誓|约好|禁止|拒绝|结婚|离婚|领证|去世|死亡|怀孕|确诊|签约|归还|转让|背叛|条件是|坦白|决裂|分手|撤销|纠正|取消|作废|失效|澄清|并非|实际上|违约|反悔|解除契约|失忆|遇害|阵亡|未获许可|未同意|仅有.{1,8}知情/u;
const turningPoint = /告知|得知|发现|知晓|透露|答应|同意|否认|否决|确认|决定|改变|要求|必须|不许|不能|尚未|第一次|首次|完成|交付|受伤|因此|于是|最终|导致|结果|商定|宣布|接受/u;
const pairs = new Map([['“', '”'], ['‘', '’'], ['「', '」'], ['『', '』'], ['（', '）'], ['(', ')'], ['"', '"']]);

// Do not break quotations, parenthetical conditions or unfinished fragments.
function sentences(text) {
    const parts = [], closing = [];
    let start = 0;
    for (let i = 0; i < text.length; i++) {
        const char = text[i];
        if (closing.at(-1) === char) closing.pop();
        else if (pairs.has(char)) closing.push(pairs.get(char));
        else if (!closing.length && '。！？'.includes(char) && !'。！？'.includes(text[i + 1])) {
            parts.push(text.slice(start, i + 1));
            start = i + 1;
        }
    }
    if (closing.length) return [];
    const tail = text.slice(start);
    if (tail.trim() && !/[。！？”」』]$/u.test(tail.trim())) return [];
    if (tail.trim()) parts.push(tail);
    return parts;
}

// Shorten metadata before omitting prose. Only consecutive, identical calendar
// dates with explicit clocks can share a day within one aggregate.
function compactLabels(lines) {
    let lastDay;
    return lines.map(line => {
        if (/^- 时间：/u.test(line) && !line.includes('年')) lastDay = undefined;
        if (/^(?:- 时间：|来源剧情区间：)\d{4}年/u.test(line)) {
            const compact = numericDate(line.replace(/^- 时间：/u, '').replace(/^来源剧情区间：/u, '时段：'))
                .replace(/\d{4}\/\d{1,2}\/\d{1,2} 周[一二三四五六日天] (?=\d{1,2}:\d{2})/gu, day => {
                    const repeated = lastDay === day;
                    lastDay = day;
                    return repeated ? '' : day;
                });
            if (!/\d{1,2}:\d{2}/u.test(compact)) lastDay = undefined;
            return compact;
        }
        return line.replace(/^\s*重要细节：/u, '  注：').replace(/^\s*核心原话：/u, '  引：');
    });
}

function* storyEvents(block, lines, summary) {
    const heading = summary ? lines.find(line => line.startsWith('标题：')) ?? '' : '';
    let inEvent = false;
    for (const [index, line] of lines.entries()) {
        let prefix, body, topic;
        if (summary) {
            if (line.startsWith('事件：')) inEvent = true;
            else if (/^\s*(?:原话|重要细节|核心原话|人物|地点|时间|标题|关键事件)[:：（]/u.test(line)) inEvent = false;
            if (!inEvent) continue;
            prefix = line.startsWith('事件：') ? '事件：' : '';
            body = line.slice(prefix.length);
            topic = heading;
        } else {
            const match = line.match(eventLine);
            if (!match) continue;
            prefix = match[1] + match[2] + '：';
            topic = match[2];
            body = match[3];
        }
        const parts = sentences(body);
        if (parts.length < 2) continue;
        yield { block, lines, index, prefix, parts, topic };
    }
}

function eventCandidates(event, facts, summary) {
    const terms = new Set([...event.topic.matchAll(/(?=([\u4e00-\u9fff]{2}))/gu)].map(match => match[1]));
    const ranked = event.parts.map((text, i) => {
        // A fact already told in prose may have been suppressed in the state list.
        const essential = protectedFact.test(text) || (summary && /不能|不许/u.test(text))
            || facts.some(row => text.includes(row.entity) && text.includes(row.value));
        let matches = 0;
        for (const term of terms) if (text.includes(term) && ++matches === 2) break;
        const position = i === event.parts.length - 1 ? 2 : i === 0 ? 1 : 0;
        const score = (turningPoint.test(text) ? 4 : 0) + matches * 1.5 + position
            + (summary ? 2 : 0) - Math.min(6, text.length / 13);
        return { event, i, essential, score };
    });
    // Keep at least one complete sentence per event or Summary paragraph.
    if (!ranked.some(part => part.essential)) {
        const best = ranked.reduce((a, b) => b.score > a.score ? b : a);
        best.essential = true;
    }
    return ranked.filter(part => !part.essential);
}

function protectedBlockIds(store) {
    const ids = new Set();
    const edited = row => row.manualEdited || row.status === 'manual-edited';
    for (const row of store.checkpoints) if (edited(row)) ids.add('checkpoint:' + row.id);
    for (const row of store.longMemories) if (edited(row)) ids.add('story:long:' + row.id);
    for (const row of Object.values(store.summaries)) {
        if (edited(row) || row.format !== 'structured') ids.add('summary:' + (row.messageId ?? row.floor));
    }
    return ids;
}

export function budgetRollingBlocks(blocks, store, tracked) {
    const full = renderInjectionBlocks(blocks);
    if (full.length <= ROLLING_TOKEN_TARGET) return blocks;
    let excess = estimateTokenCount(full) - ROLLING_TOKEN_TARGET;
    if (excess <= 0) return blocks;

    const protectedIds = protectedBlockIds(store);
    const facts = tracked.filter(row => !row.needsReview && row.value?.length >= 4);
    const candidates = [], changed = new Set(), edits = new Map();
    for (const block of blocks) {
        // The shared reading rules already anchor relative dates to their sources.
        if (block.type === 'continuity' && block.id !== 'continuity:reading-rules') {
            const text = block.text.replace(/（来源剧情(?:时间|区间)：[^）\n]*）(?=(?:（玩家明确设定）)?$)/gmu,
                anchor => numericDate(anchor.replace('；相对时间以来源为基准', '')));
            if (text !== block.text) {
                excess -= estimateTokenCount(block.text) - estimateTokenCount(text);
                edits.set(block, text.split('\n'));
            }
        }
        if (!block.coversHistory || protectedIds.has(block.id)) continue;
        const summary = block.type === 'summary-story';
        if (summary ? block.text.length < LONG_SUMMARY_CHARS : !['checkpoint', 'long-story'].includes(block.type)) continue;
        let lines = block.text.split('\n');
        if (!summary) {
            if (!lines.some(line => eventLine.test(line))) continue;
            lines = compactLabels(lines);
            excess -= estimateTokenCount(block.text) - estimateTokenCount(lines.join('\n'));
            edits.set(block, lines);
        }
        for (const event of storyEvents(block, lines, summary)) {
            for (const part of eventCandidates(event, facts, summary)) candidates.push(part);
        }
    }
    // Stable ties favour recent events. Selection never changes reading order.
    candidates.sort((a, b) => a.score - b.score);
    for (const { event, i } of candidates) {
        if (excess <= 0) break;
        if (!changed.has(event)) {
            excess -= estimateTokenCount(event.lines[event.index]) - estimateTokenCount(event.prefix + event.parts.join(''));
            changed.add(event);
        }
        excess -= estimateTokenCount(event.parts[i]) - 1;
        event.parts[i] = null;
    }
    for (const { block, lines, index, prefix, parts } of changed) {
        lines[index] = prefix + parts.map((text, i) => text ?? (parts[i - 1] === null ? '' : '…')).join('');
        edits.set(block, lines);
    }
    return blocks.map(block => edits.has(block) ? { ...block, text: edits.get(block).join('\n') } : block);
}
