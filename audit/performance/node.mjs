import assert from 'node:assert/strict';
import os from 'node:os';
import { makeFixture, measure } from './fixture.mjs';
import { getSummaryEntries } from '../../src/opening-source.js?v=1.27.45';
import { memoryContentDigest, mergeMemoryStoresThreeWay } from '../../src/memory-store.js?v=1.27.45';
import { MemoryPersistenceCoordinator } from '../../src/persistence.js?v=1.27.45';
import { promptHistoryFloor } from '../../src/history-handoff.js?v=1.27.45';

// Instrumented runs count calls separately; timings from those runs are not used.
const counted = Boolean(globalThis.__auditCounts);
async function count(operation) {
    globalThis.__auditCounts = {};
    await operation();
    return { ...globalThis.__auditCounts };
}
const rows = [];
for (const floors of [100, 300, 600]) {
    const f = makeFixture(floors), before = memoryContentDigest(f.store.current());
    const metrics = {};
    metrics.timeline = await measure(() => getSummaryEntries(f.chat));
    const appended = { name: 'Synthetic', mes: '合成新增回复。'.repeat(85), gen_started: 'appended-generation' };
    metrics.appendRebuild = await measure(() => { f.chat.push(appended); try { return f.store.syncMessages(f.chat); } finally { f.chat.pop(); } });
    metrics.timelineValidation = await measure(() => f.store.changedTimelineFloor(f.chat));
    metrics.promptHistoryFloor = await measure(() => assert.equal(promptHistoryFloor(f.chat, f.chat, f.store.current().summaries), floors));
    metrics.currentRead100 = await measure(() => { for (let i = 0; i < 100; i++) f.store.current(); });
    metrics.digest = await measure(() => memoryContentDigest(f.store.current()));
    metrics.missingPlan = await measure(() => f.summarizer.getMissingMemoryPlan());
    // Existing background work means the real injection check may inspect but must not generate.
    f.summarizer.automaticBackfill = Promise.resolve(null);
    metrics.injectionBusyCheck = await measure(() => f.summarizer.completeBeforeInjection());
    f.summarizer.automaticBackfill = null;
    const full = makeFixture(floors, { complete: true });
    metrics.injectionCompleteCheck = await measure(async () => {
        const result = await full.summarizer.completeBeforeInjection();
        assert.equal(result.remaining, 0);
    });
    const base = structuredClone(f.store.current()), local = structuredClone(base), remote = structuredClone(base);
    const firstId = Object.keys(local.summaries)[0];
    local.summaries[firstId].event += '本机独立编辑';
    remote.summaries[Object.keys(remote.summaries).at(-1)].event += '另一设备独立编辑';
    metrics.threeWayMerge = await measure(() => {
        const merged = mergeMemoryStoresThreeWay(base, local, remote, base.chatId);
        assert.equal(merged.conflicts.length, 0);
    });
    let remoteReads = 0;
    const coordinator = new MemoryPersistenceCoordinator({ getChatId: () => base.chatId, getMetadata: () => f.metadata,
        readRemoteStore: async () => { remoteReads++; return structuredClone(base); }, saveMetadata: async () => { throw new Error('Read-only measurement'); },
        storage: null, durableStorage: null });
    await coordinator.ready;
    coordinator.activate(base.chatId, f.store.current());
    metrics.verifyUnchangedMock = await measure(async () => assert.equal((await coordinator.verify()).state, 'confirmed'));
    const authority = new MemoryPersistenceCoordinator({ getChatId: () => base.chatId, getMetadata: () => f.metadata,
        readRemoteStore: async () => structuredClone(base), saveMetadata: async () => { throw new Error('No write expected'); },
        readAuthoritativeStore: async () => ({ chatId: base.chatId, revision: base.sync.revision, store: structuredClone(base) }),
        storage: null, durableStorage: null });
    await authority.ready; authority.activate(base.chatId, f.store.current());
    metrics.verifyAuthorityUnchangedMock = await measure(async () => assert.equal((await authority.verify()).state, 'confirmed'));
    metrics.nativeSaveMock = await measure(async () => {
        const page = { cache_memory: structuredClone(base) };
        let disk = structuredClone(base), saves = 0, reads = 0;
        const p = new MemoryPersistenceCoordinator({ getChatId: () => base.chatId, getMetadata: () => page,
            readRemoteStore: async () => { reads++; return structuredClone(disk); },
            saveMetadata: async () => { saves++; disk = structuredClone(page.cache_memory); }, storage: null, durableStorage: null });
        await p.ready; p.activate(base.chatId, page.cache_memory);
        page.cache_memory.summaries[firstId].event += '合成本机修改';
        await p.enqueue(page.cache_memory, 'manual edit');
        assert.equal((await p.flush(base.chatId)).state, 'confirmed');
        assert.equal(saves, 1); assert.equal(reads, 2, 'Must retain pre-save read and readback');
        assert.equal(memoryContentDigest(disk), memoryContentDigest(page.cache_memory));
    }, { warmup: 3, samples: 15 });
    const readsBefore = remoteReads;
    await coordinator.verify(); await coordinator.verify();
    const counters = counted ? {
        timeline: await count(() => getSummaryEntries(f.chat)),
        missingPlan: await count(() => f.summarizer.getMissingMemoryPlan()),
        injection: await count(() => full.summarizer.completeBeforeInjection()),
        verify: await count(() => coordinator.verify()),
        verifyAuthority: await count(() => authority.verify()),
    } : undefined;
    // Reproduces the queue boundary with a controllable gate; no model request.
    let release;
    full.summarizer.queue = new Promise(resolve => { release = resolve; });
    full.summarizer.automaticBackfill = Promise.resolve(null);
    let settled = false;
    const pending = full.summarizer.completeBeforeInjection().then(() => { settled = true; });
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(settled, false, 'Injection still waits for the queue before checking automaticBackfill');
    release(); await pending;
    assert.equal(before, memoryContentDigest(f.store.current()), 'Read-only benchmark changed synthetic memory');
    rows.push({ floors, messages: f.chat.length, summaries: Object.keys(base.summaries).length,
        chatBytes: Buffer.byteLength(JSON.stringify(f.chat)), storeBytes: Buffer.byteLength(JSON.stringify(base)),
        metrics, verifyReadsForTwoUnchangedPolls: remoteReads - readsBefore - (counted ? 1 : 0),
        queueGateHeldMs: 30, queueBlocked: true, counters });
}
console.log(JSON.stringify({ baseline: 'b04f358 / v1.27.44', candidate: 'v1.27.45', runtime: process.version, platform: `${os.platform()} ${os.arch()}`,
    cpu: os.cpus()[0]?.model, instrumented: counted, measuredAt: new Date().toISOString(), rows }, null, 2));
