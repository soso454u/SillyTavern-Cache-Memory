import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryPersistenceCoordinator } from '../src/persistence.js';
import { createEmptyStore } from '../src/memory-store.js';
import { normalizeSettings } from '../src/defaults.js';

const clone = structuredClone;
const summary = (id, event) => ({ messageId: id, floor: 1, event, raw: event, status: 'frozen', frozen: true });
function fixture(policy) {
    const metadata = { cache_memory: createEmptyStore('a') };
    metadata.cache_memory.summaries.shared = summary('shared', 'local');
    metadata.cache_memory.summaries.local = summary('local', 'local only');
    let remote = createEmptyStore('a'), writes = 0;
    remote.summaries.shared = summary('shared', 'server');
    remote.summaries.server = summary('server', 'server only');
    const data = new Map();
    const storage = { getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value), removeItem: key => data.delete(key) };
    const p = new MemoryPersistenceCoordinator({ getChatId: () => 'a', getMetadata: () => metadata,
        getConflictPolicy: () => policy, storage, durableStorage: null,
        readRemoteStore: async () => clone(remote), saveMetadata: async () => { writes++; remote = clone(metadata.cache_memory); } });
    p.activate('a', metadata.cache_memory);
    return { p, metadata, data, get remote() { return remote; }, get writes() { return writes; } };
}

test('sync conflict choice is validated and defaults to manual for existing users', () => {
    assert.equal(normalizeSettings().memoryConflictPolicy, 'ask');
    assert.equal(normalizeSettings({ memoryConflictPolicy: 'invalid' }).memoryConflictPolicy, 'ask');
    for (const memoryConflictPolicy of ['local', 'server']) assert.equal(normalizeSettings({ memoryConflictPolicy }).memoryConflictPolicy, memoryConflictPolicy);
});

for (const policy of ['local', 'server']) test(`${policy} policy resolves without a dialog, backs up both sides, and continues later saves`, async () => {
    const f = fixture(policy);
    f.p.holdConflict('a', f.metadata.cache_memory, f.remote);
    assert.equal((await f.p.flush()).state, 'confirmed', JSON.stringify(f.p.getState()));
    assert.equal(f.remote.summaries.shared.event, policy);
    assert.ok(f.remote.summaries.local);
    assert.ok(f.remote.summaries.server);
    assert.equal(f.p.conflicts.size, 0);
    const backups = [...f.data].filter(([key]) => key.startsWith('cache_memory_verified_backup')).map(([, raw]) => JSON.parse(raw));
    assert.ok(backups[0].snapshots.some(row => row.store.summaries.shared.event === 'local'));
    assert.ok(backups[0].snapshots.some(row => row.store.summaries.shared.event === 'server'));
    f.metadata.cache_memory.summaries.next = summary('next', 'next turn');
    await f.p.enqueue(f.metadata.cache_memory, 'summary');
    assert.equal((await f.p.flush()).state, 'confirmed', JSON.stringify(f.p.getState()));
    assert.equal(f.remote.summaries.next.event, 'next turn');
});

test('manual policy keeps a conflict pending without writing', async () => {
    const f = fixture('ask');
    f.p.holdConflict('a', f.metadata.cache_memory, f.remote);
    assert.equal((await f.p.flush()).state, 'conflict');
    assert.equal(f.writes, 0);
});

test('an automatically discovered integrity conflict resolves within the same awaited flush', async () => {
    const f = fixture('local');
    f.metadata.cache_memory.summaries.shared.event = 'edited local';
    await f.p.enqueue(f.metadata.cache_memory, 'summary');
    assert.equal((await f.p.flush()).state, 'confirmed', JSON.stringify(f.p.getState()));
    assert.equal(f.remote.summaries.shared.event, 'edited local');
    assert.ok(f.remote.summaries.local);
    assert.ok(f.remote.summaries.server);
});

test('automatic policy leaves both branches intact and reports a real network failure', async () => {
    const f = fixture('local');
    f.p.readRemoteStore = async () => { throw new Error('Load failed'); };
    f.p.holdConflict('a', f.metadata.cache_memory, f.remote);
    assert.equal((await f.p.flush()).state, 'failed');
    assert.equal(f.writes, 0);
    assert.ok(f.p.conflicts.has('a'));
    assert.equal(f.metadata.cache_memory.summaries.shared.event, 'local');
});

test('automatic policy never overwrites anything if backup persistence fails', async () => {
    const f = fixture('server');
    f.p.storage.setItem = () => { throw new Error('quota exceeded'); };
    f.p.holdConflict('a', f.metadata.cache_memory, f.remote);
    assert.equal((await f.p.flush()).state, 'failed');
    assert.equal(f.writes, 0);
    assert.ok(f.p.conflicts.has('a'));
});


test('server preference confirms without writing when its snapshot already contains all records', async () => {
    const f = fixture('server');
    delete f.metadata.cache_memory.summaries.local;
    f.p.holdConflict('a', f.metadata.cache_memory, f.remote);
    assert.equal((await f.p.flush()).state, 'confirmed', JSON.stringify(f.p.getState()));
    assert.equal(f.writes, 0);
    assert.equal(f.metadata.cache_memory.summaries.shared.event, 'server');
});

test('restored conflicts use the saved preference on the next verification', async () => {
    const f = fixture('local');
    f.p.conflicts.set('a', { local: clone(f.metadata.cache_memory), remote: clone(f.remote) });
    f.p.setState('a', 'conflict');
    assert.equal((await f.p.verify('a', { background: true })).state, 'confirmed');
    assert.equal(f.remote.summaries.shared.event, 'local');
});

for (const policy of ['local', 'server']) test(`authoritative commits respect ${policy} preference and confirm read-back`, async () => {
    const f = fixture(policy);
    let record = { chatId: 'a', revision: 4, store: clone(f.remote) };
    let commits = 0;
    f.p.readAuthoritativeStore = async () => clone(record);
    f.p.commitAuthoritative = async (_id, payload) => {
        assert.equal(payload.baseRevision, record.revision);
        commits++;
        record = { chatId: 'a', revision: record.revision + 1, store: clone(payload.snapshot) };
        return { record: clone(record) };
    };
    f.p.holdConflict('a', f.metadata.cache_memory, f.remote);
    assert.equal((await f.p.flush()).state, 'confirmed', JSON.stringify(f.p.getState()));
    assert.equal(record.store.summaries.shared.event, policy);
    assert.ok(record.store.summaries.local);
    assert.ok(record.store.summaries.server);
    assert.equal(commits, 1);
});

for (const policy of ['local', 'server', 'ask']) test(`${policy} policy only suppresses actionable conflict notifications in automatic mode`, async () => {
    const { CacheMemoryUI } = await import('../src/ui.js');
    const notices = [];
    const ui = { store: { current: () => ({ chatId: 'a' }) }, getSettings: () => ({ memoryConflictPolicy: policy }),
        notifyOutside: (...args) => notices.push(args) };
    CacheMemoryUI.prototype.notifySaveState.call(ui, 'a', { state: 'conflict', detail: 'conflict' });
    assert.equal(notices.length, policy === 'ask' ? 1 : 0);
    CacheMemoryUI.prototype.notifySaveState.call(ui, 'a', { state: 'failed', detail: 'Load failed' });
    assert.equal(notices.at(-1)[0], 'error');
    assert.match(notices.at(-1)[1], /Load failed/);
});
