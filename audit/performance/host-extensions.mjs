export const extension_settings = {};
export const getContext = () => ({ chat: window.syntheticHost.chat, chatMetadata: window.syntheticHost.metadata,
    chatId: 'synthetic-performance', characterId: 0, characters: [{ name: 'Synthetic', avatar: 'synthetic.png' }],
    mainApi: 'openai', getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
    saveMetadata: async () => { throw new Error('Host audit must stay read-only'); } });
