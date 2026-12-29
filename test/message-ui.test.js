import test from 'node:test';
import assert from 'node:assert/strict';
import { CacheMemoryUI } from '../src/ui.js';
import { MemoryStore } from '../src/memory-store.js';
import { getAssistantMessages } from '../src/utils.js';
import { parseStructuredSummary } from '../src/summary-format.js';

function fixture(message = {}) {
    let chatId = 'synthetic-message';
    const chat = [{ mes: '合成正文', gen_started: 'synthetic-generation', ...message }];
    const store = new MemoryStore({ getChatId: () => chatId, getMetadata: () => metadata, saveMetadata: () => {} });
    const metadata = {};
    const entry = getAssistantMessages(chat)[0];
    store.addSummary({ messageId: entry.messageId, floor: 1, title: '合成标题', event: '合成事件', state: '旧版状态', open: '尚待核实的线索', quote: '合成原话', keep: '独有线索',
        sourceFingerprint: entry.fingerprint, sourceContentFingerprint: entry.contentFingerprint, status: 'frozen', frozen: true });
    const ui = new CacheMemoryUI({ store, getChat: () => chat });
    ui.doc = { querySelectorAll: () => [] };
    ui.openManager = () => { throw Error('Message editing must not open a manager'); };
    const widget = { dataset: { messageId: entry.messageId }, querySelectorAll: () => ui.summaryEditorFields(ui.messageEditing.values, { includeLegacy: false })
        .map(({ key, value }) => ({ dataset: { editField: key }, value })) };
    return { ui, store, chat, entry, widget, switchChat: () => { chatId = 'other-synthetic-chat'; delete metadata.cache_memory; } };
}

test('message editing shows five core fields and preserves hidden legacy values in the record and raw payload', () => {
    const f = fixture();
    f.ui.editSummary(f.entry.messageId);
    assert.equal(f.ui.messageExpanded.has(f.entry.messageId), true);
    f.ui.messageEditing.values.event = '人工修正的合成事件';
    assert.deepEqual(f.widget.querySelectorAll().map(row => row.dataset.editField), ['title', 'storyTime', 'location', 'characters', 'event']);
    f.ui.saveMessageEdit(f.widget);
    const saved = f.store.getSummary(f.entry.messageId);
    assert.equal(saved.event, '人工修正的合成事件');
    assert.equal(saved.quote, '合成原话');
    assert.equal(saved.keep, '独有线索');
    assert.equal(saved.state, '旧版状态');
    assert.equal(saved.open, '尚待核实的线索');
    const parsed = parseStructuredSummary(saved.raw);
    for (const key of ['state', 'open', 'quote', 'keep']) assert.equal(parsed[key], saved[key]);
    assert.equal(f.ui.summaryEditorFields(saved).length, 9); // Manager keeps access to old fields.
    assert.equal(saved.status, 'manual-edited');
    assert.equal(saved.frozen, true);
    assert.equal(saved.stateChangesNeedsReview, true);
    assert.equal(saved.sourceContentFingerprint, f.entry.contentFingerprint);
    assert.match(saved.raw, /人工修正的合成事件/);
    assert.equal(f.chat[0].mes, '合成正文');
    assert.equal(f.ui.messageEditing, null);
});

test('unsaved message drafts do not modify memory and cannot overwrite a changed body or Summary', () => {
    for (const change of ['body', 'summary', 'quote', 'state', 'chat']) {
        const f = fixture();
        f.ui.editSummary(f.entry.messageId);
        f.ui.messageEditing.values.event = '未保存草稿';
        assert.equal(f.store.getSummary(f.entry.messageId).event, '合成事件');
        if (change === 'body') f.chat[0].mes = '切换后的合成正文';
        else if (change === 'summary') f.store.updateSummary(f.entry.messageId, { event: '另一窗口修改' });
        else if (change === 'quote') f.store.updateSummary(f.entry.messageId, { quote: '另一窗口修改原话' });
        else if (change === 'state') f.store.updateSummary(f.entry.messageId, { state: '另一窗口更新旧字段' });
        else f.switchChat();
        const before = structuredClone(f.store.current());
        f.ui.saveMessageEdit(f.widget);
        assert.deepEqual(f.store.current(), before);
        assert.equal(f.ui.messageEditing.values.event, '未保存草稿');
    }
});

test('message editing uses the saved record key when the current message ID differs', () => {
    const f = fixture(), original = f.store.getSummary(f.entry.messageId);
    delete f.store.current().summaries[f.entry.messageId];
    f.store.current().summaries['legacy-key'] = { ...original, messageId: 'legacy-key' };
    f.ui.editSummary(f.entry.messageId);
    assert.equal(f.ui.messageEditing.summaryId, 'legacy-key');
    f.ui.messageEditing.values.event = '手动编辑已存摘要';
    f.ui.saveMessageEdit(f.widget);
    assert.equal(f.store.getSummary('legacy-key').event, '手动编辑已存摘要');
    assert.equal(f.store.getSummary(f.entry.messageId), null);
    assert.equal(Object.keys(f.store.current().summaries).length, 1);
});

test('a saved clock can show a matching scene date without modifying the frozen summary', () => {
    const { ui, chat, store, entry } = fixture({ mes: '「2009/06/27 周六 10:48｜楼梯下」\n<content>合成正文</content>' });
    const record = store.getSummary(entry.messageId);
    const read = () => ui.summaryDisplayTime(record, getAssistantMessages(chat)[0], chat);
    record.storyTime = '10:48';
    const before = structuredClone(record);
    assert.equal(read(), '2009/06/27 周六 10:48');
    assert.deepEqual(record, before);
    record.storyTime = '0:48';
    assert.equal(read(), '0:48');
    record.storyTime = '10:48';
    record.manualEdited = true;
    assert.equal(read(), '10:48');
    record.manualEdited = false;
    chat[0].mes = '「2010/06/27 10:48｜其他场景」';
    assert.equal(read(), '10:48');
});

test('TT display_text can supply a date only to the matching UI, never to injection or storage', () => {
    const { ui, chat, store, entry } = fixture({ send_date: '2026/02/03', extra: { display_text: '' } });
    const record = store.getSummary(entry.messageId);
    const read = () => ui.summaryDisplayTime(record, entry, chat);
    assert.equal(read(), '');
    const before = structuredClone(record);
    chat[0].extra.display_text = '<span>2009/06/27</span><span>周六</span><span>10:48</span>｜楼梯下';
    assert.equal(read(), '2009/06/27 周六 10:48');
    ui.managerView = 'summaries';
    ui.getSettings = () => ({});
    assert.equal(ui.managerListPage({ chat, entries: [entry] }, store.current()).items[0].displayTime, read());
    assert.deepEqual(store.effectiveStore(chat).summaries[entry.messageId], before);
    assert.deepEqual(record, before);
    record.storyTime = '10:48';
    assert.equal(read(), '2009/06/27 周六 10:48');
    chat[0].extra.display_text = '「2009/06/28 周日 11:48｜另一场景」';
    assert.equal(read(), '10:48');
    chat[0].extra.display_text = '<choices>「2009/06/28 周日 10:48｜备选」</choices>';
    assert.equal(read(), '10:48');
    record.status = 'manual-edited';
    record.storyTime = '';
    chat[0].extra.display_text = '2009/06/27 周六 10:48';
    assert.equal(read(), '');
});

test('manager displays recovered dates against the latest scene even when a search hides that scene', () => {
    const { ui, chat, store, entry } = fixture();
    const early = store.getSummary(entry.messageId);
    early.storyTime = '2026/03/01';
    chat.push({ mes: '今天是2026年6月1号。', gen_started: 'later' });
    const entries = getAssistantMessages(chat);
    const later = entries.at(-1);
    store.addSummary({ messageId: later.messageId, floor: later.floor, title: '后来', event: '走出房门。', status: 'frozen', frozen: true,
        sourceFingerprint: later.fingerprint, sourceContentFingerprint: later.contentFingerprint });
    ui.managerView = 'summaries';
    ui.getSettings = () => ({});
    const page = () => ui.managerListPage({ chat, entries }, store.current()).items;
    assert.equal(page()[1].displayTime, '2026年6月1号');
    ui.managerState.summaryQuery = '2026/03';
    assert.equal(page()[0].displayTime, '2026/03/01（92天前，以2026年6月1号为准）');
    assert.equal(page()[0].entry.message, undefined);
});
