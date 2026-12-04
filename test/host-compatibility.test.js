import test from 'node:test';
import assert from 'node:assert/strict';
import { saveHostMetadata, hostMessageIndex } from '../src/host-chat.js';
import { characterCardSources, characterCardFields } from '../src/character-tables.js';
import { parseStateChanges, projectActiveState } from '../src/active-state.js';
import { MemoryStore, createEmptyStore } from '../src/memory-store.js';
import { MemorySummarizer } from '../src/summarizer.js';
import { normalizeSettings } from '../src/defaults.js';
import { getAssistantMessages } from '../src/utils.js';
import { CacheMemoryUI } from '../src/ui.js';

test('host capability saves prefer metadata-only; legacy full saves refuse sparse history and propagate errors', async () => {
    const calls = [];
    await saveHostMetadata({ chat: [null], saveMetadata: async () => calls.push('metadata'), saveChat: async () => calls.push('full') });
    await saveHostMetadata({ chat: [{ mes: '正文' }], saveChat: async () => calls.push('full') });
    assert.deepEqual(calls, ['metadata', 'full']);
    await assert.rejects(saveHostMetadata({ chat: [null], saveChat() { assert.fail(); } }), /完整/);
    await assert.rejects(saveHostMetadata({}), /接口/);
    await assert.rejects(saveHostMetadata({ saveMetadata: async () => { throw new Error('native failed'); } }), /native failed/);
});

test('message payloads accept old indexes and new swipe deletion objects without treating missing values as floor zero', () => {
    for (const value of [0, '0', { messageId: 0 }, { messageIndex: '0' }]) assert.equal(hostMessageIndex(value), 0);
    for (const value of [null, undefined, {}, '', ' ', false, -1, 1.5]) assert.equal(hostMessageIndex(value), null);
});

test('character card sources use real cards and exact group membership; labelled NPC fields keep their owner', () => {
    const context = { characterId: 0, characters: [{ name: '医师', avatar: 'a.png', data: { description: '性别：女\n年龄：26\n姓名：守卫\n性别：男\n职业：城门守卫\n姓名：未说明\n外貌：短发', personality: '' } }, { name: '无关人物', avatar: 'b.png', gender: '男' }] };
    const before = structuredClone(context);
    const rows = characterCardFields(characterCardSources(context));
    assert.equal(rows.find(row => row.entity === '医师' && row.key === '性别').value, '女');
    assert.equal(rows.find(row => row.entity === '守卫' && row.key === '性别').value, '男');
    assert.equal(rows.some(row => row.entity === '未说明' && row.key === '性别'), false);
    assert.deepEqual(context, before);
    context.groupId = 4; context.groups = [{ id: 4, members: ['a.png'] }];
    assert.deepEqual(characterCardSources(context).map(row => row.name), ['医师']);
    assert.deepEqual(characterCardSources({ ...context, groups: [] }), []);
    assert.deepEqual(characterCardFields([{ name: 'A', description: '性别：男\n性别：女' }]), []);
    assert.deepEqual(characterCardFields([{ name: 'A', description: '# 未标姓名的 NPC\n性别：男' }]), []);
});

test('new gender deltas require explicit evidence; pronouns cannot replace a confirmed gender', () => {
    const row = { kind: 'state', entity: '医师', key: '性别', value: '女', category: 'identity', status: 'active', confirmed: true };
    for (const evidence of ['她正在帮助守卫', '她的哥哥是一位男性']) assert.deepEqual(parseStateChanges(JSON.stringify([{ ...row, evidence }]), evidence), []);
    for (const evidence of ['医师是女性，住在城内', '医师的性别：女']) assert.equal(parseStateChanges(JSON.stringify([{ ...row, evidence }]), evidence).length, 1);
});

test('card definitions are available locally without importing them into saved story state', async () => {
    const rows=characterCardFields([{name:'医师',description:'性别：女\n年龄：26'}]);
    assert.equal(rows.find(row=>row.key==='性别').value,'女');
    const store=createEmptyStore('a');
    assert.deepEqual(projectActiveState(store),[]);
});

test('native notices remain visible outside the dialog, escape content, dismiss on tap and deduplicate repeated failures', () => {
    const shown = [], cleared = []; let id = 'a';
    const ui = Object.assign(Object.create(CacheMemoryUI.prototype), { root: { toastr: {
        warning: (...args) => { shown.push(args); return shown.length; }, error: (...args) => { shown.push(args); return shown.length; }, clear: (...args) => cleared.push(args),
    } }, store: { current: () => ({ chatId: id }) }, doc: { querySelectorAll: () => [] } });
    ui.setStatus('warning', '第 3 层摘要缺失 <img>'); ui.setStatus('warning', '第 3 层摘要缺失 <img>');
    assert.equal(shown.length, 1);
    assert.equal(shown[0][2].timeOut, 0); assert.equal(shown[0][2].tapToDismiss, true); assert.equal(shown[0][2].escapeHtml, true);
    ui.notifySaveState('a', { state: 'failed', detail: '服务器无法读回' });
    ui.notifySaveState('a', { state: 'failed', detail: '服务器无法读回' });
    assert.equal(shown.length, 2);
    ui.notifySaveState('a', { state: 'confirmed' });
    ui.notifySaveState('a', { state: 'failed', detail: '新失败' });
    assert.equal(shown.length, 3);
    id = 'b'; ui.setStatus('warning', '第 3 层摘要缺失 <img>');
    assert.equal(shown.length, 4); assert.ok(cleared.length);
});

test('manual edit confirmation waits for the persistence journal and reports readback failure accurately', async () => {
    let release, flushes = 0;
    const statuses = [];
    const ui = Object.assign(Object.create(CacheMemoryUI.prototype), { store: { current: () => ({ chatId: 'a' }) },
        persistence: { ready: new Promise(resolve => { release = resolve; }), flush: async () => { flushes++; return { state: 'failed', detail: '服务器内容不一致' }; } },
        setStatus: (...args) => statuses.push(args) });
    const confirming = ui.confirmMemoryEdit('a');
    assert.equal(flushes, 0); release(); await confirming;
    assert.equal(flushes, 1); assert.equal(statuses[0][0], 'warning'); assert.match(statuses[0][1], /服务器内容不一致/);
    ui.persistence.flush = async () => ({ state: 'confirmed' });
    await ui.confirmMemoryEdit('a');
    assert.equal(statuses[1][0], 'success'); assert.match(statuses[1][1], /读回确认/);
});
