import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryPersistenceCoordinator } from '../src/persistence.js';
import { createEmptyStore, memoryContentDigest, MemoryStore } from '../src/memory-store.js';
import { projectLongFacts } from '../src/continuity.js';

const clone = value => structuredClone(value);
const row = event => ({ messageId: 'm1', floor: 1, event, status: 'frozen', frozen: true });
function storage() {
    const data = new Map();
    return { getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value), removeItem: key => data.delete(key),
        key: index => [...data.keys()][index], get length() { return data.size; } };
}
function fixture(authority = false, sharedStorage = storage(), sessionStorage = storage()) {
    let remote = createEmptyStore('a'), writes = 0;
    remote.summaries.m1 = row('original');
    const metadata = { cache_memory: clone(remote) };
    const options = { getChatId: () => 'a', getMetadata: () => metadata, storage: sharedStorage, sessionStorage,
        readRemoteStore: async () => clone(remote), saveMetadata: async () => { writes++; remote = clone(metadata.cache_memory); },
        ...(authority ? { readAuthoritativeStore: async () => ({ revision: remote.sync.revision, store: clone(remote) }),
            commitAuthoritative: async (_, payload) => { writes++; remote = clone(payload.snapshot); return { record: { revision: remote.sync.revision, store: clone(remote) } }; } } : {}) };
    const p = new MemoryPersistenceCoordinator(options); p.activate('a', metadata.cache_memory);
    return { p, options, metadata, get remote() { return remote; }, set remote(value) { remote = value; }, get writes() { return writes; } };
}

for (const authority of [false, true]) test(`idle cached records, server deletions and frozen snapshots never become edits (authority=${authority})`, async () => {
    const f = fixture(authority);
    f.remote = createEmptyStore('a');
    f.remote.tombstones['Summary:m1'] = { deletedAt: 'explicit deletion' };
    f.remote.injectionSnapshot = { value: 'server frozen bytes', blocks: [] };
    for (let n = 0; n < 4; n++) {
        assert.equal((await f.p.verify()).state, 'confirmed');
        assert.equal((await f.p.reread()).state, 'confirmed');
        assert.equal(memoryContentDigest(f.metadata.cache_memory), memoryContentDigest(f.remote));
        await f.p.enqueue(f.metadata.cache_memory); await f.p.flush();
    }
    assert.equal(f.metadata.cache_memory.summaries.m1, undefined);
    assert.equal(f.writes, 0); assert.equal(f.p.pending.size, 0); assert.equal(f.p.conflicts.size, 0);
});

for (const authority of [false, true]) test(`idle old device adopts the newer server copy on its next check (authority=${authority})`, async () => {
    const f = fixture(authority);
    f.metadata.cache_memory.summaries.m1.event = 'old computer';
    f.p.activate('a', f.metadata.cache_memory);
    f.remote.summaries.m1.event = 'phone latest';
    f.remote.summaries.m2 = { messageId: 'm2', floor: 2, event: 'new phone summary', status: 'frozen', frozen: true };
    const state = await f.p.verify();
    assert.equal(state.state, 'confirmed');
    assert.equal(f.metadata.cache_memory.summaries.m1.event, 'phone latest');
    assert.ok(f.metadata.cache_memory.summaries.m2);
    assert.equal(f.writes, 0);
    assert.equal(f.p.conflicts.size, 0);
});

for (const authority of [false, true]) test(`another client's latest complete upload clears a stale pending draft in favor of that exact snapshot (authority=${authority})`, async () => {
    const f = fixture(authority), resume = f.p.pauseSaves('a');
    f.metadata.cache_memory.summaries.m1.event = 'old unsent computer edit';
    await f.p.enqueue(f.metadata.cache_memory, 'offline edit');
    f.remote.summaries.m1.event = 'phone selected version';
    f.remote.summaries.m2 = { messageId: 'm2', floor: 2, event: 'phone added layer', status: 'frozen', frozen: true };
    f.remote.sync.revision++;
    f.remote.sync.writerId = 'phone-writer';
    f.remote.sync.writeId = 'phone-writer:123'; // Automatic upload after generating one new Summary.
    assert.equal(f.p.pending.has('a'), true);
    assert.equal(await f.p.adoptExternalManualUpload('a'), true);
    assert.equal(f.metadata.cache_memory.summaries.m1.event, 'phone selected version');
    assert.ok(f.metadata.cache_memory.summaries.m2);
    assert.equal(f.p.pending.size, 0);
    assert.equal(f.p.conflicts.size, 0);
    resume({ retryPending: false });
});

for (const authority of [false, true]) test(`a stale auto-save adopts another device's newer full snapshot without writing back (authority=${authority})`, async () => {
    const f = fixture(authority), resume = f.p.pauseSaves('a');
    f.metadata.cache_memory.summaries.m1.event = '电脑离线时的旧版本';
    await f.p.enqueue(f.metadata.cache_memory, 'offline edit');
    const canonical = clone(f.remote);
    canonical.summaries.m1.event = '手机最新版本';
    canonical.summaries.m2 = { messageId: 'm2', floor: 2, event: '手机自动生成的新一层', status: 'frozen', frozen: true };
    canonical.sync.revision++;
    canonical.sync.writerId = 'phone-writer';
    canonical.sync.writeId = 'phone-writer:automatic:123';
    f.remote = canonical;
    resume({ retryPending: false });
    assert.equal((await f.p.flush()).state, 'confirmed');
    assert.equal(f.metadata.cache_memory.summaries.m1.event, '手机最新版本');
    assert.equal(f.metadata.cache_memory.summaries.m2.event, '手机自动生成的新一层');
    assert.equal(f.writes, 0);
    assert.equal(f.p.pending.size, 0);
});

for (const authority of [false, true]) test(`manual edits survive a newer disjoint auto-save and stop on same-record conflicts (authority=${authority})`, async () => {
    for (const conflicting of [false, true]) {
        const f = fixture(authority), resume = f.p.pauseSaves('a');
        const store = new MemoryStore({ getChatId: () => 'a', getMetadata: () => f.metadata, saveMetadata: (value, reason) => f.p.enqueue(value, reason) });
        store.updateSummary('m1', { event: '电脑手动修改' });
        // Derived updates may replace the queued reason before it is written.
        f.metadata.cache_memory.injectionSnapshot = { value: 'derived', blocks: [] };
        await f.p.enqueue(f.metadata.cache_memory, 'injection snapshot');
        f.remote.summaries.m2 = { ...row('手机生成的下一层'), messageId: 'm2', floor: 2 };
        if (conflicting) f.remote.summaries.m1.event = '手机修改了同一条';
        Object.assign(f.remote.sync, { revision: 1, writerId: 'phone', writeId: 'phone:automatic:1' });
        resume({ retryPending: false });
        const state = await f.p.verify('a', { background: true });
        if (conflicting) {
            assert.equal(state.state, 'conflict');
            assert.equal(f.p.conflictBundle().local.summaries.m1.event, '电脑手动修改');
            assert.equal(f.writes, 0);
        } else {
            assert.equal(state.state, 'confirmed');
            assert.equal(f.remote.summaries.m1.event, '电脑手动修改');
            assert.equal(f.remote.summaries.m2.event, '手机生成的下一层');
            assert.ok(f.writes > 0);
        }
    }
});

test('a long fact edit changes the currently displayed source and survives a server reload', async () => {
    const f = fixture();
    const makeLong = (floor, text, action) => ({ id: `long-${floor}`, startFloor: floor, endFloor: floor,
        memoryKind: 'facts', status: 'frozen', frozen: true, content: text,
        factUpdates: [{ id: 'fact-one', ...(action === 'replace' ? { previousId: 'fact-one' } : {}), action, text }] });
    f.remote.longMemories = [makeLong(1, '旧事实', 'add'), makeLong(2, '当前事实', 'replace')];
    await f.p.loadLatest();
    const store = new MemoryStore({ getChatId: () => 'a', getMetadata: () => f.metadata, saveMetadata: (value, reason) => f.p.enqueue(value, reason) });
    assert.equal(store.updateFact('fact-one', '$& 与手动修正').text, '$& 与手动修正');
    assert.equal((await f.p.flush()).state, 'confirmed');
    await f.p.loadLatest();
    assert.equal(f.remote.longMemories[0].content, '旧事实');
    assert.equal(f.remote.longMemories[1].content, '$& 与手动修正');
    assert.equal(projectLongFacts(store.current()).facts[0].text, '$& 与手动修正');
});

for (const authority of [false, true]) test(`unchanged background checks reuse the verified baseline and keep detecting changed remote data (authority=${authority})`, async () => {
    const f = fixture(authority);
    assert.equal((await f.p.loadLatest()).state, 'confirmed');
    let backupReads = 0;
    const readBackup = f.p.readVerifiedBackup.bind(f.p);
    f.p.readVerifiedBackup = id => { backupReads++; return readBackup(id); };
    await f.p.verify('a', { background: true });
    assert.equal(backupReads, 0);
    f.remote.summaries.m1.event = '远端新内容';
    f.remote.sync.revision++;
    assert.equal((await f.p.verify('a', { background: true })).state, 'confirmed');
    assert.ok(backupReads > 0);
    assert.equal(f.metadata.cache_memory.summaries.m1.event, '远端新内容');
});

test('pausing verification aborts only the background read and releases its lock', async () => {
    const f = fixture();
    let readSignal, finish;
    f.p.readRemoteStore = (_, { signal }) => new Promise((resolve, reject) => {
        readSignal = signal;
        finish = () => resolve(clone(f.remote));
        signal.addEventListener('abort', () => reject(new Error('read cancelled')), { once: true });
    });
    const background = f.p.verify('a', { background: true });
    await Promise.resolve();
    f.p.cancelBackgroundRead();
    assert.equal(readSignal.aborted, true);
    await background;
    const manual = f.p.reread();
    await Promise.resolve();
    f.p.cancelBackgroundRead();
    assert.equal(readSignal.aborted, false);
    finish();
    assert.equal((await manual).state, 'confirmed');
});

test('unchanged activation cannot enqueue an automatic write even before the first server read', async () => {
    const f = fixture();
    await f.p.enqueue(f.metadata.cache_memory); await f.p.flush();
    assert.equal(f.writes, 0); assert.equal(f.p.pending.size, 0);
});

test('a read returning after a real local edit never replaces or confirms that edit', async () => {
    const f = fixture(); let release;
    f.p.readRemoteStore = () => new Promise(resolve => { release = resolve; });
    const reading = f.p.reread(); await Promise.resolve();
    f.metadata.cache_memory.summaries.m1.event = 'real new edit';
    release(clone(f.remote)); await reading;
    assert.equal(f.metadata.cache_memory.summaries.m1.event, 'real new edit');
    assert.notEqual(f.p.getState().state, 'confirmed'); assert.equal(f.writes, 0);
});

test('live windows do not restore, merge or erase each other journals; the owning tab reload recovers', async () => {
    const shared = storage(), session = storage(), first = fixture(false, shared, session);
    first.p.getChatId = () => 'inactive';
    first.metadata.cache_memory.summaries.m1.event = 'owner unsaved edit';
    await first.p.enqueue(first.metadata.cache_memory);
    const originalJournal = shared.getItem(first.p.storageKey);
    const idle = fixture(false, shared, storage());
    assert.equal(idle.p.pending.size, 0); idle.p.persistPending();
    assert.equal(shared.getItem(first.p.storageKey), originalJournal);
    const reload = new MemoryPersistenceCoordinator(first.options);
    assert.equal(reload.storageKey, first.p.storageKey);
    assert.equal(reload.pending.get('a').snapshot.summaries.m1.event, 'owner unsaved edit');
});

test('ordinary ST explicit upload becomes canonical after a competing server edit', async () => {
    const f = fixture(), before = clone(f.remote); let reads = 0;
    f.metadata.cache_memory.summaries.m1.event = 'local choice';
    f.p.readRemoteStore = async () => { if (++reads === 2) f.remote.summaries.m1.event = 'competing edit'; return clone(f.remote); };
    assert.equal((await f.p.uploadCurrentChat()).state, 'confirmed');
    assert.equal(f.writes, 1); assert.equal(f.remote.summaries.m1.event, 'local choice');
    assert.notDeepEqual(f.p.uploadBackup().store, before);
    assert.equal(f.p.uploadBackup().store.summaries.m1.event, 'competing edit');
});

test('ordinary ST manual readback mismatch retains the local branch and server backup', async () => {
    const f = fixture(); let reads = 0;
    f.metadata.cache_memory.summaries.m1.event = 'local choice';
    f.p.readRemoteStore = async () => { if (++reads === 3) f.remote.summaries.m1.event = 'post-save competing edit'; return clone(f.remote); };
    assert.equal((await f.p.uploadCurrentChat()).state, 'conflict');
    assert.equal(f.writes, 1); assert.ok(f.p.uploadBackup());
    assert.equal(f.p.conflictBundle().local.summaries.m1.event, 'local choice');
    assert.equal(f.p.conflictBundle().remote.summaries.m1.event, 'post-save competing edit');
    await f.p.flush(); assert.equal(f.writes, 1);
});

test('duplicated tab sessionStorage cannot inherit a live journal, including a duplicate of a duplicate', async () => {
    const held = new Set();
    const locks = { request: async (key, _, callback) => {
        if (held.has(key)) return callback(null);
        held.add(key);
        try { return await callback({ name: key }); } finally { held.delete(key); }
    } };
    const shared = storage(), firstSession = storage();
    const make = session => {
        const metadata = {cache_memory: createEmptyStore('a')};
        const p = new MemoryPersistenceCoordinator({getChatId: () => 'inactive', getMetadata: () => metadata, storage: shared, sessionStorage: session, locks});
        return {p, metadata};
    };
    const first = make(firstSession); await first.p.ready;
    first.metadata.cache_memory.summaries.m1 = row('only first edited'); await first.p.enqueue(first.metadata.cache_memory);
    const duplicateSession = storage(); duplicateSession.setItem('cache_memory_pending_saves_v1', first.p.storageKey);
    const duplicate = make(duplicateSession); await duplicate.p.ready;
    assert.equal(duplicate.p.pending.size, 0); assert.notEqual(duplicate.p.storageKey, first.p.storageKey);
    duplicate.metadata.cache_memory.summaries.m1 = row('only second edited'); await duplicate.p.enqueue(duplicate.metadata.cache_memory);
    const thirdSession = storage(); thirdSession.setItem('cache_memory_pending_saves_v1', duplicate.p.storageKey);
    const third = make(thirdSession); await third.p.ready;
    assert.equal(third.p.pending.size, 0); assert.notEqual(third.p.storageKey, duplicate.p.storageKey);
    for (const {p} of [first, duplicate, third]) p.releaseJournal();
    await new Promise(resolve => setImmediate(resolve));
    const reloaded = make(firstSession); await reloaded.p.ready;
    assert.equal(reloaded.p.pending.get('a').snapshot.summaries.m1.event, 'only first edited'); reloaded.p.releaseJournal();
});

test('read-only source bookkeeping stays clean without replacing the server merge base for the next real edit', async () => {
    const f = fixture();
    f.metadata.cache_memory.summaries.m1.sourceFingerprint = 'rebound-source';
    f.p.noteReadOnlySnapshot(f.metadata.cache_memory);
    f.metadata.cache_memory.injectionSnapshot = { value: 'changed window', blocks: [] };
    f.p.noteReadOnlySnapshot(f.metadata.cache_memory, { projectionOnly: true });
    await f.p.enqueue(f.metadata.cache_memory); assert.equal(f.p.pending.size, 0);
    f.metadata.cache_memory.summaries.m1.event = 'real edit after bookkeeping';
    await f.p.enqueue(f.metadata.cache_memory);
    assert.equal((await f.p.flush()).state, 'confirmed'); assert.equal(f.writes, 1);
    assert.equal(f.remote.summaries.m1.event, 'real edit after bookkeeping');
});

test('LAN HTTP without Web Locks isolates copied live journals using the browser channel', async () => {
    const channels = new Set();
    const createJournalChannel = () => {
        const channel = {onmessage:null, close:()=>channels.delete(channel), postMessage(data) {
            for (const other of channels) if (other!==channel) queueMicrotask(()=>other.onmessage?.({data}));
        }};channels.add(channel);return channel;
    };
    const shared=storage(), session=storage();
    const make = ownSession => {
        const metadata={cache_memory:createEmptyStore('a')};
        return {metadata,p:new MemoryPersistenceCoordinator({getChatId:()=> 'inactive',getMetadata:()=>metadata,storage:shared,sessionStorage:ownSession,createJournalChannel})};
    };
    const first=make(session);await first.p.ready;
    first.metadata.cache_memory.summaries.m1=row('only owner edited');await first.p.enqueue(first.metadata.cache_memory);
    const copied=storage();copied.setItem('cache_memory_pending_saves_v1',first.p.storageKey);
    const duplicate=make(copied);await duplicate.p.ready;
    assert.notEqual(duplicate.p.storageKey,first.p.storageKey);assert.equal(duplicate.p.pending.size,0);
    duplicate.p.persistPending();assert.ok(shared.getItem(first.p.storageKey));
    first.p.releaseJournal();duplicate.p.releaseJournal();
    const reload=make(session);await reload.p.ready;
    assert.equal(reload.p.pending.get('a').snapshot.summaries.m1.event,'only owner edited');reload.p.releaseJournal();
});
