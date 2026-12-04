import { chatFileIdentity } from './chat-file.js?v=1.27.50';

// Prefer metadata-only saves (TT keeps unloaded history out of this path).
// Older hosts may expose only the conditional full-chat save.
export async function saveHostMetadata(context) {
    if (typeof context?.saveMetadata === 'function') return context.saveMetadata();
    if (typeof context?.saveChat !== 'function') throw new Error('当前宿主没有可用的记忆保存接口');
    if (!Array.isArray(context.chat) || context.chat.some(row => row == null))
        throw new Error('历史尚未完整加载，不能使用完整聊天保存；本机记忆副本保留');
    return context.saveChat();
}

export function hostMessageIndex(value) {
    const index = typeof value === 'object' && value !== null ? value.messageId ?? value.messageIndex : value;
    if (typeof index !== 'number' && typeof index !== 'string' || String(index).trim() === '') return null;
    const number = Number(index);
    return Number.isSafeInteger(number) && number >= 0 ? number : null;
}

// TT can leave null historical slots in the full-index array. Hydrate only
// those slots through its public backend API; never overwrite a loaded draft.
export async function hydrateHostChat(getContext, root = globalThis.window) {
    const context = getContext(), chat = context?.chat;
    if (!Array.isArray(chat) || !chat.some(row => row == null)) return;
    const api = root?.__TAURITAVERN__?.api?.chat;
    if (!api?.current?.handle) throw new Error('聊天历史尚未完整加载，请先加载历史后重试总结');
    const identity = chatFileIdentity(context), handle = api.current.handle();
    const rows = new Map();
    let page = await handle.history.tail({ limit: 200 });
    for (;;) {
        if (!page || !Number.isSafeInteger(page.startIndex) || page.startIndex < 0 || !Array.isArray(page.messages) || !page.messages.length)
            throw new Error('TT 历史接口返回不完整，已停止总结');
        for (const [offset, row] of page.messages.entries()) rows.set(page.startIndex + offset, row);
        if (!page.hasMoreBefore) break;
        const next = await handle.history.before(page, { limit: 200 });
        if (!next || next.startIndex >= page.startIndex) throw new Error('TT 历史分页未前进，已停止总结');
        page = next;
    }
    const live = getContext();
    if (chatFileIdentity(live) !== identity || live.chat !== chat || rows.size !== chat.length)
        throw new Error('读取历史期间聊天已变化，请重试');
    for (let index = 0; index < chat.length; index++) {
        const saved = rows.get(index), loaded = chat[index];
        if (!saved || typeof saved.mes !== 'string' || loaded && (loaded.mes !== saved.mes
            || Boolean(loaded.is_user) !== Boolean(saved.is_user) || Boolean(loaded.is_system) !== Boolean(saved.is_system)))
            throw new Error('TT 后端历史与当前正文不一致，未覆盖页面内容');
    }
    for (let index = 0; index < chat.length; index++) if (chat[index] == null) chat[index] = structuredClone(rows.get(index));
}
