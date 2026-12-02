// Minimal host contract for importing the real index.js on an isolated localhost page.
export const chat = window.syntheticHost.chat;
export const chat_metadata = window.syntheticHost.metadata;
const listeners = new Map();
export const eventSource = {
    on(name, handler) { const set = listeners.get(name) ?? new Set(); set.add(handler); listeners.set(name, set); },
    off(name, handler) { listeners.get(name)?.delete(handler); },
};
export const event_types = new Proxy({}, { get: (_target, name) => String(name) });
export const extension_prompt_roles = { SYSTEM: 0 };
export const extension_prompt_types = { IN_PROMPT: 0 };
export const getCurrentChatId = () => 'synthetic-performance';
export const isGenerating = () => false;
export const saveSettingsDebounced = () => {};
export const setExtensionPrompt = () => { window.syntheticHost.published = true; };
