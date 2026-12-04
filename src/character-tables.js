// Preferences only. Records keep their existing stateChanges / stateOverrides
// storage and evidence history; disabling a table never deletes its records.
export const CHARACTER_TABLES = Object.freeze([
    { key: 'characters', label: '人物档案', description: '姓名、性别、年龄、身份、外貌、性格、能力与重要经历；未知不猜' },
    { key: 'relationships', label: '人物关系', description: '明确关系、边界与变化' },
    { key: 'knowledge', label: '秘密与认知', description: '逐人区分已知、未知、误信与隐瞒' },
    { key: 'tasks', label: '任务与承诺', description: '未完成条件、奖励与明确结算' },
]);
export function normalizeCharacterTables(value = {}) {
    return Object.fromEntries(CHARACTER_TABLES.map(table => [table.key,
        typeof value?.[table.key] === 'boolean' ? value[table.key] : true]));
}
export function tableForRecord(item) {
    if (item.kind === 'thread' || ['task', 'plan', 'promise'].includes(item.category)) return 'tasks';
    if (item.category === 'knowledge') return 'knowledge';
    if (item.category === 'relationship') return 'relationships';
    return 'characters';
}
export function selectedTableRecords(rows, settings) {
    const selected = normalizeCharacterTables(settings.characterTables);
    return rows.filter(item => selected[tableForRecord(item)]);
}
export function characterTablesEnabled(store, settings) {
    return ['advanced', 'ensemble'].includes(store?.summaryMode) && settings.activeStateEnabled !== false;
}

export const CHARACTER_COLUMNS = Object.freeze([
    ['性别', /^(?:性别|gender|sex)$/iu], ['年龄', /^(?:年龄|age)$/iu],
    ['身份', /(?:身份|职业|种族|identity|occupation|species)/iu],
    ['外貌', /(?:外貌|外观|相貌|appearance)/iu], ['性格', /(?:性格|人格|personality)/iu],
    ['能力', /(?:能力|技能|ability|skill)/iu],
]);

// Read real cards only; no chat text, world-book activation or global rendering.
export function characterCardSources(context) {
    const group = context?.groupId !== null && context?.groupId !== undefined && context?.groupId !== '';
    const members = group ? context.groups?.find(row => String(row.id) === String(context.groupId))?.members ?? [] : null;
    const cards = group ? (context.characters ?? []).filter(card => members.includes(card.avatar))
        : [context?.characters?.[context?.characterId]].filter(Boolean);
    return cards.map(card => {
        const data = card.data ?? card;
        return { name: String(card.name ?? data.name ?? '').trim(),
            description: String(data.description ?? card.description ?? ''),
            personality: String(data.personality ?? card.personality ?? ''),
            gender: String(data.gender ?? card.gender ?? ''), age: String(data.age ?? card.age ?? '') };
    }).filter(card => card.name);
}

// Explicit labelled fields are useful immediately, even before another model
// call. Never infer gender from names, pronouns, appearance or relationships.
export function characterCardFields(cards) {
    return cards.flatMap(card => {
        const fields = new Map();
        if (card.gender) fields.set('性别', card.gender);
        if (card.age) fields.set('年龄', card.age);
        const text = [card.description, card.personality].filter(Boolean).join('\n');
        let entity = card.name;
        const rows = [];
        const add = (name, key, value, evidence) => rows.push({ kind: 'state', entity: name, key, value,
            category: 'identity', status: 'active', lifetime: 'permanent', acquisition: 'obtained',
            confirmed: true, evidence });
        for (const [key, value] of fields) add(entity, key, value, `${key}：${value}`);
        for (const line of text.split('\n')) {
            if (/^\s*(?:#{1,6}\s+|[【\[])[^：:]+(?:[】\]])?\s*$/u.test(line)) { entity = null; continue; }
            const match = line.match(/^\s*(?:[-*#]+\s*)?(?:\[|【)?(姓名|名字|name|性别|gender|sex|年龄|age|身份|职业|种族|外貌|性格)(?:\]|】)?\s*[:：]\s*(.+?)\s*$/iu);
            if (!match) continue;
            const [, label, value] = match;
            if (/^(?:姓名|名字|name)$/iu.test(label)) { entity = value; continue; }
            if (!entity) continue;
            const key = /^(?:性别|gender|sex)$/iu.test(label) ? '性别' : /^(?:年龄|age)$/iu.test(label) ? '年龄' : label;
            add(entity, key, value, line.trim());
        }
        // Contradictory definitions require review; don't choose the last one.
        return rows.filter(row => !rows.some(peer => peer.entity === row.entity && peer.key === row.key && peer.value !== row.value))
            .filter((row, index, all) => all.findIndex(peer => peer.entity === row.entity && peer.key === row.key) === index);
    });
}


// Appearance rows share the existing saved deltas but never enter prompt memory.
export function parseCharacterAppearances(raw, story) {
    let rows;
    try { rows=JSON.parse(String(raw??'').replace(/^\s*```(?:json)?\s*|\s*```\s*$/gu,'')); } catch { return []; }
    if(!Array.isArray(rows))return [];
    const seen=new Set();
    return rows.slice(0,96).flatMap(row=>{
        if(row?.category!=='appearance'||row.kind!=='state'||row.confirmed!==true||row.appeared!==true)return [];
        const entity=String(row.entity??'').trim(),evidence=String(row.evidence??'').trim();
        if(!entity||entity.length>40||seen.has(entity)||evidence.length<4||!evidence.includes(entity)||!story.includes(evidence)
            || /未出场|没出场|尚未出现|不在场|并未到场/u.test(evidence))return [];
        seen.add(entity);
        return [{kind:'state',entity,key:'最近出场',value:'本轮出场',category:'appearance',status:'active',lifetime:'permanent',evidence,confirmed:true,displayOnly:true}];
    });
}
