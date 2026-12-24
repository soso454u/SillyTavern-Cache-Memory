import test from 'node:test';
import assert from 'node:assert/strict';
import { createEmptyStore } from '../src/memory-store.js';
import { refreshSnapshot } from '../src/cache-control.js';
import { buildInjection, currentInjectionBlocks, memoryReadingRules } from '../src/injection.js';
import { normalizeSettings, INJECTION_MODES } from '../src/defaults.js';
import { stateId, projectActiveState, isTrackedActive, reconcileTrackedCheckpoint } from '../src/active-state.js';

const skill = { kind: 'state', entity: '主角', key: '洞察', value: 'Lv.2', status: 'active', category: 'skill', lifetime: 'permanent', evidence: '系统确认能力升级' };
const task = { kind: 'thread', entity: '主角', key: '送信', value: '去旧城送信', status: 'active', evidence: '系统正式发布任务' };
const summary = (floor, changes) => ({ messageId: `m${floor}`, floor, event: '合成事件', status: 'frozen', frozen: true, stateChanges: changes.map(change => ({ ...change, id: stateId(change) })) });
const cp = (n, content) => ({ id: `checkpoint-${n}`, startFloor: n * 5 - 4, endFloor: n * 5, memoryKind: 'state', content, status: 'frozen', frozen: true });
const long = (n, updates, continuityState = '') => ({ id: `long-${n}`, startFloor: n * 50 - 49, endFloor: n * 50, memoryKind: 'facts', content: '完整原始模型输出', factUpdates: updates, continuityState, status: 'frozen', frozen: true });

test('new named staffing evidence replaces a legacy pending status while preserving old terms and durable history', () => {
    const store = createEmptyStore('projection');
    const appointment = '陈姨来家做住家管事已经约定，尚未到岗；工钱由主人付。';
    const other = '李姨来家做住家管事已经约定，尚未到岗。';
    store.longMemories.push(long(1, [
        { action: 'add', id: 'pending-job', text: appointment }, { action: 'add', id: 'other-job', text: other },
        { action: 'add', id: 'past-plan', text: '前一晚的一次性晚餐安排仍有效。' },
    ]));
    store.checkpoints.push(cp(11, '[Stage Story]\n- 入住后众人安排了照料。'));
    const milestone = { ...skill, category: 'milestone', entity: '遥控车', key: '已交付', value: '已经交给修理师；拨片未扳' };
    const provisional = { ...milestone, entity: '夜灯', key: '安装·方案已定', value: '已提出，选用旧灯待取' };
    const staff = { ...skill, category: 'staffing', entity: '陈姨', key: '任职·住家管事', value: '已入住一楼', evidence: '陈姨住在一楼' };
    store.summaries.m20 = summary(20, [milestone, provisional]);
    store.summaries.m53 = summary(53, [staff]);
    const before = structuredClone(store);
    const value = buildInjection(store, normalizeSettings({ injectionMode: 'long_checkpoint', strictCacheMode: false }));
    assert.match(value, /陈姨 · 任职·住家管事：已入住一楼/);
    assert.match(value, /工钱由主人付/);
    assert.doesNotMatch(value, /陈姨[^\n]*尚未到岗|拨片未扳|旧灯待取/);
    assert.match(value, /截至第50层：李姨[^\n]*尚未到岗/);
    assert.match(value, /截至第50层：前一晚的一次性晚餐安排仍有效/);
    assert.match(value, /遥控车 · 已交付：已经交给修理师/);
    assert.deepEqual(store, before);
});

test('normal memory reading rules distinguish timelines, knowledge and settled tasks in strict and non-strict injection without altering stored facts', () => {
    const store = createEmptyStore('reading-rules');
    store.checkpoints.push(cp(1, '[Story So Far]\n- 旧记录：医生在未来预演里离开，当前尚未发生\n[Secrets & Knowledge]\n- 医生已读信，守卫未读\n[Open Threads]\n- 已结束 医生 · 送信：已完成，奖励未领取 (completed，历史结果)'));
    store.keepRegistry['KEEP-0001'] = { text: '医生知道未来预演，守卫不知道', sourceFloor: 1, status: 'active' };
    const before = structuredClone(store);
    const strict = refreshSnapshot(store, normalizeSettings({ injectionMode: 'checkpoint_boundary' }), 'manual reinject').value;
    const loose = buildInjection(store, normalizeSettings({ injectionMode: 'checkpoint_boundary', strictCacheMode: false }));
    for (const value of [strict, loose]) {
        assert.match(value, /医生已读信，守卫未读/);
    }
    for (const key of ['summaries', 'checkpoints', 'longMemories', 'keepRegistry']) assert.deepEqual(store[key], before[key]);
    assert.equal(buildInjection(store, normalizeSettings({ strictCacheMode: false, injectionMode: INJECTION_MODES.NONE })), '');
    assert.equal(refreshSnapshot(createEmptyStore('empty'), normalizeSettings({ injectionMode: 'checkpoint_boundary' }), 'manual reinject').value, '');
    store.summaryMode = 'advanced';
    assert.equal(typeof memoryReadingRules(store), 'string');
    assert.doesNotMatch(refreshSnapshot(store, normalizeSettings({ injectionMode: 'checkpoint_boundary' }), 'manual reinject').value, /记忆读取规则/);
});

test('reading-rule upgrade waits for an existing publish boundary and preserves frozen blocks, reload and append bytes', () => {
    const store = createEmptyStore('old-snapshot'), settings = normalizeSettings({ injectionMode: 'checkpoint_boundary' });
    store.checkpoints.push(cp(1, '[Story So Far]\n- 旧的历史原因'));
    refreshSnapshot(store, settings, 'new checkpoint');
    // Simulate a persisted v1.24.16 snapshot with the same lifecycle signature.
    store.injectionSnapshot.value = store.injectionSnapshot.value.replace(`\n${memoryReadingRules(store)}`, '');
    const old = structuredClone(store.injectionSnapshot);
    assert.equal(refreshSnapshot(store, settings, 'chat changed').value, old.value);
    store.summaries.m6 = summary(6, []);
    assert.equal(refreshSnapshot(store, settings, 'new summary').value, old.value);
    assert.equal(refreshSnapshot(store, settings, 'summary mode changed').value, old.value);
    store.checkpoints.push(cp(2, '[Story So Far]\n- 新的明确结果'));
    refreshSnapshot(store, settings, 'new checkpoint');
    assert.match(store.injectionSnapshot.value, /新的明确结果/);
    assert.deepEqual(store.injectionSnapshot.blocks[0], old.blocks[0]);
    assert.equal(store.injectionSnapshot.blocks.filter(row => row.type === 'checkpoint').length, 2);
    const prefix = store.injectionSnapshot.value.split('\n\n')[0];
    const published = structuredClone(store.injectionSnapshot.blocks);
    store.checkpoints.push(cp(3, '[Story So Far]\n- 后续进展'));
    refreshSnapshot(store, settings, 'new checkpoint');
    assert.notEqual(store.injectionSnapshot.value, prefix); // Boundaries replace the current projection.
    assert.equal(store.injectionSnapshot.blocks.filter(row => row.type === 'checkpoint').length, 3);
    assert.notDeepEqual(store.injectionSnapshot.blocks, published);
});

test('Long boundary compacts only proven old states and exact facts, retaining major history and independent knowledge', () => {
    const store = createEmptyStore('a'), settings = normalizeSettings({ injectionMode: 'checkpoint_boundary' });
    store.summaries.m1 = summary(1, [skill, task]);
    const history = '旧城因救援失败被永久摧毁，主角失去右臂';
    const knowledge = '守卫不知道主角曾经救过叛军首领';
    const independent = '医师知道主角曾经救过叛军首领';
    store.longMemories.push(long(1, [{ action: 'add', id: stateId(skill), stateId: stateId(skill), text: '主角 · 洞察：Lv.2' },
        { action: 'add', id: 'major-event', text: history }, { action: 'add', id: 'secret', text: knowledge }], '[Open Threads]\n- 主角 · 送信：去旧城送信'));
    refreshSnapshot(store, settings, 'new long memory');
    const first = store.injectionSnapshot.value;
    store.summaries.m51 = summary(51, [{ ...skill, value: 'Lv.3' }, { ...task, status: 'completed', value: '已送达，永久获封旧城救援者' }]);
    for (let floor = 52; floor < 55; floor++) {
        store.summaries[`m${floor}`] = summary(floor, []);
        assert.equal(refreshSnapshot(store, settings, 'new summary').value, first);
    }
    store.checkpoints.push(cp(11, `[Story So Far]\n- ${history}\n[Open Threads]\n- 主角 · 送信：去旧城送信\n[Secrets & Knowledge]\n- ${independent}`));
    refreshSnapshot(store, settings, 'new checkpoint');
    assert.match(store.injectionSnapshot.value, /Lv\.3/);
    assert.equal(store.longMemories[0].factUpdates[0].text, '主角 · 洞察：Lv.2');
    store.longMemories.push(long(2, [{ action: 'replace', id: stateId(skill), previousId: stateId(skill), stateId: stateId(skill), text: '主角 · 洞察：Lv.3' },
        { action: 'add', id: 'major-repeat', text: history }, { action: 'add', id: 'other-observer', text: independent }], '[Open Threads]\n- 已结束 主角 · 送信：已送达，永久获封旧城救援者 (completed，历史结果)'));
    store.keepRegistry['KEEP-0001'] = { text: knowledge, status: 'active', sourceFloor: 1 };
    store.keepRegistry['KEEP-0002'] = { text: '主角欠医师一条命，承诺归还传家戒指', status: 'active', sourceFloor: 1 };
    const before = structuredClone(store);
    const value = refreshSnapshot(store, settings, 'new long memory').value;
    assert.doesNotMatch(value, /Lv\.2|去旧城送信/);
    for (const text of [history, knowledge, independent, '永久获封旧城救援者', '承诺归还传家戒指']) assert.ok(value.includes(text), text);
    assert.equal(value.split(history).length - 1, 1); assert.equal(value.split(knowledge).length - 1, 1);
    for (const key of ['summaries', 'checkpoints', 'longMemories', 'keepRegistry']) assert.deepEqual(store[key], before[key]);
    for (const reason of ['new summary', 'history metadata changed', 'chat changed']) assert.equal(refreshSnapshot(store, settings, reason).value, value);
});

test('ambiguous historical facts and multiline or nested entries survive injection projection', () => {
    const store = createEmptyStore('a'), settings = normalizeSettings({ injectionMode: 'checkpoint_boundary' });
    store.longMemories.push(long(1, [{ action: 'add', id: 'cause', text: '主角曾以失去右臂为代价拯救旧城居民' }]));
    store.longMemories.push(long(2, [{ action: 'replace', id: 'result', previousId: 'cause', text: '主角后来获得机械义肢，但仍承担旧城救援责任' }]));
    store.checkpoints.push(cp(21, '[Characters]\n医师：\n- 身份：秘密组织的长期联络者\n守卫：\n- 身份：秘密组织的长期联络者\n[Story So Far]\n- 没有追踪状态的旧任务过程仍有独立历史因果\n  影响旧城的政治格局'));
    const value = refreshSnapshot(store, settings, 'manual reinject').value;
    assert.match(value, /失去右臂/); assert.match(value, /机械义肢/); assert.match(value, /政治格局/);
    assert.equal(value.split('身份：秘密组织的长期联络者').length - 1, 2);
});

test('non-strict injection deduplicates exact Long Facts, KEEP and checkpoint facts without changing storage', () => {
    const store = createEmptyStore('a');
    const fact = '守卫不知道主角曾经救过叛军首领';
    store.longMemories.push(long(1, [{ action: 'add', id: 'custom-fact-identity', text: fact }]));
    store.keepRegistry['KEEP-0001'] = { text: fact, status: 'active', sourceFloor: 1 };
    store.checkpoints.push(cp(11, `[Secrets & Knowledge]\n- ${fact}\n- 医师知道主角曾经救过叛军首领`));
    const before = structuredClone(store);
    const value = buildInjection(store, normalizeSettings({ strictCacheMode: false, injectionMode: INJECTION_MODES.LONG_CHECKPOINT }));
    assert.equal(value.split(fact).length - 1, 1); assert.match(value, /医师知道/); assert.deepEqual(store, before);
});

test('exact projections remove duplicate facts while a quoted denial cannot hide a confirmed milestone', () => {
    const store = createEmptyStore('continuity-dedup');
    const milestone = { kind: 'state', entity: '医师', key: '徽章·已交付', value: '已交付给守卫',
        category: 'milestone', status: 'active', evidence: '医师亲手把徽章交给守卫' };
    const duplicate = '医师 · 徽章·已交付：已交付给守卫';
    store.summaries.m1 = summary(1, [milestone]);
    store.checkpoints.push(cp(1, `[Stage Story]\n- 守卫否认“${duplicate}”，医师质疑他的说法。\n- 邻居亲眼见到交接。`));
    store.keepRegistry['KEEP-0001'] = { text: duplicate, sourceFloor: 1, status: 'active' };
    const settings = normalizeSettings({ strictCacheMode: false, injectionMode: 'checkpoint_boundary' });
    const output = buildInjection(store, settings);
    assert.match(output, /守卫否认/);
    assert.match(output, /邻居亲眼见到交接/);
    assert.ok(output.includes(`[CONFIRMED_HISTORY | 已确认经历，缺记不等于未发生]\n- ${duplicate}`));
    assert.doesNotMatch(output, /\[KEEP\]/);
    store.checkpoints[0].content += `\n- ${duplicate}`;
    const deduped = buildInjection(store, settings);
    assert.doesNotMatch(deduped, /\[CONFIRMED_HISTORY|\[KEEP\]/);
});

test('staffing projections remove only the exact role and preserve compound history and separate teams', () => {
    const store = createEmptyStore('staffing-dedup');
    const staff = { kind: 'state', entity: '桥工家', key: '护理员·实际到岗', value: '4人全部到岗',
        category: 'staffing', status: 'active', evidence: '四个护理员全部到岗' };
    store.summaries.m1 = summary(1, [{ ...staff, value: '2人已到岗' }]);
    store.summaries.m3 = summary(3, [staff]);
    const independent = '桥工家 · 钟点工·实际到岗：2人已到岗';
    const cause = '桥工家 · 护理员·实际到岗：2人已到岗，先接管夜班以免照护中断';
    store.checkpoints.push(cp(1, `[Story So Far]\n- ${cause}\n[Current State]\n- 桥工家 · 护理员·实际到岗：2人已到岗\n- ${independent}`));
    store.keepRegistry['KEEP-0001'] = { text: '守卫不知道夜班调整', sourceFloor: 1, status: 'active' };
    const settings = normalizeSettings({ strictCacheMode: false, injectionMode: 'checkpoint_boundary' });
    const output = buildInjection(store, settings);
    for (const text of [independent, cause, '守卫不知道夜班调整', '护理员·实际到岗：4人全部到岗']) assert.ok(output.includes(text));
    assert.doesNotMatch(output, /- 桥工家 · 护理员·实际到岗：2人已到岗$/mu);
});

test('identical Long/CP blocks and short exact facts are sent once while all originals stay saved', () => {
    const store = createEmptyStore('a'), fact = '甲持有戒指';
    const first = long(1, [{ action: 'add', id: 'fact-ring', text: fact }]);
    store.longMemories = [first, { ...structuredClone(first), id: 'long-copy' }];
    const stage = cp(11, `[Story So Far]\n- ${fact}\n- 城门已永久毁坏`);
    store.checkpoints = [stage, { ...structuredClone(stage), id: 'checkpoint-copy' }];
    store.keepRegistry['KEEP-0001'] = { text: fact, status: 'active', sourceFloor: 1 };
    const before = structuredClone(store);
    const output = refreshSnapshot(store, normalizeSettings({ injectionMode: 'checkpoint_boundary' }), 'manual reinject').value;
    assert.equal(output.split(fact).length - 1, 1);
    assert.equal(store.injectionSnapshot.blocks.filter(b => b.type === 'long').length, 0); // The latest CP already covers this fact.
    assert.equal(store.injectionSnapshot.blocks.filter(b => b.type === 'checkpoint').length, 1);
    assert.match(output, /城门已永久毁坏/);
    for (const key of ['longMemories', 'checkpoints', 'keepRegistry']) assert.deepEqual(store[key], before[key]);
});

test('non-strict incremental injection also omits identical legacy Long and CP copies', () => {
    const store = createEmptyStore('a');
    const legacy = { id: 'long-1', startFloor: 1, endFloor: 50, content: '保留完整重大历史', status: 'frozen' };
    store.longMemories = [legacy, { ...legacy, id: 'long-copy' }];
    const stage = cp(11, '[Story So Far]\n- 未覆盖阶段的独立后果');
    store.checkpoints = [stage, { ...stage, id: 'checkpoint-copy' }];
    const before = structuredClone(store);
    const output = buildInjection(store, normalizeSettings({ strictCacheMode: false, injectionMode: INJECTION_MODES.LONG_CHECKPOINT }));
    for (const text of ['保留完整重大历史', '未覆盖阶段的独立后果']) assert.equal(output.split(text).length - 1, 1);
    assert.deepEqual(store, before);
});

test('latest evidenced equipment, levels, points and task results replace current fields, preserving causes and compound secrets', () => {
    const store = createEmptyStore('a'), settings = normalizeSettings({ injectionMode: 'checkpoint_boundary' });
    const equipment = { ...skill, key: '装备', category: 'item', value: '木剑' };
    const points = { ...skill, key: '系统点数', category: 'attribute', value: '10' };
    store.summaries.m1 = summary(1, [skill, equipment, points, task]);
    store.summaries.m60 = summary(60, [{ ...skill, value: 'Lv.3' }, { ...equipment, value: '银剑' },
        { ...points, value: '20' }, { ...task, status: 'completed', value: '任务已完成，永久获得通行权', evidence: '系统确认送信任务已完成' }]);
    store.longMemories.push(long(1, [skill, equipment, points].map(row => ({ action: 'add', id: stateId(row), stateId: stateId(row), text: `${row.entity} · ${row.key}：${row.value}` }))));
    const compound = '主角 · 洞察：Lv.2，曾救下医师；守卫对此仍不知情';
    store.checkpoints.push(cp(13, `[Current State]\n- 主角 · 装备：木剑\n- 主角 · 系统点数：10\n- ${compound}\n[Open Threads]\n- 主角 · 送信：去旧城送信\n[Story So Far]\n- 主角曾以失去右臂的代价救下医师\n[Secrets & Knowledge]\n- 医师知道主角的身份\n- 守卫不知道主角的身份`));
    store.keepRegistry['KEEP-0001'] = { text: '主角 · 洞察：Lv.2', status: 'active', sourceFloor: 1 };
    store.keepRegistry['KEEP-0002'] = { text: '主角仍欠医师一个独立承诺', status: 'active', sourceFloor: 1 };
    const before = structuredClone(store), output = refreshSnapshot(store, settings, 'manual reinject').value;
    assert.doesNotMatch(output, /装备：木剑|系统点数：10|去旧城送信/);
    for (const text of ['装备：银剑', '系统点数：20', '永久获得通行权', compound, '失去右臂', '医师知道主角的身份', '守卫不知道主角的身份', '独立承诺']) assert.ok(output.includes(text), text);
    // A compound knowledge statement is not reduced to a bare level entry.
    assert.equal(output.split('洞察：Lv.2').length - 1, 1);
    for (const key of ['summaries', 'longMemories', 'checkpoints', 'keepRegistry']) assert.deepEqual(store[key], before[key]);
});

test('non-strict modes cover CPs by exact Long ranges and retain uncovered gaps without historical Summary fallback', () => {
    for (const memoryStrategy of ['legacy', 'incremental']) {
        const store = createEmptyStore('a');
        store.longMemories = [{ id: 'long-1', startFloor: 51, endFloor: 100, content: '后半段长期历史', status: 'frozen' }];
        store.checkpoints = [cp(1, '[Story So Far]\n- 尚未覆盖的重大历史'), cp(11, '被覆盖的阶段'), cp(21, '最新阶段')];
        store.summaryRepairRanges = [{ startFloor: 1, endFloor: 238 }];
        store.summaries = Object.fromEntries(Array.from({ length: 238 }, (_, i) => [`m${i + 1}`, summary(i + 1, [])]));
        const output = buildInjection(store, normalizeSettings({ strictCacheMode: false, memoryStrategy, injectionMode: INJECTION_MODES.LONG_CHECKPOINT }));
        assert.match(output, /尚未覆盖的重大历史|后半段长期历史/); assert.match(output, /最新阶段/);
        assert.doesNotMatch(output, /被覆盖的阶段|RECENT_SUMMARY/);
    }
});


test('basic memory retains history and recurring obligations across a long jump without reviving expired context', () => {
    const store = createEmptyStore('jump');
    const oldAge = { ...skill, key: '身份', value: '七岁半小和尚，寺中住客', category: 'identity' };
    const oldEscort = { ...task, key: '陪游与护送', condition: '天黑以前送回', lifetime: 'temporary', acquisition: 'pending' };
    const debt = { ...task, key: '还清欠款', value: '欠款三十元', lifetime: 'temporary' };
    const secret = { ...skill, key: '密信', value: '知道密信藏在账册里', category: 'knowledge' };
    const newAge = { ...skill, key: '年龄', value: '十九岁', category: 'profile', evidence: '主角已经十九岁' };
    store.summaries.m1 = summary(1, [oldAge, oldEscort, debt, secret]);
    store.summaries.m6 = { ...summary(6, [newAge]), transitionEvidence: '时间过去了很久，主角已经十九岁。' };
    store.checkpoints.push(cp(1, '[Stage Story]\n七岁半的主角接受旧城护送，当时欠款三十元。'));
    const before = structuredClone(store);
    const rows = projectActiveState(store);
    const past = rows.find(row => row.key === '陪游与护送');
    assert.equal(past.status, 'active');
    assert.equal(past.previousEra, true);
    assert.equal(isTrackedActive(past), false);
    assert.equal(isTrackedActive(projectActiveState(store, 5).find(row => row.key === '陪游与护送')), true);
    const blocks = currentInjectionBlocks(store, normalizeSettings({ injectionMode: 'rolling', recentRawFloors: 3, injectionFloor: 9 }));
    const current = blocks.filter(block => block.type === 'continuity').map(block => block.text).join('\n');
    assert.doesNotMatch(current, /七岁半|陪游与护送/);
    for (const key of ['十九岁', '欠款三十元', '知道密信藏在账册里']) assert.ok(current.includes(key));
    assert.ok(blocks.some(block => block.coversHistory && block.text.includes('七岁半的主角接受旧城护送')));
    const legacy = reconcileTrackedCheckpoint('[Open Threads]\n- 主角 · 陪游与护送：去旧城送信', store, 6);
    assert.doesNotMatch(legacy, /陪游与护送|任务已结束，奖励尚未领取/);
    assert.deepEqual(store, before);
});

test('basic injection omits an exact repeated fact while retaining task conditions and distinct knowledge holders', () => {
    const store = createEmptyStore('dedup');
    const fact = { ...skill, entity: '守卫', key: '线索', value: '知道账册在塔楼', category: 'knowledge' };
    const obligation = { ...task, entity: '守卫', value: '接下护送使者', condition: '必须天亮前抵达', acquisition: 'pending' };
    store.summaries.m1 = summary(1, [fact, { ...fact, entity: '医师' }, obligation]);
    store.checkpoints.push(cp(1, '[Stage Story]\n守卫知道账册在塔楼。守卫接下护送使者。'));
    const blocks = currentInjectionBlocks(store, normalizeSettings({ injectionMode: 'checkpoint_boundary' }));
    const current = blocks.filter(block => block.type === 'continuity').map(block => block.text).join('\n');
    assert.doesNotMatch(current, /守卫 · 线索/);
    assert.match(current, /医师 · 线索/);
    assert.match(current, /尚未领取.*必须天亮前抵达/);
});

test('Rolling drops superseded current values during the recent raw window without publishing future turns', () => {
    const store = createEmptyStore('recent-state');
    const old = { ...skill, category: 'knowledge', key: '语言能力', value: '只懂两个词' };
    store.summaries.m1 = summary(1, [old, { ...old, entity: '同伴' }]);
    store.summaries.m3 = summary(3, [{ ...old, value: '能说五个词' }]);
    const render = floor => currentInjectionBlocks(store, { ...normalizeSettings(), injectionFloor: floor, recentRawFloors: 1 })
        .filter(b => b.type === 'continuity').map(b => b.text).join('\n');
    assert.match(render(2), /主角 · 语言能力：只懂两个词/);
    assert.doesNotMatch(render(3), /主角 · 语言能力/);
    assert.match(render(3), /同伴 · 语言能力：只懂两个词/);
    assert.match(render(4), /主角 · 语言能力：能说五个词/);
});

test('date-bound temporary progress is historical, not a reward or an inferred completion', () => {
    const store = createEmptyStore('progress');
    const plan = { ...task, lifetime: 'temporary', category: 'task', key: '预约维修', acquisition: 'pending',
        condition: '师傅完成安装', value: '今天预约，师傅尚未到场' };
    store.summaries.m1 = { ...summary(1, [plan, { ...plan, key: '护送', value: '护送奖励待领取' }]), storyTime: '2025/01/01' };
    store.summaries.m2 = { ...summary(2, []), storyTime: '2025/01/02' };
    const blocks = currentInjectionBlocks(store, { ...normalizeSettings(), injectionFloor: 3, recentRawFloors: 1 });
    const past = blocks.find(b => b.id === 'continuity:past').text;
    assert.match(past, /预约维修.*师傅完成安装/);
    assert.doesNotMatch(past, /尚未领取/);
    const current = blocks.find(b => b.id === 'continuity:tracked').text;
    assert.doesNotMatch(current, /预约维修/);
    assert.match(current, /护送奖励待领取（尚未领取）/);
    assert.ok(projectActiveState(store).every(isTrackedActive));
});

test('a name in another person’s action cannot become an identity binding in new or previously saved state', async () => {
    const { parseStateChanges } = await import('../src/active-state.js');
    const row = { ...skill, category: 'identity', key: '姓名', entity: '船长', value: '青禾', confirmed: true, evidence: '青禾被牵着手上船' };
    assert.deepEqual(parseStateChanges(JSON.stringify([row]), row.evidence), []);
    const evidence = '船长的姓名是青禾';
    assert.equal(parseStateChanges(JSON.stringify([{ ...row, evidence }]), evidence).length, 1);
    const store = createEmptyStore('identity');
    store.summaries.m1 = summary(1, [row]);
    assert.equal(projectActiveState(store, 1, { forMemory: true }).length, 0);
    assert.equal(store.summaries.m1.stateChanges.length, 1);
    store.summaries.m1.stateChanges[0].manual = true;
    assert.equal(projectActiveState(store, 1, { forMemory: true }).length, 1);
});
