import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCharacterAppearances, normalizeCharacterTables } from '../src/character-tables.js';
import { MemoryStore, createEmptyStore } from '../src/memory-store.js';
import { MemorySummarizer } from '../src/summarizer.js';
import { normalizeSettings } from '../src/defaults.js';
import { getAssistantMessages } from '../src/utils.js';
import { projectActiveState, stateId } from '../src/active-state.js';
import { tableMemoryInjectionRows, currentInjectionBlocks } from '../src/injection.js';
import { refreshSnapshot } from '../src/cache-control.js';
import { CacheMemoryUI } from '../src/ui.js';

const appearance={kind:'state',entity:'门口守卫',key:'最近出场',value:'本轮出场',category:'appearance',confirmed:true,appeared:true,evidence:'门口守卫递来一张纸条。'};

test('an NPC without profile fields is registered every appeared turn using the existing summary call',async()=>{
    const metadata={},chat=[{mes:appearance.evidence,gen_started:'g1'}];let calls=0;
    const store=new MemoryStore({getChatId:()=> 'npc',getMetadata:()=>metadata,saveMetadata(){}});store.setSummaryMode('advanced');
    const summarizer=new MemorySummarizer({store,getChat:()=>chat,getSettings:()=>normalizeSettings(),apiClient:{complete:async request=>{
        calls++;assert.match(request.systemPrompt,/出场登记/);
        return {content:'[SUMMARY]\n[Event]\n守卫递来纸条。\n[Changes]\n'+JSON.stringify([{...appearance,evidence:chat.at(-1).mes}])};
    }}});
    await summarizer.summarizeEntry(getAssistantMessages(chat)[0],{deferAggregates:true});
    chat.push({mes:'门口守卫走到窗边。',gen_started:'g2'});
    await summarizer.summarizeEntry(getAssistantMessages(chat)[1],{deferAggregates:true});
    const rows=projectActiveState(store.current());
    assert.equal(calls,2);assert.equal(rows.length,1);assert.equal(rows[0].sourceFloor,2);assert.equal(rows[0].history.length,1);
    assert.equal(rows[0].displayOnly,true);assert.deepEqual(projectActiveState(store.current(),Infinity,{forMemory:true}),[]);
    assert.deepEqual(parseCharacterAppearances(JSON.stringify([{...appearance,appeared:false},{...appearance,entity:'未登场NPC'}]),appearance.evidence),[]);
});

test('enabling the master starts all four tables and turning it off clears all four automatic switches and preserves records',()=>{
    let settings=normalizeSettings({characterTables:{characters:false,relationships:false,knowledge:false,tasks:false}});
    const current=createEmptyStore('a');current.summaries.m1={event:'原记录'};
    const ui=Object.assign(Object.create(CacheMemoryUI.prototype),{store:{current:()=>current,setSummaryMode:mode=>current.summaryMode=mode},getSettings:()=>settings,
        updateSettings:patch=>Object.assign(settings,patch),markSettingsDirty(){},updateInjection(){},populateSettings(){},renderManager(){},manager:{querySelector:()=>null}});
    const event=checked=>({type:'change',target:{checked,matches:selector=>selector==='[data-role-tables-toggle]'}});
    ui.handleManagerInput(event(true));assert.equal(current.summaryMode,'advanced');assert.ok(Object.values(settings.characterTables).every(Boolean));
    settings.characterTables.knowledge=false;
    ui.handleManagerInput(event(false));assert.equal(current.summaryMode,'normal');assert.ok(Object.values(settings.characterTables).every(value=>value===false));assert.equal(current.summaries.m1.event,'原记录');
    assert.ok(Object.values(normalizeCharacterTables()).every(Boolean));
});

test('table injection is bounded, scene-relevant and omits profile fields and facts already present in story',()=>{
    const store=createEmptyStore('a');store.summaryMode='advanced';
    const delta=(entity,key,value,category='knowledge')=>({kind:'state',entity,key,value,category,status:'active',lifetime:'permanent',evidence:'原文直接证据',confirmed:true});
    const rows=[...Array.from({length:20},(_,i)=>delta('守卫',`线索${i}`,`线索内容第${i}项`)),delta('远方人物','秘密','远方尚未知晓'),delta('守卫','性别','男','identity'),{...appearance,entity:'守卫',status:'active',displayOnly:true}];
    store.summaries.m1={messageId:'m1',floor:1,status:'frozen',event:'剧情',stateChanges:rows.map(row=>({...row,id:stateId(row)}))};
    const before=structuredClone(store);
    const selected=tableMemoryInjectionRows(store,5,'守卫掌握线索内容第0项。');
    assert.ok(selected.length>0&&selected.length<=8);
    assert.ok(selected.every(row=>row.entity==='守卫'&&row.category==='knowledge'&&row.value!=='线索内容第0项'));
    const onlyTasks=normalizeSettings({characterTables:{characters:false,relationships:false,knowledge:false,tasks:true}});
    assert.deepEqual(tableMemoryInjectionRows(store,5,'',onlyTasks),[]);
    assert.deepEqual(store,before);
    const pending={kind:'thread',entity:'守卫',key:'送信',value:'护送信使',category:'task',status:'active',condition:'天亮前抵达城门',acquisition:'pending',evidence:'守卫答应护送信使',confirmed:true};
    store.summaries.m1.stateChanges.push({...pending,id:stateId(pending)});
    assert.ok(tableMemoryInjectionRows(store,5,'守卫正在护送信使。').some(row=>row.key==='送信'));
});

test('table memory respects frozen publication boundaries and does not resend whole profiles',()=>{
    const store=createEmptyStore('a');store.summaryMode='advanced';const settings=normalizeSettings({injectionMode:'checkpoint_boundary'});
    const known={kind:'state',entity:'守卫',key:'秘密',value:'守卫不知道信件内容',category:'knowledge',status:'active',lifetime:'permanent',confirmed:true,evidence:'守卫不知道信件内容'};
    store.summaries.m1={messageId:'m1',floor:1,status:'frozen',event:'守卫不知道信件内容',stateChanges:[{...known,id:stateId(known)}]};
    store.checkpoints=[{id:'cp1',startFloor:1,endFloor:5,status:'frozen',content:'[Stage Story]\n守卫不知道信件内容。'}];
    assert.equal(currentInjectionBlocks(store,settings).filter(block=>block.type==='table').length,0);
    const frozen=refreshSnapshot(store,settings,'new checkpoint').value;
    store.summaries.m6={messageId:'m6',floor:6,status:'frozen',event:appearance.evidence,stateChanges:parseCharacterAppearances(JSON.stringify([appearance]),appearance.evidence).map(row=>({...row,id:stateId(row)}))};
    assert.equal(refreshSnapshot(store,settings,'summary updated').value,frozen);
});
