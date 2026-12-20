import { indexSummaries } from './memory-store.js?v=1.27.71';
import { isRejectedSummary } from './response-quality.js?v=1.27.71';

import { waitForRetry } from './retry.js?v=1.27.71';
export { isRetryableError as isRetryableSummaryError, waitForRetry } from './retry.js?v=1.27.71';

function aborted() {
    return Object.assign(new Error('历史补齐已取消'), { code: 'REQUEST_ABORTED' });
}

function idleState() {
    return { status: 'idle', total: 0, processed: 0, success: 0, failed: 0, skipped: 0, retries: 0, currentFloor: null, error: '' };
}

export function parseFloorSelection(value, availableFloors) {
    const available = new Set(availableFloors);
    const selection = String(value ?? '').trim().replace(/\s*[-–—~～至]\s*/gu, '-');
    if (!selection) throw new Error('请输入要重生成的楼层，如 61–64、66');
    const selected = new Set();
    for (const token of selection.split(/[\s,，、;；]+/u).filter(Boolean)) {
        const match = token.match(/^(\d+)(?:-(\d+))?$/u);
        if (!match) throw new Error(`无法识别楼层「${token}」，请使用数字或范围`);
        const start = Number(match[1]), end = Number(match[2] ?? match[1]);
        if (!available.has(start) || !available.has(end) || end < start) throw new Error(`楼层「${token}」不在当前可生成的范围内`);
        for (let floor = start; floor <= end; floor++) {
            if (!available.has(floor)) throw new Error(`当前聊天未加载第 ${floor} 层正文`);
            selected.add(floor);
        }
    }
    if (!selected.size) throw new Error('请选择至少一个楼层');
    return [...selected].sort((a, b) => a - b);
}

export class HistoryBackfill {
    constructor({ summarizer, store, getChat, onProgress = () => {}, delay = waitForRetry }) {
        Object.assign(this, { summarizer, store, getChat, onProgress, delay });
        this.state = idleState();
        this.runId = 0;
        this.operationActive = false;
    }

    get active() { return this.operationActive || ['running', 'pausing', 'paused', 'cancelling', 'aggregating'].includes(this.state.status); }
    publish(patch = {}, runId = this.runId) {
        if (runId !== this.runId) return;
        Object.assign(this.state, patch);
        this.onProgress({ ...this.state });
    }

    pause() {
        if (this.state.status === 'running') this.publish({ status: 'pausing' });
    }

    resume() {
        if (!['paused', 'pausing'].includes(this.state.status)) return;
        this.publish({ status: 'running' });
        this.wake?.();
    }

    cancel({ discard = false } = {}) {
        if (!this.active) return;
        this.discard ||= discard;
        this.controller?.abort();
        if (discard) this.aggregateController?.abort();
        this.wake?.();
        if (this.state.status !== 'cancelling') this.publish({ status: 'cancelling' });
    }

    reset() {
        this.runId++;
        this.state = idleState();
        this.chatId = null;
        this.onProgress({ ...this.state });
    }

    async boundary() {
        if (this.store.current().chatId !== this.chatId) this.cancel({ discard: true });
        if (this.state.status === 'pausing') this.publish({ status: 'paused' });
        if (this.state.status === 'paused') await new Promise(resolve => { this.wake = resolve; });
        this.wake = null;
        if (this.controller.signal.aborted) throw aborted();
    }

    async start({ startFloor = 1, endFloor, selection, mode = 'missing-failed' } = {}) {
        if (this.active) throw new Error('历史补齐正在进行，请先暂停或取消');
        const runId = ++this.runId;
        if (!['missing', 'failed', 'missing-failed', 'all', 'selected'].includes(mode)) throw new Error('未知的历史补齐模式');
        const assistants = this.store.syncMessages(this.getChat());
        const selectedFloors = mode === 'selected' ? new Set(parseFloorSelection(selection, assistants.map(entry => entry.floor))) : null;
        endFloor ??= assistants.at(-1)?.floor ?? 0;
        if (!selectedFloors && (!Number.isInteger(startFloor) || !Number.isInteger(endFloor) || startFloor < (assistants[0]?.floor ?? 1) || endFloor < startFloor || endFloor > (assistants.at(-1)?.floor ?? 0))) {
            throw new Error('请选择当前聊天内有效的开始和结束楼层');
        }
        const entries = assistants.filter(entry => selectedFloors ? selectedFloors.has(entry.floor) : entry.floor >= startFloor && entry.floor <= endFloor);
        this.chatId = this.store.current().chatId;
        this.controller = new AbortController();
        this.aggregateController = new AbortController();
        this.discard = false;
        this.lastFailure = '';
        this.operationActive = true;
        this.state = { status: 'running', total: entries.length, processed: 0, success: 0, failed: 0, skipped: 0, retries: 0, currentFloor: null, error: '' };
        this.summarizer.aggregateDeferrals++;
        this.publish({}, runId);
        try {
            // A run of already-saved floors is one synchronous scan. Never
            // reuse the store or its lookup index across a request or pause.
            let snapshot, byFloor;
            for (const entry of entries) {
                if (!snapshot) {
                    await this.boundary();
                    snapshot = this.store.current();
                    if (snapshot.chatId !== this.chatId) { this.cancel({ discard: true }); throw aborted(); }
                    byFloor = null;
                }
                if (!snapshot.summaries[entry.messageId]) byFloor ??= indexSummaries(snapshot).byFloor;
                const existing = this.store.getSummaryForEntry(entry, snapshot, byFloor);
                const failed = existing?.status === 'failed' || isRejectedSummary(existing);
                const selected = mode === 'all' || mode === 'selected' || (!existing && ['missing', 'missing-failed'].includes(mode))
                    || (failed && ['failed', 'missing-failed'].includes(mode));
                if (!selected) {
                    this.state.skipped++;
                    this.state.processed++;
                    continue;
                }
                snapshot = null;
                this.publish({ currentFloor: entry.floor }, runId);
                await this.boundary();
                try {
                    const record = await this.summarizer.summarizeMessage(entry.messageId, {
                        overwrite: Boolean(existing), deferAggregates: true, signal: this.controller.signal,
                        expectedFingerprint: entry.fingerprint, retryDelay: this.delay,
                        onRetry: ({ attempt, waitMs, error }) => this.publish({ retries: this.state.retries + 1,
                            error: `第 ${entry.floor} 层将在 ${waitMs / 1000} 秒后自动重试 ${attempt}/3：${error.message}` }, runId),
                    });
                    if (record) this.state.success++;
                    else this.state.skipped++;
                    this.state.error = this.lastFailure;
                } catch (error) {
                    if (['CHAT_CHANGED', 'REQUEST_ABORTED'].includes(error.code)) throw error;
                    this.state.failed++;
                    this.state.error = `第 ${entry.floor} 层：${error.message}`;
                    this.lastFailure = this.state.error;
                }
                this.publish({ processed: this.state.processed + 1 }, runId);
            }
        } catch (error) {
            if (!['CHAT_CHANGED', 'REQUEST_ABORTED'].includes(error.code)) this.publish({ error: error.message }, runId);
            this.controller.abort();
        } finally {
            this.summarizer.aggregateDeferrals--;
            const cancelled = this.controller.signal.aborted;
            if (mode !== 'selected' && !this.discard && this.store.current().chatId === this.chatId && this.state.success > 0) {
                this.publish({ status: 'aggregating' }, runId);
                try {
                    await this.summarizer.enqueue(() => {
                        if (this.discard || this.store.current().chatId !== this.chatId) return;
                        return this.summarizer.generateDueAggregates({ signal: this.aggregateController.signal });
                    });
                }
                catch (error) { if (error.code !== 'REQUEST_ABORTED') this.publish({ error: `阶段记忆生成失败：${error.message}` }, runId); }
            }
            this.operationActive = false;
            if (runId === this.runId) this.publish({ status: cancelled || this.discard ? 'cancelled' : 'completed', currentFloor: null }, runId);
            else this.onProgress({ ...this.state });
        }
        return { ...this.state };
    }
}
