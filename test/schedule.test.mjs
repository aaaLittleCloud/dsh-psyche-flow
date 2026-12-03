import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  sanitizeScheduleItems, validateEntry, applySchedule, timeInZone,
  currentActivity, upcoming, formatItem, formatScheduleText,
  todayItems,
} from '../lib/schedule.mjs';

const TZ = 'Asia/Shanghai';
// 2026-12-01 是周二；Asia/Shanghai = UTC+8（无夏令时）。
const TUE_1803 = Date.UTC(2026, 11, 1, 10, 3, 28);
const at = (d, hh, mm = 0) => Date.UTC(2026, 11, d, hh - 8, mm);

const sleepItem = () => ({ id: 's1', title: '睡觉', weekday: 2, start: '23:30', end: '07:30', type: 'sleep', note: '' });
const dinnerItem = () => ({ id: 'd1', title: '晚饭', weekday: 2, start: '18:30', end: '19:00', type: 'normal', note: '' });

test('validateEntry：weekday/date 双空或双有均非法', () => {
  assert.equal(validateEntry({ title: 'x', start: '09:00', end: '10:00' }).ok, false);
  const both = validateEntry({ title: 'x', weekday: 2, date: '2026-12-01', start: '09:00', end: '10:00' });
  assert.equal(both.ok, false);
  assert.match(both.error, /二选一/);
});

test('validateEntry：weekday/date/start/end 格式错误全拒', () => {
  assert.equal(validateEntry({ title: 'x', weekday: 0, start: '09:00', end: '10:00' }).ok, false);
  assert.equal(validateEntry({ title: 'x', weekday: 8, start: '09:00', end: '10:00' }).ok, false);
  assert.equal(validateEntry({ title: 'x', weekday: 1.5, start: '09:00', end: '10:00' }).ok, false);
  assert.equal(validateEntry({ title: 'x', date: '2026-02-30', start: '09:00', end: '10:00' }).ok, false);
  assert.equal(validateEntry({ title: 'x', date: 'abc', start: '09:00', end: '10:00' }).ok, false);
  assert.equal(validateEntry({ title: 'x', weekday: 2, start: '25:00', end: '10:00' }).ok, false);
  assert.equal(validateEntry({ title: 'x', weekday: 2, start: '09:00', end: '9:00' }).ok, false);
});

test('validateEntry：start≥end 非睡眠非法、睡眠跨天合法、start=end 恒非法', () => {
  assert.equal(validateEntry({ title: 'x', weekday: 2, start: '22:00', end: '21:00' }).ok, false);
  assert.equal(validateEntry({ title: 'x', weekday: 2, start: '22:00', end: '21:00', type: 'rest' }).ok, false);
  const cross = validateEntry({ title: '睡觉', weekday: 2, start: '23:30', end: '07:30', type: 'sleep' });
  assert.equal(cross.ok, true);
  assert.equal(cross.entry.type, 'sleep');
  assert.equal(validateEntry({ title: 'x', weekday: 2, start: '09:00', end: '09:00', type: 'sleep' }).ok, false);
});

test('validateEntry：标题/备注/类型/partial 语义', () => {
  assert.equal(validateEntry({ title: 'y'.repeat(101), weekday: 2, start: '09:00', end: '10:00' }).ok, false);
  assert.equal(validateEntry({ title: 'x', weekday: 2, start: '09:00', end: '10:00', note: 'n'.repeat(201) }).ok, false);
  assert.equal(validateEntry({ title: 'x', weekday: 2, start: '09:00', end: '10:00', type: 'bad' }).ok, false);
  const v = validateEntry({ title: '  晚饭 ', weekday: 2, start: '18:30', end: '19:00' });
  assert.equal(v.ok, true);
  assert.equal(v.entry.type, 'normal');
  assert.equal(v.entry.note, '');
  assert.equal(v.entry.title, '晚饭');
  // partial：id 必填，其余缺省保留
  assert.equal(validateEntry({ title: 'x' }, true).ok, false);
  const p = validateEntry({ id: 'abc' }, true);
  assert.equal(p.ok, true);
  assert.deepEqual(p.entry, { id: 'abc' });
  // 非对象输入不 throw
  assert.equal(validateEntry(null).ok, false);
  assert.equal(validateEntry(5).ok, false);
  assert.equal(validateEntry([1]).ok, false);
});

test('sanitizeScheduleItems：非法丢弃、合法保留、≤200 截断', () => {
  const mixed = [sleepItem(), { title: '坏' }, null, 5, { ...dinnerItem(), id: 'd2' }];
  const out = sanitizeScheduleItems(mixed);
  assert.equal(out.length, 2);
  assert.equal(out[0].id, 's1');
  assert.equal(out[1].id, 'd2');
  const many = Array.from({ length: 250 }, (_, i) => ({ title: `t${i}`, weekday: 2, start: '09:00', end: '10:00' }));
  assert.equal(sanitizeScheduleItems(many).length, 200);
});

test('applySchedule：add 生成 uuid / update 合并 / remove 删除', () => {
  const r1 = applySchedule([], 'add', [{ title: '晚饭', weekday: 2, start: '18:30', end: '19:00' }]);
  assert.equal(r1.changed, 1);
  assert.deepEqual(r1.errors, []);
  assert.match(r1.items[0].id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.equal(r1.items[0].type, 'normal');
  const id = r1.items[0].id;

  const r2 = applySchedule(r1.items, 'update', [{ id, title: '夜宵', start: '21:00', end: '21:30' }]);
  assert.equal(r2.changed, 1);
  assert.equal(r2.items[0].title, '夜宵');
  assert.equal(r2.items[0].start, '21:00');
  assert.equal(r2.items[0].end, '21:30');

  // update 合并后 start>end（非睡眠）→ 全量校验拦截
  const r3 = applySchedule(r2.items, 'update', [{ id, end: '18:00' }]);
  assert.equal(r3.changed, 0);
  assert.equal(r3.errors.length, 1);

  const r4 = applySchedule(r2.items, 'remove', [{ id }]);
  assert.equal(r4.changed, 1);
  assert.deepEqual(r4.items, []);
});

test('applySchedule：逐条处理不中断、错误进 errors、未知操作报错', () => {
  const r = applySchedule([], 'add', [{ title: 'a', weekday: 2, start: '09:00', end: '10:00' }, { title: '' }, { title: 'b', weekday: 3, start: '09:00', end: '10:00' }]);
  assert.equal(r.changed, 2);
  assert.equal(r.errors.length, 1);
  assert.equal(r.items.length, 2);

  assert.deepEqual(applySchedule([], 'remove', [{ id: 'nope' }]).errors, ['未找到 id 为「nope」的条目']);
  assert.deepEqual(applySchedule([], 'update', [{ id: 'nope' }]).errors, ['未找到 id 为「nope」的条目']);
  const bad = applySchedule([], 'explode', []);
  assert.equal(bad.changed, 0);
  assert.deepEqual(bad.errors, ['未知操作：explode']);
});

test('timeInZone：时区换算、weekday/dateISO/hhmm/周名', () => {
  const t = timeInZone(TUE_1803, TZ);
  assert.deepEqual(t, { weekday: 2, hours: 18, minutes: 3, hhmm: '18:03', dateISO: '2026-12-01', weekdayName: '周二' });
  // 非法时区回退系统时区，不 throw
  const t2 = timeInZone(TUE_1803, 'Bad/Zone');
  assert.equal(typeof t2.dateISO, 'string');
  assert.match(t2.hhmm, /^\d{2}:\d{2}$/);
});

test('currentActivity：start 含 end 不含、跨天睡眠次日 end 前也算', () => {
  assert.equal(currentActivity([sleepItem()], at(1, 23, 29), TZ).kind, 'free');
  assert.equal(currentActivity([sleepItem()], at(1, 23, 30), TZ).kind, 'item');
  assert.equal(currentActivity([sleepItem()], at(2, 0, 30), TZ).kind, 'item');
  assert.equal(currentActivity([sleepItem()], at(2, 7, 29), TZ).kind, 'item');
  assert.equal(currentActivity([sleepItem()], at(2, 7, 30), TZ).kind, 'free');
  // 非睡眠 end 不含
  assert.equal(currentActivity([dinnerItem()], at(1, 18, 29), TZ).kind, 'free');
  assert.equal(currentActivity([dinnerItem()], at(1, 18, 30), TZ).kind, 'item');
  assert.equal(currentActivity([dinnerItem()], at(1, 19, 0), TZ).kind, 'free');
});

test('currentActivity：date 条目仅当天；同刻多个取 start 最早', () => {
  const dateItem = { id: 'd', title: '约会', date: '2026-12-02', start: '10:00', end: '11:00', type: 'normal', note: '' };
  assert.equal(currentActivity([dateItem], at(2, 10, 30), TZ).kind, 'item');
  assert.equal(currentActivity([dateItem], at(3, 10, 30), TZ).kind, 'free');
  // 今天 10:00-11:00 与 09:30-10:30 同时进行 → 取 09:30 的
  const early = { id: 'e', title: '早会', weekday: 2, start: '09:30', end: '10:30', type: 'normal', note: '' };
  const late = { id: 'l', title: '晚些', weekday: 2, start: '10:00', end: '11:00', type: 'normal', note: '' };
  const ca = currentActivity([late, early], at(1, 10, 15), TZ);
  assert.equal(ca.kind, 'item');
  assert.equal(ca.item.id, 'e');
});

test('upcoming：今天剩余+未来按时间排序、标签正确、count 限制', () => {
  const items = [
    { id: 'mtg', title: '晨会', weekday: 3, start: '09:00', end: '10:00', type: 'normal', note: '' },
    dinnerItem(),
    sleepItem(),
    { id: 'gym', title: '健身', weekday: 5, start: '20:00', end: '21:00', type: 'normal', note: '' },
    { id: 'trip', title: '旅行', date: '2026-12-15', start: '08:00', end: '12:00', type: 'normal', note: '' },
    { id: 'old', title: '已结束', weekday: 2, start: '08:00', end: '09:00', type: 'normal', note: '' },
  ];
  const up = upcoming(items, TUE_1803, TZ, 5);
  assert.deepEqual(up.map((u) => [u.label, u.item.id]), [
    ['今天', 'd1'], ['今天', 's1'], ['明天', 'mtg'], ['周五', 'gym'], ['周二', 'old'],
  ]);
  assert.equal(upcoming(items, TUE_1803, TZ, 2).length, 2);
  // 已结束条目推到下周（offset 7 → 周二），其后才是远期 date 条目
  const upAll = upcoming(items, TUE_1803, TZ, 10);
  assert.deepEqual(upAll.map((u) => [u.label, u.item.id]), [
    ['今天', 'd1'], ['今天', 's1'], ['明天', 'mtg'], ['周五', 'gym'], ['周二', 'old'], ['2026-12-15', 'trip'],
  ]);
});

test('upcoming：跨天睡眠次日凌晨以「今天」列出进行中项', () => {
  const up = upcoming([sleepItem()], at(2, 0, 30), TZ, 5);
  assert.deepEqual(up.map((u) => [u.label, u.item.id]), [['今天', 's1'], ['周二', 's1']]);
});

test('formatItem：跨天睡眠/不跨天/备注/休息', () => {
  assert.equal(formatItem({ title: '睡觉', start: '23:30', end: '07:30', type: 'sleep', note: '' }), '「睡觉」23:30–07:30（睡眠）');
  assert.equal(formatItem({ title: '晚饭', start: '18:30', end: '19:00', type: 'normal', note: '' }), '「晚饭」18:30–19:00');
  assert.equal(formatItem({ title: '晚饭', start: '18:30', end: '19:00', type: 'normal', note: '和妈妈' }), '「晚饭」18:30–19:00：和妈妈');
  assert.equal(formatItem({ title: '午休', start: '13:00', end: '14:00', type: 'rest', note: '' }), '「午休」13:00–14:00（休息）');
});

test('formatScheduleText：today 分组 + 进行中高亮', () => {
  const out = formatScheduleText([dinnerItem(), sleepItem()], 'today', TUE_1803, TZ);
  assert.equal(out, '【今天】\n- 「晚饭」18:30–19:00\n- 「睡觉」23:30–07:30（睡眠）');
  // 次日凌晨睡眠进行中 → 高亮
  const out2 = formatScheduleText([sleepItem()], 'today', at(2, 0, 30), TZ);
  assert.equal(out2, '【今天】\n- 正在进行：「睡觉」23:30–07:30（睡眠）');
});

test('formatScheduleText：week 按天分组、空返回「暂无日程安排。」、all 分组', () => {
  const items = [
    dinnerItem(), sleepItem(),
    { id: 'mtg', title: '晨会', weekday: 3, start: '09:00', end: '10:00', type: 'normal', note: '' },
    { id: 'gym', title: '健身', weekday: 5, start: '20:00', end: '21:00', type: 'normal', note: '' },
    { id: 'trip', title: '旅行', date: '2026-12-15', start: '08:00', end: '12:00', type: 'normal', note: '' },
  ];
  const week = formatScheduleText(items, 'week', TUE_1803, TZ);
  assert.match(week, /【今天】/);
  assert.match(week, /【明天】\n- 「晨会」09:00–10:00/);
  assert.match(week, /【周五】\n- 「健身」20:00–21:00/);
  assert.equal(week.includes('旅行'), false); // 超出本周窗口
  assert.equal(formatScheduleText([], 'week', TUE_1803, TZ), '暂无日程安排。');
  const all = formatScheduleText(items, 'all', TUE_1803, TZ);
  assert.match(all, /【2026-12-15】\n- 「旅行」08:00–12:00/);
  assert.match(all, /【周二（每周）】/);
  assert.match(all, /【周五（每周）】/);
  // tomorrow 只有晨会
  const tomorrow = formatScheduleText(items, 'tomorrow', TUE_1803, TZ);
  assert.equal(tomorrow, '【明天】\n- 「晨会」09:00–10:00');
});

// ---------- validateEntry 日期范围（opts.now） ----------

// 用本地正午构造"今天"，保证在任何系统时区下本地日历日期确定
const localNoon = new Date(2026, 11, 15, 12, 0, 0).getTime();
const localDateStr = (plusDays) => {
  const dt = new Date(2026, 11, 15 + plusDays, 12, 0, 0);
  const pad = (n) => String(n).padStart(2, '0');
  return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}`;
};

test('validateEntry：date 范围——昨天拒绝、今天与今天+365 通过、今天+366 拒绝', () => {
  const entry = (date) => ({ title: 'x', date, start: '09:00', end: '10:00' });
  const yesterday = validateEntry(entry(localDateStr(-1)), false, { now: localNoon });
  assert.equal(yesterday.ok, false);
  assert.match(yesterday.error, /日期必须在今天到未来一年内/);
  assert.equal(validateEntry(entry(localDateStr(0)), false, { now: localNoon }).ok, true);
  assert.equal(validateEntry(entry(localDateStr(365)), false, { now: localNoon }).ok, true);
  const beyond = validateEntry(entry(localDateStr(366)), false, { now: localNoon });
  assert.equal(beyond.ok, false);
  assert.match(beyond.error, /日期必须在今天到未来一年内/);
});

test('validateEntry：opts.now 缺省向后兼容、weekday 不受范围限制、partial 语义不变', () => {
  // 缺省 opts：任意合法格式日期通过（含很久以前）
  assert.equal(validateEntry({ title: 'x', date: '1999-01-01', start: '09:00', end: '10:00' }).ok, true);
  // weekday 条目带 opts.now 不受影响
  assert.equal(validateEntry({ title: 'x', weekday: 3, start: '09:00', end: '10:00' }, false, { now: localNoon }).ok, true);
  // partial + opts.now：提供过期 date 同样校验；未提供 date 不受影响
  assert.equal(validateEntry({ id: 'a', date: '1999-01-01' }, true, { now: localNoon }).ok, false);
  assert.equal(validateEntry({ id: 'a', title: 'y' }, true, { now: localNoon }).ok, true);
  // opts 非法输入不 throw
  assert.equal(validateEntry({ title: 'x', date: localDateStr(0), start: '09:00', end: '10:00' }, false, null).ok, true);
  assert.equal(validateEntry({ title: 'x', date: localDateStr(0), start: '09:00', end: '10:00' }, false, { now: NaN }).ok, true);
});

// ---------- todayItems 今日视图 ----------

test('todayItems：date 仅当天、weekday 按星期、不混入其他 weekday、按 start 排序', () => {
  const items = [
    { id: 'dinner', title: '晚饭', weekday: 2, start: '18:30', end: '19:00', type: 'normal', note: '' },
    { id: 'meet', title: '晨会', weekday: 3, start: '09:00', end: '10:00', type: 'normal', note: '' },
    { id: 'checkup', title: '体检', date: '2026-12-01', start: '10:00', end: '11:00', type: 'normal', note: '' },
    { id: 'trip', title: '旅行', date: '2026-12-02', start: '08:00', end: '12:00', type: 'normal', note: '' },
    { id: 'past', title: '旧事', date: '2026-11-30', start: '09:00', end: '10:00', type: 'normal', note: '' },
  ];
  const out = todayItems(items, TUE_1803, TZ);
  assert.equal(out.dateISO, '2026-12-01');
  assert.equal(out.weekdayName, '周二');
  // 只收：今天 date 的体检（10:00 已结束）+ 周二晚饭（18:30 未开始）；按 start 排序
  assert.deepEqual(out.items, [
    { id: 'checkup', title: '体检', date: '2026-12-01', start: '10:00', end: '11:00', type: 'normal', note: '', active: false },
    { id: 'dinner', title: '晚饭', weekday: 2, start: '18:30', end: '19:00', type: 'normal', note: '', active: false },
  ]);
  // 纯函数：不修改入参
  const snapshot = JSON.parse(JSON.stringify(items));
  todayItems(items, TUE_1803, TZ);
  assert.deepEqual(items, snapshot);
});

test('todayItems：active 标记——普通进行中 true、未开始/已结束 false、跨天睡眠次日结束前 true', () => {
  // 18:45：晚饭进行中 true，早会已结束 false；按 start 排序早会在前
  const during = todayItems([
    dinnerItem(),
    { id: 'am', title: '早会', weekday: 2, start: '08:00', end: '09:00', type: 'normal', note: '' },
  ], at(1, 18, 45), TZ);
  assert.deepEqual(during.items.map((i) => [i.id, i.active]), [['am', false], ['d1', true]]);
  // 睡眠开始日 18:03：未开始 false
  const eve = todayItems([sleepItem()], TUE_1803, TZ);
  assert.deepEqual(eve.items.map((i) => [i.id, i.active]), [['s1', false]]);
  // 次日 00:30：昨日开始的跨天睡眠仍在进行 → 收集且 active true
  const night = todayItems([sleepItem()], at(2, 0, 30), TZ);
  assert.equal(night.dateISO, '2026-12-02');
  assert.equal(night.weekdayName, '周三');
  assert.deepEqual(night.items.map((i) => [i.id, i.active]), [['s1', true]]);
  // 次日 08:00：睡眠窗口已过（end 07:30 不含）→ 不再收集
  const morning = todayItems([sleepItem()], at(2, 8, 0), TZ);
  assert.deepEqual(morning.items, []);
});

// ---------- SCHEDULE-TYPES：type 七类枚举与标签映射 ----------

test('validateEntry：type 七类枚举（SCHEDULE-TYPES）', () => {
  for (const type of ['sleep', 'rest', 'work', 'sport', 'social', 'leisure', 'normal']) {
    const v = validateEntry({ title: 'x', weekday: 2, start: '09:00', end: '10:00', type });
    assert.equal(v.ok, true);
    assert.equal(v.entry.type, type);
  }
  assert.equal(validateEntry({ title: 'x', weekday: 2, start: '09:00', end: '10:00', type: 'sleeping' }).ok, false);
});

test('formatItem：type 标签内置中文映射与 typeNames 覆盖', () => {
  assert.equal(formatItem({ title: '开会', start: '09:00', end: '10:00', type: 'work', note: '' }), '「开会」09:00–10:00（工作）');
  assert.equal(formatItem({ title: '健身', start: '20:00', end: '21:00', type: 'sport', note: '' }), '「健身」20:00–21:00（运动）');
  assert.equal(formatItem({ title: '聚会', start: '19:00', end: '21:00', type: 'social', note: '' }), '「聚会」19:00–21:00（社交）');
  assert.equal(formatItem({ title: '追剧', start: '21:00', end: '22:00', type: 'leisure', note: '' }), '「追剧」21:00–22:00（娱乐）');
  // typeNames 覆盖
  assert.equal(formatItem({ title: '开会', start: '09:00', end: '10:00', type: 'work', note: '' }, { work: '搬砖' }), '「开会」09:00–10:00（搬砖）');
  // normal 无括号标签
  assert.equal(formatItem({ title: '杂事', start: '09:00', end: '10:00', type: 'normal', note: '' }), '「杂事」09:00–10:00');
  // 内置映射下既有标签不变
  assert.equal(formatItem({ title: '睡觉', start: '23:30', end: '07:30', type: 'sleep', note: '' }), '「睡觉」23:30–07:30（睡眠）');
  assert.equal(formatItem({ title: '午休', start: '13:00', end: '14:00', type: 'rest', note: '' }), '「午休」13:00–14:00（休息）');
});

test('formatScheduleText：typeNames 透传到条目标签', () => {
  const out = formatScheduleText(
    [{ id: 'w1', title: '开会', weekday: 2, start: '18:30', end: '19:00', type: 'work', note: '' }],
    'today', TUE_1803, TZ, { work: '搬砖' },
  );
  assert.equal(out, '【今天】\n- 「开会」18:30–19:00（搬砖）');
});
