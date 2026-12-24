// Synonyms share a conflict domain, but saved keys and IDs stay unchanged.
const fields = new Map([
    ['name', ['姓名', '名字', '本名', '真名', '全名', '真实姓名', '真实名字', 'name', 'real name', 'full name']],
    ['alias', ['别名', '别称', '又名', 'alias', 'aliases']],
    ['pseudonym', ['化名', '假名', 'pseudonym']],
    ['nickname', ['昵称', '小名', '绰号', '外号', 'nickname']],
    ['address', ['称呼', '称谓']],
].flatMap(([kind, keys]) => keys.map(key => [key, kind])));

export function nameField(row) {
    return row?.kind === 'state' ? fields.get(String(row.key).trim().toLowerCase()) : undefined;
}

const forms = {
    name: /^(?:的)?(?:(?:真实)?(?:姓名|名字)|本名|真名|全名)(?:是|为|叫|叫做|[:：=])?$|^(?:叫|叫做|名叫|名为|isnamed|'s(?:real|full)?nameis|name:|name：)$/iu,
    alias: /^(?:的)?(?:又名|别名|别称|也叫|又叫|又称|亦称|另名|也被称为|又被称为|(?:is)?alsoknownas|aka|alias)(?:是|为|叫|叫做|[:：=])?$/iu,
    pseudonym: /^(?:的)?(?:化名|假名|使用化名|化名为|pseudonym)(?:是|为|叫|叫做|[:：=])?$/iu,
    nickname: /^(?:的)?(?:昵称|绰号|小名|外号|nickname)(?:是|为|叫|叫做|[:：=])?$/iu,
    address: /^(?:被称为|被叫作|被叫做|的称呼是|的称谓是)$/u,
};
const updates = {
    name: /^(?:(?:已经|已|现已)?(?:正式)?(?:改名|更名)(?:为|叫|叫做)?|(?:的)?(?:真名|本名|真实姓名)(?:揭晓为|确认为|经证实为))$/u,
    alias: /^改用别名$/u,
    pseudonym: /^改用化名$/u,
    nickname: /^改用昵称$/u,
    address: /^改称$/u,
};
const uncertain = /误以为|误认|以为|猜测|猜想|误传|传闻|听说|据说|有人说|谎称|自称|假装|谣言|编造|梦见|梦里|梦中|假如|假设|如果|也许|可能|未必|并非|并不|否认|不确定|并没|不叫|不姓|不是|[“「『"]|\b(?:if|rumou?r|believe[ds]?|thought|suppose[ds]?)\b/iu;
const correction = /^(?:其实|实际上|事实上|但|然而|更正|纠正)/u;
const compact = text => String(text).replace(/\s+/gu, '');

function binding(clause, row, field) {
    const entity = compact(row.entity), value = compact(row.value);
    if (!entity || !value || /[，,。；;！？!?\n]/u.test(row.value)) return;
    const line = compact(clause).replace(/^[-*•]/u, '').replace(/^(?:(?:设定)?(?:纠正|更正|修正)|设定更新|更改设定|retcon|correction)[:：]/iu, '')
        .replace(/^([^（(]+)[（(]((?:别名|化名|昵称|本名|真名|又名)[:：]?.+)[）)]$/u, '$1$2')
        .replace(/^(?:其实|事实上|实际上|但是|然而|但|原来|确认|经确认|已确认)/u, '');
    const quoted = [value, '“' + value + '”', '「' + value + '」', '『' + value + '』', '"' + value + '"'];
    for (const name of quoted) {
        const prefix = name + '是' + entity + '的';
        if (line.startsWith(prefix) && fields.get(line.slice(prefix.length)) === field) return 'accept';
    }
    const end = quoted.find(name => line.endsWith(name));
    if (!end) return;
    const head = line.slice(0, -end.length);
    if (field === 'address' && ['大家都称', '大家称', '人们称', '众人称', '大家都叫', '大家叫'].some(prefix =>
        head === prefix + entity + (prefix.endsWith('称') ? '为' : ''))) return 'accept';
    if (!head.startsWith(entity)) return;
    const relation = head.slice(entity.length);
    if (updates[field].test(relation)) return 'update';
    if (forms[field].test(relation)) return 'accept';
}

// A verbatim excerpt may be inside a question, a reported belief or a command.
// Match the whole clause in its source, not just the span picked by the model.
function checkOccurrence(text, offset, row, field) {
    const end = offset + row.evidence.length;
    let start = offset, stop = end;
    while (start && !/[。！？!?\n]/u.test(text[start - 1])) start--;
    while (stop < text.length && !/[。！？!?\n]/u.test(text[stop])) stop++;
    const sentence = text.slice(start, stop);
    for (const part of sentence.matchAll(/[^，,。；;！？!?\n]+/gu)) {
        const left = start + part.index, right = left + part[0].length;
        if (right <= offset || left >= end) continue;
        const overlap = text.slice(Math.max(left, offset), Math.min(right, end));
        if (!overlap.includes(row.value) || /[?？]/u.test(text[right] ?? '')) continue;
        const prefix = sentence.slice(0, part.index).split(/[。！？!?\n]/u).at(-1);
        if (uncertain.test(prefix) && !correction.test(part[0].trim())) continue;
        let clause = part[0];
        if (!overlap.includes(row.entity)) {
            // An adjacent labelled field may share the same explicit subject:
            // “船长本名林风，别名青禾”. Do not resolve free-standing pronouns.
            const prior = compact(prefix).replace(/[,，]$/u, '');
            if (!prior.startsWith(row.entity) || !row.evidence.includes(prefix)
                || !/^(?:(?:的)?(?:本名|真名|姓名)(?:是|为|叫)?[\p{L}·]{1,16})?$/u.test(prior.slice(row.entity.length))
                || !/^(?:别名|化名|又名|昵称|绰号|小名|外号)/u.test(clause.trim())) continue;
            clause = row.entity + clause.trim();
        }
        const result = binding(clause, row, field) || (clause.endsWith('.') && binding(clause.slice(0, -1), row, field));
        if (!result) continue;
        if (/^[，,]\s*(?:这(?:并不|不|只|并非)|纯属|只是|其实不|才怪|并非事实|是假的|就|那么)/u.test(text.slice(right))) continue;
        return result;
    }
}

// Only the original evidence can authorize an update. Never accept a model's
// manual flag, an ID match, or a repeated aggregate as proof of a name.
export function nameDecision(row, old, sources) {
    const field = nameField(row);
    if (!field) return 'accept';
    if (row.status !== 'active' || !row.entity || !row.value || typeof row.evidence !== 'string' || row.evidence.length < 4 || !row.evidence.includes(row.entity)
        || !row.evidence.includes(row.value)) return 'reject';
    let result;
    for (const source of sources ?? [row.evidence]) {
        const text = String(source);
        for (let i = text.indexOf(row.evidence); i >= 0; i = text.indexOf(row.evidence, i + row.evidence.length)) {
            const match = checkOccurrence(text, i, row, field);
            if (!match) return 'reject';
            result = match;
        }
    }
    if (!result) return 'reject';
    if (!old || old.needsReview) return 'accept';
    if (old.manual || (old.value !== row.value && !row.playerCorrection && result !== 'update')) return 'review';
    return 'accept';
}
