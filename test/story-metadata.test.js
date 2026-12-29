import test from 'node:test';
import assert from 'node:assert/strict';

import { calendarDate, storyDaysAgo, timeFromNarration, extractStoryMetadata, storyMetadataRange, summarySourceWithMetadata, summaryTurnMetadata, locationFromNarration } from '../src/story-metadata.js';

test('extracts only explicit story metadata from the complete assistant message', () => {
    const message = '<context>隐藏资料</context><div>剧情时间：2025/01/02 10:35｜地点：湖畔酒店</div><content>姜梨走进大堂。</content>';
    assert.deepEqual(extractStoryMetadata(message), { storyTime: '2025/01/02 10:35', location: '湖畔酒店' });
    assert.deepEqual(extractStoryMetadata('[StoryTime]\n2025/01/02 12:24\n[Location]\n酒店露台'), { storyTime: '2025/01/02 12:24', location: '酒店露台' });
    assert.deepEqual(extractStoryMetadata('<content>2025/01/02 10:35，姜梨走进大堂。</content>'), { storyTime: '2025/01/02 10:35', location: '' });
    assert.deepEqual(extractStoryMetadata('<content>很多年前，她可能去过某处。</content>'), { storyTime: '', location: '' });
});

test('prefers complete story date, weekday and time in status bars', () => {
    const cases = [
        ['2025/01/01 周三 10:21', '2025/01/01 周三 10:21'],
        ['2025-01-01 周三 10:21', '2025-01-01 周三 10:21'],
        ['2025年1月1日 周三 10:21', '2025年1月1日 周三 10:21'],
        ['1月1日 周三 10:21', '1月1日 周三 10:21'],
        ['2025/01/01 10:21', '2025/01/01 10:21'],
        ['2025/01/01', '2025/01/01'],
        ['10:21', '10:21'],
    ];
    for (const [input, storyTime] of cases) {
        assert.equal(extractStoryMetadata(`<content>${input}</content>`).storyTime, storyTime);
    }
    assert.deepEqual(extractStoryMetadata('「2025/01/01 周三 10:21｜特卡波镇·湖畔酒店｜人物｜天气」'), {
        storyTime: '2025/01/01 周三 10:21',
        location: '特卡波镇·湖畔酒店',
    });
    assert.equal(extractStoryMetadata('2025/01/01 周天 10:21｜地点｜人物').storyTime, '2025/01/01 周天 10:21');
});

test('formatted scene headers retain the date and weekday alongside a separate clock', () => {
    for (const header of [
        '2009/06/27 周六｜时间：10:48｜地点：楼梯下',
        '<span>2009/06/27</span><span>周六</span><span>10:48</span>',
        '<div>2009/06/27 周六</div><time>10:48</time>',
        '「2009/06/27 周六 10:48｜楼梯下」\n<time>10:48</time>',
        '**2009/06/27 周六 10:48**｜楼梯下',
        '📅 2009/06/27 周六 | 🕒 10:48 | 📍 楼梯下',
    ]) {
        const source = header + '\r\n<content>他停下来。</content>';
        assert.equal(summaryTurnMetadata(source, '他停下来。', '').storyTime, '2009/06/27 周六 10:48', header);
    }
    for (const header of ['2009/02/29 周六', '2009/06/27 周六 11:48', '2009/06/27 周六\n次日，他醒来。']) {
        const source = header + '\n<time>10:48</time>';
        assert.equal(summaryTurnMetadata(source, source, '').storyTime, '10:48');
    }
});

test('filtered summary source receives extracted metadata without exposing the complete message', () => {
    const input = summarySourceWithMetadata('只保留的正文', { storyTime: '2025/01/02 10:35', location: '湖畔酒店' });
    assert.match(input, /^\[SOURCE_METADATA\]/);
    assert.match(input, /\[SUMMARY_SOURCE\]\n只保留的正文$/);
    assert.doesNotMatch(input, /隐藏资料/);
    assert.equal(summarySourceWithMetadata('原正文', { storyTime: '', location: '' }), '[SUMMARY_SOURCE]\n原正文');
});

test('story ranges use the first and last explicit values while leaving missing legacy data empty', () => {
    assert.deepEqual(storyMetadataRange([{ floor: 1 }, { floor: 2 }]), {
        storyStartTime: '', storyEndTime: '', currentStoryTime: '', currentLocation: '',
    });
    assert.deepEqual(storyMetadataRange([
        { floor: 3, storyTime: '12:24', location: '露台' },
        { floor: 1, storyTime: '09:16', location: '酒店' },
        { floor: 2, storyTime: '', location: '' },
    ]), { storyStartTime: '09:16', storyEndTime: '12:24', currentStoryTime: '12:24', currentLocation: '露台' });
});

test('scene metadata uses the current narration and rejects locations from choices and the character panel', () => {
    const prose = '办公室又静下来。助理轻轻关上了门。';
    const raw = '<prewrite><location>餐厅</location></prewrite>'
        + `<content>${prose}</content><choices><scene_location>车站</scene_location></choices>`
        + '<time>2032/01/02 12:10</time><location>学校食堂</location>';
    for (const source of [prose, raw]) {
        const metadata = summaryTurnMetadata(raw, source, '');
        assert.equal(metadata.storyTime, '2032/01/02 12:10');
        assert.equal(metadata.location, '');
        assert.equal(locationFromNarration('办公室', metadata.locationSource), '办公室');
        for (const rejected of ['学校食堂', '餐厅', '车站']) assert.equal(locationFromNarration(rejected, metadata.locationSource), '');
    }
    const scene = summaryTurnMetadata('[Scene]\n「2032/01/02 11:50｜总部办公室｜在场人物｜晴」\n' + raw, prose, '');
    assert.equal(scene.location, '总部办公室');
    assert.equal(scene.storyTime, '2032/01/02 11:50');
});


test('a past date in a recollection and a proposed meeting time do not become current metadata', () => {
    const narration = '医师回忆自己曾于2025/01/02 11:30到岗。她提议明天14:00碰面。';
    const metadata = summaryTurnMetadata(`<content>${narration}</content>`, narration, '我记得去年的09:30见过她。');
    assert.equal(metadata.storyTime, '');
    assert.equal(summarySourceWithMetadata(narration, metadata), `[SUMMARY_SOURCE]\n${narration}`);
});

test('current scenes preserve the date, weekday and precision that were actually given', () => {
    for (const [source, expected] of [
        ['他一觉睡到傍晚，收到下周三改期的消息。', '傍晚'],
        ['时间推到周日清晨。他看了表，还不到七点。', '周日清晨'],
        ['现在还不到七点。', '还不到七点'],
        ['今天是6月11号，店里没开。', '6月11号'],
        ['六月十一日，周六，晚上八点半，他醒了。', '六月十一日，周六，晚上八点半'],
        ['时间来到二〇二六年六月十一号晚上八点。', '二〇二六年六月十一号晚上八点'],
        ['2026年6月11日 星期四 晚上八点半', '2026年6月11日 星期四 晚上八点半'],
        ['2026.06.11 18:30，雨停了。', '2026.06.11 18:30'],
        ['日期：6月11日｜时间：18:30｜地点：大堂', '6月11日 18:30'],
        ['[Scene]\n「2026-06-11｜星期四｜18:30｜大堂」', '2026-06-11 星期四 18:30'],
        ['<date>6月11号</date><time>18:30</time>', '6月11号 18:30'],
        ['6月11日，他等到了傍晚。她提议6月12日再来。', '6月11日 傍晚'],
    ]) assert.equal(summaryTurnMetadata(source, source, '').storyTime, expected, source);
    assert.equal(summaryTurnMetadata('他睡到傍晚。', '他睡到傍晚。', '今天是12/25。').storyTime, '12/25 傍晚');
});

test('unselected scenes, invalid dates and unsupported model values cannot supply the time', () => {
    const option = 'F. 时间推到周日清晨，窗外仍然很暗。';
    for (const source of ['他收拾碗筷。\n' + option, '<options><time>12:34</time></options>',
        '「周日清晨，我们再见。」', '2025年2月29日，风停了。', '她打算睡到傍晚。', '他只喝了一点。']) {
        assert.equal(summaryTurnMetadata(source, source, '').storyTime, '', source);
    }
    assert.equal(summaryTurnMetadata('他起床了。', '他起床了。', option).storyTime, '周日清晨');
    assert.equal(timeFromNarration('傍晚', '他在傍晚醒来。'), '傍晚');
    assert.equal(timeFromNarration('18:30', '他在傍晚醒来。'), '');
    assert.equal(timeFromNarration('傍晚', '他计划在傍晚离开。'), '');
});

test('day distances require two unambiguous calendar dates, independent of clock time', () => {
    assert.equal(storyDaysAgo('二〇二六年三月一日晚上', '2026/06/01'), '92天前');
    assert.equal(storyDaysAgo('2024-02-28', '2024年3月1号'), '2天前');
    assert.equal(storyDaysAgo('2025/12/31 23:59', '2026.01.01 00:01'), '1天前');
    for (const date of ['3月1号', '2025/02/29', '周日', '2025/01/01 至 2025/01/02', '2025年1月1日到三日']) {
        assert.equal(calendarDate(date), null, date);
    }
    for (const reference of ['昨天', '6月1日', '2025/01/01', '2026/03/01']) {
        assert.equal(storyDaysAgo('2026/03/01', reference), '');
    }
});
