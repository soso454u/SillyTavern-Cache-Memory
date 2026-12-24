import test from 'node:test';
import assert from 'node:assert/strict';
import { parseStateChanges, parseAggregateStateChanges, projectActiveState, stateId, stateContext } from '../src/active-state.js';
import { createEmptyStore, MemoryStore } from '../src/memory-store.js';
import { currentInjectionBlocks } from '../src/injection.js';
import { normalizeSettings } from '../src/defaults.js';
import { getAssistantMessages } from '../src/utils.js';
import { MemorySummarizer } from '../src/summarizer.js';

const name = { kind: 'state', entity: '船长', key: '姓名', value: '青禾', category: 'identity',
    status: 'active', confirmed: true, lifetime: 'permanent', evidence: '船长的姓名是青禾' };
const parse = (evidence, extra = {}, source = evidence, known = [], options) =>
    parseStateChanges(JSON.stringify([{ ...name, evidence, ...extra }]), source, known, options);
const put = (store, floor, changes, event = '船只出航。') => {
    const messageId = 'm' + floor;
    store.summaries[messageId] = { messageId, floor, sourceFingerprint: 'fp' + floor, event, status: 'frozen', frozen: true,
        stateChanges: changes.map(row => ({ id: stateId(row), ...row })) };
};
const memory = store => projectActiveState(store, Infinity, { forMemory: true });

test('name claims require an affirmative relationship in the original clause', () => {
    for (const source of ['船长拉着青禾上船', '船长并不叫青禾', '船长不是青禾', '副船长叫青禾', '船长叫青禾过来',
        '船长叫青禾吗？', '船长叫青禾？', '有人误以为船长叫青禾', '据说，船长叫青禾。', '如果船长叫青禾，就改名单。',
        '水手说：“船长叫青禾。”', '船长叫青禾，这只是猜测。', '船长叫青禾。有人误以为船长叫青禾。', '船长叫青禾子']) {
        const excerpt = source.includes('船长叫青禾') ? '船长叫青禾' : source;
        assert.deepEqual(parse(excerpt, { manual: true, playerEstablished: true }, source, [], { playerSources: [source] }), [], source);
    }
    assert.deepEqual(parse('船长又名青禾'), []);
    assert.equal(parse('船长的姓名是青禾', {}, '水手不叫青禾，但船长的姓名是青禾。').length, 1);
    const other = { ...name, key: '本名', value: '林风', evidence: '船长本名林风' };
    assert.deepEqual(parseStateChanges(JSON.stringify([name, other]), [name.evidence, other.evidence]), []);
});

test('distinct name, alias, pseudonym, nickname and address survive together without merging people', () => {
    const store = createEmptyStore('aliases');
    const rows = [
        ['姓名', '林风', '船长本名林风'], ['别名', '青禾', '船长又名青禾'], ['化名', '北川', '船长化名北川'],
        ['昵称', '阿风', '船长的昵称是“阿风”'], ['称呼', '老大', '大家都称船长为老大'],
        ['alias', 'Q.+', '船员的别名是Q.+', '船员'], ['姓名', '林风', '舵手名叫林风', '舵手'],
    ].flatMap(([key, value, evidence, entity = '船长']) => parse(evidence, { key, value, entity }));
    assert.equal(rows.length, 7);
    put(store, 1, rows);
    assert.equal(memory(store).length, 7);
    for (const evidence of ['船长本名林风，别名青禾', '船长（别名：青禾）']) {
        assert.equal(parse(evidence, { key: '别名' }).length, 1);
    }
    assert.deepEqual(parse('船长又名青禾', { key: '别名', id: rows[0].id }, '船长又名青禾', rows), []);
});

test('conflicting names go to review unless an explicit rename or player correction is evidenced', () => {
    const store = createEmptyStore('conflict');
    put(store, 1, parse(name.evidence));
    const next = parse('船长名叫林风', { value: '林风', key: '名字' }, '船长名叫林风', memory(store));
    assert.equal(next[0].reviewOnly, true);
    put(store, 2, next);
    assert.equal(memory(store)[0].value, '青禾');
    assert.equal(memory(store)[0].reviewConflicts[0].value, '林风');
    assert.doesNotMatch(stateContext(store), /林风/);
    put(store, 3, parse('船长正式改名为林风', { value: '林风' }, '船长正式改名为林风', memory(store)));
    assert.equal(memory(store)[0].value, '林风');
    const correction = '设定纠正：船长的本名是北川';
    put(store, 4, parse(correction, { value: '北川' }, correction, memory(store), { corrections: [correction], playerSources: [correction] }));
    assert.equal(memory(store)[0].value, '北川');
});

test('a real manual override stays authoritative across synonyms, new turns and explicit corrections', () => {
    const metadata = {};
    const db = new MemoryStore({ getMetadata: () => metadata, getChatId: () => 'manual', saveMetadata() {} });
    const store = db.current();
    put(store, 1, [name]);
    db.editTrackedState({ id: stateId(name), sourceFloor: 1, value: '林风' }, null, { persist: false });
    put(store, 2, [{ ...name, key: '真名', evidence: '船长改名为青禾', playerCorrection: true }]);
    put(store, 3, [{ ...name, status: 'expired' }, { ...name, key: '别名', evidence: '船长又名青禾' }]);
    assert.deepEqual(memory(store).map(r => [r.key, r.value]), [['姓名', '林风'], ['别名', '青禾']]);
    assert.equal(memory(store)[0].manual, true);
    db.editTrackedState({ id: stateId(name), sourceFloor: 3, value: '北川' }, null, { persist: false });
    assert.equal(memory(store)[0].value, '北川');
});

test('old invalid bindings and Long echoes cannot re-enter current memory, while original records remain intact', () => {
    const store = createEmptyStore('old');
    put(store, 1, [{ ...name, evidence: '船长拉着青禾上船' }]);
    put(store, 2, [{ ...name, evidence: '船长叫青禾' }], '有人误以为船长叫青禾。');
    store.longMemories.push({ id: 'long-1', startFloor: 1, endFloor: 2, memoryKind: 'facts', status: 'frozen',
        content: '[STORY_ARC]\n船只出航。', factUpdates: [{ action: 'add', id: 'fact-name', stateId: stateId(name), text: '船长 · 姓名：青禾' }] });
    const before = structuredClone(store);
    assert.equal(projectActiveState(store)[0].needsReview, true);
    assert.deepEqual(memory(store), []);
    assert.doesNotMatch(currentInjectionBlocks(store, { ...normalizeSettings(), injectionFloor: 5 }).map(b => b.text).join('\n'), /青禾/);
    assert.deepEqual(store, before);
});

test('Checkpoint and Long verify the whole cited source and allow genuine aliases', () => {
    const summary = { floor: 1, messageId: 'm1', event: '有人误以为船长叫青禾。船长又名青舟。' };
    const checkpoint = { id: 'cp-1', startFloor: 1, endFloor: 5, content: '[Stage Story]\n' + summary.event };
    for (const source of [1, 'cp-1']) {
        const rows = [{ ...name, source, evidence: '船长叫青禾' }, { ...name, source, key: '别名', value: '青舟', evidence: '船长又名青舟' }];
        const parsed = parseAggregateStateChanges(JSON.stringify(rows), [summary], [checkpoint], []);
        assert.deepEqual(parsed.map(row => row.value), ['青舟']);
    }
});

test('rejecting a wrong name keeps the summary and other deltas in the original single request', async () => {
    const metadata = {}, chat = [{ name: '旁白', mes: '船长拉着青禾上船。船长又名青舟。', gen_started: 'synthetic' }];
    const store = new MemoryStore({ getMetadata: () => metadata, getChatId: () => 'calls', saveMetadata() {} });
    let calls = 0;
    const changes = [{ ...name, evidence: '船长拉着青禾上船' }, { ...name, key: '别名', value: '青舟', evidence: '船长又名青舟' }];
    const summarizer = new MemorySummarizer({ store, getChat: () => chat, getSettings: () => normalizeSettings(),
        apiClient: { complete: async () => {
            calls++;
            return { content: '[SUMMARY]\n[Title]\n登船\n[Characters]\n船长、青禾\n[Event]\n船长带青禾登船。\n[Changes]\n' + JSON.stringify(changes) };
        } } });
    await summarizer.summarizeEntry(getAssistantMessages(chat)[0]);
    assert.equal(calls, 1);
    assert.deepEqual(memory(store.current()).map(row => row.value), ['青舟']);
});
