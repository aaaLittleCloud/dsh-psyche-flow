/**
 * dsh-psyche-flow — 困倦感模型（UNIFIED-SLEEPINESS §1/§2 修订版）。
 *
 * 单一变量 sleepiness（0=完全清醒，100=困到极限），只增不减（仅睡眠/休息降低）：
 * 活动期间按日程类型的 sleepinessPerHour 增减（睡眠/休息降低，工作/运动等升高）；
 * 无活动或 normal 时按 idlePerHour 缓慢增加（默认 +2/小时）；回复按字数增加困倦感。
 * 无收敛项。纯函数：advanceSleepiness 返回 {sleepiness, sleepinessAt}，drainForReply 返回新值。
 */
import { clamp, DEFAULTS } from './config.mjs';
import { currentActivity } from './schedule.mjs';

/** 数值字段：非有限数回退默认值，否则钳制到 [min,max]。 */
function num(v, def, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return clamp(n, min, max);
}

/**
 * 清洗困倦感配置：{drainPerReplyChar 0..1 默认 0.01（回复每字 + 该值，正向更困）,
 * idlePerHour 0..20 默认 2（无活动/普通时段每小时增加量）}。
 */
export function sanitizeSleepinessCfg(raw) {
  const r = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
  return {
    drainPerReplyChar: num(r.drainPerReplyChar, 0.01, 0, 1),
    idlePerHour: num(r.idlePerHour, 2, 0, 20),
  };
}

/**
 * 推进困倦感（只增不减，仅睡眠/休息降低）：Δt=(now-sleepinessAt)/3600e3 小时内，
 * 当前活动为 non-normal 且在 scheduleTypes 中 → v += sleepinessPerHour·Δt（未配置 → 0）；
 * 无活动或 normal → v += cfg.idlePerHour·Δt（缓慢增加）；clamp 0..100，无收敛项。
 * scheduleTypes 缺省（第 6 参）→ 使用 DEFAULTS.scheduleTypes（睡眠 −12/时、工作 +6/时等）。
 */
export function advanceSleepiness(state, cfg, scheduleItems, now, timezone, scheduleTypes) {
  const c = sanitizeSleepinessCfg(cfg);
  const st = (state && typeof state === 'object' && !Array.isArray(state)) ? state : {};
  const to = Number.isFinite(now) ? now : Date.now();
  const from = Number.isFinite(st.sleepinessAt) ? st.sleepinessAt : to;
  const nextAt = to > from ? to : from;
  const types = Array.isArray(scheduleTypes) ? scheduleTypes : DEFAULTS.scheduleTypes;
  let v = Number.isFinite(Number(st.sleepiness)) ? clamp(Number(st.sleepiness), 0, 100) : 0;
  if (to > from) {
    const dt = (to - from) / 3600e3;
    const ca = currentActivity(scheduleItems, to, timezone);
    if (ca.kind === 'item' && ca.item.type !== 'normal') {
      const def = types.find((d) => d && typeof d === 'object' && d.id === ca.item.type);
      if (def && Number.isFinite(def.sleepinessPerHour)) {
        v += clamp(def.sleepinessPerHour, -20, 20) * dt;
      }
      // 未配置类型 → rate 0，不增不减
    } else {
      v += c.idlePerHour * dt;
    }
    v = clamp(v, 0, 100);
  }
  return { sleepiness: clamp(v, 0, 100), sleepinessAt: nextAt };
}

/** 回复消耗：sleepiness += textLength·drainPerReplyChar（正向更困），clamp 0..100，返回新值（不修改入参）。 */
export function drainForReply(state, cfg, textLength) {
  const c = sanitizeSleepinessCfg(cfg);
  const st = (state && typeof state === 'object' && !Array.isArray(state)) ? state : {};
  const len = Number.isFinite(textLength) ? Math.max(0, textLength) : 0;
  const v = Number.isFinite(Number(st.sleepiness)) ? clamp(Number(st.sleepiness), 0, 100) : 0;
  return clamp(v + len * c.drainPerReplyChar, 0, 100);
}

/**
 * 困倦感标签（档位不变）：
 * 0-19 精神饱满 / 20-39 清醒 / 40-59 有点困 / 60-79 困倦 / 80-100 困得不行。
 */
export function sleepinessLabel(v) {
  const s = Number.isFinite(v) ? clamp(v, 0, 100) : 0;
  if (s < 20) return '精神饱满';
  if (s < 40) return '清醒';
  if (s < 60) return '有点困';
  if (s < 80) return '困倦';
  return '困得不行';
}
