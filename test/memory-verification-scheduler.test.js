import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryVerificationScheduler } from '../src/persistence.js';

function fixture(check, idleInterval) {
    let time = 0, nextId = 0;
    const timers = new Map(), calls = [], controller = new AbortController();
    const state = { chat: null, enabled: false, pending: false, visible: true, online: true };
    const reconcile = createMemoryVerificationScheduler({ idleInterval, getChatId: () => state.chat,
        canCheck: () => state.visible && state.online && (state.enabled || state.pending),
        check: async (id, flags) => { calls.push({ id, ...flags }); return check?.(id, flags); }, signal: controller.signal,
        now: () => time, setTimer: (callback, delay) => { timers.set(++nextId, { callback, at: time + delay }); return nextId; },
        clearTimer: id => timers.delete(id) });
    const settle = () => new Promise(resolve => setImmediate(resolve));
    const advance = async duration => {
        time += duration;
        for (const [id, task] of timers) {
            if (task.at > time) continue;
            timers.delete(id);
            task.callback();
        }
        await settle();
    };
    return { state, calls, timers, controller, reconcile, advance, settle };
}

test('verification has one timer only when visible, online and working with an active chat', async () => {
    const f = fixture();
    f.reconcile();
    assert.equal(f.timers.size, 0);
    f.state.chat = 'a'; f.reconcile();
    assert.equal(f.timers.size, 0);
    f.state.pending = true; f.reconcile();
    assert.equal(f.timers.size, 1);
    f.state.pending = false; f.reconcile();
    assert.equal(f.timers.size, 0);
    f.state.enabled = true; f.reconcile({ immediate: true, force: true });
    await f.advance(250);
    assert.deepEqual(f.calls, [{ id: 'a', probe: false }]);
    await f.advance(59999);
    assert.equal(f.calls.length, 1);
    await f.advance(1);
    assert.equal(f.calls.length, 2);
    f.state.visible = false; f.reconcile();
    f.state.online = false; f.reconcile();
    await f.advance(300000);
    assert.equal(f.calls.length, 2);
    f.state.online = true; f.reconcile({ probe: true });
    assert.equal(f.timers.size, 0);
    f.state.visible = true; f.reconcile({ immediate: true });
    await f.advance(250);
    assert.deepEqual(f.calls.at(-1), { id: 'a', probe: true });
    f.state.chat = 'b'; f.reconcile();
    assert.equal(f.timers.size, 1);
    f.controller.abort();
    assert.equal(f.timers.size, 0);
});

test('focus, visibility, reconnect and the timer cannot overlap checks, and repeated failures back off', async () => {
    let finish;
    const f = fixture(() => new Promise(resolve => { finish = resolve; }));
    Object.assign(f.state, { chat: 'a', enabled: true });
    f.reconcile({ immediate: true });
    f.reconcile({ immediate: true });
    await f.advance(250);
    f.reconcile({ immediate: true });
    f.reconcile({ probe: true });
    await f.advance(60000);
    assert.equal(f.calls.length, 1);
    assert.equal(f.timers.size, 0);
    finish({ state: 'failed' }); await f.settle();
    await f.advance(250);
    assert.deepEqual(f.calls, [{ id: 'a', probe: false }, { id: 'a', probe: true }]);
    finish({ state: 'failed' }); await f.settle();
    await f.advance(119999);
    assert.equal(f.calls.length, 2);
    await f.advance(1);
    assert.equal(f.calls.length, 3);
    f.controller.abort();
    finish({ state: 'confirmed' }); await f.settle();
    assert.equal(f.timers.size, 0);
});

test('a throttled background read respects Retry-After even on focus and reconnect', async () => {
    const f = fixture(() => ({ state: 'deferred', retryAfterMs: 90000 }));
    Object.assign(f.state, { chat: 'a', enabled: true });
    f.reconcile({ immediate: true });
    await f.advance(250);
    f.reconcile({ immediate: true });
    f.reconcile({ probe: true });
    await f.advance(89999);
    assert.equal(f.calls.length, 1);
    await f.advance(1);
    assert.equal(f.calls.length, 2);
    f.controller.abort();
});

test('confirmed idle chats poll less, but a scheduled recovery still checks on time', async () => {
    const f = fixture(() => ({ state: 'confirmed' }), 180000);
    Object.assign(f.state, { chat: 'a', enabled: true });
    f.reconcile({ immediate: true });
    await f.advance(250);
    await f.advance(120000);
    assert.equal(f.calls.length, 1);
    await f.advance(60000);
    assert.equal(f.calls.length, 2);
    f.reconcile({ checkAt: 240250 });
    f.reconcile({ immediate: true });
    await f.advance(5000);
    assert.equal(f.calls.length, 3);
    await f.advance(55000);
    assert.equal(f.calls.length, 4);
    f.controller.abort();
});
