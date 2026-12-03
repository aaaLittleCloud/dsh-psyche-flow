import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  sanitizeSleepinessCfg, advanceSleepiness, drainForReply, sleepinessLabel,
} from '../lib/energy.mjs';

const TZ = 'Asia/Shanghai';
// Asia/Shanghai = UTC+8，无夏令时。2026-12-02 是周三。
const at = (d, hh, mm = 0) => Date.UTC(2026, 11, d, hh - 8, mm);
const WED_0200 = at(2, 2, 0);

const sleepItem = { id: 's1', title: '睡觉', weekday: 2, start: '23:30', end: '07:30', type: 'sleep', note: '' };
const restItem = { id: 'r1', title: '休息', weekday: 3, start: '01:00', end: '03:00', type: 'rest', note: '' };
const workItem = { id: 'w1', title: '加班', weekday: 3, start: '01:00', end: '03:00', type: 'work', note: '' };
const normalItem = { id: 'n1', title: '发呆', weekday: 3, start: '01:00', end: '03:00', type: 'normal', note: '' };

const cfg = { drainPerReplyChar: 0.01 };
const TYPES = [
  { id: 'sleep', name: '睡眠', sleepinessPerHour: -12, emotionBias: null },
  { id: 'rest', name: '休息', sleepinessPerHour: -6, emotionBias: null },
  { id: 'work', name: '工作', sleepinessPerHour: 6, emotionBias: null },
  { id: 'normal', name: '其他', sleepinessPerHour: 0, emotionBias: null },
];
const state = (sleepiness, sleepinessAt) => ({ sleepiness, sleepinessAt });

test('sanitizeSleepinessCfg：非对象返回默认、drainPerReplyChar 钳 0..1', () => {
  assert.deepEqual(sanitizeSleepinessCfg(null), cfg);
  assert.deepEqual(sanitizeSleepinessCfg({ drainPerReplyChar: 9 }), { drainPerReplyChar: 1 });
  assert.deepEqual(sanitizeSleepinessCfg({ drainPerReplyChar: -1 }), { drainPerReplyChar: 0 });
  assert.deepEqual(sanitizeSleepinessCfg({ drainPerReplyChar: 0.02 }), { drainPerReplyChar: 0.02 });
});

test('advanceSleepiness：睡眠/休息降低困倦感 per-type 速率', () => {
  // sleep：25 + (-12)·2 = 1
  const r = advanceSleepiness(state(25, WED_0200 - 2 * 3600e3), cfg, [sleepItem], WED_0200, TZ, TYPES);
  assert.ok(Math.abs(r.sleepiness - 1) < 1e-9);
  assert.equal(r.sleepinessAt, WED_0200);
  // rest：25 + (-6)·2 = 13
  const rest = advanceSleepiness(state(25, WED_0200 - 2 * 3600e3), cfg, [restItem], WED_0200, TZ, TYPES);
  assert.ok(Math.abs(rest.sleepiness - 13) < 1e-9);
  // 第 6 参缺省 → 回退 DEFAULTS.scheduleTypes（sleep −12/时）→ 同样 1
  const r0 = advanceSleepiness(state(25, WED_0200 - 2 * 3600e3), cfg, [sleepItem], WED_0200, TZ);
  assert.ok(Math.abs(r0.sleepiness - 1) < 1e-9);
  // 长时间睡眠 → clamp 0
  const capped = advanceSleepiness(state(25, WED_0200 - 10 * 3600e3), cfg, [sleepItem], WED_0200, TZ, TYPES);
  assert.equal(capped.sleepiness, 0);
});

test('advanceSleepiness：工作升高困倦感', () => {
  // work：25 + 6·2 = 37
  const work = advanceSleepiness(state(25, WED_0200 - 2 * 3600e3), cfg, [workItem], WED_0200, TZ, TYPES);
  assert.ok(Math.abs(work.sleepiness - 37) < 1e-9);
  // 长时间工作 → clamp 100
  const capped = advanceSleepiness(state(25, WED_0200 - 30 * 3600e3), cfg, [workItem], WED_0200, TZ, TYPES);
  assert.equal(capped.sleepiness, 100);
});

test('advanceSleepiness：无活动与 normal 向 25 收敛 10%/小时', () => {
  // 无任何条目：50 + (25-50)·0.1·2 = 45
  const idle = advanceSleepiness(state(50, WED_0200 - 2 * 3600e3), cfg, [], WED_0200, TZ, TYPES);
  assert.ok(Math.abs(idle.sleepiness - 45) < 1e-9);
  // normal 活动 → 同样收敛（不受 sleepinessPerHour=0 冻结）
  const normal = advanceSleepiness(state(50, WED_0200 - 2 * 3600e3), cfg, [normalItem], WED_0200, TZ, TYPES);
  assert.ok(Math.abs(normal.sleepiness - 45) < 1e-9);
  // 10h：50 + (25-50)·0.1·10 = 25（收敛到目标）
  const converged = advanceSleepiness(state(50, WED_0200 - 10 * 3600e3), cfg, [], WED_0200, TZ, TYPES);
  assert.ok(Math.abs(converged.sleepiness - 25) < 1e-9);
});

test('advanceSleepiness：未配置类型 → rate 0（冻结，不收敛）、时钟不回退', () => {
  const weird = { id: 'x1', title: '未知', weekday: 3, start: '01:00', end: '03:00', type: 'xyz', note: '' };
  const r = advanceSleepiness(state(50, WED_0200 - 2 * 3600e3), cfg, [weird], WED_0200, TZ, TYPES);
  assert.equal(r.sleepiness, 50);
  // now < sleepinessAt 不回退
  const back = advanceSleepiness(state(60, WED_0200 + 3600e3), cfg, [], WED_0200, TZ, TYPES);
  assert.equal(back.sleepiness, 60);
  assert.equal(back.sleepinessAt, WED_0200 + 3600e3);
});

test('drainForReply：按字数增加困倦感（正向更困）并 clamp 0..100，不改入参', () => {
  const st = { sleepiness: 25 };
  assert.ok(Math.abs(drainForReply(st, cfg, 1000) - 35) < 1e-9);
  assert.equal(st.sleepiness, 25); // 不修改入参
  assert.equal(drainForReply({ sleepiness: 95 }, cfg, 20000), 100);
  assert.equal(drainForReply({ sleepiness: 25 }, cfg, -5), 25);
  assert.equal(drainForReply({ sleepiness: 90 }, cfg, 10000), 100);
});

test('sleepinessLabel：边界分段', () => {
  assert.equal(sleepinessLabel(0), '精神饱满');
  assert.equal(sleepinessLabel(19), '精神饱满');
  assert.equal(sleepinessLabel(20), '清醒');
  assert.equal(sleepinessLabel(39), '清醒');
  assert.equal(sleepinessLabel(40), '有点困');
  assert.equal(sleepinessLabel(59), '有点困');
  assert.equal(sleepinessLabel(60), '困倦');
  assert.equal(sleepinessLabel(79), '困倦');
  assert.equal(sleepinessLabel(80), '困得不行');
  assert.equal(sleepinessLabel(100), '困得不行');
  // 入参 clamp 0..100
  assert.equal(sleepinessLabel(-5), '精神饱满');
  assert.equal(sleepinessLabel(150), '困得不行');
});
