import test from 'node:test';
import assert from 'node:assert/strict';
import { fnv1a, messageIdentity, messageFingerprint, messageContentFingerprint, getAssistantMessages } from '../src/utils.js';
import { captureTimeline, getSummaryEntries } from '../src/opening-source.js';
import { indexSummaries, summaryForEntry } from '../src/memory-store.js';
import { makeFixture } from '../audit/performance/fixture.mjs';

// Frozen reference for the pre-cache identity protocol, including undated text.
function identity(message) {
    const parts = [message?.name ?? '', message?.send_date ?? '', message?.gen_started ?? '', message?.extra?.gen_id ?? ''];
    if (!parts.slice(1).some(Boolean)) parts.push(message?.mes ?? '');
    return `message-${fnv1a(parts.join('\u001f'))}`;
}
function verify(message) {
    assert.equal(messageIdentity(message), identity(message));
    assert.equal(messageFingerprint(message), fnv1a([identity(message), message?.swipe_id ?? 0, message?.mes ?? ''].join('\u001f')));
    assert.equal(messageContentFingerprint(message), fnv1a(String(message?.mes ?? '').replace(/\s+/gu, ' ').trim()));
}

test('fingerprint caches remain byte-compatible after in-place source changes', () => {
    const message = { name: 'A', mes: '合成正文', send_date: 'date', gen_started: 'g', swipe_id: 0, extra: { gen_id: 1 } };
    const edits = [() => {}, () => { message.mes += ' 新正文'; }, () => { message.swipe_id = 2; },
        () => { message.name = 'B'; }, () => { message.send_date = 'new date'; }, () => { message.gen_started = 'new generation'; },
        () => { message.extra.gen_id = 2; }, () => { message.extra = {}; message.send_date = ''; message.gen_started = ''; },
        () => { message.mes = ' 无日期\n\t 正文 '; }, () => { message.mes = '无日期 正文'; },
        () => { message.send_date = new Date(0); }, () => { message.send_date.setTime(100000); }];
    for (const edit of edits) { edit(); verify(message); verify(message); }
    for (const value of [undefined, null, {}, { mes: '' }]) verify(value);
});

test('timeline caches recheck nested Swipe fields, fallback bodies and branch numbering', () => {
    const f = makeFixture(10), message = f.chat[10];
    const check = () => {
        const entry = getAssistantMessages(f.chat).find(row => row.message === message);
        assert.deepEqual(entry.relatedMessageIds, message.swipe_info.flatMap((info, index) => !info || typeof message.swipes[index] !== 'string' ? [] : [identity({ ...message,
            send_date: info.send_date ?? '', gen_started: info.gen_started ?? '', extra: info.extra ?? {}, mes: message.swipes[index] })]));
        verify(message);
        return entry;
    };
    check(); message.swipe_info[0].extra.gen_id = 'edited'; check();
    message.swipe_info[1] = { extra: {} }; check();
    message.swipes[1] += ' 修改无日期备选'; check();
    message.name = '新角色'; check();
    message.swipes[2] = null; check();
    f.chat[0].extra.cache_memory_branch = { floorOffset: 20, hasOpening: true };
    assert.equal(check().floor, 25);
    f.chat[0].extra.cache_memory_branch = { floorOffset: 0, inheritedThrough: 30, hasOpening: true };
    message.extra.cache_memory_branch_floor = 25;
    assert.equal(check().floor, 35); // Earlier unslotted replies have already advanced beyond 30.
});

test('captured timeline preserves the original source signature and observes user edits', () => {
    const f = makeFixture(10);
    const reference = () => JSON.stringify([f.chat.map(message => [message.is_user === true, message.is_system === true, messageFingerprint(message)]),
        getAssistantMessages(f.chat).map(({ messageId, floor, fingerprint }) => [messageId, floor, fingerprint])]);
    const before = captureTimeline(f.chat);
    assert.equal(before.signature, reference());
    assert.deepEqual(before.entries, getSummaryEntries(f.chat));
    f.chat[1].mes += '改变本轮用户输入';
    assert.notEqual(captureTimeline(f.chat).signature, before.signature);
    assert.equal(captureTimeline(f.chat).signature, reference());
    f.chat.splice(2, 1);
    assert.equal(captureTimeline(f.chat).signature, reference());
});

test('call-local Summary index preserves direct failures, aliases and fallback ordering', () => {
    const valid = { floor: 2, messageId: 'legacy', event: '合成记忆', status: 'frozen', createdAt: '2026-01-01' };
    const newer = { ...valid, messageId: 'newer', createdAt: '2026-02-01' };
    const failed = { ...valid, messageId: 'direct', status: 'failed' };
    const store = { summaries: { legacy: valid, alias: valid, newer, direct: failed } };
    const { byFloor, keys } = indexSummaries(store);
    assert.equal(keys.get(valid), 'legacy');
    for (const entry of [{ messageId: 'direct', floor: 2 }, { messageId: 'unknown', floor: 2 }, { floor: 3 }])
        assert.equal(summaryForEntry(store, entry, byFloor), summaryForEntry(store, entry));
    assert.equal(summaryForEntry(store, { floor: 2 }, new Map()), newer, 'Legacy partial indexes retain their fallback');
    newer.event = '原地修改后仍读取同一记录';
    assert.equal(summaryForEntry(store, { floor: 2 }, byFloor).event, newer.event);
});

test('missing plan reads Store per operation and still detects user-source drift', () => {
    const f = makeFixture(100, { complete: true });
    let reads = 0;
    const current = f.store.current.bind(f.store);
    f.store.current = () => { reads++; return current(); };
    assert.deepEqual(f.summarizer.getMissingMemoryPlan({ includeOpening: false }).summaries, []);
    assert.ok(reads <= 4, `unexpected per-message Store reads: ${reads}`);
    f.chat[1].mes += ' 原地修改用户输入';
    const missing = f.summarizer.getMissingMemoryPlan({ includeOpening: false }).summaries;
    assert.deepEqual(missing.map(row => row.floor), [1]);
});

test('checkpoint updates scan current summaries once per selection and pick up later changes', t => {
    const f = makeFixture(100, { complete: true });
    const scan = t.mock.method(f.store, 'currentSummaries');
    const ids = f.store.current().checkpoints.map(row => row.id).reverse();
    assert.deepEqual(f.summarizer.getCheckpointUpdatePlan([]), []);
    assert.equal(scan.mock.callCount(), 0);
    const plan = f.summarizer.getCheckpointUpdatePlan(ids);
    assert.equal(plan.length, ids.length);
    assert.ok(plan.every(range => !range.missingFloors.length));
    assert.equal(scan.mock.callCount(), 1);
    delete f.store.current().summaries[f.entries[7].messageId];
    assert.deepEqual(f.summarizer.getCheckpointUpdatePlan(ids)[1].missingFloors, [8]);
    assert.equal(scan.mock.callCount(), 2);
});
