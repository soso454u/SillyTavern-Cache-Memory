import { LocalMemoryStorage } from './local-memory-storage.js?v=1.27.81';
import { aggregateVersion, summaryVersion, memoryContentDigest, mergeForCurrentChat, mergeMemoryStoresSafely, normalizeStore } from './memory-store.js?v=1.27.82';
import { retryOperation, waitForRetry } from './retry.js?v=1.27.81';
import { chatFileIdentity, memoryFromChatFile } from './chat-file.js?v=1.27.81';

export const MEMORY_SAVE_STATES = Object.freeze({
    PENDING: 'pending',
    SAVING: 'saving',
    CONFIRMED: 'confirmed',
    FAILED: 'failed',
    UNKNOWN: 'unknown',
    CONFLICT: 'conflict',
});

export function createMemoryVerificationScheduler({ getChatId, canCheck, check, signal, onError = () => {},
    now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, idleInterval = 60000 }) {
    const interval = 60000;
    let chatId, timer = null, timerAt, lastCheck = -Infinity, nextCheck;
    let retryAt = 0, requestedAt = Infinity, recoveryAt = Infinity;
    let failures = 0, running = false, needsProbe = false, eligible = false;

    const clear = () => {
        if (timer !== null) clearTimer(timer);
        timer = null;
    };
    const reconcile = ({ immediate = false, probe = false, force = false, checkAt = Infinity } = {}) => {
        if (signal.aborted) return;
        needsProbe ||= probe;
        const active = getChatId();
        if (active !== chatId) {
            chatId = active;
            lastCheck = -Infinity;
            nextCheck = now() + interval;
            requestedAt = recoveryAt = Infinity;
            failures = 0;
        }
        // An earlier focus check must not consume a later recovery deadline.
        recoveryAt = Math.min(recoveryAt, checkAt);
        const resumed = !eligible;
        eligible = Boolean(active && canCheck(active));
        if (!eligible) { clear(); return; }
        if (needsProbe || immediate && (!running || force || resumed)) {
            const soon = now() + 250;
            requestedAt = Math.min(requestedAt, force || needsProbe ? soon : Math.max(soon, lastCheck + 5000));
        }
        if (running) return;
        const at = Math.max(retryAt, Math.min(nextCheck, requestedAt, recoveryAt));
        if (timer !== null && timerAt === at) return;
        clear();
        timerAt = at;
        timer = setTimer(() => void run(), Math.max(0, at - now()));
    };
    const run = async () => {
        timer = null;
        const active = getChatId();
        if (signal.aborted || running || !active || active !== chatId || !canCheck(active)) return;
        running = true;
        lastCheck = now();
        requestedAt = Infinity;
        if (lastCheck >= recoveryAt) recoveryAt = Infinity;
        const probe = needsProbe;
        needsProbe = false;
        let failed = false, confirmed = false;
        try {
            const result = await check(active, { probe });
            confirmed = result?.state === MEMORY_SAVE_STATES.CONFIRMED;
            failed = [MEMORY_SAVE_STATES.FAILED, MEMORY_SAVE_STATES.UNKNOWN, 'deferred'].includes(result?.state);
            if (result?.state === 'deferred') retryAt = now() + Math.max(interval, result.retryAfterMs || 0);
        } catch (error) {
            failed = true;
            if (!signal.aborted) onError(error);
        } finally {
            running = false;
            if (active === chatId) {
                failures = failed ? failures + 1 : 0;
                const delay = confirmed ? idleInterval : interval * 2 ** Math.max(0, failures - 1);
                nextCheck = now() + Math.min(300000, delay);
            }
            reconcile();
        }
    };
    signal.addEventListener('abort', clear, { once: true });
    return reconcile;
}

const STORAGE_KEY = 'cache_memory_pending_saves_v1';
const UPLOAD_BACKUP_PREFIX = 'cache_memory_upload_backup_v1:';
const VERIFIED_BACKUP_PREFIX = 'cache_memory_verified_backup_v1:';

const isManualEdit = reason => reason === 'manual edit' || reason === 'state management';
const retainsManualEdit = entry => entry.manualEdit || isManualEdit(entry.reason);
const canAdoptNewerUpload = (entry, remote) => !retainsManualEdit(entry) || remote.sync.writeId.startsWith(`${remote.sync.writerId}:manual:`);

// Absence alone is never proof of an intentional deletion. Normal deletes,
// replacements and clears already write tombstones through MemoryStore.
export function missingMemoryRecords(before, after) {
    const missing = [];
    for (const [section, type] of [['summaries', 'Summary'], ['checkpoints', 'Checkpoint'],
        ['longMemories', 'Long Memory'], ['keepRegistry', 'KEEP'], ['stateOverrides', 'stateOverrides']]) {
        const entries = value => Array.isArray(value?.[section])
            ? Object.fromEntries(value[section].map(row => [row.id, row])) : value?.[section] ?? {};
        const next = entries(after);
        for (const id of Object.keys(entries(before))) {
            if (!Object.hasOwn(next, id) && !after?.tombstones?.[`${type}:${id}`]) missing.push({ type, id });
        }
    }
    return missing;
}

export function withDeadline(operation, timeoutMs = 45000) {
    let timer;
    return Promise.race([Promise.resolve().then(operation), new Promise((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error('保存/读取超时；副本已保留，请恢复网络后重试'), { code: 'SAVE_TIMEOUT' })), timeoutMs);
    })]).finally(() => clearTimeout(timer));
}

function clone(value) {
    return structuredClone(value);
}

function writerId() {
    if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
    return `writer-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function normalizeRemote(value, chatId, openingDefault = true) {
    if (value?.chatId && String(value.chatId) !== chatId) {
        let scope; try { scope = JSON.parse(chatId); } catch { /* Non-scoped caller. */ }
        if (!(Number(value.version) <= 4 && Array.isArray(scope) && scope.length === 3 && value.chatId === scope[2])) throw new Error('服务器记忆的聊天身份不匹配，已停止同步');
    }
    // An empty server response has no preference to override a new chat's inherited choice.
    const remote = normalizeStore(value, chatId);
    if (value == null) remote.autoSummarizeOpening = openingDefault !== false;
    return remote;
}

function validateAuthoritativeRecord(record, chatId) {
    if (!record || !Object.hasOwn(record, 'store') || !Number.isInteger(record.revision) || record.revision < 0
        || record.chatId && record.chatId !== chatId || record.store?.chatId && record.store.chatId !== chatId) throw new Error('权威库返回无法验证的聊天版本');
    if (!record.store && record.revision !== 0) throw new Error('权威库已有版本但记忆为空，已停止同步');
    if (record.store && Number(record.store.version) >= 6 && ['summaries', 'checkpoints', 'longMemories', 'keepRegistry'].some(section => !Object.hasOwn(record.store, section)))
        throw new Error('权威库记忆缺少必要分区，原副本保留');
    return record;
}

// Passive verification has not written anything. Keep the last save status intact.
function deferredVerification(error, background) {
    if (!background || error?.status !== 429) return null;
    const value = error.retryAfter?.trim();
    const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
    return { state: 'deferred', retryAfterMs: Number.isFinite(ms) ? Math.min(2147483647, Math.max(0, ms)) : 0 };
}

export class MemoryPersistenceCoordinator {
    constructor({ getConflictPolicy = () => 'ask', getChatId, getMetadata, readRemoteStore, saveMetadata, readAuthoritativeStore = null, readAuthoritativeHistory = null, commitAuthoritative = null, authoritativeAvailable = () => true, storage = null, durableStorage = globalThis.indexedDB ? new LocalMemoryStorage() : null, sessionStorage = null, locks = null, createJournalChannel = null, onStatus = () => {}, timeoutMs = 45000, retryDelay = waitForRetry }) {
        this.getConflictPolicy = getConflictPolicy;
        this.retryDelay = retryDelay;
        this.getChatId = getChatId;
        this.getMetadata = getMetadata;
        this.importedChatBindings = new Set();
        this.readRemoteStore = readRemoteStore;
        this.saveMetadata = saveMetadata;
        this.readAuthoritativeStore = readAuthoritativeStore;
        this.readAuthoritativeHistory = readAuthoritativeHistory;
        this.commitAuthoritative = commitAuthoritative;
        this.authoritativeAvailable = authoritativeAvailable;
        this.storage = storage;
        this.durableStorage = durableStorage;
        this.journalWrite = Promise.resolve(true);
        this.backups = new Map();
        this.verifiedBackups = new Map();
        this.backupWrite = Promise.resolve();
        this.onStatus = onStatus;
        this.writerId = writerId();
        this.storageKey = typeof storage?.key === 'function' ? `${STORAGE_KEY}:${this.writerId}` : STORAGE_KEY;
        // A tab restores its own journal after refresh, never another live tab's
        // unsaved branch. Other journals stay intact for their owning windows.
        this.sessionStorage = sessionStorage;
        this.createJournalChannel = createJournalChannel;
        if (sessionStorage) {
            try {
                this.storageKey = sessionStorage.getItem(STORAGE_KEY) || `${STORAGE_KEY}:${this.writerId}`;
                sessionStorage.setItem(STORAGE_KEY, this.storageKey);
            } catch { this.sessionStorage = null; }
        }
        this.restoredJournals = new Map();
        this.sequence = 0;
        this.timeoutMs = timeoutMs;
        this.epoch = 0;
        this.readSequence = 0;
        this.readController = null;
        this.uncertainWrites = new Map();
        this.pending = new Map();
        this.baselines = new Map();
        this.states = new Map();
        this.conflicts = new Map();
        this.running = new Map();
        this.pausedSaves = new Map();
        this.replacementStores = new Map();
        this.replacementRuns = new Map();
        this.journalReady = false;
        this.ready = this.claimJournal(locks);
    }

    claimJournal(locks) {
        this.journalReady = false;
        const restore = () => {
            this.restorePending();
            if (this.durableStorage) return this.restoreDurablePending().then(() => { this.journalReady = true; });
            this.journalReady = true;
        };
        if (this.sessionStorage && !locks?.request && this.createJournalChannel) return this.claimJournalByChannel();
        if (!this.sessionStorage || !locks?.request) { return Promise.resolve(restore()); }
        return new Promise(resolve => {
            // Duplicating a browser tab copies sessionStorage. A browser-local
            // lock prevents the duplicate from inheriting the live owner's edits.
            // This is journal ownership only, never a claim of server-side CAS.
            locks.request(`cache-memory-journal:${this.storageKey}`, { ifAvailable: true }, async lock => {
                if (!lock) {
                    this.storageKey = `${STORAGE_KEY}:${this.writerId}`;
                    try { this.sessionStorage.setItem(STORAGE_KEY, this.storageKey); } catch { /* Keep this window isolated. */ }
                    await this.claimJournal(locks); resolve(); return;
                }
                await restore(); resolve();
                await new Promise(release => {
                    this.releaseJournal = () => { this.journalLockReleased = true; release(); };
                    this.journalLockReleased = false;
                });
            }).catch(() => { Promise.resolve(restore()).then(resolve); });
        });
    }

    async claimJournalByChannel() {
        // Web Locks requires HTTPS/localhost. BroadcastChannel also works on
        // ordinary LAN HTTP installations and detects a copied live session.
        let channel;
        try { channel = this.createJournalChannel('cache-memory-journal-owner-v1'); }
        catch { this.restorePending(); if (this.durableStorage) await this.restoreDurablePending(); this.journalReady = true; return; }
        this.journalReady = false;
        this.journalLockReleased = false;
        const key = this.storageKey;
        let occupied = false;
        channel.onmessage = ({ data }) => {
            if (!data || data.key !== key || data.writer === this.writerId) return;
            if (data.type === 'probe' && (this.journalReady || this.writerId < data.writer)) {
                channel.postMessage({ type: 'owner', key, writer: this.writerId, target: data.writer });
            } else if (data.type === 'owner' && data.target === this.writerId) occupied = true;
        };
        this.releaseJournal = () => { this.journalLockReleased = true; channel.close(); };
        channel.postMessage({ type: 'probe', key, writer: this.writerId });
        await new Promise(resolve => setTimeout(resolve, 80));
        if (occupied) {
            channel.close();
            this.storageKey = `${STORAGE_KEY}:${this.writerId}`;
            try { this.sessionStorage.setItem(STORAGE_KEY, this.storageKey); } catch { /* Keep this window isolated. */ }
            return this.claimJournalByChannel();
        }
        this.restorePending(); if (this.durableStorage) await this.restoreDurablePending(); this.journalReady = true;
    }

    restorePending(records = null) {
        if (!this.storage && !records) return;
        const keys = new Set(this.sessionStorage ? [this.storageKey] : [STORAGE_KEY]);
        try {
            for (let i = 0; i < (this.storage?.length ?? 0); i++) {
                const key = this.storage.key(i);
                if (!this.sessionStorage && key?.startsWith(`${STORAGE_KEY}:`)) keys.add(key);
            }
            for (const key of keys) {
                const raw = records ? records : this.storage.getItem(key);
                if (!raw) continue;
                let entries;
                try { entries = records ?? JSON.parse(raw); } catch (error) { console.warn('[Cache Memory] Pending journal retained:', error); continue; }
                if (!Array.isArray(entries)) continue;
                let complete = true;
                for (const saved of entries) {
                    if (!saved?.chatId || !saved?.snapshot) { complete = false; continue; }
                    const stripArchives = value => {
                        if (!value || typeof value !== 'object') return;
                        delete value.recovery;
                        for (const child of Object.values(value)) stripArchives(child);
                    };
                    stripArchives(saved);
                    if (saved.digest && saved.digest !== memoryContentDigest(saved.snapshot)) throw new Error('待保存日志内容校验失败，原日志保留');
                    saved.snapshot = normalizeRemote(saved.snapshot, saved.chatId);
                    if (saved.baseSnapshot) normalizeRemote(saved.baseSnapshot, saved.chatId);
                    saved.digest = memoryContentDigest(saved.snapshot);
                    if (saved.baseSnapshot) saved.baseDigest = memoryContentDigest(saved.baseSnapshot);
                    const id = String(saved.chatId), previous = this.pending.get(id);
                    let entry = clone(previous?.digest === saved.digest && (previous.conflict || previous.restore) ? previous : saved);
                    if (previous && previous.digest !== saved.digest) {
                        const merge = mergeMemoryStoresSafely(previous.baseDigest === saved.baseDigest ? previous.baseSnapshot : null, previous.snapshot, saved.snapshot, id);
                        entry = { ...previous, snapshot: merge.merged, digest: memoryContentDigest(merge.merged) };
                        if (merge.conflicts.length || previous.restore || saved.restore || previous.conflict || saved.conflict) {
                            entry = { ...previous, snapshot: clone(previous.snapshot), conflict: { local: clone(previous.snapshot), remote: clone(saved.snapshot), recordConflicts: merge.conflicts } };
                            // Unresolved branches live only in the temporary save
                            // journal, never in the saved/exported memory JSON.
                            entry.conflict.pendingConflicts = [previous.conflict, saved.conflict].filter(Boolean).map(clone);
                            entry.digest = memoryContentDigest(entry.snapshot);
                            entry.conflict.local = clone(entry.snapshot);
                        }
                    }
                    if (retainsManualEdit(saved) || previous && retainsManualEdit(previous)) entry.manualEdit = true;
                    this.pending.set(id, entry);
                    this.sequence = Math.max(this.sequence, Number(entry.sequence) || 0);
                    if (entry.conflict) this.conflicts.set(id, entry.conflict);
                    this.states.set(id, { state: entry.conflict ? MEMORY_SAVE_STATES.CONFLICT : MEMORY_SAVE_STATES.PENDING, detail: '浏览器中有尚未确认写入服务器的记忆', at: new Date().toISOString() });
                }
                if (complete && !records) this.restoredJournals.set(key, raw);
            }
        } catch (error) {
            this.journalReadError = error;
            console.warn('[Cache Memory] Unable to restore pending memory saves; original journal retained:', error);
        }
    }

    async restoreDurablePending() {
        try {
            const records = await this.durableStorage.read(this.storageKey);
            if (records) this.restorePending(records);
            // Remove legacy large localStorage journals only after IDB commits.
            if (this.restoredJournals.size && !await this.persistPending()) throw new Error('旧待保存副本迁移失败');
        } catch (error) {
            this.journalReadError = error;
            for (const id of this.pending.keys()) this.setState(id, MEMORY_SAVE_STATES.FAILED, `本机待保存副本读取失败：${error.message}`);
        }
    }

    clearLegacyJournals() {
        for (const [key, raw] of this.restoredJournals) {
            try { if (this.storage?.getItem(key) === raw) this.storage.removeItem?.(key); } catch { /* Retained. */ }
        }
        this.restoredJournals.clear();
        // Removal failures must not turn an already committed IDB transaction
        // into a failed save; retaining a legacy copy is safe.
        try { this.storage?.removeItem?.(this.storageKey); } catch { /* Retained. */ }
    }

    persistPending() {
        if (this.durableStorage) {
            const records = clone([...this.pending.values()]);
            this.journalWrite = this.journalWrite.then(async () => {
                if (this.journalReadError) throw this.journalReadError;
                if (records.length) await this.durableStorage.write(this.storageKey, records);
                else await this.durableStorage.remove(this.storageKey);
                this.clearLegacyJournals();
                return true;
            }).catch(error => {
                console.warn('[Cache Memory] Recovery data retained in this window; local commit failed:', error);
                return false;
            });
            return this.journalWrite;
        }
        if (!this.storage) return true;
        try {
            // Each window owns a separate journal. A pagehide in an old window
            // cannot replace another window's pending snapshots with an empty list.
            this.storage.setItem(this.storageKey, JSON.stringify([...this.pending.values()]));
            for (const [key, raw] of this.restoredJournals) {
                if (key !== this.storageKey && this.storage.getItem(key) === raw) {
                    if (this.storage.removeItem) this.storage.removeItem(key);
                    else this.storage.setItem(key, '[]');
                }
                this.restoredJournals.delete(key);
            }
            if (!this.pending.size) this.storage.removeItem?.(this.storageKey);
            return true;
        } catch (error) {
            console.warn('[Cache Memory] Unable to persist pending memory saves locally:', error);
            return false;
        }
    }

    setState(chatId, state, detail = '') {
        if (state === MEMORY_SAVE_STATES.CONFLICT && this.conflicts.has(chatId)) {
            const conflict = this.conflicts.get(chatId);
            const entry = this.pending.get(chatId) ?? { chatId, snapshot: clone(conflict.local), digest: memoryContentDigest(conflict.local), baseDigest: memoryContentDigest(conflict.remote), baseSnapshot: clone(conflict.remote), sequence: ++this.sequence };
            entry.conflict = clone(conflict);
            this.pending.set(chatId, entry);
            this.persistPending();
        }
        const value = { state, detail: String(detail || ''), at: new Date().toISOString() };
        this.states.set(String(chatId), value);
        try { this.onStatus(String(chatId), value); } catch (error) { console.warn('[Cache Memory] Status UI failed', error); }
        return value;
    }

    getState(chatId = this.getChatId()) {
        return this.states.get(String(chatId ?? '')) ?? { state: MEMORY_SAVE_STATES.UNKNOWN, detail: '尚未验证服务器持久化状态', at: '' };
    }

    beginRead(background = false) {
        this.readController?.abort();
        this.readController = new AbortController();
        this.backgroundRead = background;
        return this.readController.signal;
    }

    endRead(signal) {
        if (this.readController?.signal !== signal) return;
        this.readController = null;
        this.backgroundRead = false;
    }

    cancelRead() {
        this.readSequence++;
        this.readController?.abort();
        this.readController = null;
        this.backgroundRead = false;
    }

    cancelBackgroundRead() {
        if (this.backgroundRead) this.cancelRead();
    }

    needsVerification(chatId) {
        return this.pending.has(chatId) || this.conflicts.has(chatId) || this.importedChatBindings.has(chatId);
    }

    alreadyVerified(chatId, localDigest, remote, authoritative, remoteDigest) {
        const baseline = this.baselines.get(chatId);
        return this.getState(chatId).state === MEMORY_SAVE_STATES.CONFIRMED
            && baseline?.digest === localDigest && Boolean(baseline.authoritative) === authoritative
            && baseline.revision === remote.sync.revision && this.verifiedBackups.get(chatId)?.snapshots[0]?.digest === localDigest
            && (remoteDigest ?? memoryContentDigest(remote)) === localDigest;
    }

    // A prompt changes only the derived projection. Keep the immutable
    // projection beside the verified base; hash it only on a later sync.
    comparisonDigest(id) {
        const base = this.baselines.get(id);
        if (base?.readProjection) {
            base.readDigest = memoryContentDigest({ ...(base.readSnapshot ?? base.snapshot), injectionSnapshot: base.readProjection });
            delete base.readProjection;
        }
        return base?.readDigest ?? base?.digest;
    }

    noteReadOnlySnapshot(value, { projectionOnly = false } = {}) {
        const id = String(value?.chatId ?? '');
        if (!id || this.pending.has(id) || this.conflicts.has(id)) return;
        const baseline = this.baselines.get(id);
        // Keep the actual server comparison base. Source bookkeeping may change
        // local bytes, but must not make unchanged server records look edited.
        if (!baseline) return;
        if (projectionOnly && baseline.snapshot && value.injectionSnapshot) {
            baseline.readProjection = value.injectionSnapshot;
        } else {
            delete baseline.readProjection;
            baseline.readDigest = memoryContentDigest(value);
            // Source rebinding is local bookkeeping. Preserve it for the next
            // projection comparison without modifying the server merge base.
            baseline.readSnapshot = baseline.readDigest === baseline.digest ? null : clone(value);
        }
    }

    validateVerifiedBackup(chatId, saved) {
        if (saved) {
            if (saved.chatId !== chatId || !Array.isArray(saved.snapshots)) throw new Error('本机恢复快照身份或格式异常，未覆盖');
            for (const entry of saved.snapshots) {
                normalizeRemote(entry.store, chatId);
                if (entry.digest !== memoryContentDigest(entry.store)) throw new Error('本机恢复快照完整性校验失败，未覆盖');
            }
        }
        return saved;
    }

    async readVerifiedBackup(chatId) {
        const key = `${VERIFIED_BACKUP_PREFIX}${encodeURIComponent(chatId)}`;
        const saved = this.validateVerifiedBackup(chatId, this.durableStorage ? await this.durableStorage.read(key)
            : JSON.parse(this.storage?.getItem(key) || 'null'));
        if (saved) this.verifiedBackups.set(chatId, saved);
        return saved ?? this.verifiedBackups.get(chatId);
    }

    rememberSnapshot(chatId, store, source = '服务器读回', { allowReduction = false } = {}) {
        const snapshot = clone(store), digest = memoryContentDigest(snapshot);
        const task = this.backupWrite.then(async () => {
            const update = saved => {
                const previous = this.validateVerifiedBackup(chatId, saved);
                if (previous?.snapshots[0]?.digest === digest) return previous;
                const entry = { store: snapshot, digest, source, savedAt: new Date().toISOString() };
                const retained = (previous?.snapshots ?? []).filter(item => item.digest !== digest);
                // An empty loading page is a candidate, never the new comparison
                // head of a known full snapshot, even if the browser crashes here.
                const shrink = !allowReduction && missingMemoryRecords(retained[0]?.store, snapshot).length;
                return { chatId, snapshots: (shrink ? [retained[0], entry, ...retained.slice(1)] : [entry, ...retained]).slice(0, 3) };
            };
            const key = `${VERIFIED_BACKUP_PREFIX}${encodeURIComponent(chatId)}`;
            // Kept separately from the tab journal: successful confirmation must
            // not erase the only browser copy, and a new tab must find it.
            let backup;
            if (this.durableStorage?.update) {
                // IDB serializes this read-modify-write across ALL browser tabs.
                backup = await this.durableStorage.update(key, update);
                const saved = await this.durableStorage.read(key);
                this.validateVerifiedBackup(chatId, saved);
                if (!saved?.snapshots.some(entry => entry.digest === digest)) throw new Error('恢复快照未通过读回校验');
                backup = saved;
            } else {
                backup = update(await this.readVerifiedBackup(chatId));
                if (this.storage || this.durableStorage) await this.retainBackup(key, backup);
            }
            this.verifiedBackups.set(chatId, backup);
        });
        this.backupWrite = task.catch(() => {});
        return task;
    }

    protectRead(chatId, local, remote) {
        const saved = this.verifiedBackups.get(chatId)?.snapshots[0]?.store;
        const missing = missingMemoryRecords(local, remote);
        const savedMissing = missingMemoryRecords(saved, remote);
        if (!missing.length && !savedMissing.length) return false;
        // Keep the fuller backup as a separate candidate if the page has already
        // lost its memory; never silently adopt or merge a recovery candidate.
        this.holdConflict(chatId, local, missing.length ? remote : saved, missing.length ? missing : savedMissing);
        this.setState(chatId, MEMORY_SAVE_STATES.CONFLICT,
            `完整性保护：读取副本缺少 ${missing.length || savedMissing.length} 条记忆且无删除标记；原始双方副本保留，未覆盖或合并。请在保存与诊断中查找恢复副本`);
        return true;
    }

    activate(chatId, loadedValue) {
        const id = String(chatId ?? '');
        if (!id) return null;
        this.epoch++;
        this.cancelRead();
        if (this.durableStorage) this.readUploadBackup(id).then(() => this.onStatus(id, this.getState(id))).catch(() => {});
        const loaded = normalizeRemote(clone(loadedValue), id);
        const loadedDigest = memoryContentDigest(loaded);
        const pending = this.pending.get(id);
        if (this.journalReadError) {
            this.setState(id, MEMORY_SAVE_STATES.FAILED, `本机待保存日志尚无法读取，未自动替换：${this.journalReadError.message}；请重试核验`);
            return loaded;
        }
        if (pending?.conflict) {
            this.getMetadata().cache_memory = clone(pending.snapshot);
            this.setState(id, MEMORY_SAVE_STATES.CONFLICT, '已保留未解决冲突的双方副本；请核对后恢复');
            return this.getMetadata().cache_memory;
        }
        if (!pending) {
            this.baselines.set(id, { digest: loadedDigest, revision: loaded.sync.revision, snapshot: clone(loaded) });
            this.setState(id, MEMORY_SAVE_STATES.UNKNOWN, '当前页面记忆已加载，正在等待服务器读回验证');
            return loaded;
        }
        if (loadedDigest === pending.digest) {
            this.baselines.set(id, { digest: pending.baseDigest, revision: loaded.sync.revision, snapshot: clone(pending.baseSnapshot ?? loaded) });
            this.setState(id, MEMORY_SAVE_STATES.PENDING, '页面副本已恢复，仍需直接读回服务器确认');
            queueMicrotask(() => this.flush(id));
            return loaded;
        }
        this.getMetadata().cache_memory = clone(pending.snapshot);
        this.baselines.set(id, { digest: pending.baseDigest, revision: loaded.sync.revision, snapshot: clone(pending.baseSnapshot ?? loaded) });
        this.setState(id, MEMORY_SAVE_STATES.PENDING, '已恢复本机尚未确认保存的记忆');
        queueMicrotask(() => this.flush(id));
        return this.getMetadata().cache_memory;
    }

    async rebindImportedChatMemory() {
        await this.ready;
        const id = String(this.getChatId() ?? ''), metadata = this.getMetadata();
        const original = metadata.cache_memory, captured = JSON.stringify(original), epoch = this.epoch;
        if (!id || !original?.chatId || original.chatId === id) throw new Error('没有需要核对的导入聊天身份');
        // readRemoteStore must verify the native file and its complete live
        // transcript before returning a copy bound to the new scoped identity.
        const rebound = await withDeadline(() => this.readRemoteStore(id), this.timeoutMs);
        if (String(this.getChatId()) !== id || this.epoch !== epoch || this.getMetadata() !== metadata
            || JSON.stringify(metadata.cache_memory) !== captured) throw new Error('核对期间聊天或记忆已变化，原副本保留');
        if (rebound?.chatId !== id || memoryContentDigest(rebound) !== memoryContentDigest(original))
            throw new Error('聊天文件与页面记忆不一致，原副本保留，未自动迁移');
        metadata.cache_memory = normalizeRemote(clone(rebound), id);
        this.importedChatBindings.add(id);
        return metadata.cache_memory;
    }

    async sync(chatId = this.getChatId(), loadedValue = this.getMetadata().cache_memory, { background = false } = {}) {
        if (!this.journalReady) await this.ready;
        const id = String(chatId ?? '');
        if (this.journalReadError) return loadedValue;
        if (this.conflicts.has(id) && !await this.adoptExternalManualUpload(id)) return this.getMetadata().cache_memory;
        if (!id || !this.readAuthoritativeStore || !this.authoritativeAvailable() || String(this.getChatId() ?? '') !== id) return loadedValue;
        if (this.pending.has(id)) {
            const adopted = await this.adoptExternalManualUpload(id, { reportFailure: true });
            if (adopted === false) await this.flush(id);
            return String(this.getChatId()) === id ? this.getMetadata().cache_memory : loadedValue;
        }
        const epoch = this.epoch;
        const readSequence = ++this.readSequence;
        const signal = this.beginRead(background);
        try {
            const initialDigest = memoryContentDigest(this.getMetadata().cache_memory);
            const record = validateAuthoritativeRecord(await withDeadline(() => this.readAuthoritativeStore(id, { signal }), this.timeoutMs), id);
            if (String(this.getChatId()) !== id || epoch !== this.epoch || readSequence !== this.readSequence) return loadedValue;
            if (this.pending.has(id) || memoryContentDigest(this.getMetadata().cache_memory) !== initialDigest) return this.getMetadata().cache_memory;
            if (!record?.store) {
                // Bootstrap the optional store from native server data, never
                // from a possibly stale page cache.
                const loaded = await this.loadLatest(id, { background });
                if (loaded?.state === 'deferred') return loaded;
                return String(this.getChatId()) === id ? this.getMetadata().cache_memory : loadedValue;
            }
            const remote = normalizeStore(clone(record.store), id);
            remote.sync.revision = Number(record.revision || 0);
            if (background && this.alreadyVerified(id, initialDigest, remote, true)) return loadedValue;
            // A populated metadata copy may contain records absent from the optional
            // server store (e.g. an older device still using native persistence).
            const local = normalizeStore(clone(loadedValue), id);
            const comparison = await this.reconcileRead(id, local, remote, Boolean(this.baselines.get(id)?.authoritative), true);
            if (String(this.getChatId()) !== id || epoch !== this.epoch || readSequence !== this.readSequence) return loadedValue;
            if (comparison.state !== MEMORY_SAVE_STATES.CONFIRMED && !this.conflicts.has(id)) await this.flush(id);
            return String(this.getChatId()) === id ? this.getMetadata().cache_memory : loadedValue;
        } catch (error) {
            if (String(this.getChatId()) !== id || epoch !== this.epoch || readSequence !== this.readSequence) return loadedValue;
            const deferred = deferredVerification(error, background);
            if (deferred && !this.pending.has(id) && !this.conflicts.has(id)) return deferred;
            this.setState(id, MEMORY_SAVE_STATES.FAILED, `无法读取权威记忆库：${error.message}`);
            return loadedValue;
        } finally { this.endRead(signal); }
    }

    async reconcileRead(chatId, local, remote, useBaseline = true, authoritative = false) {
        const epoch = this.epoch, readSequence = this.readSequence, digest = memoryContentDigest(this.getMetadata().cache_memory);
        await this.readVerifiedBackup(chatId);
        if (String(this.getChatId()) !== chatId || this.epoch !== epoch || this.readSequence !== readSequence || memoryContentDigest(this.getMetadata().cache_memory) !== digest) return this.getState(chatId);
        if (this.protectRead(chatId, local, remote)) { await this.persistPending(); return this.getState(chatId); }
        await this.rememberSnapshot(chatId, local, '采用服务器版本前的页面副本');
        await this.rememberSnapshot(chatId, remote);
        if (String(this.getChatId()) !== chatId || this.epoch !== epoch || this.readSequence !== readSequence || memoryContentDigest(this.getMetadata().cache_memory) !== digest || this.pending.has(chatId)) return this.getState(chatId);
        // A loaded cache is a read baseline, not an independent edit. In
        // particular, absent records are not additions to a newer server copy.
        if (!this.pending.has(chatId) && memoryContentDigest(local) === this.comparisonDigest(chatId)) {
            this.getMetadata().cache_memory = clone(remote);
            this.baselines.set(chatId, { digest: memoryContentDigest(remote), revision: remote.sync.revision, snapshot: clone(remote), authoritative });
            return this.setState(chatId, MEMORY_SAVE_STATES.CONFIRMED, '已采用服务器最新记忆');
        }
        const baseline = useBaseline ? this.baselines.get(chatId)?.snapshot : null;
        const result = mergeMemoryStoresSafely(baseline, local, remote, chatId);
        if (result.conflicts.length) return this.holdConflict(chatId, local, remote, result.conflicts);
        this.conflicts.delete(chatId);
        this.getMetadata().cache_memory = clone(result.merged);
        this.baselines.set(chatId, { digest: memoryContentDigest(remote), revision: remote.sync.revision, snapshot: clone(remote), authoritative });
        if (memoryContentDigest(result.merged) !== memoryContentDigest(remote)) {
            this.enqueue(result.merged, 'merge non-conflicting device changes');
            return this.getState(chatId);
        }
        this.conflicts.delete(chatId);
        return this.setState(chatId, MEMORY_SAVE_STATES.CONFIRMED, '已同步当前聊天记忆');
    }

    async adoptExternalManualUpload(chatId, { reportFailure = false, signal } = {}) {
        const entry = this.pending.get(chatId);
        const epoch = this.epoch;
        const active = () => !signal?.aborted && String(this.getChatId() ?? '') === chatId && this.epoch === epoch && this.pending.get(chatId) === entry;
        if (!entry || !active() || this.getConflictPolicy() === 'local') return false;
        const resume = this.pauseSaves(chatId);
        try {
            const authority = Boolean(this.readAuthoritativeStore && this.authoritativeAvailable());
            const value = await withDeadline(() => authority ? this.readAuthoritativeStore(chatId, { signal }) : this.readRemoteStore(chatId, { signal }), this.timeoutMs);
            if (authority) validateAuthoritativeRecord(value, chatId);
            const raw = authority ? value?.store : value;
            const remote = normalizeRemote(clone(authority ? value?.store : value), chatId);
            if (authority) remote.sync.revision = Number(value?.revision || 0);
            const baseRevision = Number(entry.baseSnapshot?.sync?.revision ?? 0);
            if (!active() || !raw?.sync?.writerId || raw.sync.writerId === this.writerId || Number(remote.sync.revision) <= baseRevision
                || !canAdoptNewerUpload(entry, remote)) return false;
            // A newer explicit upload is canonical. Ordinary saves can replace
            // an automatic draft, while a manual edit goes through three-way merge.
            try { await this.rememberSnapshot(chatId, entry.snapshot, '另一窗口主动上传前的本机副本'); }
            catch (error) { if (retainsManualEdit(entry)) throw error; }
            if (!active()) return false;
            this.pending.delete(chatId); this.conflicts.delete(chatId);
            this.getMetadata().cache_memory = clone(remote);
            this.baselines.set(chatId, { digest: memoryContentDigest(remote), revision: remote.sync.revision,
                snapshot: clone(remote), authoritative: authority });
            await this.persistPending();
            this.setState(chatId, MEMORY_SAVE_STATES.CONFIRMED, '已采用最近一次主动上传的版本');
            return true;
        } catch (error) {
            if (reportFailure && active()) this.setState(chatId, MEMORY_SAVE_STATES.FAILED, `暂时无法核对服务器版本：${error.message}`);
            return null;
        } finally { resume({ retryPending: false }); }
    }

    holdConflict(chatId, local, remote, recordConflicts = []) {
        if (['local', 'server'].includes(this.getConflictPolicy())) queueMicrotask(() => this.flush(chatId));
        this.conflicts.set(chatId, { local: clone(local), remote: clone(remote), recordConflicts: clone(recordConflicts) });
        return this.setState(chatId, MEMORY_SAVE_STATES.CONFLICT, '服务器与本机存在无法安全判定的变化；双方副本已保留，未覆盖服务器');
    }

    async verify(chatId = this.getChatId(), { background = false } = {}) {
        if (!this.journalReady) await this.ready;
        const id = String(chatId ?? '');
        if (!id || String(this.getChatId() ?? '') !== id) return this.getState(id);
        if (background && (this.readController || this.pausedSaves.has(id) || this.journalReadError)) return;
        if (this.conflicts.has(id) && ['local', 'server'].includes(this.getConflictPolicy())) return this.flush(id);
        if (this.conflicts.has(id)) {
            const signal = background ? this.beginRead(true) : undefined;
            try {
                await this.adoptExternalManualUpload(id, { signal });
                return this.getState(id);
            } finally { if (signal) this.endRead(signal); }
        }
        if (background && this.pending.has(id)) return this.flush(id);
        if (this.readAuthoritativeStore && this.authoritativeAvailable()) {
            const result = await this.sync(id, this.getMetadata().cache_memory, { background });
            return result?.state === 'deferred' ? result : this.getState(id);
        }
        if (this.pending.has(id)) {
            const adopted = await this.adoptExternalManualUpload(id, { reportFailure: true });
            return adopted === false ? this.flush(id) : this.getState(id);
        }
        if (String(this.getChatId() ?? '') !== id) return this.getState(id);
        const epoch = this.epoch, readSequence = ++this.readSequence;
        const signal = this.beginRead(background);
        const active = () => String(this.getChatId()) === id && epoch === this.epoch && readSequence === this.readSequence;
        try {
            const local = normalizeStore(clone(this.getMetadata().cache_memory), id);
            const localDigest = memoryContentDigest(local);
            const remote = normalizeRemote(await withDeadline(() => this.readRemoteStore(id, { signal }), this.timeoutMs), id, local.autoSummarizeOpening);
            if (!active()) return this.getState(id);
            if (this.pending.has(id)) return this.flush(id);
            if (memoryContentDigest(this.getMetadata().cache_memory) !== localDigest) {
                this.setState(id, MEMORY_SAVE_STATES.UNKNOWN, '验证期间本机记忆发生变化，等待保存队列确认');
                return this.getState(id);
            }
            const remoteDigest = memoryContentDigest(remote);
            if (background && this.alreadyVerified(id, localDigest, remote, false, remoteDigest)) return this.getState(id);
            if (remoteDigest !== localDigest) {
                await this.reconcileRead(id, local, remote);
                return this.pending.has(id) && !this.conflicts.has(id) ? this.flush(id) : this.getState(id);
            }
            await this.readVerifiedBackup(id);
            if (!active()) return this.getState(id);
            if (this.protectRead(id, local, remote)) { await this.persistPending(); return this.getState(id); }
            try { await this.rememberSnapshot(id, remote); }
            catch (error) { return this.setState(id, MEMORY_SAVE_STATES.FAILED, `恢复快照保存失败：${error.message}`); }
            if (!active() || this.pending.has(id)) return this.getState(id);
            this.conflicts.delete(id);
            this.baselines.set(id, { digest: remoteDigest, revision: remote.sync.revision, snapshot: clone(remote) });
            this.setState(id, MEMORY_SAVE_STATES.CONFIRMED, '已从服务器读回并确认当前记忆');
            return this.getState(id);
        } catch (error) {
            if (!active()) return this.getState(id);
            const deferred = deferredVerification(error, background);
            if (deferred && !this.pending.has(id) && !this.conflicts.has(id)) return deferred;
            return this.setState(id, MEMORY_SAVE_STATES.FAILED, `记忆完整性核验失败，原副本保留：${error.message}`);
        } finally { this.endRead(signal); }
    }

    pauseSaves(chatId = this.getChatId()) {
        const id = String(chatId ?? '');
        this.pausedSaves.set(id, (this.pausedSaves.get(id) ?? 0) + 1);
        let released = false;
        return ({ retryPending = true } = {}) => {
            if (released) return;
            released = true;
            const remaining = this.pausedSaves.get(id) - 1;
            if (remaining) this.pausedSaves.set(id, remaining);
            else {
                this.pausedSaves.delete(id);
                if (retryPending && this.pending.has(id)) queueMicrotask(() => this.flush(id));
            }
        };
    }

    async prepareRestore(chatId = this.getChatId(), { requireSaved = false, signal } = {}) {
        const id = String(chatId ?? ''), epoch = this.epoch;
        if (this.running.has(id)) await this.running.get(id);
        if (!id || String(this.getChatId()) !== id || this.epoch !== epoch) throw new Error('聊天已切换，未准备导入');
        const localDigest = memoryContentDigest(this.getMetadata().cache_memory);
        const sequence = this.pending.get(id)?.sequence;
        const authority = Boolean(this.readAuthoritativeStore && this.authoritativeAvailable());
        await this.readVerifiedBackup(id);
        const record = await withDeadline(() => authority ? this.readAuthoritativeStore(id, { signal }) : this.readRemoteStore(id, { signal }), this.timeoutMs);
        if (signal?.aborted || String(this.getChatId()) !== id || this.epoch !== epoch || memoryContentDigest(this.getMetadata().cache_memory) !== localDigest
            || this.pending.get(id)?.sequence !== sequence) throw new Error('读取期间记忆发生变化，请重新选择文件');
        if (authority) validateAuthoritativeRecord(record, id);
        if (requireSaved && !(authority ? record.store : record)) throw new Error('服务器尚未保存此聊天的记忆，请先在有完整记忆的设备上传');
        const remote = normalizeRemote(clone(authority ? record.store : record), id, this.getMetadata().cache_memory?.autoSummarizeOpening);
        if (authority) remote.sync.revision = record.revision;
        return { chatId: id, epoch, localDigest, sequence, authority, remote, hasSaved: Boolean(authority ? record.store : record),
            pending: clone(this.pending.get(id)), conflict: clone(this.conflicts.get(id)) };
    }

    async loadLatest(chatId = this.getChatId(), { background = false } = {}) {
        if (!this.journalReady) await this.ready;
        if (this.journalReadError) return this.setState(String(chatId), MEMORY_SAVE_STATES.FAILED, `本机待保存日志读取失败，未替换：${this.journalReadError.message}；请重试核验`);
        const id = String(chatId ?? ''), epoch = this.epoch;
        // Loading is not an explicit server-over-local decision. Preserve real
        // pending edits and reconcile them through the normal save queue.
        if (this.conflicts.has(id)) return this.verify(id, { background });
        if (this.pending.has(id)) return this.flush(id);
        const resume = this.pauseSaves(id);
        const signal = this.beginRead(background);
        let migrate = false;
        try {
            const prepared = await this.prepareRestore(id, { signal });
            // A newly installed authority has no record yet. Load the existing
            // ST server memory before migrating it; never initialize it empty.
            if (prepared.authority && !prepared.hasSaved) {
                const native = await withDeadline(() => this.readRemoteStore(id, { signal }), this.timeoutMs);
                prepared.remote = normalizeRemote(clone(native), id, this.getMetadata().cache_memory?.autoSummarizeOpening);
                prepared.remote.sync.revision = 0;
                migrate = true;
            }
            if (signal.aborted || String(this.getChatId()) !== id || this.epoch !== epoch || memoryContentDigest(this.getMetadata().cache_memory) !== prepared.localDigest
                || this.pending.get(id)?.sequence !== prepared.sequence) throw new Error('读取期间聊天或记忆发生变化，原副本保留');
            const local = normalizeRemote(clone(this.getMetadata().cache_memory), id);
            if (this.protectRead(id, local, prepared.remote)) { migrate = false; await this.persistPending(); return this.getState(id); }
            await this.rememberSnapshot(id, local, '启动读取前的页面副本');
            await this.rememberSnapshot(id, prepared.remote);
            if (signal.aborted) { migrate = false; return this.getState(id); }
            this.restoreServerSnapshot(prepared);
            if (migrate) await this.enqueue(prepared.remote, 'initial authoritative migration');
        } catch (error) {
            if (!signal.aborted && String(this.getChatId()) === id && this.epoch === epoch) {
                const deferred = deferredVerification(error, background);
                if (deferred && !this.pending.has(id) && !this.conflicts.has(id)) return deferred;
                this.setState(id, MEMORY_SAVE_STATES.FAILED, `读取最新服务器记忆失败：${error.message}`);
            }
            migrate = false;
        } finally { this.endRead(signal); resume(); }
        return migrate ? this.flush(id) : this.getState(id);
    }

    acceptRestoreBase(prepared) {
        const id = prepared.chatId;
        if (String(this.getChatId()) !== id || this.epoch !== prepared.epoch || this.running.has(id)
            || memoryContentDigest(this.getMetadata().cache_memory) !== prepared.localDigest
            || this.pending.get(id)?.sequence !== prepared.sequence) throw new Error('确认期间当前记忆发生变化，请重新选择文件');
        // Called only after explicit confirmation selects the replacement.
        this.baselines.set(id, { digest: memoryContentDigest(prepared.remote), revision: prepared.remote.sync.revision,
            snapshot: clone(prepared.remote), authoritative: prepared.authority });
        this.conflicts.delete(id); this.pending.delete(id);
    }

    restoreServerSnapshot(prepared) {
        if (String(this.getChatId()) !== prepared.chatId || this.epoch !== prepared.epoch
            || memoryContentDigest(this.getMetadata().cache_memory) !== prepared.localDigest) throw new Error('确认期间当前记忆发生变化，请重新选择文件');
        if (this.protectRead(prepared.chatId, this.getMetadata().cache_memory, prepared.remote)) return this.getState(prepared.chatId);
        this.acceptRestoreBase(prepared);
        this.readSequence++;
        this.readController?.abort();
        this.getMetadata().cache_memory = clone(prepared.remote);
        this.persistPending();
        return this.setState(prepared.chatId, MEMORY_SAVE_STATES.CONFIRMED, '已从服务器读取并恢复当前聊天记忆');
    }

    async enqueue(value, reason = 'memory changed') {
        if (!this.journalReady) return this.ready.then(() => this.enqueue(value, reason));
        let snapshot = normalizeStore(clone(value), value?.chatId || this.getChatId());
        const chatId = String(snapshot.chatId ?? '');
        if (!chatId) return Promise.resolve({ state: MEMORY_SAVE_STATES.UNKNOWN });
        const previous = this.pending.get(chatId);
        let replacementFallback = reason === 'memory import' ? null : previous?.replacementFallback;
        if (reason === 'memory import') this.replacementStores.delete(chatId);
        if (replacementFallback && memoryContentDigest(snapshot) !== previous.digest) {
            const incoming = clone(snapshot);
            const combined = mergeMemoryStoresSafely(replacementFallback, incoming, previous.snapshot, chatId);
            // An edit made while a generated replacement is saving wins over
            // that local draft. Disjoint edits accompany it; neither is lost.
            snapshot = combined.conflicts.length ? incoming : combined.merged;
            replacementFallback = incoming;
        }
        const digest = memoryContentDigest(snapshot);
        const explicit = ['manual save', 'memory import', 'store migration', 'initial authoritative migration', 'chat file identity changed'].includes(reason);
        // Rendering/reloading the same snapshot must not restart a failed save.
        // An explicit upload remains available even when the content is unchanged.
        if (!explicit && (previous?.digest === digest || !previous
            && this.comparisonDigest(chatId) === digest)) return Promise.resolve(this.getState(chatId));
        if (this.conflicts.has(chatId)) {
            const conflict = this.conflicts.get(chatId);
            // Preserve new edits as the recoverable local branch of the conflict.
            conflict.local = clone(snapshot);
        }
        const baseline = this.baselines.get(chatId);
        const entry = {
            chatId,
            snapshot,
            digest,
            baseDigest: previous?.baseDigest ?? baseline?.digest ?? memoryContentDigest(snapshot),
            baseSnapshot: previous?.baseSnapshot ?? baseline?.snapshot ?? clone(snapshot),
            reason,
            ...(isManualEdit(reason) || previous && retainsManualEdit(previous) ? { manualEdit: true } : {}),
            restore: reason === 'memory import' || Boolean(previous?.restore),
            resolvedConflict: reason.startsWith('current chat conflict policy:') || Boolean(previous?.resolvedConflict),
            writeIdentity: reason === 'chat file identity changed' || Boolean(previous?.writeIdentity),
            sequence: ++this.sequence,
            queuedAt: new Date().toISOString(),
            ...(replacementFallback ? { replacementFallback } : {}),
            ...(this.conflicts.has(chatId) ? { conflict: clone(this.conflicts.get(chatId)) } : {}),
        };
        this.pending.set(chatId, entry);
        const locallyRetained = await this.persistPending();
        this.setState(chatId, this.conflicts.has(chatId) ? MEMORY_SAVE_STATES.CONFLICT : MEMORY_SAVE_STATES.PENDING, locallyRetained ? '记忆已进入当前聊天的保存队列' : '记忆已排队，但浏览器本地待保存副本写入失败；请立即导出 JSON');
        queueMicrotask(() => this.flush(chatId));
        return Promise.resolve(this.getState(chatId));
    }

    uploadBackup(chatId = this.getChatId()) {
        if (this.backups.has(String(chatId))) return this.backups.get(String(chatId));
        try {
            const backup = JSON.parse(this.storage?.getItem(`${UPLOAD_BACKUP_PREFIX}${encodeURIComponent(chatId)}`) || 'null');
            const valid = backup?.chatId === String(chatId) && backup.store ? backup : null;
            this.backups.set(String(chatId), valid);
            return valid;
        } catch { return null; }
    }

    async clearReplacementBackup(chatId = this.getChatId()) {
        const key = `cache_memory_replacement_backup_v1:${encodeURIComponent(chatId)}`;
        if (this.durableStorage) await this.durableStorage.remove(key);
        this.storage?.removeItem?.(key);
    }

    async readUploadBackup(chatId = this.getChatId()) {
        if (!this.durableStorage) return this.uploadBackup(chatId);
        const key = `${UPLOAD_BACKUP_PREFIX}${encodeURIComponent(chatId)}`;
        let backup = await this.durableStorage.read(key);
        if (!backup) {
            backup = this.uploadBackup(chatId);
            if (backup) { await this.retainBackup(key, backup); try { this.storage?.removeItem?.(key); } catch { /* Retained. */ } }
        }
        if (backup?.chatId === String(chatId) && backup.store) this.backups.set(String(chatId), backup);
        return this.uploadBackup(chatId);
    }

    async retainBackup(key, backup) {
        if (this.durableStorage) {
            await this.durableStorage.write(key, backup);
            const saved = await this.durableStorage.read(key);
            if (!saved || JSON.stringify(saved) !== JSON.stringify(backup)) throw new Error('备份未通过读回校验');
        } else {
            if (!this.storage?.setItem || !this.storage?.getItem) throw new Error('浏览器备份存储不可用');
            const raw = JSON.stringify(backup);
            this.storage.setItem(key, raw);
            if (this.storage.getItem(key) !== raw) throw new Error('备份未通过读回校验');
        }
    }

    uploadCurrentChat(chatId = this.getChatId(), { assertActive = () => {} } = {}) {
        if (!this.journalReady) return this.ready.then(() => this.uploadCurrentChat(chatId, { assertActive }));
        const id = String(chatId ?? ''), epoch = this.epoch;
        if (!id || String(this.getChatId()) !== id) return Promise.resolve({ state: MEMORY_SAVE_STATES.FAILED, detail: '聊天身份已变化，未上传' });
        if (this.pausedSaves.has(id) || this.replacementRuns.has(id)) return Promise.resolve({ state: MEMORY_SAVE_STATES.PENDING, detail: '当前聊天仍在保存或恢复，请完成后再上传' });
        const visible = this.getMetadata().cache_memory, queued = this.pending.get(id);
        // A failed generated replacement keeps the old record visible. An
        // explicit upload must rescue that window's retained draft rather than
        // confirm the old server copy and silently clear the generated result.
        const selectedDraft = queued?.replacementFallback && memoryContentDigest(visible) === memoryContentDigest(queued.replacementFallback);
        const replacement = selectedDraft ? this.replacementStores.get(id) : null;
        const local = clone(selectedDraft ? queued.snapshot : visible);
        if (local?.chatId !== id) return Promise.resolve(this.setState(id, MEMORY_SAVE_STATES.FAILED, '本机记忆的聊天身份不匹配，未上传'));
        const digest = memoryContentDigest(local);
        if (selectedDraft) {
            this.getMetadata().cache_memory = clone(local);
            if (replacement) replacement.store.replacementView = clone(queued.replacementFallback);
        }
        const previous = this.running.get(id);
        const resume = this.pauseSaves(id);
        const task = Promise.resolve(previous).then(() => {
            this.running.set(id, task);
            return this.performManualUpload(id, epoch, local, digest, assertActive);
        }).finally(() => {
            if (this.running.get(id) === task) this.running.delete(id);
            resume({ retryPending: false });
            if (selectedDraft) {
                const pending = this.pending.get(id);
                if (pending?.replacementFallback && String(this.getChatId()) === id) this.getMetadata().cache_memory = clone(pending.replacementFallback);
                if (replacement) {
                    delete replacement.store.replacementView;
                    if (!pending && this.getState(id).state === MEMORY_SAVE_STATES.CONFIRMED && String(this.getChatId()) === id) {
                        this.replacementStores.delete(id);
                        replacement.store.notifyChange(replacement.store.current(), replacement.reason, replacement.messageIndex);
                    }
                }
            }
        });
        this.running.set(id, task);
        return task;
    }

    async performManualUpload(id, epoch, local, digest, assertActive) {
        let remote = null;
        const current = () => String(this.getChatId()) === id && this.epoch === epoch;
        const check = () => {
            if (!current()) throw new Error('聊天已切换，已停止本次上传');
            assertActive();
            if (memoryContentDigest(this.getMetadata().cache_memory) !== digest) throw new Error('上传期间本机记忆发生变化，已停止本次上传');
        };
        const stop = detail => {
            const retained = current() ? clone(this.getMetadata().cache_memory) : local;
            const other = remote ?? this.conflicts.get(id)?.remote;
            // Keep the latest local branch even if it changed during the read.
            const entry = this.pending.get(id);
            if (entry) { entry.snapshot = clone(retained); entry.digest = memoryContentDigest(retained); this.persistPending(); }
            if (other) {
                this.holdConflict(id, retained, other);
                return this.setState(id, MEMORY_SAVE_STATES.CONFLICT, detail);
            }
            return this.setState(id, MEMORY_SAVE_STATES.FAILED, detail);
        };
        try {
            check();
            if (this.uncertainWrites.has(id)) throw new Error('前次保存请求尚未结束，未并发覆盖；请稍后核验');
            // This queues a recoverable copy, but never gives automatic saves an
            // overwrite flag. Only this one operation sends the explicit CAS.
            await this.enqueue(local, 'manual save');
            check();
            this.setState(id, MEMORY_SAVE_STATES.SAVING, '正在核对聊天及服务器版本；本次上传以本机为准');
            const authority = Boolean(this.readAuthoritativeStore && this.commitAuthoritative && this.authoritativeAvailable());
            let record = await withDeadline(() => authority ? this.readAuthoritativeStore(id) : this.readRemoteStore(id), this.timeoutMs);
            if (authority) validateAuthoritativeRecord(record, id);
            remote = normalizeRemote(clone(authority ? record.store : record), id);
            if (authority) remote.sync.revision = record.revision;
            check();
            if (memoryContentDigest(remote) === digest) {
                this.conflicts.delete(id); this.pending.delete(id); this.persistPending();
                this.baselines.set(id, { digest, revision: remote.sync.revision, snapshot: clone(remote), authoritative: authority });
                return this.setState(id, MEMORY_SAVE_STATES.CONFIRMED, '已同步：服务器读回与本机一致');
            }
            if (!await this.persistPending()) throw new Error('本机待保存副本写入失败，未覆盖服务器');
            let backup = { chatId: id, revision: remote.sync.revision, savedAt: new Date().toISOString(), store: clone(authority ? record.store : record) };
            await this.retainBackup(`${UPLOAD_BACKUP_PREFIX}${encodeURIComponent(id)}`, backup);
            this.backups.set(id, backup);
            check();
            // Native ST has no CAS. This narrows the race window but cannot
            // prevent another device writing between this read and the save.
            const fresh = await withDeadline(() => authority ? this.readAuthoritativeStore(id) : this.readRemoteStore(id), this.timeoutMs);
            if (authority) validateAuthoritativeRecord(fresh, id);
            const freshStore = normalizeRemote(clone(authority ? fresh.store : fresh), id);
            if (authority) freshStore.sync.revision = fresh.revision;
            check();
            if (freshStore.sync.revision !== remote.sync.revision || memoryContentDigest(freshStore) !== memoryContentDigest(remote)) {
                remote = freshStore;
                if (authority) record = fresh;
                backup = { chatId: id, revision: remote.sync.revision, savedAt: new Date().toISOString(), store: clone(authority ? record.store : fresh) };
                await this.retainBackup(`${UPLOAD_BACKUP_PREFIX}${encodeURIComponent(id)}`, backup);
                this.backups.set(id, backup);
            }
            const desired = normalizeStore(clone(local), id);
            let result;
            for (let attempt = 0; attempt < 4; attempt++) {
                desired.sync = { revision: remote.sync.revision + 1, writerId: this.writerId,
                    writeId: `${this.writerId}:manual:${Date.now()}:${attempt}`, savedAt: new Date().toISOString() };
                check();
                const write = Promise.resolve().then(() => {
                    check();
                    if (authority) return this.commitAuthoritative(id, { snapshot: desired, baseSnapshot: clone(record.store), baseRevision: record.revision,
                        writerId: this.writerId, allowReplacement: true, replaceAll: true });
                    this.getMetadata().cache_memory = clone(desired);
                    return this.saveMetadata(id);
                });
                this.uncertainWrites.set(id, write);
                const settled = () => { if (this.uncertainWrites.get(id) === write) this.uncertainWrites.delete(id); };
                write.then(settled, settled);
                try { result = await withDeadline(() => write, this.timeoutMs); break; }
                catch (error) {
                    if (!authority || error.status !== 409 || attempt === 3) throw error;
                    record = validateAuthoritativeRecord(await withDeadline(() => this.readAuthoritativeStore(id), this.timeoutMs), id);
                    remote = normalizeRemote(clone(record.store), id); remote.sync.revision = record.revision;
                    backup = { chatId: id, revision: record.revision, savedAt: new Date().toISOString(), store: clone(record.store) };
                    await this.retainBackup(`${UPLOAD_BACKUP_PREFIX}${encodeURIComponent(id)}`, backup);
                    this.backups.set(id, backup);
                }
            }
            check();
            const committed = authority ? validateAuthoritativeRecord(result?.record, id) : { revision: desired.sync.revision };
            if (authority && (!committed.store || committed.revision !== record.revision + 1 || memoryContentDigest(committed.store) !== digest)) throw new Error('服务器提交结果与本机快照不一致，未确认同步');
            const readback = await withDeadline(() => authority ? this.readAuthoritativeStore(id) : this.readRemoteStore(id), this.timeoutMs);
            if (authority) validateAuthoritativeRecord(readback, id);
            remote = normalizeRemote(clone(authority ? readback.store : readback), id);
            if (authority) remote.sync.revision = readback.revision;
            check();
            if (authority && remote.sync.revision > committed.revision) {
                await this.rememberSnapshot(id, remote, '本机上传后另一客户端的较新版本');
                check();
                this.getMetadata().cache_memory = clone(remote);
                this.baselines.set(id, { digest: memoryContentDigest(remote), revision: remote.sync.revision,
                    snapshot: clone(remote), authoritative: true });
                this.conflicts.delete(id); this.pending.delete(id); await this.persistPending();
                return this.setState(id, MEMORY_SAVE_STATES.CONFIRMED, '已采用随后上传的最新版本');
            }
            if ((!authority && remote.sync.writeId !== desired.sync.writeId) || remote.sync.revision !== committed.revision || memoryContentDigest(remote) !== digest) return stop('上传未能成为服务器最新版本；本机副本已保留，请再上传一次');
            await this.rememberSnapshot(id, remote, '用户明确上传后版本', { allowReduction: true });
            check();
            this.getMetadata().cache_memory = clone(remote);
            this.baselines.set(id, { digest, revision: remote.sync.revision, snapshot: clone(remote), authoritative: authority });
            this.conflicts.delete(id); this.pending.delete(id); this.persistPending();
            return this.setState(id, MEMORY_SAVE_STATES.CONFIRMED, `已同步：本机记忆已上传服务器并读回确认；上传前备份可在保存与诊断中下载${authority ? '' : '。普通接口无原子版本校验，同时写入仍有竞态风险'}`);
        } catch (error) { return stop(`上传尚未确认：${error.message}；本机副本已保留`); }
    }

    async flush(chatId = this.getChatId()) {
        const id = String(chatId ?? '');
        const automatic = ['local', 'server'].includes(this.getConflictPolicy());
        if (!id || !this.pending.has(id) && !(automatic && this.conflicts.has(id))) return this.getState(id);
        if (this.running.has(id)) return this.running.get(id);
        if (this.pausedSaves.has(id)) return this.getState(id);
        const visible = this.replacementStores.get(id)?.store;
        if (visible && this.pending.get(id)?.replacementFallback) visible.replacementView = clone(this.pending.get(id).replacementFallback);
        const task = (async () => {
            let state;
            // Bound repeated races with other devices; never recurse into the
            // running flush while resolving a persisted or newly found conflict.
            for (let attempt = 0; attempt < 3; attempt++) {
                if (this.conflicts.has(id) && ['local', 'server'].includes(this.getConflictPolicy())) {
                    const result = await this.resolveConflict(id, this.getConflictPolicy(), { flush: false, backup: true });
                    if (!result) {
                        if (String(this.getChatId()) === id && this.conflicts.has(id)) continue;
                        return this.getState(id);
                    }
                }
                state = await this.process(id);
                if (state.state !== MEMORY_SAVE_STATES.CONFLICT || !['local', 'server'].includes(this.getConflictPolicy())) return state;
            }
            return this.setState(id, MEMORY_SAVE_STATES.FAILED, '其他设备持续修改同一条记忆，自动处理未完成；双方副本保留，请稍后重试');
        })().catch(error => this.setState(id, MEMORY_SAVE_STATES.FAILED, error.message)).finally(() => {
            this.running.delete(id);
            const pending = this.pending.get(id);
            if (pending?.replacementFallback && String(this.getChatId()) === id) this.getMetadata().cache_memory = clone(pending.replacementFallback);
            if (pending && visible) delete visible.replacementView;
            const replacement = this.replacementStores.get(id);
            if (!pending && replacement && String(this.getChatId()) === id && this.getState(id).state === MEMORY_SAVE_STATES.CONFIRMED) {
                this.replacementStores.delete(id);
                delete replacement.store.replacementView;
                // Already written and verified. Notify observers without enqueuing another save.
                replacement.store.notifyChange(replacement.store.current(), replacement.reason, replacement.messageIndex);
            }
        });
        this.running.set(id, task);
        return task;
    }

    commitReplacement(store, mutate, assertActive = () => {}, prepare) {
        const chatId = String(this.getChatId()), epoch = this.epoch;
        const previous = this.replacementRuns.get(chatId) ?? Promise.resolve();
        const task = previous.catch(() => {}).then(() => {
            if (String(this.getChatId()) !== chatId || this.epoch !== epoch) throw Object.assign(new Error('聊天已切换，取消旧聊天替换'), { code: 'CHAT_CHANGED' });
            return this.performReplacement(store, mutate, assertActive, prepare);
        }).finally(() => { if (this.replacementRuns.get(chatId) === task) this.replacementRuns.delete(chatId); });
        this.replacementRuns.set(chatId, task);
        return task;
    }

    async performReplacement(store, mutate, assertActive, prepare) {
        const chatId = String(this.getChatId()), epoch = this.epoch;
        let state = await this.flushReplacement(chatId, epoch, true);
        if (state.state !== MEMORY_SAVE_STATES.CONFIRMED) throw Object.assign(new Error(`原记忆尚未确认，未替换：${state.detail}`), { code: 'SAVE_UNCONFIRMED' });
        if (String(this.getChatId()) !== chatId || this.epoch !== epoch) throw Object.assign(new Error('聊天已切换，取消旧聊天替换'), { code: 'CHAT_CHANGED' });
        assertActive();
        const previous = clone(store.current()), persist = store.persist;
        let candidate, result, reason = 'memory replacement';
        // Build the complete replacement without publishing/injecting it. The
        // old effective snapshot stays visible until the server confirms it.
        store.persist = why => { reason = why; return store.current(); };
        try {
            result = mutate();
            prepare?.(reason);
            candidate = clone(store.current());
            candidate.updatedAt = new Date().toISOString();
        } finally { store.persist = persist; this.getMetadata().cache_memory = previous; }
        store.replacementView = clone(previous);
        this.replacementStores.set(chatId, { store, reason, messageIndex: reason === 'new summary' ? result?.messageIndex : undefined });
        const resume = this.pauseSaves(chatId);
        try {
            await this.enqueue(candidate, reason);
            const pending = this.pending.get(chatId);
            if (pending) {
                pending.replacementFallback = previous;
                if (!await this.persistPending()) {
                    this.getMetadata().cache_memory = previous;
                    this.setState(chatId, MEMORY_SAVE_STATES.FAILED, '本机待提交数据写入失败；原记忆和生成结果仍保留在当前窗口，请导出后重试');
                    throw Object.assign(new Error(this.getState(chatId).detail), { code: 'SAVE_UNCONFIRMED' });
                }
            }
            resume({ retryPending: false });
            state = await this.flushReplacement(chatId, epoch);
            if (String(this.getChatId()) !== chatId || this.epoch !== epoch) throw Object.assign(new Error('保存期间聊天已切换，未发布替换结果'), { code: 'CHAT_CHANGED' });
            if (state.state !== MEMORY_SAVE_STATES.CONFIRMED) throw Object.assign(new Error(`替换尚未确认，原记忆保留：${state.detail}`), { code: 'SAVE_UNCONFIRMED' });
            const committed = this.getMetadata().cache_memory;
            for (const section of ['summaries', 'checkpoints', 'longMemories']) {
                const map = value => Array.isArray(value[section]) ? Object.fromEntries(value[section].map(item => [item.id, item])) : value[section];
                const before = map(previous), desired = map(candidate), actual = map(committed);
                const version = item => item ? section === 'summaries' ? summaryVersion(item) : aggregateVersion(item) : null;
                for (const id of new Set([...Object.keys(before), ...Object.keys(desired)])) {
                    if (version(before[id]) !== version(desired[id]) && version(actual[id]) !== version(desired[id])) throw Object.assign(new Error('保存期间记忆被再次编辑，未采用这次生成结果'), { code: 'SAVE_UNCONFIRMED' });
                }
            }
        } finally { resume({ retryPending: false }); delete store.replacementView; }
        return result;
    }

    async flushReplacement(chatId, epoch, verify = false) {
        const assertActive = () => {
            if (String(this.getChatId()) !== chatId || this.epoch !== epoch)
                throw Object.assign(new Error('聊天已切换，停止保存重试'), { code: 'CHAT_CHANGED' });
        };
        try {
            return await retryOperation(async () => {
                let state = await this.flush(chatId);
                // A failed generation record need not have been uploaded first.
                // Recheck an old failed/unknown read as well as a fresh session.
                if (verify && !this.pending.has(chatId) && !['confirmed', 'conflict'].includes(state.state)) state = await this.reread(chatId);
                if (state.state !== 'failed') return state;
                throw Object.assign(new Error(state.detail), { saveState: state });
            }, { assertActive, delay: this.retryDelay,
                retryable: error => Boolean(error.saveState)
                    && !/(?:冲突|完整性|身份|校验|不一致|日志.*(?:失败|无法)|本机.*(?:写入失败|读取失败))/u.test(error.message)
                    && /超时|timeout|HTTP\s*(?:408|429|500|502|503|504)|network|fetch|网络|断开|连接|保存失败/iu.test(error.message),
                onRetry: ({ attempt, waitMs, error }) => this.setState(chatId, MEMORY_SAVE_STATES.FAILED,
                    `保存将在 ${waitMs / 1000} 秒后自动重试 ${attempt}/3：${error.message}`),
            });
        } catch (error) {
            if (!error.saveState) throw error;
            return error.saveState;
        }
    }

    async process(chatId) {
        let rebases = 0;
        while (this.pending.has(chatId)) {
            if (this.pausedSaves.has(chatId)) return this.getState(chatId);
            if (String(this.getChatId() ?? '') !== chatId) {
                this.setState(chatId, MEMORY_SAVE_STATES.PENDING, '聊天已切换；等待该聊天再次激活后保存');
                return this.getState(chatId);
            }
            const entry = this.pending.get(chatId);
            const epoch = this.epoch;
            const stillActive = () => String(this.getChatId() ?? '') === chatId && epoch === this.epoch;
            const useAuthority = Boolean(this.readAuthoritativeStore && this.commitAuthoritative && this.authoritativeAvailable());
            const restoredConflict = this.conflicts.get(chatId) ?? entry.conflict;
            if (restoredConflict) return this.setState(chatId, MEMORY_SAVE_STATES.CONFLICT, '冲突副本已保留，等待明确恢复；未覆盖服务器');
            this.setState(chatId, MEMORY_SAVE_STATES.SAVING, '正在核对服务器版本并保存');
            let remote;
            let authoritativeRecord = null;
            let remoteRecovery;
            try {
                const authoritative = await withDeadline(() => useAuthority ? this.readAuthoritativeStore(chatId) : this.readRemoteStore(chatId), this.timeoutMs);
                authoritativeRecord = useAuthority ? validateAuthoritativeRecord(authoritative, chatId) : null;
                remoteRecovery = (useAuthority ? authoritative?.store : authoritative)?.recovery;
                // Before the first write, a missing native record still has the inherited baseline.
                remote = useAuthority ? normalizeRemote(authoritative?.store, chatId)
                    : normalizeRemote(authoritative, chatId, entry.baseSnapshot?.autoSummarizeOpening);
                if (useAuthority) remote.sync.revision = Number(authoritativeRecord?.revision || 0);
            } catch (error) {
                if (!stillActive()) return this.getState(chatId);
                this.setState(chatId, MEMORY_SAVE_STATES.FAILED, `无法读取服务器版本，已停止写入：${error.message}`);
                return this.getState(chatId);
            }
            if (!stillActive()) {
                // A newer activation owns the status. Discarding this read is normal.
                if (String(this.getChatId()) === chatId && this.pending.has(chatId)) queueMicrotask(() => setTimeout(() => this.flush(chatId), 0));
                return this.getState(chatId);
            }
            if (this.pending.get(chatId)?.sequence !== entry.sequence) continue;
            await this.readVerifiedBackup(chatId);
            if (!stillActive() || this.pending.get(chatId)?.sequence !== entry.sequence) continue;
            const remoteDigest = memoryContentDigest(remote);
            const baseRevision = Number(entry.baseSnapshot?.sync?.revision ?? 0);
            if (this.getConflictPolicy() !== 'local' && !entry.restore && canAdoptNewerUpload(entry, remote) && remote.sync.writerId && remote.sync.writerId !== this.writerId
                && Number(remote.sync.revision) > baseRevision) {
                await this.rememberSnapshot(chatId, entry.snapshot, '另一设备最新上传前的本机副本');
                if (!stillActive() || this.pending.get(chatId)?.sequence !== entry.sequence) continue;
                this.pending.delete(chatId); this.conflicts.delete(chatId);
                this.getMetadata().cache_memory = clone(remote);
                this.baselines.set(chatId, { digest: remoteDigest, revision: remote.sync.revision,
                    snapshot: clone(remote), authoritative: useAuthority });
                await this.persistPending();
                this.setState(chatId, MEMORY_SAVE_STATES.CONFIRMED, '已采用另一设备最近上传的完整记忆');
                continue;
            }
            const missingLocal = missingMemoryRecords(entry.baseSnapshot, entry.snapshot);
            if (!entry.restore && missingLocal.length) {
                this.holdConflict(chatId, entry.snapshot, remote, missingLocal);
                return this.setState(chatId, MEMORY_SAVE_STATES.CONFLICT, '完整性保护：待保存副本无删除标记却丢失记忆；双方保留，未写入或合并');
            }
            const firstAuthority = useAuthority && !authoritativeRecord?.store && Number(this.baselines.get(chatId)?.revision ?? 0) === 0;
            if (!firstAuthority && !(entry.resolvedConflict && remoteDigest === entry.baseDigest) && this.protectRead(chatId, entry.baseSnapshot, remote)) { await this.persistPending(); return this.getState(chatId); }
            if (remoteDigest === entry.digest && !restoredConflict && !Object.keys(remoteRecovery ?? {}).length && !(entry.writeIdentity && !useAuthority)) {
                await this.rememberSnapshot(chatId, remote);
                if (!stillActive() || this.pending.get(chatId)?.sequence !== entry.sequence) continue;
                this.getMetadata().cache_memory = clone(remote);
                this.pending.delete(chatId);
                this.persistPending();
                this.baselines.set(chatId, { digest: remoteDigest, revision: authoritativeRecord?.revision ?? remote.sync.revision, snapshot: clone(remote), authoritative: useAuthority });
                this.setState(chatId, MEMORY_SAVE_STATES.CONFIRMED, '服务器读回内容与当前记忆一致');
                continue;
            }
            const firstAuthoritativeWrite = Boolean(useAuthority && !authoritativeRecord?.store
                && Number(this.baselines.get(chatId)?.revision ?? 0) === 0);
            if (entry.restore && remoteDigest !== entry.baseDigest) return this.holdConflict(chatId, entry.snapshot, remote);
            if (!firstAuthoritativeWrite && !entry.restore) {
                const result = mergeMemoryStoresSafely(entry.baseSnapshot, entry.snapshot, remote, chatId);
                if (result.conflicts.length) return this.holdConflict(chatId, entry.snapshot, remote, result.conflicts);
                this.conflicts.delete(chatId); delete entry.conflict;
                if (memoryContentDigest(result.merged) !== entry.digest || remoteDigest !== entry.baseDigest) {
                    if (++rebases > 3) return this.setState(chatId, MEMORY_SAVE_STATES.PENDING, '其他窗口仍在保存，本机改动已保留；稍后重试保存');
                    entry.snapshot = result.merged;
                    entry.digest = memoryContentDigest(result.merged);
                    entry.baseSnapshot = clone(remote); entry.baseDigest = remoteDigest;
                    this.baselines.set(chatId, { digest: remoteDigest, revision: remote.sync.revision, snapshot: clone(remote), authoritative: useAuthority });
                    this.getMetadata().cache_memory = clone(result.merged);
                    this.persistPending();
                    // Re-read before writing, including after an automatic rebase.
                    continue;
                }
            }
            if (this.pending.get(chatId)?.sequence !== entry.sequence) continue;
            if (this.uncertainWrites.has(chatId)) return this.setState(chatId, MEMORY_SAVE_STATES.FAILED, '前次保存超时且底层请求尚未结束；保留副本，暂不并发重写。可导出后刷新再核验');

            this.baselines.set(chatId, { digest: remoteDigest, revision: remote.sync.revision, snapshot: clone(remote), authoritative: useAuthority });
            const desired = normalizeStore(clone(entry.snapshot), chatId);
            desired.sync = {
                revision: Math.max(remote.sync.revision, desired.sync.revision) + 1,
                writerId: this.writerId,
                writeId: `${this.writerId}:${Date.now()}:${entry.sequence}`,
                savedAt: new Date().toISOString(),
            };
            this.getMetadata().cache_memory = clone(desired);
            entry.snapshot = clone(desired);
            this.pending.set(chatId, entry);
            if (!await this.persistPending()) return this.setState(chatId, MEMORY_SAVE_STATES.FAILED, '本机待保存副本写入失败；未写入服务器，数据仍在当前窗口，请导出后重试');
            await this.rememberSnapshot(chatId, remote, '写入前服务器原副本');
            if (!stillActive() || this.pending.get(chatId)?.sequence !== entry.sequence) continue;
            try {
                if (useAuthority) {
                    let result;
                    try {
                        result = await withDeadline(() => this.commitAuthoritative(chatId, {
                            snapshot: desired,
                            // Legacy server plugins need the old archive map in
                            // the comparison base to delete it, never in desired.
                            baseSnapshot: remoteRecovery ? { ...entry.baseSnapshot, recovery: remoteRecovery } : entry.baseSnapshot,
                            baseRevision: this.baselines.get(chatId)?.revision ?? remote.sync.revision,
                            writerId: this.writerId,
                            // Every successful client save publishes that
                            // client's complete current-chat snapshot. Other
                            // windows adopt it; they do not upload stale copies.
                            allowReplacement: !entry.restore,
                            replaceAll: !entry.restore,
                        }), this.timeoutMs);
                    } catch (error) {
                        if (!stillActive()) return this.getState(chatId);
                        if (error.status === 409 && error.data?.record?.store) {
                            // A revision race is not itself a record conflict. Re-read
                            // and rebase on the next pass; the CAS still guards writes.
                            if (++rebases <= 3) continue;
                            return this.setState(chatId, MEMORY_SAVE_STATES.PENDING, '服务器正在被其他窗口更新，本机改动已保留；稍后重试保存');
                        }
                        throw error;
                    }
                    if (!stillActive()) return this.getState(chatId);
                    if (!result?.record?.store || !Number.isInteger(result.record.revision)) throw new Error('权威库未返回有效提交确认');
                    if (memoryContentDigest(result.record.store) !== memoryContentDigest(desired)) throw new Error('权威库返回内容与待保存快照不同；副本保留，请检查或更新服务端插件');
                    const readback = validateAuthoritativeRecord(await withDeadline(() => this.readAuthoritativeStore(chatId), this.timeoutMs), chatId);
                    if (!stillActive()) return this.getState(chatId);
                    if (!readback?.store || readback.revision < result.record.revision) throw new Error('服务器未读回已提交版本，本机副本保留');
                    if (readback.revision !== result.record.revision || memoryContentDigest(readback.store) !== memoryContentDigest(result.record.store)) {
                        const latestRemote = normalizeStore(clone(readback.store), chatId);
                        latestRemote.sync.revision = readback.revision;
                        const latest = this.pending.get(chatId);
                        if (entry.restore) return this.holdConflict(chatId, latest?.snapshot ?? entry.snapshot, latestRemote);
                        const comparison = mergeMemoryStoresSafely(retainsManualEdit(entry) ? remote : entry.snapshot, latest?.snapshot ?? entry.snapshot, latestRemote, chatId);
                        if (comparison.conflicts.length) return this.holdConflict(chatId, latest?.snapshot ?? entry.snapshot, latestRemote, comparison.conflicts);
                        if (++rebases > 3) return this.setState(chatId, MEMORY_SAVE_STATES.PENDING, '服务器仍在更新，本机副本保留；稍后重试保存');
                        latest.snapshot = comparison.merged; latest.digest = memoryContentDigest(comparison.merged);
                        latest.baseSnapshot = clone(latestRemote); latest.baseDigest = memoryContentDigest(latestRemote);
                        this.getMetadata().cache_memory = clone(comparison.merged);
                        this.baselines.set(chatId, { digest: latest.baseDigest, revision: readback.revision, snapshot: clone(latestRemote), authoritative: true });
                        this.persistPending(); continue;
                    }
                    if (Object.keys(readback.store.recovery ?? {}).length) throw new Error('服务器仍保留旧恢复数据，清理尚未确认；请重试保存');
                    const committed = normalizeRemote(clone(readback.store), chatId);
                    await this.rememberSnapshot(chatId, committed);
                    if (!stillActive()) return this.getState(chatId);
                    if (stillActive() && this.pending.get(chatId)?.sequence === entry.sequence) this.getMetadata().cache_memory = committed;
                    this.baselines.set(chatId, { digest: memoryContentDigest(committed), revision: Number(result.record?.revision || remote.sync.revision + 1), snapshot: clone(committed), authoritative: true });
                    const latest = this.pending.get(chatId);
                    if (latest?.sequence === entry.sequence) this.pending.delete(chatId);
                    else if (latest) {
                        latest.baseDigest = memoryContentDigest(committed);
                        latest.baseSnapshot = clone(committed);
                    }
                    await this.persistPending();
                    this.setState(chatId, MEMORY_SAVE_STATES.CONFIRMED, '已提交到服务器权威记忆库并读回确认');
                    continue;
                }
                const write = Promise.resolve().then(() => this.saveMetadata(chatId));
                this.uncertainWrites.set(chatId, write);
                write.then(() => this.uncertainWrites.delete(chatId), () => this.uncertainWrites.delete(chatId));
                await withDeadline(() => write, this.timeoutMs);
            } catch (error) {
                if (!stillActive()) return this.getState(chatId);
                this.setState(chatId, MEMORY_SAVE_STATES.FAILED, `SillyTavern 保存调用失败：${error.message}`);
                return this.getState(chatId);
            }
            if (!stillActive()) {
                this.setState(chatId, MEMORY_SAVE_STATES.UNKNOWN, '保存期间聊天已切换；待重新读回确认');
                return this.getState(chatId);
            }
            let verified;
            try {
                const readback = await withDeadline(() => this.readRemoteStore(chatId), this.timeoutMs);
                if (Object.keys(readback?.recovery ?? {}).length) throw new Error('服务器仍保留旧恢复数据，清理尚未确认；请重试保存');
                verified = normalizeRemote(readback, chatId);
            } catch (error) {
                if (!stillActive()) return this.getState(chatId);
                this.setState(chatId, MEMORY_SAVE_STATES.FAILED, `SillyTavern 未报告结果，且服务器读回失败：${error.message}`);
                return this.getState(chatId);
            }
            if (!stillActive()) return this.getState(chatId);
            if (entry.writeIdentity && verified.sync.writeId !== desired.sync.writeId) {
                return this.setState(chatId, MEMORY_SAVE_STATES.FAILED, '导入聊天的新身份尚未写回聊天文件；原记忆和待保存副本已保留，可重试核验');
            }
            const verifiedDigest = memoryContentDigest(verified);
            if (verifiedDigest !== entry.digest) {
                if (verifiedDigest === remoteDigest) {
                    this.setState(chatId, MEMORY_SAVE_STATES.FAILED, 'SillyTavern 保存调用已返回，但服务器内容没有变化；待保存副本已保留');
                    return this.getState(chatId);
                }
                const latest = this.pending.get(chatId);
                if (entry.restore) return this.holdConflict(chatId, latest?.snapshot ?? entry.snapshot, verified);
                const result = mergeMemoryStoresSafely(retainsManualEdit(entry) ? remote : entry.snapshot, latest?.snapshot ?? entry.snapshot, verified, chatId);
                if (result.conflicts.length) return this.holdConflict(chatId, latest?.snapshot ?? entry.snapshot, verified, result.conflicts);
                if (++rebases > 3) return this.setState(chatId, MEMORY_SAVE_STATES.PENDING, '读回时其他窗口仍在更新，本机改动已保留；稍后重试');
                latest.snapshot = result.merged; latest.digest = memoryContentDigest(result.merged);
                latest.baseSnapshot = clone(verified); latest.baseDigest = verifiedDigest;
                this.getMetadata().cache_memory = clone(result.merged);
                this.baselines.set(chatId, { digest: verifiedDigest, revision: verified.sync.revision, snapshot: clone(verified) });
                this.persistPending(); continue;
            }
            await this.rememberSnapshot(chatId, verified);
            if (!stillActive()) return this.getState(chatId);
            this.baselines.set(chatId, { digest: verifiedDigest, revision: verified.sync.revision, snapshot: clone(verified) });
            const latest = this.pending.get(chatId);
            if (latest?.sequence === entry.sequence) this.pending.delete(chatId);
            else if (latest) { latest.baseDigest = verifiedDigest; latest.baseSnapshot = clone(verified); }
            await this.persistPending();
            this.setState(chatId, MEMORY_SAVE_STATES.CONFIRMED, '已从服务器读回并确认保存');
        }
        return this.getState(chatId);
    }

    conflictBundle(chatId = this.getChatId()) {
        const id = String(chatId ?? '');
        const conflict = this.conflicts.get(id);
        return conflict ? { chatId: id, ...clone(conflict) } : null;
    }

    async inspectRecovery(chatId = this.getChatId()) {
        await this.ready;
        const id = String(chatId ?? ''), candidates = [], errors = [], seen = new Set();
        if (!id || String(this.getChatId()) !== id) throw new Error('请先打开要检查的聊天');
        const add = (value, source) => {
            if (!value || typeof value !== 'object') return;
            if (Array.isArray(value)) { value.forEach((entry, i) => add(entry, `${source} #${i + 1}`)); return; }
            if (Object.hasOwn(value, 'summaries') && value.chatId) {
                // Related former identities are downloadable for review only.
                let related = value.chatId === id;
                try { const a = JSON.parse(id), b = JSON.parse(value.chatId); related ||= a[2] === b[2] && a[0] === b[0]; }
                catch { try { related ||= JSON.parse(id)[2] === value.chatId; } catch { /* Unscoped chat. */ } }
                if (!related) return;
                try {
                    let digest, warning = '';
                    try { normalizeRemote(value, String(value.chatId)); digest = memoryContentDigest(value); }
                    catch (error) { warning = `格式异常，仅保留原件：${error.message}`; digest = JSON.stringify(value); }
                    const identityMatches = value.chatId === id;
                    const key = `${value.chatId}:${digest}`;
                    if (!seen.has(key)) {
                        seen.add(key);
                        candidates.push({ source, identityMatches, warning, store: clone(value),
                            counts: { Summary: Object.keys(value.summaries ?? {}).length, CP: value.checkpoints?.length ?? 0,
                                Long: value.longMemories?.length ?? 0, KEEP: Object.keys(value.keepRegistry ?? {}).length } });
                    }
                } catch (error) { errors.push(`${source}：${error.message}`); }
                // Legacy embedded recovery is inspected without deleting it.
                for (const entry of Object.values(value.recovery ?? {})) add(entry, `${source} 旧 recovery`);
                return;
            }
            for (const field of ['store', 'snapshot', 'baseSnapshot', 'replacementFallback', 'local', 'remote', 'conflict', 'pendingConflicts', 'snapshots', 'records']) {
                if (value[field]) add(value[field], `${source} ${field}`);
            }
        };
        add(this.getMetadata().cache_memory, '当前原生元数据');
        add(this.pending.get(id), '当前待保存队列');
        const keys = new Set([`${VERIFIED_BACKUP_PREFIX}${encodeURIComponent(id)}`, `${UPLOAD_BACKUP_PREFIX}${encodeURIComponent(id)}`,
            `cache_memory_replacement_backup_v1:${encodeURIComponent(id)}`, STORAGE_KEY, this.storageKey]);
        for (let i = 0; i < (this.storage?.length ?? 0); i++) {
            const key = this.storage.key(i); if (/^cache_memory_(pending_saves|.*backup)_v1[:]?/.test(key)) keys.add(key);
        }
        try { for (const key of await this.durableStorage?.keys?.() ?? []) if (/^cache_memory_(pending_saves|.*backup)_v1[:]?/.test(key)) keys.add(key); }
        catch (error) { errors.push(`IndexedDB 索引：${error.message}`); }
        for (const key of keys) {
            try { add(await this.durableStorage?.read(key), `IndexedDB ${key}`); }
            catch (error) { errors.push(`IndexedDB ${key}：${error.message}`); }
            try { const raw = this.storage?.getItem(key); if (raw) add(JSON.parse(raw), `浏览器 ${key}`); }
            catch (error) { errors.push(`浏览器 ${key}：${error.message}`); }
        }
        const readers = [['原生服务器元数据', () => this.readRemoteStore(id)]];
        if (this.readAuthoritativeStore) readers.push(['服务器记忆库', () => this.readAuthoritativeStore(id)]);
        if (this.readAuthoritativeHistory) readers.push(['服务器历史', () => this.readAuthoritativeHistory(id)]);
        await Promise.all(readers.map(async ([source, read]) => {
            try { add(await withDeadline(read, this.timeoutMs), source); }
            catch (error) { errors.push(`${source}：${error.message}`); }
        }));
        return { chatId: id, candidates, errors };
    }

    async reread(chatId = this.getChatId()) {
        if (!this.journalReady) await this.ready;
        if (this.journalReadError) {
            this.journalReadError = null;
            await this.restoreDurablePending();
            if (this.journalReadError) return this.setState(String(chatId), MEMORY_SAVE_STATES.FAILED, `本机待保存日志读取失败：${this.journalReadError.message}`);
        }
        const id = String(chatId ?? ''), epoch = this.epoch, sequence = ++this.readSequence;
        if (String(this.getChatId()) !== id) return this.getState(id);
        if (this.conflicts.has(id) && !await this.adoptExternalManualUpload(id)) return this.getState(id);
        if (this.pending.has(id)) {
            const adopted = await this.adoptExternalManualUpload(id, { reportFailure: true });
            return adopted === false ? this.flush(id) : this.getState(id);
        }
        const signal = this.beginRead();
        try {
            const initial = memoryContentDigest(this.getMetadata().cache_memory);
            const authority = Boolean(this.readAuthoritativeStore && this.authoritativeAvailable());
            const record = await withDeadline(() => authority ? this.readAuthoritativeStore(id, { signal }) : this.readRemoteStore(id, { signal }), this.timeoutMs);
            if (String(this.getChatId()) !== id || epoch !== this.epoch || sequence !== this.readSequence) return this.getState(id);
            if (memoryContentDigest(this.getMetadata().cache_memory) !== initial) return this.getState(id);
            if (authority) validateAuthoritativeRecord(record, id);
            const remote = normalizeRemote(clone(authority ? record?.store : record), id);
            if (authority) remote.sync.revision = Number(record?.revision || 0);
            const local = normalizeStore(clone(this.getMetadata().cache_memory), id);
            if (memoryContentDigest(remote) !== memoryContentDigest(local)) {
                await this.reconcileRead(id, local, remote, !authority || Boolean(this.baselines.get(id)?.authoritative), authority);
                return this.pending.has(id) && !this.conflicts.has(id) ? this.flush(id) : this.getState(id);
            }
            await this.readVerifiedBackup(id);
            if (this.protectRead(id, local, remote)) { await this.persistPending(); return this.getState(id); }
            await this.rememberSnapshot(id, remote);
            if (String(this.getChatId()) !== id || epoch !== this.epoch || sequence !== this.readSequence
                || memoryContentDigest(this.getMetadata().cache_memory) !== initial || this.pending.has(id)) return this.getState(id);
            this.conflicts.delete(id); this.pending.delete(id); this.persistPending();
            this.baselines.set(id, { digest: initial, revision: remote.sync.revision, snapshot: clone(remote), authoritative: authority });
            return this.setState(id, MEMORY_SAVE_STATES.CONFIRMED, '已同步：服务器读回与本机一致');
        } catch (error) {
            if (String(this.getChatId()) !== id || epoch !== this.epoch || sequence !== this.readSequence) return this.getState(id);
            return this.setState(id, MEMORY_SAVE_STATES.FAILED, `服务器记忆读取失败：${error.message}`);
        } finally { this.endRead(signal); }
    }

    resolveConflictByMerge(chatId = this.getChatId()) { return this.resolveConflict(chatId, 'local'); }

    async resolveConflict(chatId = this.getChatId(), preference = 'local', { flush = true, backup = false } = {}) {
        const id = String(chatId ?? ''), epoch = this.epoch;
        if (!this.conflicts.has(id) || String(this.getChatId()) !== id) return null;
        const authority = Boolean(this.readAuthoritativeStore && this.authoritativeAvailable());
        const record = await withDeadline(() => authority ? this.readAuthoritativeStore(id) : this.readRemoteStore(id), this.timeoutMs);
        if (String(this.getChatId()) !== id || epoch !== this.epoch) return null;
        if (authority) validateAuthoritativeRecord(record, id);
        const fresh = normalizeRemote(clone(authority ? record?.store : record), id);
        if (authority) fresh.sync.revision = Number(record?.revision || 0);
        // Read the actual current chat after the asynchronous fetch. A normal
        // validation pass or a new disjoint server record must not restart a dialog.
        const local = normalizeStore(clone(this.pending.get(id)?.snapshot ?? this.getMetadata().cache_memory), id);
        const localDigest = memoryContentDigest(local), pendingSequence = this.pending.get(id)?.sequence;
        if (backup) {
            await this.rememberSnapshot(id, local, '自动处理冲突前的本机副本');
            await this.rememberSnapshot(id, fresh, '自动处理冲突前的服务器副本');
            if (String(this.getChatId()) !== id || this.epoch !== epoch || this.pending.get(id)?.sequence !== pendingSequence
                || memoryContentDigest(this.pending.get(id)?.snapshot ?? this.getMetadata().cache_memory) !== localDigest) return null;
        }
        const reviewed = this.conflicts.get(id)?.remote ?? fresh;
        const decision = preference === 'server' ? mergeForCurrentChat(null, reviewed, local, id) : mergeForCurrentChat(null, local, reviewed, id);
        const result = mergeMemoryStoresSafely(reviewed, decision.merged, fresh, id);
        if (result.conflicts.length) { this.holdConflict(id, local, fresh, result.conflicts); return null; }
        result.added = decision.added ?? { total: 0 };
        const merged = result.merged;
        if (local.injectionSnapshot) merged.injectionSnapshot = { ...clone(local.injectionSnapshot), needsRebuild: true };
        this.getMetadata().cache_memory = merged;
        this.conflicts.delete(id); this.pending.delete(id);
        this.baselines.set(id, { digest: memoryContentDigest(fresh), revision: fresh.sync.revision, snapshot: clone(fresh), authoritative: authority });
        await this.enqueue(merged, `current chat conflict policy: ${preference}`);
        if (!this.pending.has(id)) {
            await this.persistPending();
            this.setState(id, MEMORY_SAVE_STATES.CONFIRMED, '冲突已按默认策略处理，服务器读回与当前记忆一致');
        }
        if (flush) await this.flush(id);
        return result;
    }

    resolveConflictByRestore(chatId = this.getChatId()) { return this.resolveConflict(chatId, 'local'); }

}

export async function readSillyTavernRemoteStore(getContext, chatId, fetchImpl = globalThis.fetch, { signal } = {}) {
    const context = getContext();
    if (String(context?.chatId ?? '') !== String(chatId ?? '')) throw new Error('当前聊天已切换');
    const identity = chatFileIdentity(context, chatId);
    const headers = context?.getRequestHeaders?.();
    if (!headers) throw new Error('SillyTavern 未提供请求头，无法安全读取服务器聊天');
    let endpoint;
    let body;
    if (context.groupId !== null && context.groupId !== undefined && context.groupId !== '') {
        endpoint = '/api/chats/group/get';
        body = { id: chatId };
    } else {
        const character = context.characters?.[context.characterId];
        if (!character) throw new Error('无法确定当前角色聊天');
        endpoint = '/api/chats/get';
        body = { ch_name: character.name, file_name: chatId, avatar_url: character.avatar };
    }
    const response = await fetchImpl(endpoint, {
        method: 'POST',
        signal,
        headers,
        credentials: 'same-origin',
        cache: 'no-store',
        body: JSON.stringify(body),
    });
    if (!response.ok) throw Object.assign(new Error(`服务器读取失败：HTTP ${response.status}`), {
        status: response.status, retryAfter: response.headers?.get?.('Retry-After'),
    });
    const data = await response.json();
    const live = getContext();
    if (chatFileIdentity(live, chatId) !== identity) throw new Error('读取期间聊天已切换');
    if (!Array.isArray(data) || !data.length || !data[0] || !Object.hasOwn(data[0], 'chat_metadata')) {
        throw new Error('服务器返回无法验证的聊天数据');
    }
    const metadata = data[0].chat_metadata ?? {};
    const expectedIntegrity = live.chatMetadata?.integrity;
    if (expectedIntegrity && metadata.integrity && expectedIntegrity !== metadata.integrity) throw new Error('服务器聊天身份与当前页面不一致');
    return memoryFromChatFile(data, identity, live);
}
