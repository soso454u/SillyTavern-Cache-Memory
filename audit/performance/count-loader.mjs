// Opt-in instrumentation of loaded source, without writing production files.
export async function load(url, context, nextLoad) {
    const result = await nextLoad(url, context);
    if (result.format !== 'module') return result;
    let source = String(result.source);
    if (url.endsWith('/audit/performance/node.mjs')) source = 'globalThis.__auditCounts = {};\n' + source;
    const hit = name => `globalThis.__auditCounts ??= {}; globalThis.__auditCounts[${JSON.stringify(name)}] = (globalThis.__auditCounts[${JSON.stringify(name)}] ?? 0) + 1;`;
    const names = url.includes('/src/utils.js') ? ['fnv1a', 'messageIdentity', 'messageFingerprint', 'messageContentFingerprint', 'getAssistantMessages']
        : url.includes('/src/memory-store.js') ? ['normalizeStore', 'memoryContentDigest'] : [];
    for (const name of names) source = source.replace(new RegExp(`(export function ${name}\\([^\\n]*\\) \\{)`), `$1 ${hit(name)}`);
    if (url.includes('/src/utils.js')) source = source.replace(/export const messageContentFingerprint = message => ([^\n]+);/,
        (_match, expression) => `export const messageContentFingerprint = message => { ${hit('messageContentFingerprint')} return ${expression}; };`);
    return { ...result, source };
}
