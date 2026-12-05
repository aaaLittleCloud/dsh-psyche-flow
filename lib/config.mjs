/**
 * dsh-psyche-flow — 配置与会话状态的路径、读写与清洗（P1 纯逻辑，CONTRACT §2/§3）。
 *
 * 数据目录：$DSH_HOME/dsh-psyche-flow（DSH_HOME 非空时），否则 ~/.dsh/dsh-psyche-flow。
 * 约定：sanitize 函数绝不 throw；写入用临时文件 + rename 原子替换；本模块不打印日志。
 */
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { sanitizeSleepinessCfg } from './energy.mjs';
import { sanitizeEvents } from './events.mjs';
import {
  sanitizeEmotionConfig, DEFAULT_EMOTIONS, normalizeEmotions, EMOTION_IDS,
} from './emotions.mjs';
import { sanitizeMemories, trimMemories } from './memory.mjs';
import { sanitizeScheduleItems } from './schedule.mjs';

/** 白名单会话数量上限（清洗后截断；宿主/客户端对齐用）。 */
export const MAX_WHITELIST_SESSIONS = 10;

/** §2 完整默认配置（深冻结，sanitizeConfig 会先深拷贝再合并）。 */
export const DEFAULTS = deepFreeze({
  version: 1,
  enabled: true,
  allSessions: false,
  whitelist: [],
  timezone: 'Asia/Shanghai',
  budgetChars: 1200,
  refreshMinutes: 5,
  emotions: {
    updateEnabled: true,
    blend: 0.6,
    provider: '',
    model: '',
    debounceMinutes: 2,
    timeoutMs: 8000,
    minConfidence: 50,
    categories: [
      { id: 'joy', name: '愉悦', halfLifeHours: 4, baseline: 0.06 },
      { id: 'sadness', name: '悲伤', halfLifeHours: 6, baseline: 0.03 },
      { id: 'anger', name: '愤怒', halfLifeHours: 1.5, baseline: 0.02 },
      { id: 'calm', name: '平静', halfLifeHours: null, baseline: 0.80 },
      { id: 'fear', name: '恐惧', halfLifeHours: 2, baseline: 0.02 },
      { id: 'disgust', name: '厌恶', halfLifeHours: 3, baseline: 0.01 },
      { id: 'surprise', name: '惊讶', halfLifeHours: 0.5, baseline: 0.05 },
      { id: 'contempt', name: '轻蔑', halfLifeHours: 4, baseline: 0.01 },
    ],
  },
  sleepinessCfg: { drainPerReplyChar: 0.01, idlePerHour: 2 },
  scheduleTypes: [
    {
      id: 'sleep', name: '睡眠', sleepinessPerHour: -12,
      emotionBias: { calm: 0.85, joy: 0.02, surprise: 0.02, sadness: 0.02, anger: 0.01, fear: 0.01, disgust: 0.01, contempt: 0.01 },
    },
    {
      id: 'rest', name: '休息', sleepinessPerHour: -6,
      emotionBias: { calm: 0.90, joy: 0.04, surprise: 0.02, sadness: 0.01, anger: 0.01, fear: 0.01, disgust: 0.005, contempt: 0.005 },
    },
    {
      id: 'work', name: '工作', sleepinessPerHour: 6,
      emotionBias: { calm: 0.55, joy: 0.08, anger: 0.08, fear: 0.10, surprise: 0.06, sadness: 0.05, disgust: 0.04, contempt: 0.04 },
    },
    {
      id: 'sport', name: '运动', sleepinessPerHour: 8,
      emotionBias: { joy: 0.50, calm: 0.35, surprise: 0.05, sadness: 0.02, anger: 0.02, fear: 0.02, disgust: 0.02, contempt: 0.02 },
    },
    {
      id: 'social', name: '社交', sleepinessPerHour: 3,
      emotionBias: { joy: 0.45, calm: 0.40, surprise: 0.06, sadness: 0.03, anger: 0.02, fear: 0.02, disgust: 0.01, contempt: 0.01 },
    },
    {
      id: 'leisure', name: '娱乐', sleepinessPerHour: 2,
      emotionBias: { joy: 0.50, calm: 0.38, surprise: 0.05, sadness: 0.02, anger: 0.02, fear: 0.01, disgust: 0.01, contempt: 0.01 },
    },
    { id: 'normal', name: '其他', sleepinessPerHour: 0, emotionBias: null },
  ],
  randomEventsEnabled: true,
  randomEvents: [
    {
      id: 'good-sleep', name: '睡了个好觉', text: '昨晚睡得很好，今天精神不错。', cron: '0 7 * * *',
      probability: 0.6, cooldownDays: 1, durationMinutes: 480, sleepinessDelta: -15,
      emotionDeltas: { joy: 0.05, calm: 0.05 }, exclusiveGroup: 'sleep-quality',
    },
    {
      id: 'nightmare', name: '做了个噩梦', text: '昨晚做了噩梦，有点心神不宁。', cron: '0 3 * * *',
      probability: 0.4, cooldownDays: 2, durationMinutes: 300, sleepinessDelta: 8,
      emotionDeltas: { fear: 0.20, sadness: 0.10, calm: -0.30 }, exclusiveGroup: 'sleep-quality',
    },
    {
      id: 'small-joy', name: '遇到开心的小事', text: '今天遇到了让人开心的小事。', cron: '0 12 * * *',
      probability: 0.5, cooldownDays: 1, durationMinutes: 240, sleepinessDelta: 0,
      emotionDeltas: { joy: 0.15 }, exclusiveGroup: '',
    },
  ],
  memory: {
    enabled: true, halfLifeDays: 30, maxRecall: 3, maxRecallChars: 300, dailyQuota: 8,
    autoExtract: false, provider: '', model: '', recallDebounceMinutes: 30,
  },
  injection: { toolHint: true },
  persona: '你是一个真诚平和的伙伴，说话自然简洁，有自己的作息和情绪，随时间和对话自然流露。',
  personaEnabled: true,
});

/** 数值钳制：非有限数返回 min；min>max 自动交换。 */
export function clamp(v, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return min;
  const lo = Math.min(min, max);
  const hi = Math.max(min, max);
  return Math.min(hi, Math.max(lo, n));
}

/** 数值字段：非有限数回退默认值，否则钳制到 [min,max]。 */
function num(v, def, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return clamp(n, min, max);
}

function deepClone(value) {
  if (Array.isArray(value)) return value.map(deepClone);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = deepClone(v);
    return out;
  }
  return value;
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value)) deepFreeze(v);
  }
  return value;
}

/** 时区字符串合法性验证（Intl 校验，非法返回 false）。 */
function isValidTimezone(tz) {
  if (typeof tz !== 'string' || tz.trim() === '') return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** 数据根目录。 */
export function dataDir() {
  const home = process.env.DSH_HOME;
  if (home && String(home).trim() !== '') return path.join(String(home), 'dsh-psyche-flow');
  return path.join(os.homedir(), '.dsh', 'dsh-psyche-flow');
}

/** 配置文件路径。 */
export function configFile() {
  return path.join(dataDir(), 'config.json');
}

/** 日程文件路径。 */
export function scheduleFile() {
  return path.join(dataDir(), 'schedule.json');
}

/**
 * 会话状态文件路径：文件名 = id 去 /[^a-zA-Z0-9._-]/g→'_' 后截断 120 字符。
 */
export function sessionFile(sessionId) {
  const clean = String(sessionId ?? '').replace(/[^a-zA-Z0-9._-]/g, '_');
  const name = [...clean].slice(0, 120).join('');
  return path.join(dataDir(), 'sessions', `${name}.json`);
}

/**
 * 读 JSON：文件不存在返回 fallback；解析失败将文件重命名为 <原路径>.corrupt-<ts> 后返回 fallback。
 */
export function loadJson(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    const raw = fs.readFileSync(file, 'utf8');
    try {
      return JSON.parse(raw);
    } catch {
      try {
        fs.renameSync(file, `${file}.corrupt-${Date.now()}`);
      } catch {
        /* 备份失败忽略 */
      }
      return fallback;
    }
  } catch {
    return fallback;
  }
}

/** 写 JSON：临时文件 + rename 原子替换；任何失败返回 false。 */
export function saveJson(file, value) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${crypto.randomUUID()}`;
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
    fs.renameSync(tmp, file);
    return true;
  } catch {
    return false;
  }
}

/**
 * 清洗日程类型数组（SCHEDULE-TYPES §1）：按 id 清洗（未知 id 丢弃、缺 id 用默认补齐、
 * 保持默认顺序）；sleepinessPerHour 钳 −20..+20（正向 = 更困）；emotionBias 仅保留 8 类情绪键、每值钳 0..1，
 * 空/非对象/null → null（不影响情绪）；非数组 → 全默认。
 */
export function sanitizeScheduleTypes(raw) {
  const defaults = deepClone(DEFAULTS.scheduleTypes);
  const seen = new Set();
  const out = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const id = typeof item.id === 'string' ? item.id.trim() : '';
      if (id === '' || seen.has(id)) continue;
      const def = defaults.find((d) => d.id === id);
      if (!def) continue; // 未知 id 丢弃
      seen.add(id);
      const bias = {};
      if (item.emotionBias && typeof item.emotionBias === 'object' && !Array.isArray(item.emotionBias)) {
        for (const [k, v] of Object.entries(item.emotionBias)) {
          if (!EMOTION_IDS.includes(k)) continue;
          const n = Number(v);
          if (Number.isFinite(n)) bias[k] = clamp(n, 0, 1);
        }
      }
      out.push({
        id,
        name: typeof item.name === 'string' && item.name.trim() !== '' ? item.name.trim() : def.name,
        sleepinessPerHour: num(item.sleepinessPerHour, def.sleepinessPerHour, -20, 20),
        emotionBias: Object.keys(bias).length > 0 ? bias : null,
      });
    }
  }
  for (const def of defaults) {
    if (!seen.has(def.id)) out.push(def);
  }
  out.sort((a, b) => (
    defaults.findIndex((d) => d.id === a.id) - defaults.findIndex((d) => d.id === b.id)
  ));
  return out;
}

/**
 * 深合并 DEFAULTS 并清洗：未知字段丢弃、缺省字段补默认、数值钳制、version 恒写 1。
 */
export function sanitizeConfig(raw) {
  const r = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
  const base = deepClone(DEFAULTS);
  const out = { ...base };

  out.version = 1;
  out.enabled = typeof r.enabled === 'boolean' ? r.enabled : base.enabled;
  out.allSessions = typeof r.allSessions === 'boolean' ? r.allSessions : base.allSessions;
  out.randomEventsEnabled = typeof r.randomEventsEnabled === 'boolean' ? r.randomEventsEnabled : base.randomEventsEnabled;

  // whitelist：string[] 去重去空，截断到最多 MAX_WHITELIST_SESSIONS 个
  if (Array.isArray(r.whitelist)) {
    const seen = new Set();
    out.whitelist = [];
    for (const item of r.whitelist) {
      if (typeof item !== 'string') continue;
      const s = item.trim();
      if (!s || seen.has(s)) continue;
      seen.add(s);
      out.whitelist.push(s);
      if (out.whitelist.length >= MAX_WHITELIST_SESSIONS) break;
    }
  }

  out.timezone = isValidTimezone(r.timezone) ? String(r.timezone).trim() : 'Asia/Shanghai';
  out.budgetChars = Math.round(num(r.budgetChars, base.budgetChars, 200, 4000));
  out.refreshMinutes = Math.round(num(r.refreshMinutes, base.refreshMinutes, 1, 60));

  out.emotions = sanitizeEmotionConfig(r.emotions);
  out.sleepinessCfg = sanitizeSleepinessCfg(r.sleepinessCfg !== undefined ? r.sleepinessCfg : r.energy);
  out.scheduleTypes = sanitizeScheduleTypes(r.scheduleTypes);
  out.randomEvents = Array.isArray(r.randomEvents) ? sanitizeEvents(r.randomEvents) : deepClone(base.randomEvents);

  // memory 子配置（无独立 sanitize 函数，此处按字段钳制）
  const m = (r.memory && typeof r.memory === 'object' && !Array.isArray(r.memory)) ? r.memory : {};
  out.memory = {
    enabled: typeof m.enabled === 'boolean' ? m.enabled : base.memory.enabled,
    halfLifeDays: num(m.halfLifeDays, base.memory.halfLifeDays, 1, 365),
    maxRecall: Math.round(num(m.maxRecall, base.memory.maxRecall, 0, 20)),
    maxRecallChars: Math.round(num(m.maxRecallChars, base.memory.maxRecallChars, 50, 2000)),
    dailyQuota: Math.round(num(m.dailyQuota, base.memory.dailyQuota, 0, 100)),
    autoExtract: typeof m.autoExtract === 'boolean' ? m.autoExtract : base.memory.autoExtract,
    provider: typeof m.provider === 'string' ? m.provider.trim().slice(0, 200) : base.memory.provider,
    model: typeof m.model === 'string' ? m.model.trim().slice(0, 200) : base.memory.model,
    recallDebounceMinutes: Math.round(num(m.recallDebounceMinutes, base.memory.recallDebounceMinutes, 1, 1440)),
  };

  const inj = (r.injection && typeof r.injection === 'object' && !Array.isArray(r.injection)) ? r.injection : {};
  out.injection = {
    toolHint: typeof inj.toolHint === 'boolean' ? inj.toolHint : base.injection.toolHint,
  };

  // persona：人格提示词——留空即默认（非字符串或 trim 后为空 → 默认文本），否则按字符截断 2000
  if (typeof r.persona === 'string' && r.persona.trim() !== '') {
    out.persona = [...r.persona].slice(0, 2000).join('');
  } else {
    out.persona = base.persona;
  }
  // personaEnabled：人格开关（非布尔回 true；是否注入由宿主按此开关决定）
  out.personaEnabled = typeof r.personaEnabled === 'boolean' ? r.personaEnabled : base.personaEnabled;

  return out;
}

/** 读并清洗配置。 */
export function loadConfig() {
  return sanitizeConfig(loadJson(configFile(), null));
}

/** 清洗后原子写配置。 */
export function saveConfig(config) {
  return saveJson(configFile(), sanitizeConfig(config));
}

/** 清洗日程文档 → {version:1, items}。 */
export function sanitizeScheduleDoc(raw) {
  const r = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
  return { version: 1, items: sanitizeScheduleItems(r.items) };
}

/** 读并清洗日程。 */
export function loadSchedule() {
  return sanitizeScheduleDoc(loadJson(scheduleFile(), null));
}

/** 清洗后原子写日程。 */
export function saveSchedule(doc) {
  return saveJson(scheduleFile(), sanitizeScheduleDoc(doc));
}

/** §3 默认会话状态工厂（updatedAt/sleepinessAt 取同一时刻；情绪 = 基线分布）。 */
export function defaultSessionState(sessionId) {
  const now = Date.now();
  return {
    version: 1,
    sessionId: String(sessionId ?? ''),
    updatedAt: now,
    sleepiness: 0,
    sleepinessAt: now,
    sleepinessCfg: deepClone(DEFAULTS.sleepinessCfg),
    emotions: DEFAULT_EMOTIONS(),
    emotionCategories: deepClone(DEFAULTS.emotions.categories),
    lastMoodUpdate: { at: 0, reason: '' },
    moodHistory: [],
    activeEffects: [],
    eventLastHit: {},
    eventLastMinute: {},
    lastRecallAt: 0,
    persona: '',
    personaEnabled: true,
    injectionEnabled: true,
    randomEventsEnabled: true,
    randomEvents: deepClone(DEFAULTS.randomEvents),
    scheduleTypes: deepClone(DEFAULTS.scheduleTypes),
    scheduleItems: [],
    episodic: {
      enabled: true,
      threshold: 800,
      maxDayChars: 2000,
      maxTotalChars: 4000,
      tauDays: 30,
      minRatio: 0.1,
    },
    episodes: [],
    dayDraft: '',
    dayISO: '',
    lastCompressDayISO: '',
    memories: [],
    memoryQuotaUsedDay: '',
    memoryQuotaUsed: 0,
  };
}

/**
 * 清洗会话状态：结构缺失补默认、非法值钳制；绝不 throw、不修改入参。
 * MOOD-V2 §3：旧字段 moodOffset/hormoneValues 丢弃；emotions 缺失/非法 → 基线（归一）；
 * lastMoodUpdate 缺失 → {at:0, reason:''}。
 * CRON-EVENTS §4：旧字段 lastRollDay 丢弃；eventLastMinute（分钟闸）缺失 → {}。
 * UNIFIED-SLEEPINESS §1：旧字段 energy/energyAt/energyCfg 丢弃；含 energy 的旧文件迁移为
 * sleepiness = 100 − energy、sleepinessAt = energyAt。
 */
export function sanitizeSessionState(raw) {
  const r = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
  const now = Date.now();
  const fallback = defaultSessionState(r.sessionId ?? '');
  // 困倦感迁移：新字段优先；旧文件（含 energy）反转为 sleepiness
  const hasSleepiness = Number.isFinite(Number(r.sleepiness));
  const hasEnergy = Number.isFinite(Number(r.energy));
  const sleepiness = hasSleepiness
    ? clamp(Number(r.sleepiness), 0, 100)
    : hasEnergy
      ? clamp(100 - Number(r.energy), 0, 100)
      : fallback.sleepiness;
  const sleepinessAt = Number.isFinite(r.sleepinessAt)
    ? r.sleepinessAt
    : Number.isFinite(r.energyAt)
      ? r.energyAt
      : now;

  const activeEffects = [];
  if (Array.isArray(r.activeEffects)) {
    for (const e of r.activeEffects) {
      if (!e || typeof e !== 'object' || Array.isArray(e)) continue;
      if (activeEffects.length >= 100) break; // activeEffects 上限 100 条
      activeEffects.push({
        eventId: typeof e.eventId === 'string' ? e.eventId : typeof e.id === 'string' ? e.id : '',
        id: typeof e.id === 'string' ? e.id : crypto.randomUUID(),
        name: typeof e.name === 'string' ? e.name : '',
        text: typeof e.text === 'string' ? e.text : '',
        endsAt: Number.isFinite(e.endsAt) ? e.endsAt : now,
      });
    }
  }

  const eventLastHit = {};
  if (r.eventLastHit && typeof r.eventLastHit === 'object' && !Array.isArray(r.eventLastHit)) {
    for (const [k, v] of Object.entries(r.eventLastHit)) {
      if (Object.keys(eventLastHit).length >= 200) break; // 上限 200 键
      const n = Number(v);
      if (typeof k === 'string' && k.trim() && Number.isFinite(n)) eventLastHit[k.trim()] = n;
    }
  }

  const eventLastMinute = {};
  if (r.eventLastMinute && typeof r.eventLastMinute === 'object' && !Array.isArray(r.eventLastMinute)) {
    for (const [k, v] of Object.entries(r.eventLastMinute)) {
      if (Object.keys(eventLastMinute).length >= 200) break; // 上限 200 键
      if (typeof k === 'string' && k.trim() && typeof v === 'string' && v.trim()) {
        eventLastMinute[k.trim()] = v.trim();
      }
    }
  }

  let memories = sanitizeMemories(r.memories);
  if (memories.length > 500) memories = trimMemories(memories, now, 30, 500);

  // episodic：情节记忆配置（逐键钳制）
  const epRaw = (r.episodic && typeof r.episodic === 'object' && !Array.isArray(r.episodic)) ? r.episodic : {};
  const episodic = {
    enabled: typeof epRaw.enabled === 'boolean' ? epRaw.enabled : true,
    threshold: Math.round(num(epRaw.threshold, 800, 100, 5000)),
    maxDayChars: Math.round(num(epRaw.maxDayChars, 2000, 200, 4000)),
    maxTotalChars: Math.round(num(epRaw.maxTotalChars, 4000, 500, 8000)),
    tauDays: Math.round(num(epRaw.tauDays, 30, 1, 365)),
    minRatio: num(epRaw.minRatio, 0.1, 0.05, 1),
  };

  // episodes：逐项清洗，≤365 条（新→旧，超出丢弃最旧）；dayISO 非法整条丢弃
  const episodesRaw = [];
  if (Array.isArray(r.episodes)) {
    for (const item of r.episodes) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const dayISO = typeof item.dayISO === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(item.dayISO) ? item.dayISO : '';
      if (dayISO === '') continue;
      const createdAt = Number.isFinite(item.createdAt) && item.createdAt > 0 ? item.createdAt : now;
      const keywords = [];
      if (Array.isArray(item.keywords)) {
        for (const k of item.keywords) {
          if (typeof k !== 'string') continue;
          const s = k.trim();
          if (s === '') continue;
          keywords.push([...s].slice(0, 50).join(''));
          if (keywords.length >= 20) break;
        }
      }
      episodesRaw.push({
        id: typeof item.id === 'string' && item.id.trim() !== '' ? item.id.trim() : crypto.randomUUID(),
        dayISO,
        text: typeof item.text === 'string' ? [...item.text].slice(0, episodic.maxDayChars).join('') : '',
        detail: typeof item.detail === 'string' ? [...item.detail].slice(0, 4000).join('') : '',
        keywords,
        origChars: Number.isFinite(item.origChars) && item.origChars >= 0 ? item.origChars : 0,
        createdAt,
        updatedAt: Number.isFinite(item.updatedAt) && item.updatedAt > 0 ? item.updatedAt : createdAt,
        lastRecalledAt: Number.isFinite(item.lastRecalledAt) && item.lastRecalledAt > 0 ? item.lastRecalledAt : createdAt,
      });
    }
  }
  episodesRaw.sort((a, b) => b.createdAt - a.createdAt);
  const episodes = episodesRaw.slice(0, 365);

  const dayDraft = typeof r.dayDraft === 'string' ? [...r.dayDraft].slice(0, 3000).join('') : '';
  const dayISO = typeof r.dayISO === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(r.dayISO) ? r.dayISO : '';
  const lastCompressDayISO = typeof r.lastCompressDayISO === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(r.lastCompressDayISO) ? r.lastCompressDayISO : '';

  // moodHistory：{at, reason} 数组，新在前，仅保留最近 10 条
  const moodHistoryRaw = [];
  if (Array.isArray(r.moodHistory)) {
    for (const item of r.moodHistory) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const at = Number(item.at);
      if (!Number.isFinite(at) || at <= 0) continue;
      const reason = typeof item.reason === 'string' ? item.reason.trim().slice(0, 200) : '';
      moodHistoryRaw.push({ at, reason });
    }
  }
  moodHistoryRaw.sort((a, b) => b.at - a.at);
  const moodHistory = moodHistoryRaw.slice(0, 10);

  return {
    version: 1,
    sessionId: typeof r.sessionId === 'string' ? r.sessionId : fallback.sessionId,
    updatedAt: Number.isFinite(r.updatedAt) ? r.updatedAt : now,
    sleepiness,
    sleepinessAt,
    sleepinessCfg: sanitizeSleepinessCfg(r.sleepinessCfg !== undefined ? r.sleepinessCfg : r.energy),
    emotions: normalizeEmotions(r.emotions),
    emotionCategories: sanitizeEmotionConfig({ categories: r.emotionCategories }).categories,
    lastMoodUpdate: {
      at: (r.lastMoodUpdate && Number.isFinite(r.lastMoodUpdate.at) && r.lastMoodUpdate.at > 0)
        ? r.lastMoodUpdate.at
        : 0,
      reason: (r.lastMoodUpdate && typeof r.lastMoodUpdate.reason === 'string')
        ? r.lastMoodUpdate.reason.trim().slice(0, 200)
        : '',
    },
    moodHistory,
    activeEffects,
    eventLastHit,
    eventLastMinute,
    lastRecallAt: Number.isFinite(r.lastRecallAt) && r.lastRecallAt > 0 ? r.lastRecallAt : 0,
    persona: typeof r.persona === 'string'
      ? [...r.persona.trim()].slice(0, 2000).join('')
      : '',
    personaEnabled: typeof r.personaEnabled === 'boolean' ? r.personaEnabled : fallback.personaEnabled,
    injectionEnabled: typeof r.injectionEnabled === 'boolean' ? r.injectionEnabled : fallback.injectionEnabled,
    randomEventsEnabled: typeof r.randomEventsEnabled === 'boolean' ? r.randomEventsEnabled : fallback.randomEventsEnabled,
    randomEvents: Array.isArray(r.randomEvents) ? sanitizeEvents(r.randomEvents) : deepClone(fallback.randomEvents),
    scheduleTypes: sanitizeScheduleTypes(r.scheduleTypes),
    scheduleItems: sanitizeScheduleItems(r.scheduleItems),
    episodic,
    episodes,
    dayDraft,
    dayISO,
    lastCompressDayISO,
    memories,
    memoryQuotaUsedDay: typeof r.memoryQuotaUsedDay === 'string' ? r.memoryQuotaUsedDay : '',
    memoryQuotaUsed: Math.max(0, Math.round(num(r.memoryQuotaUsed, 0, 0, 1e9))),
  };
}

/** 读会话状态；文件不存在返回默认状态；文件内缺 sessionId 时回填传入 id。 */
export function loadSessionState(sessionId) {
  const parsed = loadJson(sessionFile(sessionId), null);
  const state = sanitizeSessionState(parsed);
  if (!state.sessionId) state.sessionId = String(sessionId ?? '');
  return state;
}

/** 清洗后原子写会话状态。 */
export function saveSessionState(sessionId, state) {
  const cleaned = sanitizeSessionState(state);
  if (!cleaned.sessionId) cleaned.sessionId = String(sessionId ?? '');
  return saveJson(sessionFile(sessionId), cleaned);
}
