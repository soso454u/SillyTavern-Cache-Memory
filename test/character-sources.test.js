import test from 'node:test';
import assert from 'node:assert/strict';
import { CharacterReferenceTracker, worldReferences, boundWorldNames, readBoundCharacterSources, parseReferenceChanges,
    referenceCandidates, structuredReferenceRows, appearingCharacterReferences } from '../src/character-sources.js';
import { MemoryStore, createEmptyStore, memoryContentDigest } from '../src/memory-store.js';
import { MemorySummarizer } from '../src/summarizer.js';
import { normalizeSettings } from '../src/defaults.js';
import { getAssistantMessages } from '../src/utils.js';
import { projectActiveState } from '../src/active-state.js';
import { CacheMemoryUI } from '../src/ui.js';

const entry = { world: '人物资料', uid: 2, constant: false, selective: true, key: ['阿岚'], comment: '阿岚', content: '阿岚是一名女性医师，十九岁，性格沉稳。' };
const references = worldReferences([entry]);
const field = { kind: 'state', entity: '阿岚', key: '性别', value: '女性', category: 'identity', confirmed: true,
    status: 'active', lifetime: 'permanent', acquisition: 'obtained',
    referenceId: references[0].id, evidence: '阿岚是一名女性医师' };
const context = () => ({ chatId: 'current', characterId: 0, characters: [{ name: '医师', avatar: 'medic.png', data: { extensions: { world: '角色书' } } }],
    chat: [{ mes: '合成剧情' }], chatMetadata: { world_info: '聊天书' }, powerUserSettings: { persona_description_lorebook: '玩家书' } });

function fixture() {
    const metadata = { cache_memory: createEmptyStore('a') }, requests = [], chat = [{ mes: '阿岚在城门交还钥匙。', gen_started: 'g1' }];
    metadata.cache_memory.summaryMode = 'advanced';
    const settings = normalizeSettings();
    const store = new MemoryStore({ getChatId: () => 'a', getMetadata: () => metadata, saveMetadata() {} });
    store.current().injectionSnapshot = { value: '冻结边界字节', blocks: [] };
    const apiClient = { complete: async request => { requests.push(request); return { content: request.userContent.startsWith('\n\n[CHARACTER_REFERENCES]')
        ? JSON.stringify([field]) : `[SUMMARY]\n[Event]\n阿岚交还钥匙，随后离开城门。\n[Changes]\n${JSON.stringify([{...field,appeared:true,appearanceEvidence:'阿岚在城门交还钥匙。'}])}` }; } };
    const create = () => new MemorySummarizer({ store, getChat: () => chat, getSettings: () => settings, getCharacterReferences: () => references, apiClient });
    return { store, chat, settings, requests, summarizer: create(), create };
}

test('green-light activation is observed without scans or model calls; duplicate events preserve the same cached rows', () => {
    const tracker = new CharacterReferenceTracker(), original = structuredClone(entry);
    assert.equal(tracker.activate('a', [entry]), true);
    const rows = tracker.get('a');
    for (let i = 0; i < 100; i++) assert.equal(tracker.activate('a', [{ ...entry }]), false);
    assert.equal(tracker.get('a'), rows); assert.equal(rows[0].text, entry.content);
    assert.deepEqual(tracker.get('b'), []); assert.deepEqual(entry, original);
    assert.equal(tracker.activate('a', [{ ...entry, content: '阿岚的性别：女' }]), true);
    tracker.reset('a'); assert.deepEqual(tracker.get('a'), []);
    assert.equal(worldReferences([{ ...entry, disable: true }]).length, 0);
});

test('bound-book reading reads only selected and linked books, includes green enabled entries and never activates them', async () => {
    const ctx = context(), calls = [];
    const host = { selected_world_info: ['全局书', '角色书'], world_info: { charLore: [{ name: 'medic', extraBooks: ['附加书'] }, { name: 'other', extraBooks: ['无关书'] }] } };
    ctx.loadWorldInfo = async name => { calls.push(name); return { entries: { 2: entry, 3: { ...entry, disable: true, content: '不可读条目' } } }; };
    const original = structuredClone({ ...ctx, loadWorldInfo: undefined });
    assert.deepEqual(boundWorldNames(ctx, host), ['全局书', '角色书', '聊天书', '玩家书', '附加书']);
    const result = await readBoundCharacterSources({ getContext: () => ctx, loadHost: async () => host });
    assert.deepEqual(calls, result.books); assert.equal(result.references.length, 5);
    assert.ok(result.references.every(row => row.text === entry.content));
    assert.deepEqual({ ...ctx, loadWorldInfo: undefined }, original);
});

test('late world reads after a chat switch and unreadable books never return a partial preview', async () => {
    const ctx = context(); let release;
    ctx.loadWorldInfo = async () => { await new Promise(resolve => { release = resolve; }); return { entries: { 2: entry } }; };
    const pending = readBoundCharacterSources({ getContext: () => ctx, loadHost: async () => ({}) });
    await Promise.resolve(); await Promise.resolve(); ctx.chatId = 'elsewhere'; release();
    await assert.rejects(pending, /已变化/);
    ctx.chatId = 'current'; ctx.loadWorldInfo = async () => null;
    await assert.rejects(readBoundCharacterSources({ getContext: () => ctx, loadHost: async () => ({}) }), /读取失败/);
});

test('natural-language world facts require exact source, entity and evidence; pronouns and forged gender changes are rejected', () => {
    assert.equal(parseReferenceChanges(JSON.stringify([field]), references).length, 1);
    for (const patch of [{ referenceId: 'unknown' }, { entity: '虚构的人' }, { evidence: '她带来了钥匙' }, { value: '男' }, { value: 'male' }])
        assert.deepEqual(parseReferenceChanges(JSON.stringify([{ ...field, ...patch }]), references), []);
    const female = worldReferences([{ ...entry, content: '阿岚的性别：female' }]);
    assert.deepEqual(parseReferenceChanges(JSON.stringify([{ ...field, value: 'male', evidence: '阿岚的性别：female' }]), female), []);
    assert.deepEqual(parseReferenceChanges(JSON.stringify([field]), references, [{ entity: '阿岚', key: '性别', value: '用户已确认值' }]), []);
    const conflict = referenceCandidates([{ ...field, value: '男' }, { ...field, value: '女性' }]);
    assert.ok(conflict.every(row => row.sourceConflict));
    assert.equal(referenceCandidates([{ ...field, value: '女' }, field]).length, 1);
});

test('world headings without an explicit person are never assigned to an unrelated character card', () => {
    assert.deepEqual(structuredReferenceRows(worldReferences([{ ...entry, comment: '规则', content: '性别：女\n年龄：19' }])), []);
    const rows = structuredReferenceRows(worldReferences([{ ...entry, content: '姓名：阿岚\n性别：女\n年龄：19' }]));
    assert.deepEqual(rows.map(row => row.entity), ['阿岚', '阿岚']); assert.ok(rows.every(row => row.evidenceOrigin === 'world-info'));
});

test('automatic profiles use the existing summary request and remain display-only', async () => {
    const f=fixture();
    const rows=await f.summarizer.extractCharacterProfiles(references);
    assert.equal(f.requests.length,0);assert.equal(rows.find(row=>row.key==='性别').value,'女');
    assert.ok(rows.every(row=>row.displayOnly));
    await f.summarizer.summarizeEntry(getAssistantMessages(f.chat)[0],{deferAggregates:true});
    assert.equal(f.requests.length,1);assert.match(f.requests[0].userContent,/CHARACTER_REFERENCES/);
    assert.equal(projectActiveState(f.store.current()).find(row=>row.evidenceOrigin==='world-info').displayOnly,true);
    assert.equal(projectActiveState(f.store.current(),Infinity,{forMemory:true}).length,0);
});

test('current activated world definitions are not backdated into historical backfill and disabled tables send no world references', async () => {
    const f = fixture(); f.chat.push({ mes: '后来阿岚才出场。', gen_started: 'g2' });
    await f.summarizer.summarizeEntry(getAssistantMessages(f.chat)[0], { deferAggregates: true });
    assert.doesNotMatch(f.requests[0].userContent, /CHARACTER_REFERENCES/);
    assert.deepEqual(f.store.current().summaries[getAssistantMessages(f.chat)[0].messageId].stateChanges, []);
    f.store.setSummaryMode('normal');
    await f.summarizer.summarizeEntry(getAssistantMessages(f.chat)[1], { deferAggregates: true });
    assert.doesNotMatch(f.requests[1].userContent, /CHARACTER_REFERENCES/);
});

test('manual natural-language parsing only produces candidates and releases response cache without saving or publishing', async () => {
    const f = fixture(), before = memoryContentDigest(f.store.current());
    const candidates = await f.summarizer.extractCharacterProfiles(references);
    assert.equal(candidates.find(row=>row.key==='性别').value, '女'); assert.equal(f.requests.length, 0);
    assert.equal(memoryContentDigest(f.store.current()), before); assert.equal(f.summarizer.unsavedResponses.size, 0);
});

test('saving reference candidates uses one persistence enqueue, keeps old values and stores the world-book evidence', async () => {
    const f = fixture(); await f.summarizer.summarizeEntry(getAssistantMessages(f.chat)[0], { deferAggregates: true });
    f.store.editTrackedState({...field,value:'女',sourceFloor:1},f.chat);
    let writes = 0; f.store.saveMetadata = () => { writes++; };
    const ui = Object.assign(Object.create(CacheMemoryUI.prototype), { store: f.store, getChat: () => f.chat,
        renderManager() {}, setStatus() {}, async confirmMemoryEdit() {},
    });
    await ui.saveCharacterCandidates([{ ...field, key: '年龄', value: '十九岁', evidence: entry.content, evidenceOrigin: 'world-info', referenceLabel: '世界书 · 人物资料' },
        { ...field, key: '性格', value: '沉稳', evidence: entry.content, evidenceOrigin: 'world-info', referenceLabel: '世界书 · 人物资料' },
        { ...field, key: '性别', value: '男' }]);
    assert.equal(writes, 1); const active = projectActiveState(f.store.current());
    assert.equal(active.find(row => row.key === '性别').value, '女');
    assert.match(active.find(row => row.key === '年龄').evidence, /世界书 · 人物资料/);
    ui.showPluginDialog = async () => ({ value: '非二元' });
    await ui.editCharacterCell('阿岚', '性别', active.find(row => row.key === '性别'));
    const corrected = projectActiveState(f.store.current()).find(row => row.key === '性别');
    assert.equal(corrected.value, '非二元'); assert.equal(corrected.referenceLabel, '用户手动确认');
    assert.equal(f.store.current().injectionSnapshot.value, '冻结边界字节');
});

test('local parser does not attribute relatives ages or genders to the entry owner', () => {
    const rows=structuredReferenceRows(worldReferences([{...entry,content:'阿岚的哥哥是一名男性，十九岁。'}]));
    assert.equal(rows.some(row=>['年龄','性别'].includes(row.key)),false);
});

test('reference-only facts stay visible but never enter new or frozen memory publication; story changes remain', async () => {
    const {currentInjectionBlocks,referenceSafeSnapshot}=await import('../src/injection.js');
    const store=createEmptyStore('x');store.summaryMode='advanced';
    const base={kind:'state',entity:'阿岚',key:'年龄',value:'十九岁',category:'identity',status:'active',lifetime:'permanent',evidenceOrigin:'world-info',displayOnly:true,evidence:'阿岚年龄：十九岁'};
    const {stateId}=await import('../src/active-state.js');base.id=stateId(base);
    store.summaries.a={messageId:'a',floor:1,status:'frozen',event:'医师交还钥匙',stateChanges:[base]};
    store.summaries.b={messageId:'b',floor:2,status:'frozen',event:'生日后年龄二十岁',stateChanges:[{...base,value:'二十岁',displayOnly:false,evidenceOrigin:undefined,evidence:'阿岚年龄：二十岁'}]};
    assert.equal(projectActiveState(store).find(row=>row.key==='年龄').value,'二十岁');
    store.checkpoints=[{id:'cp',startFloor:1,endFloor:2,status:'frozen',content:'[Stage Story]\n医师完成行程。'}];
    const blocks=currentInjectionBlocks(store,normalizeSettings({injectionMode:'checkpoint_boundary',historyHandoff:false,injectionFloor:2}));const text=blocks.map(row=>row.text).join('\n');
    assert.doesNotMatch(text,/十九岁|二十岁/);assert.equal(projectActiveState(store).find(row=>row.key==='年龄').value,'二十岁');
    const oldText='[CHARACTER_TABLES]\n- 阿岚 · 年龄：十九岁\n- 阿岚 · 年龄：二十岁';
    const snapshot={value:'<CACHE_MEMORY>\n'+oldText+'\n</CACHE_MEMORY>',blocks:[{id:'tables:current',type:'table',text:oldText}]};
    const before=structuredClone(snapshot);const safe=referenceSafeSnapshot(snapshot,store);
    assert.doesNotMatch(safe.value,/十九岁/);assert.match(safe.value,/二十岁/);assert.deepEqual(snapshot,before);
});


test('appearance matching excludes unused world entries and rejects fabricated appearance evidence',()=>{
    const unseen=worldReferences([{...entry,uid:3,key:['陆衡'],comment:'陆衡',content:'陆衡是一名男性守卫。'}]);
    const story='阿岚在城门交还钥匙。';
    const matched=appearingCharacterReferences([...references,...unseen],story);
    assert.equal(matched.length,1);assert.deepEqual(matched[0].names,['阿岚']);
    const row={...field,appeared:true,appearanceEvidence:story};
    assert.equal(parseReferenceChanges(JSON.stringify([row]),matched,[],{story}).length,1);
    for(const patch of [{appeared:false},{appearanceEvidence:'阿岚尚未出现'},{entity:'陆衡'},{appearanceEvidence:entry.content}])
        assert.deepEqual(parseReferenceChanges(JSON.stringify([{...row,...patch}]),matched,[],{story}),[]);
    assert.equal(appearingCharacterReferences([{...references[0],title:'Ann',names:['Ann']}],'Joanne arrives.').length,0);
});

test('automatic profile fills protect corrections and do not repeat the same definition on later turns',async()=>{
    const f=fixture();await f.summarizer.summarizeEntry(getAssistantMessages(f.chat)[0],{deferAggregates:true});
    f.store.editTrackedState({...field,value:'用户已确认值',sourceFloor:1},f.chat);
    f.chat.push({mes:'阿岚走出城门。',gen_started:'g2'});
    await f.summarizer.summarizeEntry(getAssistantMessages(f.chat)[1],{deferAggregates:true});
    assert.equal(f.requests.length,2);assert.doesNotMatch(f.requests[1].userContent,/CHARACTER_REFERENCES/);
    assert.equal(projectActiveState(f.store.current()).find(row=>row.key==='性别').value,'用户已确认值');
});


test('a generic character card can supply an appeared NPC while forged reference deltas cannot bypass appearance checks',async()=>{
    const f=fixture();
    f.summarizer.getCharacterReferences=()=>[{id:'card:scene',kind:'character-card',title:'城门故事',names:['城门故事'],text:entry.content}];
    await f.summarizer.summarizeEntry(getAssistantMessages(f.chat)[0],{deferAggregates:true});
    assert.match(f.requests[0].userContent,/CHARACTER_REFERENCES/);
    const g=fixture();g.summarizer.apiClient={complete:async()=>({content:'[SUMMARY]\n[Event]\n阿岚在城门交还钥匙。\n[Changes]\n'+JSON.stringify([{...field,key:'身份',value:'不应保存',evidence:g.chat[0].mes,appeared:false}])})};
    await g.summarizer.summarizeEntry(getAssistantMessages(g.chat)[0],{deferAggregates:true});
    assert.deepEqual(projectActiveState(g.store.current()),[]);
    const refs=appearingCharacterReferences(f.summarizer.getCharacterReferences(),f.chat[0].mes);
    const rows=parseReferenceChanges(JSON.stringify([{...field,referenceId:'card:scene',appeared:true,appearanceEvidence:f.chat[0].mes}]),refs,[],{story:f.chat[0].mes});
    assert.equal(rows.length,1);
});


test('an automatic profile yields to a later evidenced story change and retains the old value',async()=>{
    const f=fixture();let turn=0;
    f.summarizer.apiClient={complete:async()=>({content:'[SUMMARY]\n[Event]\n阿岚在城门。\n[Changes]\n'+JSON.stringify(++turn===1
        ?[{...field,key:'年龄',value:'十九岁',evidence:entry.content,appeared:true,appearanceEvidence:f.chat[0].mes}]
        :[{kind:'state',entity:'阿岚',key:'年龄',value:'二十岁',category:'identity',status:'active',lifetime:'permanent',confirmed:true,evidence:'阿岚的年龄现在是二十岁。'}])})};
    await f.summarizer.summarizeEntry(getAssistantMessages(f.chat)[0],{deferAggregates:true});
    f.chat.push({mes:'阿岚的年龄现在是二十岁。',gen_started:'g2'});
    await f.summarizer.summarizeEntry(getAssistantMessages(f.chat)[1],{deferAggregates:true});
    const row=projectActiveState(f.store.current()).find(row=>row.key==='年龄');
    assert.equal(row.value,'二十岁');assert.equal(row.displayOnly,false);assert.equal(row.history[0].value,'十九岁');
});
