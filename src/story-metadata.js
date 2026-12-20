function cleanValue(value) {
    const cleaned = String(value ?? '')
        .replace(/<[^>]*>/g, ' ')
        .replace(/&nbsp;|&#160;/gi, ' ')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&amp;/gi, '&')
        .replace(/\s+/g, ' ')
        .replace(/^[\s:：|｜·—-]+|[\s|｜]+$/g, '')
        .trim();
    return /^(?:无|未知|未提供|不详|none|null|n\/a)[。.]?$/i.test(cleaned) ? '' : cleaned;
}

function lastTaggedValue(text, names) {
    const pattern = new RegExp(`<\\s*(?:${names.join('|')})(?:\\s[^>]*)?>([\\s\\S]*?)<\\s*\\/\\s*(?:${names.join('|')})\\s*>`, 'gi');
    return [...String(text ?? '').matchAll(pattern)].map(match => cleanValue(match[1])).filter(Boolean).at(-1) ?? '';
}

function plainText(value) {
    return String(value ?? '')
        .replace(/<\s*br\s*\/?\s*>/gi, '\n')
        .replace(/<\/?(?:p|div|section|article|li|tr|h[1-6])(?:\s[^>]*)?>/gi, '\n')
        .replace(/<\/[^>]+>/g, '\n')
        .replace(/<[^>]*>/g, ' ')
        .replace(/&nbsp;|&#160;/gi, ' ')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&amp;/gi, '&');
}

function lastLabeledValue(text, labels) {
    const alternatives = labels.join('|');
    const pattern = new RegExp(`(?:^|[\\n\\r|｜;；【\\[])[ \\t]*(?:${alternatives})[ \\t]*[:：][ \\t]*([^\\n\\r|｜;；】\\]]{1,100})`, 'gim');
    return [...plainText(text).matchAll(pattern)].map(match => cleanValue(match[1])).filter(Boolean).at(-1) ?? '';
}

function lastBracketValue(text, labels) {
    const pattern = new RegExp(`^\\s*\\[(?:${labels.join('|')})\\]\\s*\\r?\\n\\s*([^\\n\\r]{1,100})`, 'gim');
    return [...plainText(text).matchAll(pattern)].map(match => cleanValue(match[1])).filter(Boolean).at(-1) ?? '';
}

function lastExplicitTime(text) {
    const source = plainText(text);
    const patterns = [
        /(?:\d{4}\s*[年/.\-]\s*\d{1,2}\s*[月/.\-]\s*\d{1,2}\s*日?|\d{1,2}\s*月\s*\d{1,2}\s*日)\s*周[一二三四五六日天]\s*(?:上午|下午|晚上|凌晨|清晨|中午|傍晚)?\s*\d{1,2}\s*(?::|：|点)\s*\d{0,2}\s*分?/g,
        /(?:\d{4}\s*[年/.\-]\s*\d{1,2}\s*[月/.\-]\s*\d{1,2}\s*日?|\d{1,2}\s*月\s*\d{1,2}\s*日)\s*(?:上午|下午|晚上|凌晨|清晨|中午|傍晚)?\s*\d{1,2}\s*(?::|：|点)\s*\d{0,2}\s*分?/g,
        /(?:\d{4}\s*[年/.\-]\s*\d{1,2}\s*[月/.\-]\s*\d{1,2}\s*日?|\d{1,2}\s*月\s*\d{1,2}\s*日)(?:\s*周[一二三四五六日天])?/g,
        /(?:上午|下午|晚上|凌晨|清晨|中午|傍晚)?\s*\d{1,2}\s*(?::|：)\s*\d{2}/g,
    ];
    for (const pattern of patterns) {
        const matches = [...source.matchAll(pattern)].map(match => cleanValue(match[0])).filter(Boolean);
        if (matches.length) return matches.at(-1);
    }
    return '';
}

function lastStatusBarLocation(text) {
    const candidates = plainText(text).split(/[\n\r]+/).map(line => line.trim()).filter(Boolean);
    for (const line of candidates.reverse()) {
        const parts = line.split(/[|｜]/);
        if (parts.length < 2 || !lastExplicitTime(parts[0])) continue;
        const location = cleanValue(parts[1])
            .replace(/^(?:剧情地点|故事地点|Scene[ _-]?Location|Location|地点|场所)\s*[:：]\s*/i, '')
            .replace(/^[「『【\[]+|[」』】\]]+$/g, '')
            .trim();
        if (location) return location;
    }
    return '';
}

function sceneTimeFromHeading(text) {
    return plainText(text).split(/\r?\n/u).map(line => {
        const heading = line.trim().replace(/^[「【\[]/u, '');
        const time = lastExplicitTime(heading.split(/[|｜]/u, 1)[0]);
        return time && heading.startsWith(time) ? time : '';
    }).filter(Boolean).at(-1) ?? '';
}

export function extractStoryMetadata(message, { sceneOnly = false } = {}) {
    const text = String(message ?? '');
    const storyTime = lastTaggedValue(text, ['storytime', 'story_time', 'story-time', 'datetime', 'date', 'time'])
        || lastBracketValue(text, ['Story[ _-]?Time', '剧情时间', '故事时间', '日期', '时间'])
        || lastLabeledValue(text, ['剧情时间', '故事时间', 'Story[ _-]?Time', '日期', '时间'])
        || (sceneOnly ? sceneTimeFromHeading(text) : lastExplicitTime(text));
    const location = lastTaggedValue(text, ['location', 'place', 'scene_location', 'scene-location'])
        || lastBracketValue(text, ['Scene[ _-]?Location', 'Location', '剧情地点', '故事地点', '地点', '场所'])
        || lastLabeledValue(text, ['剧情地点', '故事地点', 'Scene[ _-]?Location', 'Location', '地点', '场所'])
        || lastStatusBarLocation(text);
    return { storyTime, location };
}

// Character panels and proposed next scenes are separate from the scene
// being summarized. Keep the older header convention for plain messages.
export function summaryTurnMetadata(message, narration, userText) {
    const full = String(message ?? '');
    const ignored = /<(choices|options|prewrite|status|character[-_]status|character[-_]panel)\b[^>]*>[\s\S]*?<\/\1\s*>/giu;
    const choices = [...full.matchAll(/<(choices|options)\b[^>]*>[\s\S]*?<\/\1\s*>/giu)].at(-1);
    const cleaned = full.replace(ignored, '');
    const header = (choices ? full.slice(0, choices.index) : full).replace(ignored, '');
    const selected = String(narration ?? '');
    const embedded = [...full.matchAll(/<(content|context)\b[^>]*>([\s\S]*?)<\/\1\s*>/giu)];
    const content = embedded.filter(block => block[1].toLowerCase() === 'content');
    const narrativeBlocks = selected !== full ? [selected] : (content.length ? content : embedded).map(block => block[2]);
    const prose = (narrativeBlocks.join('\n') || header).replace(ignored, '');
    const locations = new Set(narrativeBlocks.map(block => extractStoryMetadata(block.replace(ignored, '')).location).filter(Boolean));
    const user = extractStoryMetadata(String(userText ?? '').replace(ignored, ''), { sceneOnly: true });
    const scene = [...header.matchAll(/^\s*\[Scene\]\s*\r?\n\s*([^\n\r<]+)/gim)].at(-1)?.[1] ?? '';
    const explicitScene = lastTaggedValue(cleaned, ['scene_location', 'scene-location'])
        || lastBracketValue(cleaned, ['Scene[ _-]?Location', '剧情地点', '故事地点'])
        || lastLabeledValue(cleaned, ['Scene[ _-]?Location', '剧情地点', '故事地点']);
    return {
        storyTime: lastExplicitTime(scene.split(/[|｜]/u)[0])
            || extractStoryMetadata(full.replace(/<(choices|options|prewrite)\b[^>]*>[\s\S]*?<\/\1\s*>/giu, ''), { sceneOnly: true }).storyTime || user.storyTime,
        location: locations.size > 1 ? '' : extractStoryMetadata(prose).location || explicitScene || lastStatusBarLocation(scene)
            || extractStoryMetadata(header).location || user.location,
        locationSource: prose,
    };
}

export function locationFromNarration(value, narration) {
    const candidate = cleanValue(value);
    const text = plainText(narration).replace(/\s+/gu, '');
    return candidate.length >= 2 && candidate.length <= 100 && text.includes(candidate.replace(/\s+/gu, '')) ? candidate : '';
}

export function summarySourceWithMetadata(source, metadata) {
    const storyTime = cleanValue(metadata?.storyTime);
    const location = cleanValue(metadata?.location);
    const fields = [storyTime && `[StoryTime]\n${storyTime}`, location && `[Location]\n${location}`].filter(Boolean);
    const body = `[SUMMARY_SOURCE]\n${String(source ?? '')}`;
    return fields.length ? `[SOURCE_METADATA]\n${fields.join('\n')}\n\n${body}` : body;
}

export function storyMetadataRange(items) {
    const sorted = [...(items ?? [])].sort((left, right) => (Number(left.floor ?? left.startFloor) || 0) - (Number(right.floor ?? right.startFloor) || 0));
    const times = sorted.map(item => cleanValue(item.storyTime || item.storyStartTime || item.storyEndTime)).filter(Boolean);
    const endTimes = sorted.map(item => cleanValue(item.storyEndTime || item.storyTime || item.storyStartTime)).filter(Boolean);
    const locations = sorted.map(item => cleanValue(item.location || item.currentLocation)).filter(Boolean);
    return {
        storyStartTime: times[0] ?? '',
        storyEndTime: endTimes.at(-1) ?? '',
        currentStoryTime: endTimes.at(-1) ?? '',
        currentLocation: locations.at(-1) ?? '',
    };
}

export function storyTimeForEvidence(summaries, evidence) {
    const needle = String(evidence ?? '').trim();
    if (!needle) return '';
    return [...(summaries ?? [])].reverse().find(item => String(item.raw ?? item.event ?? '').includes(needle))?.storyTime ?? '';
}

// Read-only rendering helpers. Existing metadata extraction stays unchanged.
// A stage's end date is not the date of every event in that stage.
const relativeStoryTime = /(?:昨天|昨日|昨晚|昨夜|昨儿|前天|前日|前晚|大前天|今天|今日|今晚|今早|明天|明日|明晚|后天|前几[天日周]|[一二两三四五六七八九十百数几半\d]+(?:个)?(?:天|日|周|星期|月|年)(?:前|后)|上(?:周|星期|个月|月|年)|下(?:周|星期|个月|月|年)|yesterday|tomorrow|\b(?:days?|weeks?|months?|years?) ago\b)/iu;

export function storyTimeRangeLabel(start, end) {
    const first = cleanValue(start), last = cleanValue(end);
    return first && last ? (first === last ? first : first + ' 至 ' + last) : first ? '仅知起点 ' + first : last ? '仅知终点 ' + last : '';
}

export function calendarDate(value) {
    const source = cleanValue(value);
    if (/(?:至|~|～|[–—])\s*(?:\d{1,4}[年/.\-]|\d{1,2}日)/u.test(source)) return null;
    const match = source.match(/^(\d{4})\s*[年/.\-]\s*(\d{1,2})\s*[月/.\-]\s*(\d{1,2})(?:日)?(?=$|\s|周|[上下午晚晨傍凌])/u);
    if (!match) return null;
    const [, y, m, d] = match.map(Number);
    const date = new Date(0);
    date.setUTCFullYear(y, m - 1, d);
    if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return null;
    return date;
}

const dateLabel = date => [String(date.getUTCFullYear()).padStart(4, '0'), String(date.getUTCMonth() + 1).padStart(2, '0'), String(date.getUTCDate()).padStart(2, '0')].join('/');

export function anchorStoryTime(text, { time, start, end, always = false } = {}) {
    const value = String(text ?? '');
    const relative = relativeStoryTime.test(value);
    if (!relative && !always) return value;
    const exact = cleanValue(time);
    const range = storyTimeRangeLabel(start, end);
    if (!exact && !range) return value;
    const first = calendarDate(exact || start), last = calendarDate(exact || end);
    const day = first && last && dateLabel(first) === dateLabel(last) ? first : null;
    // Keep the original wording and evidence intact. Only resolve calendar
    // day offsets where a single source date is known; "几个月前" is not exact.
    const offsets = [
        [/大前天/u, -3, '大前天'], [/(?<!大)前天|前日|前晚/u, -2, '前天'],
        [/昨天|昨日|昨晚|昨夜|昨儿|yesterday/iu, -1, '昨天/昨晚'],
        [/今天|今日|今晚|今早/u, 0, '今天'], [/明天|明日|明晚|tomorrow/iu, 1, '明天'], [/后天/u, 2, '后天'],
    ];
    const resolved = day ? offsets.filter(([pattern]) => pattern.test(value)).map(([, offset, label]) => {
        const date = new Date(day); date.setUTCDate(date.getUTCDate() + offset);
        return label + '=' + dateLabel(date);
    }) : [];
    return value + '（' + (exact ? '来源剧情时间：' + exact : '来源剧情区间：' + range)
        + (relative ? '；相对时间以来源为基准' : '') + (resolved.length ? '；' + resolved.join('，') : '') + '）';
}
