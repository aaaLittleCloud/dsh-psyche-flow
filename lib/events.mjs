/**
 * dsh-psyche-flow — 随机事件（CONTRACT §5 lib/events.js，CRON-EVENTS §1-§4）。
 *
 * 事件按 cron 定时触发（字段序：分钟 小时 星期 日期 月份，全 AND 语义），
 * 每个匹配分钟至多掷一次骰（eventLastMinute 按分钟闸）；命中且冷却到期才应用效果；
 * 效果 = emotionDeltas（情绪分布增量）+ sleepinessDelta（困倦感增量，正向 = 更困）；
 * exclusiveGroup（非空）内的事件同组同一分钟至多一个生效（组内首个命中即停）；
 * forceRoll 忽略 cron/probability/每分钟闸/冷却，直接应用。全部返回新 state，不修改入参。
 */
import crypto from 'node:crypto';
import { clamp, sanitizeSessionState } from './config.mjs';
import { timeInZone } from './schedule.mjs';
import { applyEmotionDeltas, EMOTION_IDS } from './emotions.mjs';

/** 数值字段：非有限数回退默认值，否则钳制到 [min,max]。 */
function num(v, def, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return clamp(n, min, max);
}

/** 5 字段取值范围：分钟 0-59、小时 0-23、星期 1-7（1=周一）、日期 1-31、月份 1-12。 */
const FIELD_RANGES = [[0, 59], [0, 23], [1, 7], [1, 31], [1, 12]];

/** 事件字段统一默认值（sanitizeEvents 缺省回退用）。 */
export const DEFAULT_EVENT_VALUES = Object.freeze({ cooldownDays: 1, durationMinutes: 60 });

/**
 * 解析 cron 字符串 → 5 个字段的允许值数组（升序去重），语法非法返回 null。
 * 每字段支持：`*`（任意）、单值、逗号列表、范围 a-b、步进（`*` 后接 /n，或 a-b/n）。
 * 互斥规则：星期字段 与（日期/月份字段）两侧只能设一侧——星期非 `*` 时，日期与月份必须都为 `*`；
 * 日期与月份同侧可同时设置。
 */
export function parseCron(cron) {
  if (typeof cron !== 'string') return null;
  const parts = cron.trim().split(/\s+/);
  if (parts.length !== 5) return null;
  // 星期 与（日期/月份）互斥：星期非 * 时另一侧必须全为 *
  if (parts[2] !== '*' && (parts[3] !== '*' || parts[4] !== '*')) return null;
  const out = [];
  for (let i = 0; i < 5; i += 1) {
    const [lo, hi] = FIELD_RANGES[i];
    const values = [];
    const seen = new Set();
    for (const seg of parts[i].split(',')) {
      const s = seg.trim();
      if (s === '') return null;
      let start;
      let end;
      let step = 1;
      if (s.includes('/')) {
        const [lhs, rhs] = s.split('/');
        if (!/^\d+$/.test(rhs)) return null;
        step = Number(rhs);
        if (step < 1) return null;
        if (lhs === '*') {
          start = lo;
          end = hi;
        } else {
          const m = lhs.match(/^(\d+)-(\d+)$/);
          if (!m) return null;
          start = Number(m[1]);
          end = Number(m[2]);
        }
      } else if (s === '*') {
        start = lo;
        end = hi;
      } else if (/^\d+$/.test(s)) {
        start = Number(s);
        end = start;
      } else {
        const m = s.match(/^(\d+)-(\d+)$/);
        if (!m) return null;
        start = Number(m[1]);
        end = Number(m[2]);
      }
      if (start < lo || end > hi || start > end) return null;
      for (let v = start; v <= end; v += step) {
        if (!seen.has(v)) {
          seen.add(v);
          values.push(v);
        }
      }
    }
    if (values.length === 0) return null;
    values.sort((a, b) => a - b);
    out.push(values);
  }
  return out;
}

/**
 * cron 是否匹配 now（timezone 时区；非法 cron → false）。
 * 字段序：分钟 小时 星期(1=周一) 日期 月份，全部按 AND 语义。
 */
export function cronMatches(cron, now, timezone) {
  const parsed = parseCron(cron);
  if (!parsed) return false;
  const t = timeInZone(now, timezone);
  const values = [
    t.minutes,
    t.hours,
    t.weekday,
    Number(t.dateISO.slice(8, 10)),
    Number(t.dateISO.slice(5, 7)),
  ];
  return parsed.every((allowed, i) => allowed.includes(values[i]));
}

/**
 * cron 归一（校验/一致性比较用）：显式字符串 → trim 后须 ≤100 字符且 parseCron 合法（否则回退 '* * * * *'）；
 * 显式非字符串/空串 → '* * * * *'；缺省 → 默认 '0 9 * * *'。
 */
function normalizedCron(item) {
  const it = (item && typeof item === 'object') ? item : {};
  if (typeof it.cron === 'string') {
    const c = it.cron.trim();
    if (c !== '') return ([...c].length <= 100 && parseCron(c)) ? c : '* * * * *';
    return '* * * * *';
  }
  if (it.cron !== undefined && it.cron !== null) return '* * * * *';
  return '0 9 * * *';
}

/**
 * 清洗事件数组（上限 50 条，超出丢弃尾部）：id 去重；cron 决定"何时掷骰"（默认 '0 9 * * *'，
 * 非法或超 100 字符回退 '* * * * *'），probability 决定"是否发生"（0..1 默认 0.5）；
 * 旧 dailyProbability（无显式 probability 时）迁移为 cron='0 9 * * *' + probability=旧值；
 * cooldownDays 0..30、durationMinutes 1..1440；emotionDeltas 仅保留 EMOTION_IDS 8 键、每值 clamp −0.5..0.5；
 * exclusiveGroup 非法/缺省为 ''。
 * 宽松处理（供磁盘加载/迁移）：
 * ① 同一非空互斥组内 cron 与组首不一致的成员被丢弃（顺序不变）；
 * ② 组概率和 >1（容差 1e-9）按比例缩放到 1。
 * 交互式保存的硬拒绝由 validateEventGroups 负责。
 */
export function sanitizeEvents(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    if (out.length >= 50) break; // 事件数上限 50
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const emotionDeltas = {};
    if (item.emotionDeltas && typeof item.emotionDeltas === 'object' && !Array.isArray(item.emotionDeltas)) {
      for (const [k, v] of Object.entries(item.emotionDeltas)) {
        if (!EMOTION_IDS.includes(k)) continue; // 只保留 8 类情绪键
        const n = Number(v);
        if (Number.isFinite(n)) emotionDeltas[k] = clamp(n, -0.5, 0.5);
      }
    }
    // probability：显式 > 旧 dailyProbability > 默认 0.5
    let probability = 0.5;
    if (Number.isFinite(Number(item.probability))) probability = clamp(Number(item.probability), 0, 1);
    else if (Number.isFinite(Number(item.dailyProbability))) probability = clamp(Number(item.dailyProbability), 0, 1);
    const group = typeof item.exclusiveGroup === 'string' ? item.exclusiveGroup.trim() : '';
    out.push({
      id,
      name: typeof item.name === 'string' && item.name.trim() !== ''
        ? [...item.name.trim()].slice(0, 50).join('')
        : id,
      text: typeof item.text === 'string' ? [...item.text].slice(0, 200).join('') : '',
      cron: normalizedCron(item),
      probability,
      cooldownDays: num(item.cooldownDays, DEFAULT_EVENT_VALUES.cooldownDays, 0, 30),
      durationMinutes: num(item.durationMinutes, DEFAULT_EVENT_VALUES.durationMinutes, 1, 1440),
      sleepinessDelta: num(item.sleepinessDelta, 0, -50, 50),
      emotionDeltas,
      exclusiveGroup: group === '' ? '' : [...group].slice(0, 50).join(''),
    });
  }
  // 互斥组 cron 一致性（磁盘加载宽松）：与组首 cron 不一致的成员丢弃，顺序不变
  const groupCrons = new Map();
  for (const ev of out) {
    if (ev.exclusiveGroup === '') continue;
    if (!groupCrons.has(ev.exclusiveGroup)) groupCrons.set(ev.exclusiveGroup, ev.cron);
  }
  const filtered = out.filter(
    (ev) => ev.exclusiveGroup === '' || ev.cron === groupCrons.get(ev.exclusiveGroup),
  );
  // 互斥组概率和 ≤1：超出按比例缩放到 1（确定性；顺序不变）
  const groupSums = new Map();
  for (const ev of filtered) {
    if (ev.exclusiveGroup === '') continue;
    groupSums.set(ev.exclusiveGroup, (groupSums.get(ev.exclusiveGroup) ?? 0) + ev.probability);
  }
  for (const [group, sum] of groupSums) {
    if (sum > 1 + 1e-9) {
      const factor = 1 / sum;
      for (const ev of filtered) {
        if (ev.exclusiveGroup === group) ev.probability *= factor;
      }
    }
  }
  return filtered;
}

/**
 * 校验互斥组（交互式保存用）：
 * ① cron 一致性：组内任一事件 cron ≠ 组首事件 cron → {ok:false, error:'互斥组「X」内事件的定时不一致（cron 必须相同）'}；
 * ② 概率和（浮点容差 1e-9）：任一非空 exclusiveGroup 的概率总和 >1 → {ok:false, error:'互斥组「X」的概率总和 Y 超过 1'}。
 * 全部合规（或输入非数组）→ null。概率缺失/非法按默认 0.5 计，越界钳 0..1；
 * cron 比较用 normalizedCron（与 sanitizeEvents 的落盘口径一致）。
 */
export function validateEventGroups(events) {
  if (!Array.isArray(events)) return null;
  const groupCrons = new Map();
  const groupSums = new Map();
  for (const item of events) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    // 与 sanitizeEvents 的生存规则对齐：无合法 id 的条目会被净化丢弃，不参与校验。
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    if (!id) continue;
    const group = typeof item.exclusiveGroup === 'string' ? item.exclusiveGroup.trim() : '';
    if (group === '') continue;
    const cron = normalizedCron(item);
    if (!groupCrons.has(group)) groupCrons.set(group, cron);
    else if (groupCrons.get(group) !== cron) {
      return { ok: false, error: `互斥组「${group}」内事件的定时不一致（cron 必须相同）` };
    }
    const n = Number(item.probability);
    const prob = Number.isFinite(n) ? clamp(n, 0, 1) : 0.5;
    groupSums.set(group, (groupSums.get(group) ?? 0) + prob);
  }
  for (const [group, sum] of groupSums) {
    if (sum > 1 + 1e-9) {
      return { ok: false, error: `互斥组「${group}」的概率总和 ${Math.round(sum * 100) / 100} 超过 1` };
    }
  }
  return null;
}

/** 把一个事件的效果应用到 state（sleepiness/emotions/activeEffects/eventLastHit）。 */
function applyEvent(st, ev, to) {
  st.sleepiness = clamp(st.sleepiness + ev.sleepinessDelta, 0, 100);
  st.emotions = applyEmotionDeltas(st.emotions, ev.emotionDeltas);
  st.activeEffects.push({
    eventId: ev.id,
    id: crypto.randomUUID(),
    name: ev.name,
    text: ev.text,
    endsAt: to + ev.durationMinutes * 60e3,
  });
  st.eventLastHit[ev.id] = to;
}

/**
 * 惰性触发（状态访问时推进）：仅当 config.randomEventsEnabled。
 * minuteKey = 'YYYY-MM-DD HH:mm±HH'（含 UTC 偏移，防时区切换导致同分钟重掷或跨时区抑制）；
 * 对每个事件：cronMatches 为真 且 eventLastMinute[id] ≠ minuteKey → 消耗该分钟并（冷却到期时）掷 probability；
 * 命中 → 应用效果。cron 不匹配不消耗分钟；命中与否都写 eventLastMinute。
 * exclusiveGroup（非空）内同一分钟至多一个生效（组内首个命中即停，冷却/未命中不阻塞后续）。
 * 返回新 state（调用方保存）。
 */
export function rollDailyEvents(state, config, now, timezone) {
  const cfg = (config && typeof config === 'object' && !Array.isArray(config)) ? config : {};
  const st = sanitizeSessionState(state);
  const to = Number.isFinite(now) ? now : Date.now();
  if (!cfg.randomEventsEnabled) return st;
  const t = timeInZone(to, timezone);
  let offset = '';
  try {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: timezone, timeZoneName: 'shortOffset' })
      .formatToParts(new Date(to));
    const tzPart = parts.find((p) => p.type === 'timeZoneName');
    offset = tzPart ? tzPart.value.replace('GMT', '').replace(':00', '') : '';
  } catch {
    // 时区非法：回退无偏移标记（timeInZone 内部同样回退系统时区）。
  }
  const minuteKey = `${t.dateISO} ${t.hhmm}${offset === 'Z' || offset === '' ? '' : ` ${offset}`}`;
  const events = sanitizeEvents(cfg.randomEvents);
  // 组内成员下标（按配置数组顺序）；'' 不参与互斥
  const groupMembers = new Map();
  for (let i = 0; i < events.length; i += 1) {
    const g = events[i].exclusiveGroup;
    if (g === '') continue;
    if (!groupMembers.has(g)) groupMembers.set(g, []);
    groupMembers.get(g).push(i);
  }
  const inCooldown = (ev) => {
    const lastHit = st.eventLastHit[ev.id];
    return Number.isFinite(lastHit) && (to - lastHit) < ev.cooldownDays * 86400e3;
  };
  /** 掷一个事件；返回是否命中生效。cron 不匹配 → 不消耗分钟。 */
  const rollOne = (ev) => {
    if (st.eventLastMinute[ev.id] === minuteKey) return false;
    if (!cronMatches(ev.cron, to, timezone)) return false;
    st.eventLastMinute[ev.id] = minuteKey;
    if (inCooldown(ev)) return false;
    if (Math.random() >= ev.probability) return false;
    applyEvent(st, ev, to);
    return true;
  };
  const doneGroups = new Set();
  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i];
    if (ev.exclusiveGroup !== '') {
      if (doneGroups.has(ev.exclusiveGroup)) continue;
      doneGroups.add(ev.exclusiveGroup);
      // 组内按配置顺序依次掷：冷却/未命中不阻塞后续、命中一个即停止本组
      for (const mi of groupMembers.get(ev.exclusiveGroup)) {
        if (rollOne(events[mi])) break;
      }
    } else {
      rollOne(ev);
    }
  }
  return st;
}

/** 过期清理：过滤 endsAt≤now 的 activeEffects，返回新 state。 */
export function expireEvents(state, now) {
  const st = sanitizeSessionState(state);
  const to = Number.isFinite(now) ? now : Date.now();
  st.activeEffects = st.activeEffects.filter((e) => Number.isFinite(e.endsAt) && e.endsAt > to);
  return st;
}

/** 当前生效事件（先过期再返回，不修改入参）：{eventId,name,text,endsAt}[]。 */
export function activeEvents(state, now) {
  const st = (state && typeof state === 'object' && !Array.isArray(state)) ? state : {};
  const to = Number.isFinite(now) ? now : Date.now();
  const arr = Array.isArray(st.activeEffects) ? st.activeEffects : [];
  return arr
    .filter((e) => e && typeof e === 'object' && Number.isFinite(e.endsAt) && e.endsAt > to)
    .map((e) => ({
      eventId: e.eventId ?? e.id ?? '',
      name: e.name ?? '',
      text: e.text ?? '',
      endsAt: e.endsAt,
    }));
}

/**
 * 立即掷（面板"立即掷一次"）：忽略 cron/probability/每分钟闸/冷却/exclusiveGroup 组闸，
 * 对指定事件（eventId 缺省 → 全部）直接应用一次；不更新 eventLastMinute/eventLastHit 之外的分钟标记；
 * eventId 不存在时返回原状态副本。
 */
export function forceRoll(state, config, eventId, now) {
  const cfg = (config && typeof config === 'object' && !Array.isArray(config)) ? config : {};
  const st = sanitizeSessionState(state);
  const to = Number.isFinite(now) ? now : Date.now();
  const events = sanitizeEvents(cfg.randomEvents);
  const target = eventId === undefined || eventId === null ? null : String(eventId).trim();
  let hitAny = false;
  for (const ev of events) {
    if (target !== null && ev.id !== target) continue;
    hitAny = true;
    applyEvent(st, ev, to);
  }
  if (!hitAny) return st;
  return st;
}

function isValidTimezone(tz) {
  if (typeof tz !== 'string' || tz.trim() === '') return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/**
 * 预览未来 24 小时内每个事件的下一次 cron 触发时刻（面板"可预见性"）。
 * events = sanitizeEvents 后的数组（防御性再清洗）；state.eventLastHit 用于冷却判断。
 * 冷却中（now − eventLastHit[id] < cooldownDays 天）：blockedUntil = hit + cooldownDays·86400e3，
 * nextAt 取冷却结束后的下一次匹配（24h 内无匹配 → nextAt=null、blockedUntil 保留）。
 * 单遍扫描：外层遍历未来 1440 分钟（每分钟只调一次 Intl.DateTimeFormat.formatToParts），
 * 内层比对所有事件；输出按 nextAt 升序（null 排后），最多 20 行：
 * [{id, name, nextAt, probability, blockedUntil|null, exclusiveGroup}]。
 */
export function previewEvents(events, state, now, timezone) {
  const list = sanitizeEvents(events);
  const st = (state && typeof state === 'object' && !Array.isArray(state)) ? state : {};
  const lastHitMap = (st.eventLastHit && typeof st.eventLastHit === 'object' && !Array.isArray(st.eventLastHit))
    ? st.eventLastHit
    : {};
  const to = Number.isFinite(now) ? now : Date.now();
  const minuteBase = Math.floor(to / 60000) * 60000;
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: isValidTimezone(timezone) ? timezone : undefined,
    weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  const weekdayMap = { Sun: 7, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  const entries = list.map((ev) => {
    const parsed = parseCron(ev.cron);
    let blockedUntil = null;
    const lastHit = Number(lastHitMap[ev.id]);
    if (parsed && Number.isFinite(lastHit) && (to - lastHit) < ev.cooldownDays * 86400e3) {
      blockedUntil = lastHit + ev.cooldownDays * 86400e3;
    }
    return { ev, parsed, blockedUntil, nextAt: null };
  });
  const pending = new Set(entries.map((_, i) => i).filter((i) => entries[i].parsed));
  // 单遍扫描：1440 分钟，每分钟一次 formatToParts
  for (let m = 1; m <= 1440 && pending.size > 0; m += 1) {
    const ts = minuteBase + m * 60000;
    const parts = dtf.formatToParts(new Date(ts));
    const get = (type) => {
      const p = parts.find((x) => x.type === type);
      return p ? p.value : '';
    };
    const vals = [
      Number(get('minute')),
      Number(get('hour')),
      weekdayMap[get('weekday')] ?? 1,
      Number(get('day')),
      Number(get('month')),
    ];
    for (const idx of [...pending]) {
      const entry = entries[idx];
      if (entry.blockedUntil !== null && ts < entry.blockedUntil) continue;
      if (entry.parsed.every((allowed, i) => allowed.includes(vals[i]))) {
        entry.nextAt = ts;
        pending.delete(idx);
      }
    }
  }
  const rows = entries.map((entry) => ({
    id: entry.ev.id,
    name: entry.ev.name,
    nextAt: entry.nextAt,
    probability: entry.ev.probability,
    blockedUntil: entry.blockedUntil,
    exclusiveGroup: entry.ev.exclusiveGroup,
  }));
  rows.sort((a, b) => (a.nextAt ?? Infinity) - (b.nextAt ?? Infinity));
  return rows.slice(0, 20);
}
