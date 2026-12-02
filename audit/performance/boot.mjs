import { makeFixture, statistics } from './fixture.mjs';
const floors = Number(new URLSearchParams(location.search).get('floors') ?? 100);
if (![100, 300, 600].includes(floors)) throw new Error('Unsupported synthetic size');
const f = makeFixture(floors);
f.metadata.cache_memory.chatId = JSON.stringify(['character', 'synthetic.png', 'synthetic-performance']);
window.syntheticHost = { chat: f.chat, metadata: f.metadata, published: false };
const host = document.getElementById('chat');
f.chat.forEach((message, index) => {
    const element = document.createElement('div'); element.className = 'mes'; element.setAttribute('mesid', index);
    const text = document.createElement('div'); text.className = 'mes_text'; text.textContent = message.mes;
    element.append(text); host.append(element);
});
const nativeIDB = window.indexedDB;
const privateName = `synthetic-entry-audit-${crypto.randomUUID()}`, databases = new Set();
Object.defineProperty(window, 'indexedDB', { configurable: true, value: { open(_name, version) {
    const request = nativeIDB.open(privateName, version);
    request.addEventListener('success', () => databases.add(request.result));
    return request;
} } });
const requests = [];
window.fetch = async (input) => {
    const path = String(input?.url ?? input); requests.push(path);
    if (path === '/api/chats/get') return new Response(JSON.stringify([{ chat_metadata: structuredClone(f.metadata) }, ...f.chat]), { headers: { 'Content-Type': 'application/json' } });
    if (path.includes('/api/plugins/') && (path.endsWith('/status') || path.endsWith('/policy'))) return new Response('{"error":"Synthetic optional server unavailable"}', { status: 404, headers: { 'Content-Type': 'application/json' } });
    throw new Error(`Forbidden network request: ${path}`);
};
window.runBootAudit = async () => {
    const samples = [];
    for (let i = 0; i < 8; i++) {
        window.syntheticHost.published = false;
        const start = performance.now();
        const module = await import(`/scripts/extensions/third-party/cache-memory/index.js?syntheticBoot=${i}`);
        const entryReturnMs = performance.now() - start;
        const deadline = performance.now() + 5000;
        while (!window.syntheticHost.published || document.querySelectorAll('.cache-memory-message').length < floors) {
            if (performance.now() > deadline) throw new Error('Synthetic startup did not finish');
            await new Promise(resolve => requestAnimationFrame(resolve));
        }
        document.body.getBoundingClientRect();
        const readyMs = performance.now() - start;
        module.onHotUnload();
        await new Promise(resolve => requestAnimationFrame(resolve));
        if (i) samples.push({ entryReturnMs, readyMs });
    }
    for (const database of databases) database.close();
    await new Promise((resolve, reject) => { const request = nativeIDB.deleteDatabase(privateName); request.onsuccess = resolve; request.onerror = () => reject(request.error); request.onblocked = () => reject(new Error('Private boot database still open')); });
    return { floors, samples, entryReturn: statistics(samples.map(row => row.entryReturnMs)),
        ready: statistics(samples.map(row => row.readyMs)), requests, privateDatabaseDeleted: true,
        note: 'Real index.js, synthetic host adapters and mocked native server; warm dependency graph, 1 warmup + 7 samples; excludes actual ST boot and real network latency' };
};
