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
const sportItem = { id: 's1', title: '健身', weekday: 3, start: '01:00', end: '03:00', type: 'sport', note: '' };
const socialItem = { id: 'so1', title: '聚会', weekday: 3, start: '01:00', end: '03:00', type: 'social', note: '' };
const leisureItem = { id: 'l1', title: '追剧', weekday: 3, start: '01:00', end: '03:00', type: 'leisure', note: '' };
const normalItem = { id: 'n1', title: '发呆', weekday: 3, start: '01:00', end: '03:00', type: 'normal', note: '' };

const cfg = { drainPerReplyChar: 0.01, idlePerHour: 2 };
const TYPES = [
  { id: 'sleep', name: '睡眠', sleepinessPerHour: -12, emotionBias: null },
  { id: 'rest', name: '休息', sleepinessPerHour: -6, emotionBias: null },
  { id: 'work', name: '工作', sleepinessPerHour: 6, emotionBias: null },
  { id: 'sport', name: '运动', sleepinessPerHour: 8, emotionBias: null },
  { id: 'social', name: '社交', sleepinessPerHour: 3, emotionBias: null },
  { id: 'leisure', name: '娱乐', sleepinessPerHour: 2, emotionBias: null },
  { id: 'normal', name: '其他', sleepinessPerHour: 0, emotionBias: null },
];
const state = (sleepiness, sleepinessAt) => ({ sleepiness, sleepinessAt });

test('sanitizeSleepinessCfg：drainPerReplyChar 钳 0..1、idlePerHour 钳 0..20 默认 2', () => {
  assert.deepEqual(sanitizeSleepinessCfg(null), cfg);
  assert.deepEqual(sanitizeSleepinessCfg({ drainPerReplyChar: 9, idlePerHour: 50 }), {
    drainPerReplyChar: 1, idlePerHour: 20,
  });
  assert.deepEqual(sanitizeSleepinessCfg({ drainPerReplyChar: -1, idlePerHour: -1 }), {
    drainPerReplyChar: 0, idlePerHour: 0,
  });
  assert.deepEqual(sanitizeSleepinessCfg({ idlePerHour: 'x' }), { drainPerReplyChar: 0.01, idlePerHour: 2 });
});

test('advanceSleepiness：睡眠/休息降低困倦感（clamp ≥0）', () => {
  // sleep：10 + (-12)·2 = -14 → clamp 0
  const sleep = advanceSleepiness(state(10, WED_0200 - 2 * 3600e3), cfg, [sleepItem], WED_0200, TZ, TYPES);
  assert.equal(sleep.sleepiness, 0);
  assert.equal(sleep.sleepinessAt, WED_0200);
  // rest：20 + (-6)·2 = 8
  const rest = advanceSleepiness(state(20, WED_0200 - 2 * 3600e3), cfg, [restItem], WED_0200, TZ, TYPES);
  assert.ok(Math.abs(rest.sleepiness - 8) < 1e-9);
  // 第 6 参缺省 → 回退 DEFAULTS.scheduleTypes（sleep −12/时）
  const r0 = advanceSleepiness(state(30, WED_0200 - 2 * 3600e3), cfg, [sleepItem], WED_0200, TZ);
  assert.ok(Math.abs(r0.sleepiness - 6) < 1e-9);
});

test('advanceSleepiness：工作/运动/社交/娱乐增加困倦感', () => {
  assert.ok(Math.abs(advanceSleepiness(state(0, WED_0200 - 2 * 3600e3), cfg, [workItem], WED_0200, TZ, TYPES).sleepiness - 12) < 1e-9);
  assert.ok(Math.abs(advanceSleepiness(state(0, WED_0200 - 2 * 3600e3), cfg, [sportItem], WED_0200, TZ, TYPES).sleepiness - 16) < 1e-9);
  assert.ok(Math.abs(advanceSleepiness(state(0, WED_0200 - 2 * 3600e3), cfg, [socialItem], WED_0200, TZ, TYPES).sleepiness - 6) < 1e-9);
  assert.ok(Math.abs(advanceSleepiness(state(0, WED_0200 - 2 * 3600e3), cfg, [leisureItem], WED_0200, TZ, TYPES).sleepiness - 4) < 1e-9);
  // 长时间工作 → clamp 100
  assert.equal(advanceSleepiness(state(0, WED_0200 - 30 * 3600e3), cfg, [workItem], WED_0200, TZ, TYPES).sleepiness, 100);
});

test('advanceSleepiness：无活动 / normal 按 idlePerHour 缓慢增加（无收敛项）', () => {
  // 无任何条目：0 + 2·2 = 4
  const idle = advanceSleepiness(state(0, WED_0200 - 2 * 3600e3), cfg, [], WED_0200, TZ, TYPES);
  assert.ok(Math.abs(idle.sleepiness - 4) < 1e-9);
  // normal 活动 → 同样 +4
  const normal = advanceSleepiness(state(0, WED_0200 - 2 * 3600e3), cfg, [normalItem], WED_0200, TZ, TYPES);
  assert.ok(Math.abs(normal.sleepiness - 4) < 1e-9);
  // 自定义 idlePerHour
  const custom = advanceSleepiness(state(0, WED_0200 - 2 * 3600e3), { ...cfg, idlePerHour: 5 }, [], WED_0200, TZ, TYPES);
  assert.ok(Math.abs(custom.sleepiness - 10) < 1e-9);
  // clamp ≤100
  assert.equal(advanceSleepiness(state(99, WED_0200 - 2 * 3600e3), cfg, [], WED_0200, TZ, TYPES).sleepiness, 100);
});

test('advanceSleepiness：未配置类型 → 冻结（不增不减）、时钟不回退', () => {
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
  assert.equal(drainForReply({}, cfg, 1000), 10); // 缺省 0 起步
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
