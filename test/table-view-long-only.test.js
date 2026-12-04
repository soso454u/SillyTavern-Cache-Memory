import test from 'node:test';
import assert from 'node:assert/strict';
import { CacheMemoryUI, memoryOverviewStats } from '../src/ui.js';
import { normalizeSettings } from '../src/defaults.js';
import { createEmptyStore, MemoryStore } from '../src/memory-store.js';
import { MemorySummarizer } from '../src/summarizer.js';
import { getAssistantMessages } from '../src/utils.js';
import { stateId } from '../src/active-state.js';
import { refreshSnapshot } from '../src/cache-control.js';

class Element {
    constructor(tag, text = '') { this.tag = tag; this.textContent = text ?? ''; this.children = []; this.dataset = {}; this.attributes = {}; }
    get childElementCount() { return this.children.length; }
    prepend(...children) { this.children.unshift(...children); }
    append(...children) { this.children.push(...children); }
    setAttribute(key, value) { this.attributes[key] = value; }
    addEventListener() {}
    querySelector(tag) { return this.children.find(child => child.tag === tag); }
}
const contents = node => [node.textContent, ...node.children.map(contents)].join(' ');
const descendants = node => [node, ...node.children.flatMap(descendants)];

test('workbook tabs each show one flat sheet, including read-only history while tracking is paused', () => {
    const data=createEmptyStore('a'),settings=normalizeSettings({characterTables:{characters:true,relationships:true,knowledge:true,tasks:true}});
    const changes=[{kind:'state',entity:'医师',key:'身份',value:'旧城医师',category:'identity'},
        {kind:'state',entity:'医师',key:'性别',value:'女',category:'identity'},
        {kind:'state',entity:'医师',key:'年龄',value:'二十岁',category:'identity'},
        {kind:'state',entity:'门口守卫',key:'最近出场',value:'本轮出场',category:'appearance',displayOnly:true},
        {kind:'state',entity:'帕子',key:'归属',value:'药箱中',category:'item'},
        {kind:'state',entity:'医师',key:'与守卫',value:'姐弟',category:'relationship'},
        {kind:'state',entity:'守卫',key:'密道',value:'尚不知道',category:'knowledge'},
        {kind:'thread',entity:'守卫',key:'护送',value:'正在护送村民',category:'task'}].map(row=>({...row,id:stateId(row),status:'active',lifetime:'permanent',evidence:'有效原文证据'}));
    data.summaries.m1={messageId:'m1',floor:1,status:'frozen',event:'医师交还钥匙',stateChanges:changes};
    data.summaries.m2={messageId:'m2',floor:2,status:'frozen',event:'医师前往新城',stateChanges:[{...changes[0],value:'新城医师'}]};
    const before=structuredClone(data);
    const ui=Object.assign(Object.create(CacheMemoryUI.prototype),{element:(tag,_class,text)=>new Element(tag,text),controller:new AbortController(),getSettings:()=>settings,getChat:()=>[],store:{current:()=>data,effectiveStore:()=>data}});
    const root=ui.renderCharacterTablesPage();
    assert.equal(descendants(root).filter(node=>node.tag==='table').length,1);
    assert.equal(descendants(root).filter(node=>node.dataset.viewCharacterTable).length,7);
    assert.match(contents(root),/新城医师/);
    assert.doesNotMatch(contents(root),/旧城医师|正在护送村民/);
    assert.doesNotMatch(contents(root),/帕子/);
    const headings=descendants(root).filter(node=>node.tag==='th').map(node=>node.textContent);
    for(const field of ['人物','性别','年龄','身份','外貌','性格','能力'])assert.ok(headings.includes(field));
    assert.ok(descendants(root).some(node=>node.dataset.profileCell==='医师:性别'&&contents(node).includes('女')));
    assert.ok(descendants(root).some(node=>node.dataset.profileCell==='医师:年龄'&&contents(node).includes('二十岁')));
    assert.ok(descendants(root).some(node=>node.dataset.profileCell==='门口守卫:性别'));assert.match(contents(root),/自动记录/);assert.deepEqual(data,before);
    settings.characterTables.tasks=false;
    for (const [view, value] of [['relationships','姐弟'], ['knowledge','尚不知道'], ['tasks','正在护送村民'], ['details','药箱中'], ['history','旧城医师']]) {
        ui.characterTableView=view;
        const sheet=ui.renderCharacterTablesPage();
        assert.equal(descendants(sheet).filter(node=>node.tag==='table').length,1);
        assert.equal(descendants(sheet).filter(node=>node.tag==='details').length,0);
        assert.match(contents(sheet),new RegExp(value));
        if (view==='history') assert.equal(descendants(sheet).some(node=>node.dataset.recordCell),false);
    }
    assert.deepEqual(data,before);
});

function fixture(loadedFloors = 145) {
    const settings = normalizeSettings({ injectionMode: 'checkpoint_boundary' }), metadata = {};
    const chat = Array.from({ length: loadedFloors }, (_, i) => ({ name: '医师', mes: `正文${i}`, gen_started: `g${i}` }));
    const store = new MemoryStore({ getMetadata: () => metadata, getChatId: () => 'a', saveMetadata() {}, onChange: (data, reason) => refreshSnapshot(data, settings, reason) });
    for (const entry of getAssistantMessages(chat).slice(-3)) store.addSummary({ messageId: entry.messageId, floor: entry.floor, event: '仅有近期三条摘要', status: 'frozen' });
    for (let start = 1; start <= 145; start += 5) store.addCheckpoint({ id: `cp-${start}`, startFloor: start, endFloor: start + 4,
        content: `[CHECKPOINT]\n[Stage Story]\n阶段${start}：医师交还钥匙，守卫承诺天亮归还。`, status: 'frozen' });
    const requests = [];
    const summarizer = new MemorySummarizer({ store, getSettings: () => settings, getChat: () => chat, apiClient: { complete: async request => {
        assert.ok(request.userContent.startsWith('[EXISTING_LONG_FACTS]'), 'only Long may be requested'); requests.push(request);
        return { content: '[STORY_ARC]\n医师与守卫围绕钥匙与护送作出承诺并执行。\n[LONG_MEMORY]\n无\n[UPDATED_FACTS]\n无\n[RETIRED_FACTS]\n无' };
    } } });
    return { store, summarizer, requests, settings, chat };
}

for (const loaded of [145, 3]) test(`Long-only synthesis uses existing CPs with ${loaded} loaded floors and no historical Summary backfill`, async () => {
    const f = fixture(loaded), before = structuredClone(f.store.current());
    const plan = f.summarizer.getMissingMemoryPlan({ onlyLong: true });
    assert.deepEqual(plan.summaries, []); assert.deepEqual(plan.checkpoints, []);
    assert.deepEqual(plan.longMemories, [{ startFloor: 1, endFloor: 50 }, { startFloor: 51, endFloor: 100 }]);
    assert.equal(memoryOverviewStats(f.store.current(), getAssistantMessages(f.chat), f.settings).longMemories.expected, 2);
    assert.equal(f.requests.length, 0);
    const result = await f.summarizer.fillMissingMemories({ onlyLong: true });
    assert.equal(result.failed, 0); assert.equal(result.created, 2); assert.equal(f.requests.length, 2);
    assert.deepEqual(f.store.current().summaries, before.summaries); assert.deepEqual(f.store.current().checkpoints, before.checkpoints);
    const blocks = f.store.current().injectionSnapshot.blocks;
    assert.deepEqual(blocks.filter(row => row.type === 'long-story').map(row => [row.startFloor, row.endFloor]), [[1,50],[51,100]]);
    assert.equal(blocks.filter(row => row.type === 'checkpoint').length, 9);
    assert.equal(blocks.find(row => row.type === 'checkpoint').startFloor, 101);
    assert.equal((await f.summarizer.fillMissingMemories({ onlyLong: true })).created, 0); assert.equal(f.requests.length, 2);
});

test('missing CP sources block only their Long range and never trigger floor or CP generation', async () => {
    const f = fixture(); f.store.current().checkpoints = f.store.current().checkpoints.filter(row => row.startFloor !== 26);
    const before = structuredClone(f.store.current()), plan = f.summarizer.getMissingMemoryPlan({ onlyLong: true });
    assert.deepEqual(plan.blockedLongMemories, [{ startFloor: 1, endFloor: 50, missingFrom: 26 }]);
    assert.deepEqual(plan.longMemories, [{ startFloor: 51, endFloor: 100 }]);
    const result = await f.summarizer.fillMissingMemories({ onlyLong: true });
    assert.equal(result.created, 1); assert.equal(f.requests.length, 1);
    assert.deepEqual(f.store.current().summaries, before.summaries); assert.deepEqual(f.store.current().checkpoints, before.checkpoints);
});

test('diagnostics explain missing Long stories and never count the supplemental facts block as a generated big summary', () => {
    const f = fixture();
    f.store.current().injectionSnapshot.blocks.push({ type: 'long', id: 'long:current-facts', text: '[LONG_MEMORY]\n独立长期事实' });
    const stats = memoryOverviewStats(f.store.current(), getAssistantMessages(f.chat), f.settings);
    assert.equal(stats.injectedLongMemories, 0); assert.match(stats.injectionExplanation, /尚缺大总结[\s\S]*1–50[\s\S]*51–100/);
});

test('the Long-only UI completes eligible ranges while reporting source gaps separately', async () => {
    const f = fixture(); f.store.current().checkpoints = f.store.current().checkpoints.filter(row => row.startFloor !== 26);
    const ui = Object.assign(Object.create(CacheMemoryUI.prototype), { store: f.store, summarizer: f.summarizer,
        persistence: { epoch: 1 }, missingCheckpointRunId: 0, missingCheckpointState: { status: 'idle' },
        renderManager() {}, renderMessageMemories() {}, showTaskProgress() {} });
    await ui.startMissingMemoryBackfill({ onlyLong: true });
    assert.equal(ui.missingCheckpointState.status, 'completed'); assert.equal(ui.missingCheckpointState.created, 1);
    assert.equal(f.requests.length, 1); assert.equal(ui.missingCheckpointController, null);
    assert.equal(f.summarizer.getMissingMemoryPlan({ onlyLong: true }).blockedLongMemories.length, 1);
});
