// Only this localhost synthetic page is accessed. No host index, credentials or model API.
const importStart = performance.now();
const { CacheMemoryUI } = await import('../../src/ui.js?v=1.27.45');
const { makeFixture, measure } = await import('./fixture.mjs');
const { LocalMemoryStorage } = await import('../../src/local-memory-storage.js?v=1.27.45');
const { MemoryPersistenceCoordinator } = await import('../../src/persistence.js?v=1.27.45');
const { memoryContentDigest } = await import('../../src/memory-store.js?v=1.27.45');
const moduleImportMs = performance.now() - importStart;
window.fetch = () => { throw new Error('Network API forbidden in audit'); };
const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
const settle = async () => { await frame(); await frame(); await frame(); };
function mount(f) {
    const host = document.getElementById('chat');
    host.replaceChildren();
    for (let index = 0; index < f.chat.length; index++) {
        const element = document.createElement('div'); element.className = 'mes'; element.setAttribute('mesid', String(index));
        const text = document.createElement('div'); text.className = 'mes_text'; text.textContent = f.chat[index].mes;
        element.append(text); host.append(element);
    }
}
function createUI(f) {
    return new CacheMemoryUI({ store: f.store, getSettings: () => f.settings, updateSettings: patch => Object.assign(f.settings, patch),
        getChat: () => f.chat, apiClient: f.apiClient, summarizer: f.summarizer });
}
async function renderMeasure(operation, samples = 15) {
    return measure(async () => { operation(); document.body.getBoundingClientRect(); await frame(); }, { warmup: 3, samples });
}
window.runAudit = async () => {
    const rows = [];
    for (const floors of [100, 300, 600]) {
        const f = makeFixture(floors), before = memoryContentDigest(f.store.current());
        mount(f);
        const metrics = {};
        metrics.componentInit = await measure(async () => {
            const ui = createUI(f);
            ui.mountSettings(); ui.bindChatActions(); ui.renderMessageMemories();
            document.body.getBoundingClientRect();
            ui.destroy();
        }, { warmup: 1, samples: 7 });
        const ui = createUI(f);
        const close = ui.closeSettings.bind(ui);
        ui.closeSettings = () => { ui.auditCloseStack = new Error('Closed').stack; return close(); };
        const destroy = ui.destroy.bind(ui);
        ui.destroy = () => { ui.auditDestroyStack = new Error('Destroyed').stack; return destroy(); };
        ui.mountSettings(); ui.bindChatActions(); ui.renderMessageMemories();
        await settle();
        metrics.messagesUnchangedJS = await measure(() => ui.renderMessageMemories());
        metrics.messagesUnchangedFrame = await renderMeasure(() => ui.renderMessageMemories());
        metrics.messagesColdFrame = await renderMeasure(() => {
            document.querySelectorAll('.cache-memory-message').forEach(node => node.remove());
            ui.renderMessageMemories();
        }, 10);
        const last = f.metadata.cache_memory.summaries[Object.keys(f.metadata.cache_memory.summaries).at(-1)];
        metrics.messagesOneRecordChangedJS = await measure(() => { last.title = last.title === '合成修改 A' ? '合成修改 B' : '合成修改 A'; ui.renderMessageMemories(); });
        last.title = `合成摘要 ${last.floor}`;
        ui.renderMessageMemories();
        // Count a single warm render separately from timing, restoring globals immediately.
        const keys = Object.keys, values = Object.values, replaceChildren = Element.prototype.replaceChildren;
        const renderWork = { summaryKeyEnumerations: 0, summaryValueEnumerations: 0, widgetReplacements: 0, storeReads: 0 };
        const current = f.store.current;
        try {
            Object.keys = value => { if (value === f.metadata.cache_memory.summaries) renderWork.summaryKeyEnumerations++; return keys(value); };
            Object.values = value => { if (value === f.metadata.cache_memory.summaries) renderWork.summaryValueEnumerations++; return values(value); };
            Element.prototype.replaceChildren = function (...nodes) { if (this.classList.contains('cache-memory-message')) renderWork.widgetReplacements++; return replaceChildren.apply(this, nodes); };
            f.store.current = function () { renderWork.storeReads++; return current.call(this); };
            ui.renderMessageMemories();
        } finally { Object.keys = keys; Object.values = values; Element.prototype.replaceChildren = replaceChildren; f.store.current = current; }
        ui.openManager();
        const managerRender = () => {
            if (ui.destroyed || ui.config.hidden || ui.manager.hidden) throw new Error(`Manager became unavailable at ${floors}/${ui.managerView}: ${JSON.stringify({ destroyed: ui.destroyed, config: ui.config?.hidden, manager: ui.manager?.hidden, close: ui.auditCloseStack, destroy: ui.auditDestroyStack })}`);
            ui.renderManager();
            if (!ui.manager.querySelector('[data-manager-content]').firstElementChild) throw new Error('Manager did not render');
        };
        for (const view of ['overview', 'summaries', 'long']) {
            ui.managerView = view;
            metrics[`manager_${view}_JS`] = await measure(managerRender, { warmup: 3, samples: 15 });
            metrics[`manager_${view}_Frame`] = await renderMeasure(managerRender, 10);
        }
        // Correctness checks for the no-change guard, outside measured samples.
        ui.managerView = 'summaries'; ui.renderManager(); ui.renderManager();
        const content = ui.manager.querySelector('[data-manager-content]');
        let page = content.firstChild;
        const search = content.querySelector('[data-summary-query]'); search.focus();
        ui.renderManager();
        if (content.firstChild !== page || document.activeElement !== search) throw new Error('Unchanged manager lost nodes or focus');
        const checkInvalidation = (change, restore) => {
            page = content.firstChild; change(); ui.renderManager();
            if (content.firstChild === page) throw new Error('Manager failed to invalidate changed presentation');
            restore(); ui.renderManager();
        };
        const event = last.event;
        checkInvalidation(() => { last.event += '合成编辑'; }, () => { last.event = event; });
        const userText = f.chat[1].mes;
        checkInvalidation(() => { f.chat[1].mes += '合成用户编辑'; }, () => { f.chat[1].mes = userText; });
        checkInvalidation(() => { f.chat[1].extra = { tool_invocations: [] }; }, () => { delete f.chat[1].extra; });
        const swipe = f.chat[10].swipe_info[1];
        checkInvalidation(() => { swipe.extra.gen_id = 'synthetic-new-id'; }, () => { delete swipe.extra.gen_id; });
        checkInvalidation(() => { ui.managerState.summaryQuery = '合成摘要 1'; }, () => { ui.managerState.summaryQuery = ''; });
        const widget = document.querySelector('#chat .cache-memory-message');
        const widgetBody = widget.lastChild;
        ui.renderMessageMemories();
        if (widget.lastChild !== widgetBody) throw new Error('Unchanged message rebuilt its body');
        const activeRecord = f.metadata.cache_memory.summaries[f.entries[0].messageId];
        const recordEvent = activeRecord.event;
        activeRecord.event += '合成组件原地编辑'; ui.renderMessageMemories();
        const activeWidget = document.querySelector(`[data-message-id="${f.entries[0].messageId}"]`);
        if (!activeWidget.textContent.includes('合成组件原地编辑')) throw new Error('Message missed an in-place record edit');
        activeRecord.event = recordEvent; ui.renderMessageMemories();
        ui.config.hidden = true;
        let renders = 0;
        const render = ui.renderMessageMemories.bind(ui);
        ui.renderMessageMemories = () => { renders++; render(); };
        // Multiple text-token changes in the existing text node should not hash history.
        const text = document.querySelector('#chat .mes_text').firstChild;
        for (let i = 0; i < 100; i++) text.data = `合成流式 token ${i}`;
        await settle();
        const rendersForTextTokens = renders;
        ui.destroy(); await settle();
        const widgetsAfterDestroy = document.querySelectorAll('.cache-memory-message').length;
        if (rendersForTextTokens !== 0 || widgetsAfterDestroy !== 0) throw new Error('Unexpected stream render or incomplete UI teardown');
        if (memoryContentDigest(f.store.current()) !== before) throw new Error('UI benchmark mutated synthetic memory');
        // A private database name prevents opening the plugin's recovery database.
        const databaseName = `cache-memory-synthetic-audit-${floors}-${crypto.randomUUID()}`;
        const durable = new LocalMemoryStorage({ open: (_name, version) => indexedDB.open(databaseName, version) });
        const key = 'synthetic-only', snapshot = structuredClone(f.store.current());
        metrics.indexedDBWriteRead = await measure(async () => {
            await durable.write(key, snapshot);
            const restored = await durable.read(key);
            if (memoryContentDigest(restored) !== before) throw new Error('Synthetic IndexedDB round trip failed');
        }, { warmup: 2, samples: 15 });
        let remoteReads = 0;
        const p = new MemoryPersistenceCoordinator({ getChatId: () => snapshot.chatId, getMetadata: () => f.metadata,
            storage: null, durableStorage: durable, readRemoteStore: async () => { remoteReads++; return structuredClone(snapshot); },
            saveMetadata: async () => { throw new Error('No synthetic save expected'); } });
        await p.ready; p.activate(snapshot.chatId, f.store.current());
        metrics.verifyWithPrivateIDBMock = await measure(async () => {
            if ((await p.verify()).state !== 'confirmed') throw new Error('Synthetic verification failed');
        }, { warmup: 2, samples: 15 });
        const beforeReads = remoteReads;
        await p.verify(); await p.verify();
        const unchangedPollReads = remoteReads - beforeReads;
        p.releaseJournal?.(); p.readController?.abort();
        const database = await durable.open(); database.close();
        await new Promise((resolve, reject) => { const request = indexedDB.deleteDatabase(databaseName); request.onsuccess = resolve; request.onerror = () => reject(request.error); request.onblocked = () => reject(new Error('Synthetic cleanup blocked')); });
        rows.push({ floors, metrics, renderWork, noChangeAndInvalidationChecks: true, rendersFor100TextTokens: rendersForTextTokens, widgetsAfterDestroy, unchangedPollReads, privateDatabaseDeleted: true });
    }
    const result = { baseline: 'b04f358 / v1.27.44', candidate: 'v1.27.45', userAgent: navigator.userAgent, viewport: [innerWidth, innerHeight],
        moduleImportMs, moduleImportNote: 'one localhost cold module-graph import, not full SillyTavern initialization',
        frameNote: 'JS + forced layout + next animation frame; includes refresh interval and excludes guaranteed paint',
        measuredAt: new Date().toISOString(), rows };
    window.auditResult = result;
    document.getElementById('results').textContent = JSON.stringify(result, null, 2);
    return result;
};
