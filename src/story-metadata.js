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

// Preserve the source spelling. Never borrow a missing year from the system clock.
const datePart = /(?:[零〇一二三四五六七八九\d]{4}\s*年\s*)?[零〇一二两三四五六七八九十\d]{1,3}\s*月\s*[零〇一二两三四五六七八九十\d]{1,3}\s*[日号]|\d{4}\s*[/.\-]\s*\d{1,2}\s*[/.\-]\s*\d{1,2}(?:日|号)?|(?:0?[1-9]|1[0-2])\/(?:[12]\d|3[01]|0?[1-9])/u;
const weekday = /(?:周|星期|礼拜)[一二三四五六日天]/u;
const day = /(?:次日|翌日|第二天|当日|当天|当晚|次晨|今早|今晚)/u;
const period = /(?:凌晨|黎明|清晨|早晨|早上|上午|正午|中午|午后|下午|黄昏|傍晚|入夜|夜里|夜晚|晚上|深夜|半夜|午夜|早饭后|早餐后|午饭后|午餐后|晚饭后|晚餐后|晚饭时|晚餐时|饭后)/u;
const clock = /(?:(?:[01]?\d|2[0-3])[:：][0-5]\d|(?:[01]?\d|2[0-3]|[零〇一二两三四五六七八九十]{1,3})点(?:半|一刻|三刻|多|整|(?:[0-5]?\d|[零〇一二三四五六七八九十]{1,3})分)?)/u;
const separator = '[ \\t]*(?:[,，·][ \\t]*)?';
const weekPart = '(?:[（(]?' + weekday.source + '[）)]?)';
const timePart = '(?:' + period.source + '(?:[ \\t]*' + clock.source + ')?|' + clock.source + ')';
const dated = new RegExp('(?:' + datePart.source + ')(?:' + separator + weekPart + ')?', 'u');
const naturalTime = new RegExp('(?:(?:' + dated.source + '|' + weekPart + '|' + day.source + ')(?:' + separator + timePart + ')?|' + timePart + ')', 'gu');
const clockOnly = new RegExp('^(?:' + weekPart + separator + ')?(' + timePart + ')$', 'u');
const sceneDate = new RegExp('^(' + dated.source + ')(?:' + separator + '(' + timePart + '))?$', 'u');

export function needsStoryDate(time) {
    const saved = cleanValue(time);
    return !saved || clockOnly.test(saved);
}

// A saved clock is evidence too. Never replace it with a different scene's clock.
export function withSceneDate(time, source) {
    const saved = cleanValue(time);
    const match = cleanValue(source).match(sceneDate);
    if (!match || !parsedDate(match[1], false)) return saved;
    if (!saved) return match[0];
    const clock = saved.match(clockOnly)?.[1];
    if (!clock || (match[2] && match[2] !== clock)) return saved;
    const week = saved.match(weekday)?.[0];
    if (week && week !== match[1].match(weekday)?.[0]) return saved;
    return match[2] ? match[0] : match[1] + ' ' + clock;
}

function numberText(text) {
    const digits = text.replace(/〇/gu, '零').replace(/两/gu, '二')
        .replace(/[零一二三四五六七八九]/gu, digit => '零一二三四五六七八九'.indexOf(digit));
    return digits.replace(/(\d?)十(\d?)/gu, (_, tens, units) => (tens || '1') + (units || '0'));
}

function parsedDate(value, requireYear = true) {
    const match = numberText(value).match(/^(?:(\d{4})\s*[年/.\-]\s*)?(\d{1,2})\s*[月/.\-]\s*(\d{1,2})(?!\d)/u);
    if (!match || (requireYear && !match[1])) return null;
    // Only for validating month/day without a year, permit Feb 29.
    const y = Number(match[1] || 2000), m = Number(match[2]), d = Number(match[3]);
    const date = new Date(0);
    date.setUTCFullYear(y, m - 1, d);
    return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d ? date : null;
}

function sceneColumns(line) {
    const parts = line.split(/[|｜]/u).map(part => part.trim()
        .replace(/^[「『【\[*]+|[」』】\]*]+$/gu, '').trim()
        .replace(/^(?:📅|📆|🕒|⏰|🕰|📍)\uFE0F?\s*/u, ''));
    const fields = [];
    for (const part of parts.slice(0, 3)) {
        const value = part.replace(/^(?:日期|时间|时刻)\s*[:：]\s*/u, '').replace(/\s+/gu, ' ');
        if (!value || narrationTime(value) !== value) break;
        fields.push(value);
    }
    return { storyTime: fields.join(' '), location: fields.length ? cleanValue(parts[fields.length])
        .replace(/^(?:剧情地点|故事地点|Scene[ _-]?Location|Location|地点|场所)\s*[:：]\s*/i, '') : '' };
}

function lastStatusBar(text, includeDateLine) {
    // Inline spans in formatted messages can split one date into several nodes.
    const lines = plainText(text.replace(/<\/?(?:span|strong|b|em|i|small|font)\b[^>]*>/gi, ' ')).split(/[\n\r]+/u);
    for (const line of lines.reverse()) {
        if (!/[|｜]/u.test(line) && !((includeDateLine || /[*📅📆]/u.test(line)) && datePart.test(line))) continue;
        const scene = sceneColumns(line);
        if (scene.storyTime) return scene;
    }
    return {};
}

const timeCue = /(?:时间(?:线)?(?:已经)?(?:推到|推进到|来到|跳到|转到|移至)|(?:今天|今日|这天|当天|日期|日历上显示)(?:已经|正好|正|已)?(?:是|为)?|转眼(?:间)?(?:已)?(?:是|到了?)|(?:此时|这时|现在|眼下|天色)(?:已经|已)?(?:是|到了?)?|已经是|已是|时至|睡到了?|一觉醒来(?:已是|已经是)?|醒来时(?:已是|已经是)?|一直到|等到了?|到了|直到|临近|接近|将近|还不到|不到|刚过|钟表?显示|指针指向)$/u;
const nonCurrent = /回忆|记得|想起|想到|曾经|那年|[天周月年]前|昨天|昨日|上周|下周|明天|明日|后天|每(?:天|周)|预约|约好|约定|安排|改期|定在|预定|预计|计划|提议|打算|准备|希望|如果|假如|或许|也许|可能|梦见|梦里|预演|选项|[“「『"]/u;

function timeSource(value, user = false) {
    const text = String(value ?? '').replace(/<(choices?|options?|prewrite|think|thinking|reasoning|branches)\b[^>]*>[\s\S]*?<\/\1\s*>/giu, '');
    // A lettered alternative belongs to the reply's menu. A copied selection
    // in the next user turn is a source for that turn only.
    const option = /^(?:[ \t]|<[^>\n]+>)*(?:[-*]\s*)?[A-FＡ-Ｆ][.．、)）:：][ \t]*/imu;
    return user ? text.replace(option, '') : text.split(option, 1)[0];
}

const sceneChange = /次日|翌日|第二天|隔天|转天|[天周月年](?:以)?后/u;

function narrationTime(text, candidate = '', headingsOnly = false) {
    const source = plainText(text);
    let found = '';
    for (const line of source.split(/[。！？!?\n\r]+/u)) {
        for (const match of line.matchAll(naturalTime)) {
            const before = line.slice(0, match.index).trim().replace(/^[【\[]/u, '').trim();
            const after = line.slice(match.index + match[0].length).trim();
            if (nonCurrent.test(before) || /^(?:前|后天|以前|以后|之前|之后|的时候再|才会|再|可以|将|要|开会|见面|见吧|的约定|钟前|[零一二三四五六七八九十\d])/u.test(after)) continue;
            const value = cleanValue(match[0]);
            if (datePart.test(value) && !parsedDate(value, false)) continue;
            const cue = timeCue.test(before);
            const heading = !before && (!after || /^[，,：:|｜】」\]]/u.test(after)
                || datePart.test(value) && /^\s/u.test(line.slice(match.index + match[0].length)));
            if (headingsOnly && !heading) continue;
            if (!cue && !heading && !(candidate && value === candidate && /(?:在|于|正值|正是)$/u.test(before))) continue;
            if (/^(?:一|两)点$/u.test(value) && after && !/^[，,：:|｜】」\]了钟]/u.test(after)) continue;
            const qualifier = before.match(/(?:临近|接近|将近|还不到|不到|刚过)$/u)?.[0];
            if (qualifier) {
                if (!found) found = qualifier + value;
                continue;
            }
            const date = found.match(dated)?.[0] || found.match(weekday)?.[0];
            found = date && !datePart.test(value) && !weekday.test(value) && !day.test(value)
                && !sceneChange.test(before) ? date + ' ' + value : value;
        }
    }
    return found;
}

export function extractStoryMetadata(message, { sceneOnly = false, fieldsOnly = false } = {}) {
    const text = timeSource(message);
    const field = (tags, labels) => {
        const value = lastTaggedValue(text, tags) || lastBracketValue(text, labels) || lastLabeledValue(text, labels);
        return value.search(datePart) === 0 && !parsedDate(value, false) ? '' : value;
    };
    const date = field(['date', 'story_date'], ['剧情日期', '故事日期', '日期', 'Date']);
    const time = field(['storytime', 'story_time', 'story-time', 'datetime', 'time'],
        ['剧情日期/时间', '剧情时间', '故事时间', 'Story[ _-]?Time', '时间', 'Time']);
    const fieldTime = date && time && !datePart.test(time) ? date + ' ' + time : time || date;
    const separateClock = clockOnly.test(fieldTime) && !sceneChange.test(text);
    const bar = lastStatusBar(text, separateClock || !fieldTime && /<span\b/i.test(text));
    const storyTime = (separateClock ? withSceneDate(fieldTime, bar.storyTime) : fieldTime)
        || bar.storyTime || (fieldsOnly ? '' : narrationTime(text, '', sceneOnly));
    const location = lastTaggedValue(text, ['location', 'place', 'scene_location', 'scene-location'])
        || lastBracketValue(text, ['Scene[ _-]?Location', 'Location', '剧情地点', '故事地点', '地点', '场所'])
        || lastLabeledValue(text, ['剧情地点', '故事地点', 'Scene[ _-]?Location', 'Location', '地点', '场所'])
        || bar.location || '';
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
    const embedded = [...timeSource(cleaned).matchAll(/<(content|context)\b[^>]*>([\s\S]*?)<\/\1\s*>/giu)];
    const content = embedded.filter(block => block[1].toLowerCase() === 'content');
    const narrativeBlocks = selected !== full ? [selected] : (content.length ? content : embedded).map(block => block[2]);
    const prose = (narrativeBlocks.join('\n') || header).replace(ignored, '');
    const locations = narrativeBlocks.length > 1 ? new Set(narrativeBlocks.map(block => extractStoryMetadata(block.replace(ignored, '')).location).filter(Boolean)) : null;
    const userProse = timeSource(userText, true).replace(ignored, '');
    const user = extractStoryMetadata(userProse);
    const currentProse = timeSource(prose);
    const scene = sceneColumns([...timeSource(header).matchAll(/^\s*\[Scene\]\s*\r?\n\s*([^\n\r<]+)/gim)].at(-1)?.[1] ?? '');
    const explicitScene = lastTaggedValue(cleaned, ['scene_location', 'scene-location'])
        || lastBracketValue(cleaned, ['Scene[ _-]?Location', '剧情地点', '故事地点'])
        || lastLabeledValue(cleaned, ['Scene[ _-]?Location', '剧情地点', '故事地点']);
    const body = extractStoryMetadata(currentProse);
    const explicit = scene.storyTime || extractStoryMetadata(full.replace(/<(character[-_]status|character[-_]panel)\b[^>]*>[\s\S]*?<\/\1\s*>/giu, ''), { fieldsOnly: true }).storyTime;
    const heading = extractStoryMetadata(header, { sceneOnly: true });
    const current = explicit || body.storyTime || heading.storyTime;
    // Only combine parts from the same turn, without crossing a scene change.
    const date = explicit.match(datePart)?.[0] || heading.storyTime.match(datePart)?.[0] || user.storyTime.match(datePart)?.[0];
    const clockTime = current === date ? body.storyTime : current;
    const combine = date && clockTime && !datePart.test(clockTime) && !weekday.test(clockTime) && !day.test(clockTime)
        && !sceneChange.test(currentProse);
    return {
        storyTime: combine ? date + ' ' + clockTime : current || user.storyTime,
        timeSource: currentProse,
        location: locations?.size > 1 ? '' : body.location || explicitScene || scene.location
            || heading.location || user.location,
        locationSource: prose,
    };
}

export function timeFromNarration(value, narration) {
    const candidate = cleanValue(value);
    return candidate && narrationTime(narration, candidate) === candidate ? candidate : '';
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
    const first = source.match(datePart);
    if (!first || first.index !== 0) return null;
    const rest = source.slice(first[0].length);
    if (datePart.test(rest) || /(?:至|到|~|～|[–—-])\s*(?:[零〇一二三四五六七八九十\d]{1,4}[年月日号]|次日|翌日|第二天)/u.test(rest)) return null;
    return parsedDate(source);
}

const dateLabel = date => [String(date.getUTCFullYear()).padStart(4, '0'), String(date.getUTCMonth() + 1).padStart(2, '0'), String(date.getUTCDate()).padStart(2, '0')].join('/');

// Use UTC calendar midnights, independent of elapsed hours and local DST.
const daysAgo = (date, asOf) => date && asOf && date < asOf ? (asOf - date) / 86400000 + '天前' : '';

export function storyDaysAgo(value, reference) {
    return daysAgo(calendarDate(value), calendarDate(reference));
}

// Keep changing offsets out of frozen stories and original evidence.
export function storyDateIndex(blocks, reference) {
    const asOf = calendarDate(reference);
    if (!asOf) return '';
    const dates = new Map();
    const pattern = new RegExp('(?<!\\d)(?:' + datePart.source + ')(?!\\d)', 'gu');
    for (const block of blocks) {
        for (const match of block.text.matchAll(pattern)) {
            const date = parsedDate(match[0]);
            if (date && date < asOf) dates.set(dateLabel(date), daysAgo(date, asOf));
        }
    }
    const labels = [...dates].sort().map(([date, offset]) => date + '=' + offset);
    return labels.length ? '日期对照（以' + dateLabel(asOf) + '为准，仅表示日历间隔，不代表计划已发生）' + labels.join('，') + '。\n' : '';
}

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
