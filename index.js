/**
 * dsh-psyche-flow — 宿主入口。
 *
 * 给白名单聊天会话注入一段有 token 上限的动态状态块（人格 / 当前活动 /
 * 情绪分布 / 困倦感 / 淡忘记忆 / 分类日程 / cron 随机事件），并注册七个
 * 模型可调用的工具：psyche_schedule_set / psyche_schedule_query /
 * psyche_event_set / psyche_event_query / psyche_config_set / psyche_config_query /
 * psyche_chat_search。
 *
 * 数据全部落在 $DSH_HOME/dsh-psyche-flow/（config.json / schedule.json /
 * sessions/<id>.json），写入由 lib/config.mjs 的 saveJson 原子完成。
 *
 * 纪律（CONTRACT §0/§6）：
 *   - provider（注入提供函数）永不 throw，白名单外返回 ''
 *   - 工具 when 同步、永不 throw；execute 永不 throw（catch 返回 {ok:false, summary}）
 *   - 事件监听器永不 throw
 *   - 所有路由经 route() 包装，畸形请求返回 400/500 JSON，绝不抛穿
 *   - 所有中文用户可见文案写成中文
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import {
  clamp,
  configFile,
  dataDir,
  defaultSessionState,
  loadConfig,
  loadJson,
  loadSchedule,
  loadSessionState,
  sanitizeConfig,
  sanitizeScheduleDoc,
  sanitizeScheduleTypes,
  sanitizeSessionState,
  saveConfig,
  saveSchedule,
  saveSessionState,
  scheduleFile,
  sessionFile,
} from './lib/config.mjs';
import {
  applySchedule,
  currentActivity,
  formatItem,
  formatScheduleText,
  timeInZone,
  todayItems,
  upcoming,
  validateEntry,
} from './lib/schedule.mjs';
import {
  DEFAULT_EMOTIONS,
  EMOTION_IDS,
  EMOTION_NAMES,
  advanceEmotions,
  blendToward,
  normalizeEmotions,
  parseConfidence,
  sanitizeEmotionConfig,
} from './lib/emotions.mjs';
import {
  advanceSleepiness,
  drainForReply,
  sanitizeSleepinessCfg,
} from './lib/energy.mjs';
import {
  DEFAULT_EVENT_VALUES,
  expireEvents,
  parseCron,
  previewEvents,
  rollDailyEvents,
  sanitizeEvents,
  validateEventGroups,
} from './lib/events.mjs';
import {
  episodeBudget,
  extractMemories,
  forgetRatio,
  mergeCandidate,
  recall,
  recallEpisodes,
  sanitizeCandidate,
  trimMemories,
} from './lib/memory.mjs';
import { renderInjection } from './lib/budget.mjs';

export const name = 'psyche-flow';
// 所有直接访问的 ctx 服务都必须声明：Cordis 的 ctx 是代理对象，
// 未声明的服务访问会直接抛 "cannot get property X without inject"。
// sessions/sessionQuery/llm 在官方打包组合中恒存在，这里声明为必需。
export const inject = ['connection', 'systemPrompt', 'tools', 'sessions', 'sessionQuery', 'llm', 'workspaceRegistry'];

const BASE = '/api/local/dsh-psyche-flow';
/** provider 防重复写盘的最小间隔（毫秒）。 */
const PERSIST_MIN_INTERVAL_MS = 60_000;
/** 最近用户消息最多向前扫描的事件条数。 */
const SCAN_MAX_EVENTS = 40;
/** 日程工具单次调用最多处理的条目数。 */
const MAX_TOOL_ENTRIES = 50;
/** diagnostics 环形缓冲上限。 */
const MAX_TOOL_LOG = 50;
const MAX_ERROR_LOG = 50;
/** 自动提炼的转录文本上限（字）与安全超时。 */
const MAX_TRANSCRIPT_CHARS = 4000;
const EXTRACT_TIMEOUT_MS = 60_000;

/* ------------------------------------------------------------ 模块级缓存 */

// 模块级缓存（CONTRACT §6）：Map<sessionId, state>，惰性加载；
// config/schedule 内存持有，mount 时从磁盘（重新）加载。
const sessionCache = new Map();
let config = null;
let schedule = null;
/**
 * 最近一次工具 `when` 条件见到的会话 id（供 toolLog 归属）。
 * 已知限制：多会话并发工具调用时可能串号，仅影响面板"工具写入记录"的会话列展示，
 * 不影响任何数据正确性（日程/事件为全局数据）。
 */
let toolSessionId = '';

/** mount 时保存 ctx（工具 execute 需要访问可选服务如 sessionQuery.searchEvents）。 */
let toolCtx = null;

/* ---------------------------------------------------------------- 诊断 */

const diagnostics = {
  lastInjection: Object.create(null),
  toolLog: [],
  errors: [],
};

function recordError(message) {
  try {
    diagnostics.errors.push({ at: Date.now(), message: typeof message === 'string' ? message : String(message) });
    while (diagnostics.errors.length > MAX_ERROR_LOG) diagnostics.errors.shift();
  } catch {
    // 诊断写入失败不影响主流程。
  }
}

function recordTool(sessionId, action, summary) {
  try {
    diagnostics.toolLog.push({ at: Date.now(), sessionId: sessionId || '', action, summary });
    while (diagnostics.toolLog.length > MAX_TOOL_LOG) diagnostics.toolLog.shift();
  } catch {
    // 同上。
  }
}

function publicDiagnostics() {
  try {
    return {
      lastInjection: { ...diagnostics.lastInjection },
      toolLog: diagnostics.toolLog.slice(),
      errors: diagnostics.errors.slice(),
    };
  } catch {
    return { lastInjection: {}, toolLog: [], errors: [] };
  }
}

/* --------------------------------------------------------------- 小工具 */

function log(message) {
  try {
    console.log(`[${name}] ${message}`);
  } catch {
    // 关闭的 stdout 绝不能打断插件。
  }
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
}

function route(handler) {
  return async (request) => {
    try {
      return await handler(request);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      recordError(`路由异常：${message}`);
      return json({ ok: false, code: 'internal', error: message }, 500);
    }
  };
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function badRequest(code, error) {
  return json({ ok: false, code, error }, 400);
}

/** 读取 JSON 请求体；畸形/非对象一律返回 null（绝不 throw）。 */
async function readJsonBody(request) {
  try {
    const body = await request.json();
    return body !== null && typeof body === 'object' && !Array.isArray(body) ? body : null;
  } catch {
    return null;
  }
}

/** 对象深合并 patch（数组与标量整体替换，嵌套对象递归；拒绝原型污染键）。 */
function deepMerge(base, patch) {
  const out = { ...base };
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return out;
  for (const key of Object.keys(patch)) {
    if (key === '__proto__' || key === 'constructor') continue;
    const value = patch[key];
    const current = base[key];
    if (
      value !== null && typeof value === 'object' && !Array.isArray(value)
      && current !== null && typeof current === 'object' && !Array.isArray(current)
    ) {
      out[key] = deepMerge(current, value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

function scheduleItems() {
  return schedule && Array.isArray(schedule.items) ? schedule.items : [];
}

/**
 * 合并日程视图（主/子日程）：主表（全局共享）+ 该会话子表（专属日程）。
 * 会话 id 为空或读取失败 → 回退主表。
 */
function mergedSchedule(sessionId) {
  const base = scheduleItems();
  try {
    if (typeof sessionId === 'string' && sessionId !== '') {
      const state = getSessionState(sessionId);
      const sub = Array.isArray(state.scheduleItems) ? state.scheduleItems : [];
      return [...base, ...sub];
    }
  } catch (error) {
    recordError(`合并日程失败：${errorMessage(error)}`);
  }
  return base;
}

/** 从消息 content 数组提取文本块拼接（type==='text'）。 */
function textOfContent(content) {
  try {
    if (!Array.isArray(content)) return '';
    let text = '';
    for (const block of content) {
      if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
        text += block.text;
      }
    }
    return text;
  } catch {
    return '';
  }
}

/**
 * 最近用户消息（CONTRACT §6.4 / 任务要求 9）：
 * 自 agent.session.seq-1 向前扫 ≤40 条，取第一条 type==='user/message'
 * 且 data.source.kind==='user' 的消息，拼接其文本块。
 */
function recentUserText(session) {
  try {
    if (!session || typeof session.seq !== 'number' || typeof session.eventAt !== 'function') return '';
    let scanned = 0;
    for (let seq = session.seq - 1; seq >= 0 && scanned < SCAN_MAX_EVENTS; seq--, scanned++) {
      const event = session.eventAt(seq);
      if (!event || typeof event !== 'object') continue;
      if (event.type !== 'user/message') continue;
      const source = event.data && typeof event.data === 'object' ? event.data.source : undefined;
      if (!source || typeof source !== 'object' || source.kind !== 'user') continue;
      return textOfContent(event.data.content);
    }
    return '';
  } catch {
    return '';
  }
}

/** 结构性变化签名：随机事件掷骰命中 / 效果过期 / 情绪分布变化 / 分钟闸推进。 */
function stateSignature(state) {
  try {
    return JSON.stringify([
      state.sleepiness,
      state.dayISO,
      typeof state.dayDraft === 'string' ? state.dayDraft.length : 0,
      state.lastCompressDayISO,
      Object.entries(state.eventLastMinute || {}).sort(),
      (state.activeEffects || []).map((effect) => effect.eventId),
      Object.keys(state.eventLastHit || {}).sort(),
      Object.entries(state.emotions || {}).map(([key, value]) => [key, Math.round(value * 1000)]),
    ]);
  } catch {
    return '';
  }
}

/* ------------------------------------------------------------ 会话状态 */

/** 子代理会话判定（P4b 子代理排除）：header.origin === 'subagent' 或 delegationDepth > 0。 */
function isSubagentSession(session) {
  try {
    if (!session || typeof session !== 'object') return false;
    const header = session.header && typeof session.header === 'object' ? session.header : null;
    if (header && header.origin === 'subagent') return true;
    const depth = header ? Number(header.delegationDepth) : NaN;
    return Number.isFinite(depth) && depth > 0;
  } catch {
    return false;
  }
}

function isWhitelisted(sessionId) {
  try {
    if (typeof sessionId !== 'string' || sessionId === '') return false;
    if (!config || config.enabled !== true) return false;
    if (config.allSessions === true) return true;
    return Array.isArray(config.whitelist) && config.whitelist.includes(sessionId);
  } catch {
    return false;
  }
}

function getSessionState(sessionId) {
  const cached = sessionCache.get(sessionId);
  if (cached) return cached;
  let state = loadSessionState(sessionId);
  if (!state || typeof state !== 'object') state = defaultSessionState(sessionId);
  // 防御：旧 lib 版本或迁移边缘时补齐情绪字段（新 lib 的 sanitize 已保证）。
  if (!state.emotions || typeof state.emotions !== 'object') state.emotions = DEFAULT_EMOTIONS();
  if (!state.lastMoodUpdate || typeof state.lastMoodUpdate !== 'object') state.lastMoodUpdate = { at: 0, reason: '' };
  // SESSION-SCOPED §1 迁移补种：读原始 JSON（未经 sanitize）判定旧文件
  // （sleepinessCfg 缺失），用 config 模板值补入 6 个会话级设置键并一次性落盘。
  try {
    let raw = null;
    try {
      raw = loadJson(sessionFile(sessionId), null);
    } catch {
      raw = null;
    }
    if (raw === null || typeof raw !== 'object' || raw.sleepinessCfg === undefined) {
      if (config && typeof config === 'object') {
        state.sleepinessCfg = config.sleepinessCfg && typeof config.sleepinessCfg === 'object'
          ? { ...config.sleepinessCfg }
          : { drainPerReplyChar: 0.01 };
        state.emotionCategories = Array.isArray(config.emotions?.categories)
          ? config.emotions.categories.map((category) => ({ ...category }))
          : [];
        state.personaEnabled = config.personaEnabled === true;
        state.randomEventsEnabled = config.randomEventsEnabled === true;
        state.randomEvents = Array.isArray(config.randomEvents)
          ? config.randomEvents.map((event) => ({ ...event }))
          : [];
        // 会话级日程类型速率：config.scheduleTypes 深拷贝补入（与其余键同批一次落盘）。
        state.scheduleTypes = Array.isArray(config.scheduleTypes)
          ? config.scheduleTypes.map((type) => ({ ...type }))
          : [];
      }
      sessionCache.set(sessionId, state);
      saveSessionState(sessionId, state);
    } else if (!Array.isArray(state.scheduleTypes) || state.scheduleTypes.length === 0) {
      // 新字段单独缺失（旧文件已有 sleepinessCfg 但无 scheduleTypes）→ 模板补入。
      state.scheduleTypes = Array.isArray(config.scheduleTypes)
        ? config.scheduleTypes.map((type) => ({ ...type }))
        : [];
      sessionCache.set(sessionId, state);
      saveSessionState(sessionId, state);
    }
  } catch (error) {
    recordError(`会话设置迁移补种失败：${errorMessage(error)}`);
  }
  sessionCache.set(sessionId, state);
  return state;
}

/**
 * 日程分类情绪漂移（SCHEDULE-TYPES §2/§4）：当前活动条目在会话级 scheduleTypes
 * 中有非 null emotionBias 时，情绪分布以 0.20/小时混合率向 bias 漂移
 * （系数钳 ≤0.8）；elapsedHours ≤0 不漂移。漂移前的 updatedAt 须由调用方传入。
 */
function applyActivityEmotionDrift(state, now, prevUpdatedAt, sessionId) {
  try {
    const activity = currentActivity(mergedSchedule(sessionId), now, config.timezone);
    if (!activity || activity.kind !== 'item') return;
    // 会话级速率（config.scheduleTypes 仅作模板/兜底）。
    const defs = Array.isArray(state.scheduleTypes) ? state.scheduleTypes
      : (Array.isArray(config.scheduleTypes) ? config.scheduleTypes : []);
    const typeDef = defs.find((def) => def && def.id === activity.item.type);
    if (!typeDef || !typeDef.emotionBias || typeof typeDef.emotionBias !== 'object') return;
    const elapsedHours = (now - prevUpdatedAt) / 3600e3;
    if (!(elapsedHours > 0)) return;
    state.emotions = blendToward(state.emotions, typeDef.emotionBias, Math.min(0.8, 0.20 * elapsedHours));
  } catch (error) {
    recordError(`日程情绪漂移失败：${errorMessage(error)}`);
  }
}

/**
 * 推进后的会话状态视图（advanceEmotions/advanceSleepiness/expireEvents，
 * 不落盘）；返回 state 含 emotions 与 lastMoodUpdate（MOOD-V2 §5.4）。
 * 推进链含日程分类困倦率与情绪漂移（SCHEDULE-TYPES §4）。
 */
function advancedStateView(sessionId) {
  try {
    const base = getSessionState(sessionId);
    const now = Date.now();
    const prevUpdatedAt = Number.isFinite(base.updatedAt) ? base.updatedAt : now;
    // 会话级设置（SESSION-SCOPED §2）：情绪保持时长与困倦参数读会话状态。
    const advM = advanceEmotions(base.emotionCategories, base.emotions, base.updatedAt, now);
    const advE = advanceSleepiness(base, base.sleepinessCfg, mergedSchedule(sessionId), now, config.timezone, base.scheduleTypes);
    let view = {
      ...base,
      emotions: advM.values,
      updatedAt: advM.updatedAt,
      sleepiness: advE.sleepiness,
      sleepinessAt: advE.sleepinessAt,
    };
    // L13：活动情绪漂移先于掷骰（与 provider 路径一致：先漂移，再事件叠加）。
    applyActivityEmotionDrift(view, now, prevUpdatedAt, sessionId);
    // 面板访问同样推进 cron 掷骰（CRON-EVENTS §3 的"状态访问"触发点）；
    // 会话级设置：随机事件开关与列表来自会话状态（SESSION-SCOPED §2）。
    const beforeSig = stateSignature(view);
    const rollView = {
      ...config,
      randomEventsEnabled: view.randomEventsEnabled === true,
      randomEvents: Array.isArray(view.randomEvents) ? view.randomEvents : [],
    };
    view = rollDailyEvents(view, rollView, now, config.timezone);
    view = expireEvents(view, now);
    if (stateSignature(view) !== beforeSig) {
      sessionCache.set(sessionId, view);
      saveSessionState(sessionId, view);
    }
    return view;
  } catch (error) {
    recordError(`状态推进失败：${errorMessage(error)}`);
    return null;
  }
}

/* ---------------------------------------------------------------- 注入 */

/**
 * 系统提示上下文提供函数（CONTRACT §6）：整体 try/catch，
 * 白名单外返回 ''，内部用 renderInjection 组装并写 diagnostics.lastInjection。
 */
function provider(assembly) {
  try {
    const session = assembly && typeof assembly === 'object' && assembly.agent && typeof assembly.agent === 'object'
      ? assembly.agent.session
      : undefined;
    if (!session || typeof session.id !== 'string' || session.id === '') return '';
    // 子代理排除（P4b）：优先级最高，先于白名单。
    if (isSubagentSession(session)) return '';
    const sessionId = session.id;
    if (!isWhitelisted(sessionId)) return '';

    const now = Date.now();
    let state = getSessionState(sessionId);
    // 会话注入开关（/psyche off）：关闭时不注入（白名单仍保留）。
    if (state.injectionEnabled === false) return '';
    const persistedAt = Number.isFinite(state.updatedAt) ? state.updatedAt : now;

    // 1. 时间驱动推进：情绪分布衰减 + 困倦感恢复/消耗（日程分类率）+ 活动情绪漂移。
    //    会话级设置（SESSION-SCOPED §2）：情绪保持时长与困倦参数读会话状态。
    const prevUpdatedAt = Number.isFinite(state.updatedAt) ? state.updatedAt : now;
    const advM = advanceEmotions(state.emotionCategories, state.emotions, state.updatedAt, now);
    state.emotions = advM.values;
    state.updatedAt = advM.updatedAt;
    const advE = advanceSleepiness(state, state.sleepinessCfg, mergedSchedule(sessionId), now, config.timezone, state.scheduleTypes);
    state.sleepiness = advE.sleepiness;
    state.sleepinessAt = advE.sleepinessAt;
    applyActivityEmotionDrift(state, now, prevUpdatedAt, sessionId);

    // 2. 情节记忆天切换（当日一次）：草稿压缩/丢弃 + 遗忘批压缩（llm 经模块级 toolCtx）。
    rotateEpisodicDay(toolCtx, sessionId, state, now);

    // 3. 随机事件掷骰 + 效果过期 —— 命中/过期视为结构性变化；
    //    会话级设置：随机事件开关与列表来自会话状态（SESSION-SCOPED §2）。
    const before = stateSignature(state);
    const rollView = {
      ...config,
      randomEventsEnabled: state.randomEventsEnabled === true,
      randomEvents: Array.isArray(state.randomEvents) ? state.randomEvents : [],
    };
    state = rollDailyEvents(state, rollView, now, config.timezone);
    state = expireEvents(state, now);
    const structural = before !== stateSignature(state);

    // 4. 最近用户消息（≤40 条向前扫描）。
    const userText = recentUserText(session);

    // 5. 记忆召回（debounce：仅当超过 recallDebounceMinutes 才更新 lastRecalledAt）。
    let recalled = [];
    if (config.memory && config.memory.enabled === true) {
      const debounceMinutes = clamp(Number(config.memory.recallDebounceMinutes) || 30, 1, 1440);
      const due = !Number.isFinite(state.lastRecallAt) || now - state.lastRecallAt >= debounceMinutes * 60_000;
      const result = recall(state.memories, userText, now, config.memory);
      recalled = result.picked;
      if (due) {
        state.memories = result.memories;
        state.lastRecallAt = now;
      }
    }

    // 6. 情节记忆召回（EPISODIC-MEMORY §4）：命中详情段 + 常驻段由 lib renderInjection 渲染。
    let recalledEpisodes = [];
    if (state.episodic && state.episodic.enabled === true && userText !== '') {
      try {
        const epiResult = recallEpisodes(state.episodes, userText, now, state.episodic);
        recalledEpisodes = Array.isArray(epiResult) ? epiResult : [];
      } catch (error) {
        recordError(`情节记忆召回失败：${errorMessage(error)}`);
      }
    }

    // 缓存永远保持最新（写盘按下面第 8 条规则，避免每步写盘）。
    sessionCache.set(sessionId, state);

    // 7. 组装注入块并记录诊断（MOOD-V2：心情行由 lib 内部按 emotions 渲染；
    //    PERSONA-HARDEN：人格段作为 parts 第一位传入，占预算 ≤50%；
    //    会话人格优先，未设置时回退全局 config.persona；情节记忆两段由 lib 渲染）。
    const injection = renderInjection(
      state,
      config,
      mergedSchedule(sessionId),
      state.emotionCategories,
      state.memories,
      now,
      config.timezone,
      recalled,
      state.personaEnabled === true
        ? ((typeof state.persona === 'string' && state.persona.trim()) || config.persona)
        : '',
      state.episodes,
      recalledEpisodes,
    );
    diagnostics.lastInjection[sessionId] = {
      at: Date.now(), // 诊断时间戳使用真实时间（与 recordError/recordTool 一致）。
      chars: [...injection].length,
      text: injection, // 完整注入文本（注入本身 ≤ budgetChars，无需截断）。
      recalled: recalled.map((memory) => ({
        id: memory && typeof memory.id === 'string' ? memory.id : '',
        text: [...String((memory && memory.text) ?? '')].slice(0, 80).join(''),
        importance: memory && Number.isFinite(memory.importance) ? memory.importance : 0,
      })), // 本次注入实际召回的记忆（面板展示用）。
    };

    // 8. 防重复写盘（任务要求 10）：仅超过 60s 或发生结构性变化时落盘。
    if (structural || now - persistedAt > PERSIST_MIN_INTERVAL_MS) {
      saveSessionState(sessionId, state);
    }
    return injection;
  } catch (error) {
    log(`provider failed: ${errorMessage(error)}`);
    return '';
  }
}

/* ---------------------------------------------------------------- 工具 */

/** 生成日程变更的中文摘要（含条目明细与逐条错误）。 */
function buildScheduleSummary(action, cleaned, result, oldItems) {
  const verb = action === 'add' ? '已添加' : action === 'update' ? '已更新' : '已删除';
  const lines = [];
  if (action === 'remove') {
    lines.push(`${verb} ${result.changed} 条日程`);
    for (const entry of cleaned) {
      const found = oldItems.find((item) => item.id === entry.id);
      if (found) lines.push(formatItem(found));
    }
  } else {
    const labels = cleaned.map((entry) => {
      if (action === 'update') {
        const found = oldItems.find((item) => item.id === entry.id);
        return formatItem({ ...(found || {}), ...entry });
      }
      return formatItem(entry);
    });
    if (labels.length > 0) lines.push(`${verb}：${labels.join('；')}`);
    else lines.push(`${verb} ${result.changed} 条日程`);
  }
  for (const error of result.errors) lines.push(error);
  if (lines.length === 0) lines.push('没有发生任何变更');
  return lines.join('；');
}

const scheduleSetTool = {
  name: 'psyche_schedule_set',
  description: '添加、修改或删除日程（作息表）。默认（scope=session）只改当前会话的专属日程，不影响其他会话；scope=global 会修改所有会话共享的全局主日程，仅在用户明确要求时使用。date 支持今天起未来一年内的任意日期，可一次批量添加多条；weekday 1-7 表示每周循环。type 七类：normal 其他 / sleep 睡眠 / rest 休息 / work 工作 / sport 运动 / social 社交 / leisure 娱乐——睡眠与休息降低困倦感，工作/运动/社交/娱乐增加困倦感，各类别还会让情绪向对应状态缓慢漂移。',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['add', 'update', 'remove'], description: '操作类型' },
      scope: { type: 'string', enum: ['session', 'global'], description: 'session=写入当前会话专属日程（默认）；global=修改所有会话共享的主日程，仅当用户明确要求时使用' },
      entries: {
        type: 'array',
        description: '要处理的日程条目列表',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'update/remove 时必填' },
            title: { type: 'string', description: '事项名称，1-100字' },
            weekday: { type: 'integer', minimum: 1, maximum: 7, description: '星期，1=周一…7=周日，与 date 二选一' },
            date: { type: 'string', description: '日期 YYYY-MM-DD，与 weekday 二选一' },
            start: { type: 'string', description: '开始时间 HH:mm' },
            end: { type: 'string', description: '结束时间 HH:mm' },
            type: { type: 'string', enum: ['normal', 'sleep', 'rest', 'work', 'sport', 'social', 'leisure'], description: '日程类型：normal 其他 / sleep 睡眠 / rest 休息 / work 工作 / sport 运动 / social 社交 / leisure 娱乐' },
            note: { type: 'string', description: '备注，可选' },
          },
          required: ['title', 'start', 'end'],
        },
      },
    },
    required: ['action', 'entries'],
    additionalProperties: false,
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        summary: { type: 'string' },
      },
      required: ['ok', 'summary'],
    },
    render: (_args, value) => [{ type: 'text', text: value.summary }],
  },
  async execute(args) {
    try {
      const action = args && typeof args === 'object' ? args.action : undefined;
      const rawEntries = args && typeof args === 'object' ? args.entries : undefined;
      if (action !== 'add' && action !== 'update' && action !== 'remove') {
        return { ok: false, summary: 'action 必须是 add、update 或 remove' };
      }
      if (!Array.isArray(rawEntries) || rawEntries.length === 0) {
        return { ok: false, summary: 'entries 必须是非空数组' };
      }
      if (rawEntries.length > MAX_TOOL_ENTRIES) {
        return { ok: false, summary: `一次最多处理 ${MAX_TOOL_ENTRIES} 条日程` };
      }
      const errors = [];
      const cleaned = [];
      for (const raw of rawEntries) {
        if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
          errors.push('条目必须是对象');
          continue;
        }
        if (action === 'remove') {
          if (typeof raw.id !== 'string' || raw.id === '') {
            errors.push('删除日程必须提供 id');
            continue;
          }
          cleaned.push({ id: raw.id });
          continue;
        }
        const result = validateEntry(raw, action === 'update', { now: Date.now(), timezone: config.timezone });
        if (!result.ok) {
          errors.push(result.error || '条目无效');
          continue;
        }
        cleaned.push(result.entry);
      }
      if (errors.length > 0) return { ok: false, summary: errors.join('；') };
      if (cleaned.length === 0) return { ok: false, summary: '没有可处理的条目' };

      const scope = args && typeof args === 'object' && args.scope === 'global' ? 'global' : 'session';
      let summary;
      if (scope === 'global') {
        // 全局主日程（受控）：与调用会话无关，仅 when 白名单门控保证可见性。
        const oldItems = scheduleItems();
        const result = applySchedule(oldItems, action, cleaned);
        const next = { version: 1, items: result.items };
        if (!saveSchedule(next)) {
          return { ok: false, summary: '日程保存失败，请稍后再试' };
        }
        schedule = next; // 更新内存缓存
        summary = `已写入全局日程（所有会话共享，仅因用户明确要求执行）：${buildScheduleSummary(action, cleaned, result, oldItems)}`;
      } else {
        // 写入当前会话子表（主/子日程：默认只改自己的专属日程）。
        const sessionId = toolSessionId;
        if (sessionId === '') return { ok: false, summary: '无法确定当前会话，请稍后重试' };
        const state = getSessionState(sessionId);
        if (!Array.isArray(state.scheduleItems)) state.scheduleItems = [];
        const oldItems = state.scheduleItems;
        const result = applySchedule(oldItems, action, cleaned);
        state.scheduleItems = result.items;
        state.updatedAt = Date.now();
        if (!saveSessionState(sessionId, state)) {
          return { ok: false, summary: '日程保存失败，请稍后再试' };
        }
        sessionCache.set(sessionId, state);
        summary = `已写入本会话专属日程：${buildScheduleSummary(action, cleaned, result, oldItems)}`;
      }
      recordTool(toolSessionId, `schedule:${action}`, summary);
      return { ok: true, summary };
    } catch (error) {
      recordError(`psyche_schedule_set 执行失败：${errorMessage(error)}`);
      return { ok: false, summary: `操作失败：${errorMessage(error)}` };
    }
  },
};

const scheduleQueryTool = {
  name: 'psyche_schedule_query',
  description: '查询日程安排（作息表）。缺省返回合并视图（所有会话共享的主日程 + 本会话专属日程）；scope=session 只查本会话专属日程；scope=global 只查全局主日程。可以按今天、明天、本周或全部范围查看。',
  parameters: {
    type: 'object',
    properties: {
      range: { type: 'string', enum: ['today', 'tomorrow', 'week', 'all'], description: '查询范围，默认 week' },
      scope: { type: 'string', enum: ['session', 'global'], description: 'session=仅本会话专属日程；global=仅全局主日程；缺省=合并视图' },
    },
    additionalProperties: false,
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        summary: { type: 'string' },
      },
      required: ['ok', 'summary'],
    },
    render: (_args, value) => [{ type: 'text', text: value.summary }],
  },
  async execute(args) {
    try {
      const range = args && typeof args === 'object' && ['today', 'tomorrow', 'week', 'all'].includes(args.range)
        ? args.range
        : 'week';
      const scope = args && typeof args === 'object' && ['session', 'global'].includes(args.scope) ? args.scope : 'merged';
      let items;
      if (scope === 'global') {
        items = scheduleItems();
      } else {
        const sessionId = toolSessionId;
        if (sessionId === '') return { ok: false, summary: '无法确定当前会话，请稍后重试' };
        const sessionState = getSessionState(sessionId);
        items = scope === 'session'
          ? (Array.isArray(sessionState.scheduleItems) ? sessionState.scheduleItems : [])
          : mergedSchedule(sessionId);
      }
      let summary = formatScheduleText(items, range, Date.now(), config.timezone);
      if (summary.trim() === '') summary = '当前没有任何日程安排。';
      return { ok: true, summary };
    } catch (error) {
      recordError(`psyche_schedule_query 执行失败：${errorMessage(error)}`);
      return { ok: false, summary: `查询失败：${errorMessage(error)}` };
    }
  },
};

/* ------------------------------------------------ 情节记忆（EPISODIC-MEMORY） */

/** 情节记忆配置默认值（会话级 state.episodic）。 */
const EPISODIC_DEFAULTS = {
  enabled: true,
  threshold: 800,
  maxDayChars: 2000,
  maxTotalChars: 4000,
  tauDays: 30,
  minRatio: 0.1,
};

/** 距今天数（非负整数；dayISO 非法回 0）。 */
function daysBetween(dayISO, todayISO) {
  try {
    const a = Date.parse(`${dayISO}T00:00:00`);
    const b = Date.parse(`${todayISO}T00:00:00`);
    if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
    return Math.max(0, Math.round((b - a) / 86400e3));
  } catch {
    return 0;
  }
}

/** 天切换压缩（fire-and-forget）：草稿 ≥ threshold → 模型压缩成 episode；失败丢弃草稿记 errors。 */
function compressDayDraft(ctx, sessionId, draft, dayISO) {
  try {
    if (!ctx.llm) {
      recordError('情节记忆压缩未执行：llm 不可用');
      return;
    }
    const state = getSessionState(sessionId);
    const epi = state.episodic && typeof state.episodic === 'object' ? state.episodic : EPISODIC_DEFAULTS;
    const selection = pickModel(undefined, config.memory);
    const prompt = '你是对话记录的整理者。把下面这一段当天对话压缩成情节记忆，输出严格 JSON：'
      + '{"text":"摘要（≤' + epi.maxDayChars + '字）","detail":"详情（≤2000字，保留关键细节与原文片段）","keywords":["关键词1","关键词2"]}（关键词 ≤20 个）。';
    const messages = [
      { role: 'system', content: [{ type: 'text', text: prompt }] },
      { role: 'user', content: [{ type: 'text', text: draft }] },
    ];
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30_000);
    streamText(ctx.llm, selection, messages, controller.signal)
      .then((text) => {
        clearTimeout(timer);
        try {
          const cleaned = stripFences(typeof text === 'string' ? text : '');
          const start = cleaned.indexOf('{');
          const end = cleaned.lastIndexOf('}');
          if (start === -1 || end <= start) throw new Error('非 JSON');
          const obj = JSON.parse(cleaned.slice(start, end + 1));
          const fresh = getSessionState(sessionId);
          if (!Array.isArray(fresh.episodes)) fresh.episodes = [];
          const summary = typeof obj.text === 'string' ? [...obj.text].slice(0, epi.maxDayChars).join('') : '';
          if (summary.trim() === '') throw new Error('摘要为空');
          const detail = typeof obj.detail === 'string' ? [...obj.detail].slice(0, 4000).join('') : summary;
          const keywords = (Array.isArray(obj.keywords) ? obj.keywords : [])
            .filter((k) => typeof k === 'string' && k.trim() !== '')
            .map((k) => [...k.trim()].slice(0, 50).join(''))
            .slice(0, 20);
          const nowMs = Date.now();
          fresh.episodes.unshift({
            id: crypto.randomUUID(),
            dayISO,
            text: summary,
            detail,
            keywords,
            origChars: [...draft].length,
            createdAt: nowMs,
            updatedAt: nowMs,
            lastRecalledAt: 0,
          });
          if (fresh.episodes.length > 365) fresh.episodes = fresh.episodes.slice(0, 365);
          fresh.dayDraft = '';
          sessionCache.set(sessionId, fresh);
          saveSessionState(sessionId, fresh);
        } catch (error) {
          recordError(`情节记忆压缩解析失败（草稿已丢弃）：${errorMessage(error)}`);
        }
      })
      .catch((error) => {
        clearTimeout(timer);
        recordError(`情节记忆压缩失败（草稿已丢弃）：${errorMessage(error)}`);
      });
  } catch (error) {
    recordError(`情节记忆压缩失败：${errorMessage(error)}`);
  }
}

/** 遗忘批压缩（同日一次）：旧摘要超预算 1.2× 的条目一次模型调用批量重压缩；失败保持原文。 */
function maybeForgetCompress(ctx, sessionId, state, todayISO) {
  try {
    if (typeof state.lastCompressDayISO === 'string' && state.lastCompressDayISO === todayISO) return;
    const epi = state.episodic && typeof state.episodic === 'object' ? state.episodic : EPISODIC_DEFAULTS;
    state.lastCompressDayISO = todayISO;
    if (epi.enabled !== true || !ctx.llm) return;
    const episodes = Array.isArray(state.episodes) ? state.episodes : [];
    const batch = [];
    for (const episode of episodes) {
      const n = daysBetween(episode.dayISO, todayISO);
      const budget = episodeBudget(Number(episode.origChars) || epi.threshold, n, epi);
      if ([...String(episode.text ?? '')].length > budget * 1.2) batch.push({ episode, budget });
      if (batch.length >= 20) break;
    }
    if (batch.length === 0) return;
    const prompt = '你是记忆管理员。下列情节记忆随天数增长需要按目标字数压缩（信息粒度衰减，保留要点）。'
      + '输入为 JSON 数组 [{"id":"...","text":"旧摘要","target":目标字数}]，'
      + '输出严格 JSON 数组 [{"id":"...","text":"新摘要","detail":"更新后的详情（≤2000字）"}]，保持 id 一一对应。';
    const messages = [
      { role: 'system', content: [{ type: 'text', text: prompt }] },
      {
        role: 'user',
        content: [{
          type: 'text',
          text: JSON.stringify(batch.map(({ episode, budget }) => ({ id: episode.id, text: episode.text, target: budget }))),
        }],
      },
    ];
    const selection = pickModel(undefined, config.memory);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30_000);
    streamText(ctx.llm, selection, messages, controller.signal)
      .then((text) => {
        clearTimeout(timer);
        try {
          const cleaned = stripFences(typeof text === 'string' ? text : '');
          const start = cleaned.indexOf('[');
          const end = cleaned.lastIndexOf(']');
          if (start === -1 || end <= start) throw new Error('非 JSON 数组');
          const rows = JSON.parse(cleaned.slice(start, end + 1));
          if (!Array.isArray(rows)) throw new Error('非数组');
          const fresh = getSessionState(sessionId);
          if (!Array.isArray(fresh.episodes)) return;
          const nowMs = Date.now();
          for (const row of rows) {
            if (!row || typeof row !== 'object' || typeof row.id !== 'string') continue;
            const index = fresh.episodes.findIndex((e) => e.id === row.id);
            if (index === -1) continue;
            const budget = episodeBudget(Number(fresh.episodes[index].origChars) || epi.threshold, daysBetween(fresh.episodes[index].dayISO, todayISO), epi);
            if (typeof row.text === 'string' && row.text.trim() !== '') {
              fresh.episodes[index].text = [...row.text].slice(0, Math.max(budget, 100)).join('');
            }
            if (typeof row.detail === 'string' && row.detail.trim() !== '') {
              fresh.episodes[index].detail = [...row.detail].slice(0, 4000).join('');
            }
            fresh.episodes[index].updatedAt = nowMs;
          }
          sessionCache.set(sessionId, fresh);
          saveSessionState(sessionId, fresh);
        } catch (error) {
          recordError(`遗忘批压缩解析失败（保持原文）：${errorMessage(error)}`);
        }
      })
      .catch((error) => {
        clearTimeout(timer);
        recordError(`遗忘批压缩失败（保持原文）：${errorMessage(error)}`);
      });
  } catch (error) {
    recordError(`遗忘批压缩失败：${errorMessage(error)}`);
  }
}

/** 天切换/遗忘压缩（provider 同步段）：草稿压缩/丢弃按天，遗忘批压缩按 lastCompressDayISO 日闸。 */
function rotateEpisodicDay(ctx, sessionId, state, now) {
  try {
    const epi = state.episodic && typeof state.episodic === 'object' ? state.episodic : EPISODIC_DEFAULTS;
    const todayISO = timeInZone(now, config.timezone).dateISO;
    const prevDayISO = typeof state.dayISO === 'string' && state.dayISO !== '' ? state.dayISO : '';
    if (prevDayISO !== todayISO) {
      const draft = typeof state.dayDraft === 'string' ? state.dayDraft : '';
      const draftDay = prevDayISO !== '' ? prevDayISO : todayISO;
      if (draft !== '') {
        if (epi.enabled === true && [...draft].length >= (Number(epi.threshold) || 800)) {
          compressDayDraft(ctx, sessionId, draft, draftDay);
        }
        // 不足阈值或关闭 → 丢弃草稿。
        state.dayDraft = '';
      }
      state.dayISO = todayISO;
    }
    // 遗忘批压缩：独立日闸（lastCompressDayISO ≠ 今天 → 当日最多一次），与天切换解耦。
    maybeForgetCompress(ctx, sessionId, state, todayISO);
  } catch (error) {
    recordError(`情节记忆天切换失败：${errorMessage(error)}`);
  }
}

/* ------------------------------------------------ 随机事件工具（CRON-EVENTS 补充） */

/** 校验单个事件条目（partial=update：id 必填、其余缺省保留）。 */
function validateEventEntry(raw, partial) {
  const problems = [];
  const result = {};
  const has = (key) => raw[key] !== undefined && raw[key] !== null;
  if (has('id')) {
    if (typeof raw.id !== 'string' || raw.id.trim() === '') problems.push('id 必须是非空字符串');
    else result.id = raw.id.trim();
  } else if (partial) problems.push('update 必须提供 id');
  if (has('name')) {
    const name = typeof raw.name === 'string' ? raw.name.trim() : '';
    if (name === '') problems.push('name 不能为空');
    else if ([...name].length > 50) problems.push('name 不能超过 50 字');
    else result.name = name;
  } else if (!partial) problems.push('缺少 name');
  if (has('text')) {
    const text = typeof raw.text === 'string' ? raw.text.trim() : '';
    if ([...text].length > 200) problems.push('text 不能超过 200 字');
    else result.text = text;
  } else if (!partial) problems.push('缺少 text');
  if (has('cron')) {
    const cron = typeof raw.cron === 'string' ? raw.cron.trim() : '';
    if (cron === '' || parseCron(cron) === null) problems.push('cron 无效（字段序：分钟 小时 星期 日期 月份）');
    else result.cron = cron;
  } else if (!partial) problems.push('缺少 cron');
  if (has('probability')) {
    const p = Number(raw.probability);
    if (!Number.isFinite(p) || p < 0 || p > 1) problems.push('probability 必须在 0..1 之间');
    else result.probability = p;
  }
  if (has('cooldownDays')) {
    const v = Number(raw.cooldownDays);
    if (!Number.isFinite(v) || v < 0 || v > 30) problems.push('cooldownDays 必须在 0..30 之间');
    else result.cooldownDays = v;
  }
  if (has('durationMinutes')) {
    const v = Number(raw.durationMinutes);
    if (!Number.isFinite(v) || v < 1 || v > 1440) problems.push('durationMinutes 必须在 1..1440 之间');
    else result.durationMinutes = v;
  }
  if (has('sleepinessDelta')) {
    const v = Number(raw.sleepinessDelta);
    if (!Number.isFinite(v) || Math.abs(v) > 50) problems.push('sleepinessDelta 必须在 ±50 之间（正向=更困）');
    else result.sleepinessDelta = v;
  }
  if (has('emotionDeltas')) {
    const deltas = raw.emotionDeltas;
    if (deltas === null || typeof deltas !== 'object' || Array.isArray(deltas)) {
      problems.push('emotionDeltas 必须是对象');
    } else {
      const clean = {};
      let bad = false;
      for (const [key, value] of Object.entries(deltas)) {
        const v = Number(value);
        if (!Number.isFinite(v) || Math.abs(v) > 0.5) { bad = true; break; }
        clean[key] = v;
      }
      if (bad) problems.push('emotionDeltas 每值必须在 ±0.5 之间');
      else result.emotionDeltas = clean;
    }
  }
  if (has('exclusiveGroup')) {
    const group = typeof raw.exclusiveGroup === 'string' ? raw.exclusiveGroup.trim() : '';
    if ([...group].length > 50) problems.push('exclusiveGroup 不能超过 50 字');
    else result.exclusiveGroup = group;
  }
  if (problems.length > 0) return { ok: false, error: problems.join('；') };
  return { ok: true, entry: result };
}

const EVENT_DEFAULTS = {
  name: '',
  text: '',
  cron: '0 9 * * *',
  probability: 0.5,
  cooldownDays: DEFAULT_EVENT_VALUES.cooldownDays,
  durationMinutes: DEFAULT_EVENT_VALUES.durationMinutes,
  sleepinessDelta: 0,
  emotionDeltas: {},
  exclusiveGroup: '',
};

function describeEvent(event) {
  const probability = Math.round((Number(event.probability) || 0) * 100);
  const parts = [`「${event.name}」${event.cron} · 概率 ${probability}%`];
  if (event.exclusiveGroup) parts.push(`互斥组 ${event.exclusiveGroup}`);
  const delta = Number(event.sleepinessDelta) || 0;
  if (delta !== 0) parts.push(`困倦感 ${delta > 0 ? '+' : ''}${delta}`);
  const deltas = event.emotionDeltas && typeof event.emotionDeltas === 'object' ? event.emotionDeltas : {};
  const deltaText = Object.entries(deltas)
    .filter(([, v]) => Number.isFinite(Number(v)) && Number(v) !== 0)
    .map(([key, v]) => `${EMOTION_NAMES[key] || key}${Number(v) > 0 ? '+' : ''}${Math.round(Number(v) * 100)}%`)
    .join('、');
  if (deltaText !== '') parts.push(`情绪 ${deltaText}`);
  return parts.join(' · ');
}

const eventSetTool = {
  name: 'psyche_event_set',
  description: '添加、修改或删除本会话的随机事件（定时心情事件）。cron 五个字段顺序为「分钟 小时 星期 日期 月份」（星期 1=周一…7=周日，各字段 AND 语义，星期与日期/月份只能设置一侧，支持 *、单值、逗号列表、范围与步进）；cron 决定何时掷骰，probability（0..1）决定该时刻是否发生，同一互斥组内各事件概率之和不能超过 1。',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['add', 'update', 'remove'], description: '操作类型' },
      entries: {
        type: 'array',
        description: '要处理的事件条目列表',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'update/remove 时必填' },
            name: { type: 'string', description: '事件名称，1-50字' },
            text: { type: 'string', description: '事件文案，≤200字' },
            cron: { type: 'string', description: '定时表达式，字段序：分钟 小时 星期 日期 月份，如 0 9 * * * 表示每天 9 点' },
            probability: { type: 'number', description: '匹配时刻的发生概率 0..1，默认 0.5' },
            cooldownDays: { type: 'number', description: '冷却天数 0..30，默认 0' },
            durationMinutes: { type: 'number', description: '生效时长（分钟）1..1440，默认 60' },
            sleepinessDelta: { type: 'number', description: '对困倦感的影响 ±50（正向=更困），默认 0' },
            emotionDeltas: { type: 'object', description: '对情绪分布的影响（百分比点，每值 ±0.5），如 {"joy":0.1}' },
            exclusiveGroup: { type: 'string', description: '互斥组名（同组概率之和 ≤1），≤50字' },
          },
          required: ['name', 'text', 'cron'],
        },
      },
    },
    required: ['action', 'entries'],
    additionalProperties: false,
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        summary: { type: 'string' },
      },
      required: ['ok', 'summary'],
    },
    render: (_args, value) => [{ type: 'text', text: value.summary }],
  },
  async execute(args) {
    try {
      const action = args && typeof args === 'object' ? args.action : undefined;
      const rawEntries = args && typeof args === 'object' ? args.entries : undefined;
      if (action !== 'add' && action !== 'update' && action !== 'remove') {
        return { ok: false, summary: 'action 必须是 add、update 或 remove' };
      }
      if (!Array.isArray(rawEntries) || rawEntries.length === 0) {
        return { ok: false, summary: 'entries 必须是非空数组' };
      }
      if (rawEntries.length > 50) {
        return { ok: false, summary: '一次最多处理 50 个事件' };
      }
      const problems = [];
      const cleaned = [];
      for (const raw of rawEntries) {
        if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
          problems.push('条目必须是对象');
          continue;
        }
        if (action === 'remove') {
          if (typeof raw.id !== 'string' || raw.id === '') {
            problems.push('删除事件必须提供 id');
            continue;
          }
          cleaned.push({ id: raw.id });
          continue;
        }
        const v = validateEventEntry(raw, action === 'update');
        if (!v.ok) {
          problems.push(v.error);
          continue;
        }
        cleaned.push(v.entry);
      }
      if (problems.length > 0) return { ok: false, summary: problems.join('；') };
      if (cleaned.length === 0) return { ok: false, summary: '没有可处理的条目' };

      // H2：会话级随机事件——写入当前会话状态，与日程工具同口径。
      const sessionId = toolSessionId;
      if (sessionId === '') return { ok: false, summary: '无法确定当前会话，请稍后重试' };
      const state = getSessionState(sessionId);
      const current = Array.isArray(state.randomEvents) ? state.randomEvents : [];
      let items = current.slice();
      const done = [];
      let removed = 0;
      for (const entry of cleaned) {
        if (action === 'add') {
          if (items.length >= 50) {
            problems.push('事件总数已达上限 50');
            continue;
          }
          const item = { ...EVENT_DEFAULTS, ...entry, id: crypto.randomUUID() };
          items.push(item);
          done.push(item);
        } else if (action === 'update') {
          const index = items.findIndex((item) => item && item.id === entry.id);
          if (index === -1) {
            problems.push(`找不到事件 ${entry.id}`);
            continue;
          }
          items[index] = { ...items[index], ...entry };
          done.push(items[index]);
        } else {
          const before = items.length;
          items = items.filter((item) => item && item.id !== entry.id);
          if (items.length === before) problems.push(`找不到事件 ${entry.id}`);
          else removed += 1;
        }
      }

      // 组和硬校验（CRON-EVENTS 补充）：超 1 整批拒绝，绝不部分写入。
      try {
        const group = validateEventGroups(items);
        if (group && group.ok === false) {
          return { ok: false, summary: group.error || '随机事件互斥组概率和超过 1' };
        }
      } catch (error) {
        recordError(`事件组校验失败：${errorMessage(error)}`);
      }

      state.randomEvents = items;
      state.updatedAt = Date.now();
      if (!saveSessionState(sessionId, state)) {
        return { ok: false, summary: '事件保存失败，请稍后再试' };
      }
      sessionCache.set(sessionId, state);

      const verb = action === 'add' ? '已添加' : action === 'update' ? '已更新' : '已删除';
      const lines = [];
      if (action === 'remove') {
        lines.push(`${verb} ${removed} 个事件`);
      } else if (done.length > 0) {
        lines.push(`${verb} ${done.length} 个事件：${done.map(describeEvent).join('；')}`);
      }
      for (const problem of problems) lines.push(problem);
      if (lines.length === 0) lines.push('没有发生任何变更');
      const summary = `已写入本会话随机事件：${lines.join('；')}`;
      recordTool(toolSessionId, `event:${action}`, summary);
      return { ok: true, summary };
    } catch (error) {
      recordError(`psyche_event_set 执行失败：${errorMessage(error)}`);
      return { ok: false, summary: `操作失败：${errorMessage(error)}` };
    }
  },
};

const eventQueryTool = {
  name: 'psyche_event_query',
  description: '查看本会话已配置的随机事件（定时心情事件）列表与随机事件开关状态。cron 字段序为「分钟 小时 星期 日期 月份」（星期与日期/月份只能设置一侧，各字段 AND 语义）；cron 决定何时掷骰，probability 决定该时刻是否发生。',
  parameters: {
    type: 'object',
    properties: {},
    additionalProperties: false,
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        summary: { type: 'string' },
      },
      required: ['ok', 'summary'],
    },
    render: (_args, value) => [{ type: 'text', text: value.summary }],
  },
  async execute() {
    try {
      const sessionId = toolSessionId;
      if (sessionId === '') return { ok: false, summary: '无法确定当前会话，请稍后重试' };
      const state = getSessionState(sessionId);
      const events = Array.isArray(state.randomEvents) ? state.randomEvents : [];
      const lines = [`随机事件${state.randomEventsEnabled === true ? '已开启' : '已关闭'}，共 ${events.length} 个：`];
      for (const event of events) lines.push(`- ${describeEvent(event)}`);
      if (events.length === 0) lines.push('（暂无事件。）');
      return { ok: true, summary: lines.join('\n') };
    } catch (error) {
      recordError(`psyche_event_query 执行失败：${errorMessage(error)}`);
      return { ok: false, summary: `查询失败：${errorMessage(error)}` };
    }
  },
};

/* ------------------------------------------------ 配置工具（模型可调安全字段） */

/** psyche_config_set 允许修改的键（白名单/allSessions 不在内——只能面板管理）。 */
const CONFIG_ALLOWED_KEYS = [
  'persona',
  'personaEnabled',
  'timezone',
  'budgetChars',
  'refreshMinutes',
  'sleepinessCfg',
  'scheduleTypes',
  'randomEventsEnabled',
  'emotions',
  'memory',
];

/** 会话级键（scope=session 时写入当前会话状态；scope=template 时写全局模板）。 */
const SESSION_SCOPED_CONFIG_KEYS = [
  'persona',
  'personaEnabled',
  'sleepinessCfg',
  'scheduleTypes',
  'randomEventsEnabled',
  'randomEvents',
  'emotionCategories',
];

/** 会话级设置写入（config_set scope=session）：返回错误说明或空串（成功）。 */
function applySessionScopedConfigPatch(state, patch) {
  for (const key of Object.keys(patch)) {
    const value = patch[key];
    if (key === 'persona' && typeof value === 'string') {
      state.persona = [...value.trim()].slice(0, 2000).join('');
    } else if (key === 'personaEnabled' && typeof value === 'boolean') {
      state.personaEnabled = value;
    } else if (key === 'sleepinessCfg' && value !== null && typeof value === 'object' && !Array.isArray(value)) {
      const clean = sanitizeSleepinessCfg(value);
      if (typeof value.idlePerHour === 'number' && Number.isFinite(value.idlePerHour)) {
        clean.idlePerHour = clamp(value.idlePerHour, 0, 20);
      }
      state.sleepinessCfg = clean;
    } else if (key === 'scheduleTypes' && Array.isArray(value)) {
      const current = Array.isArray(state.scheduleTypes) ? state.scheduleTypes : [];
      const merged = current.map((type) => ({ ...type }));
      for (const incoming of value) {
        if (incoming === null || typeof incoming !== 'object' || Array.isArray(incoming) || typeof incoming.id !== 'string' || incoming.id === '') {
          return 'scheduleTypes 条目必须是含 id 的对象';
        }
        const index = merged.findIndex((type) => type.id === incoming.id);
        if (index === -1) merged.push({ ...incoming });
        else merged[index] = { ...merged[index], ...incoming };
      }
      state.scheduleTypes = sanitizeScheduleTypes(merged);
    } else if (key === 'randomEventsEnabled' && typeof value === 'boolean') {
      state.randomEventsEnabled = value;
    } else if (key === 'randomEvents' && Array.isArray(value)) {
      if (value.length > 50) return 'randomEvents 不能超过 50 个';
      for (const event of value) {
        if (event === null || typeof event !== 'object' || Array.isArray(event)) return 'randomEvents 条目必须是对象';
        if (typeof event.id !== 'string' || event.id.trim() === '') return 'randomEvents 条目缺少 id';
        if (typeof event.name !== 'string' || event.name.trim() === '') return 'randomEvents 条目缺少 name';
        if (typeof event.text !== 'string' || event.text.trim() === '') return `randomEvents 条目「${event.name}」缺少 text`;
        if (typeof event.cron === 'string' && event.cron.trim() !== '' && parseCron(event.cron.trim()) === null) {
          return `randomEvents 条目「${event.name}」的 cron 无效`;
        }
      }
      try {
        const group = validateEventGroups(value);
        if (group && group.ok === false) return group.error || '随机事件互斥组配置无效';
      } catch (error) {
        recordError(`事件组校验失败：${errorMessage(error)}`);
      }
      state.randomEvents = sanitizeEvents(value);
    } else if (key === 'emotionCategories') {
      state.emotionCategories = sanitizeEmotionConfig({ categories: value }).categories;
    } else {
      return `未知会话键：${key}`;
    }
  }
  state.updatedAt = Date.now();
  return '';
}

const configSetTool = {
  name: 'psyche_config_set',
  description: '修改自己的心理状态全局设置（仅限安全字段）。可修改：人格提示词与开关（新会话模板/默认值）、时区、注入预算、随机事件开关与列表（新会话模板）、情绪自动更新（开关与混合比）与每类情绪保持时长（新会话模板）、记忆参数、困倦参数（新会话模板）、日程类型速率 scheduleTypes（新会话模板，按类型 id 配置每时困倦增减与情绪偏向）。注意：这些设置只作为新会话的默认值，已有会话的设置按会话独立、不受影响；会话白名单只能由用户自己在设置面板管理，本工具不能修改。',
  parameters: {
    type: 'object',
    properties: {
      scope: {
        type: 'string',
        enum: ['session', 'template'],
        description: 'session=写入当前会话自己的设置（默认；persona/personaEnabled/sleepinessCfg/scheduleTypes/randomEvents*/emotionCategories 写入本会话，其余键仍写全局）；template=全部写入全局模板（仅作为新会话默认值）',
      },
      patch: {
        type: 'object',
        description: '要修改的配置字段（persona/personaEnabled/timezone/budgetChars/refreshMinutes/randomEvents*/emotions/memory/sleepinessCfg/scheduleTypes/emotionCategories；sleepinessCfg=困倦感速率（drainPerReplyChar 每字消耗、idlePerHour 空闲每小时增长 0..20），scheduleTypes=日程类型速率（按类型 id 的每时困倦增减与情绪偏向），memory 含 episodic 模板字段（情节记忆：enabled/threshold/maxDayChars/maxTotalChars/tauDays/minRatio）；未知键会被忽略并在结果中提示）',
      },
    },
    required: ['patch'],
    additionalProperties: false,
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        summary: { type: 'string' },
      },
      required: ['ok', 'summary'],
    },
    render: (_args, value) => [{ type: 'text', text: value.summary }],
  },
  async execute(args) {
    try {
      const patch = args && typeof args === 'object' ? args.patch : undefined;
      if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
        return { ok: false, summary: 'patch 必须是对象' };
      }
      const scope = args && args.scope === 'template' ? 'template' : 'session';
      const filtered = {};
      const ignored = [];
      for (const key of Object.keys(patch)) {
        if (CONFIG_ALLOWED_KEYS.includes(key)) filtered[key] = patch[key];
        else ignored.push(key);
      }
      if (Object.keys(filtered).length === 0) {
        return { ok: false, summary: ignored.length > 0 ? `没有可修改的字段（未知键：${ignored.join('、')}）` : 'patch 不能为空' };
      }

      const sessionKeys = Object.keys(filtered).filter((key) => SESSION_SCOPED_CONFIG_KEYS.includes(key));
      const templateKeys = Object.keys(filtered).filter((key) => !SESSION_SCOPED_CONFIG_KEYS.includes(key));
      const parts = [];

      // 会话级键：scope=session → 当前会话状态；scope=template → 全局模板。
      if (scope === 'session' && sessionKeys.length > 0) {
        const sessionId = toolSessionId;
        if (sessionId === '') {
          return { ok: false, summary: '无法确定当前会话，请稍后重试（scope=session 需要在本会话中调用）' };
        }
        const state = getSessionState(sessionId);
        const sessionPatch = {};
        for (const key of sessionKeys) sessionPatch[key] = filtered[key];
        const appliedError = applySessionScopedConfigPatch(state, sessionPatch);
        if (appliedError !== '') return { ok: false, summary: appliedError };
        sessionCache.set(sessionId, state);
        if (!saveSessionState(sessionId, state)) {
          return { ok: false, summary: '会话设置保存失败，请稍后再试' };
        }
        parts.push(`已写入本会话设置：${sessionKeys.join('、')}`);
      } else if (scope === 'template' && sessionKeys.length > 0) {
        templateKeys.push(...sessionKeys);
      }

      // 全局键/模板：写 config。
      if (templateKeys.length > 0) {
        const templatePatch = {};
        for (const key of templateKeys) templatePatch[key] = filtered[key];
        let next;
        try {
          next = sanitizeConfig(deepMerge(config, templatePatch));
        } catch (error) {
          return { ok: false, summary: `配置无效：${errorMessage(error)}` };
        }
        if (!saveConfig(next)) {
          return { ok: false, summary: '配置保存失败，请稍后再试' };
        }
        config = next;
        parts.push(`已写入全局模板：${templateKeys.join('、')}`);
      }

      if (parts.length === 0) {
        return { ok: false, summary: '没有发生任何变更' };
      }
      const summary = `${parts.join('；')}${ignored.length > 0 ? `；已忽略未知键：${ignored.join('、')}` : ''}`;
      recordTool(toolSessionId, `config:set:${scope}`, summary);
      return { ok: true, summary };
    } catch (error) {
      recordError(`psyche_config_set 执行失败：${errorMessage(error)}`);
      return { ok: false, summary: `操作失败：${errorMessage(error)}` };
    }
  },
};

const configQueryTool = {
  name: 'psyche_config_query',
  description: '查看自己当前的心理状态设置摘要：人格开关与内容、情绪自动更新（开关与混合比）、困倦参数、随机事件开关与数量、记忆参数、测试模式、白名单状态等。',
  parameters: {
    type: 'object',
    properties: {},
    additionalProperties: false,
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        summary: { type: 'string' },
      },
      required: ['ok', 'summary'],
    },
    render: (_args, value) => [{ type: 'text', text: value.summary }],
  },
  async execute() {
    try {
      const personaEnabled = config.personaEnabled === true;
      const persona = typeof config.persona === 'string' && config.persona !== '' ? config.persona : '';
      const personaPreview = persona === '' ? '' : `（${[...persona].slice(0, 40).join('')}${[...persona].length > 40 ? '…' : ''}）`;
      const lines = [
        `人格：${personaEnabled ? '开启' : '关闭'}${personaEnabled ? personaPreview : ''}`,
        `情绪自动更新：${config.emotions && config.emotions.updateEnabled === true ? '开启' : '关闭'}，混合比 ${Math.round((config.emotions && config.emotions.blend ? config.emotions.blend : 0.6) * 100)}%`,
        `困倦感：回复每字 +${config.sleepinessCfg ? config.sleepinessCfg.drainPerReplyChar : '—'}、空闲每小时 +${config.sleepinessCfg ? config.sleepinessCfg.idlePerHour ?? 2 : '—'}（模板，只增不减）`,
        `随机事件：${config.randomEventsEnabled === true ? '开启' : '关闭'}，共 ${Array.isArray(config.randomEvents) ? config.randomEvents.length : 0} 个`,
        `记忆：${config.memory && config.memory.enabled === true ? '开启' : '关闭'}，半衰期 ${config.memory ? config.memory.halfLifeDays : '—'} 天，最多召回 ${config.memory ? config.memory.maxRecall : '—'} 条`,
      ];
      const whitelistCount = Array.isArray(config.whitelist) ? config.whitelist.length : 0;
      lines.push(`白名单：${config.allSessions === true ? '全部会话' : `${whitelistCount} 个会话`}（白名单仅可在设置面板修改）`);
      return { ok: true, summary: lines.join('\n') };
    } catch (error) {
      recordError(`psyche_config_query 执行失败：${errorMessage(error)}`);
      return { ok: false, summary: `查询失败：${errorMessage(error)}` };
    }
  },
};

/* ------------------------------------------------ 聊天检索（psyche_chat_search） */

/** 事件时间戳 → 'YYYY-MM-DD HH:mm'；非法输入返回 ''（该条将被跳过）。 */
function formatEventTime(time) {
  try {
    const ms = Number(time);
    if (Number.isFinite(ms) && ms > 0) {
      const d = new Date(ms);
      const pad = (n) => String(n).padStart(2, '0');
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    }
    return typeof time === 'string' && time.trim() !== '' ? time.trim().slice(0, 20) : '';
  } catch {
    return '';
  }
}

const chatSearchTool = {
  name: 'psyche_chat_search',
  description: '在本会话过去的聊天记录中按关键词全文检索，返回最相关的若干条（时间 + 说话方 + 内容摘要）。只检索当前会话。',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: '检索关键词，1-200 字' },
      limit: { type: 'integer', minimum: 1, maximum: 10, description: '返回条数，默认 5' },
    },
    required: ['query'],
    additionalProperties: false,
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        summary: { type: 'string' },
      },
      required: ['ok', 'summary'],
    },
    render: (_args, value) => [{ type: 'text', text: value.summary }],
  },
  async execute(args) {
    try {
      const sessionId = toolSessionId;
      if (sessionId === '') {
        return { ok: false, summary: '无法确定当前会话，请稍后重试' };
      }
      let query = args && typeof args === 'object' && typeof args.query === 'string' ? args.query.trim() : '';
      if (query === '') {
        return { ok: false, summary: 'query 必须是非空关键词（1-200 字）' };
      }
      query = [...query].slice(0, 200).join('');
      const rawLimit = args && Number.isFinite(Number(args.limit)) ? Number(args.limit) : 5;
      const limit = clamp(Math.trunc(rawLimit) || 5, 1, 10);

      // 优先路径：DSH 全文检索后端（官方打包组合已内置）；不可用/超时/抛错 → 降级。
      const service = toolCtx && toolCtx.sessionQuery && typeof toolCtx.sessionQuery.searchEvents === 'function'
        ? toolCtx.sessionQuery
        : null;
      if (service === null) {
        return { ok: false, summary: '当前环境不支持聊天记录检索' };
      }
      let hits = null;
      try {
        const result = await bounded(service.searchEvents({ sessionId, query, limit }), 4000);
        if (result !== TIMEOUT) hits = Array.isArray(result) ? result : null;
      } catch {
        hits = null;
      }
      if (hits === null) {
        // L20：调用抛错/超时与能力缺失文案区分。
        return { ok: false, summary: '聊天记录检索失败，请稍后重试' };
      }

      // 防御式读取：time 缺失/非法与摘要为空（snippet 优先、surface 兜底）的条目跳过。
      const rows = [];
      for (const item of hits) {
        if (!item || typeof item !== 'object') continue;
        const timeText = formatEventTime(item.time);
        if (timeText === '') continue;
        const snippet = typeof item.snippet === 'string' ? item.snippet
          : (typeof item.surface === 'string' ? item.surface : '');
        if (snippet.trim() === '') continue;
        const speaker = String(item.type ?? '').toLowerCase().includes('user') ? '用户' : 'AI';
        rows.push({ timeText, speaker, snippet });
      }
      if (rows.length === 0) {
        return { ok: true, summary: `没有找到与「${query}」相关的记录。` };
      }
      const shown = rows.slice(0, limit);
      const lines = [`共命中 ${rows.length} 条${rows.length > shown.length ? `（最多显示 ${shown.length} 条）` : ''}`];
      for (const row of shown) {
        lines.push(`- [${row.timeText}] ${row.speaker}：${[...row.snippet].slice(0, 120).join('')}`);
      }
      return { ok: true, summary: lines.join('\n') };
    } catch (error) {
      recordError(`psyche_chat_search 执行失败：${errorMessage(error)}`);
      return { ok: false, summary: `检索失败：${errorMessage(error)}` };
    }
  },
};

/** 工具可用条件：同步、try/catch、白名单外/子代理/注入关闭均 false，绝不 throw（CONTRACT §6）。 */
function toolWhen({ agent }) {
  try {
    const session = agent && typeof agent === 'object' && agent.session && typeof agent.session === 'object'
      ? agent.session
      : undefined;
    // 子代理排除（P4b）。
    if (isSubagentSession(session)) return false;
    const sessionId = session ? session.id : undefined;
    if (typeof sessionId === 'string' && sessionId !== '') toolSessionId = sessionId;
    if (!isWhitelisted(sessionId)) return false;
    // 会话注入开关（/psyche off）：关闭时不展示工具。
    if (typeof sessionId === 'string' && sessionId !== '' && getSessionState(sessionId).injectionEnabled === false) return false;
    return true;
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------ 事件监听 */

/**
 * session/event：① 情节记忆草稿累积（user/assistant 文本，EPISODIC-MEMORY §3）；
 * ② assistant/message 的困倦消耗（MOOD-V2 §5.2；user/message 不改情绪）。
 * 监听器本身 try/catch，绝不 throw。
 */
function onSessionEvent(session, event) {
  try {
    const sessionId = session && typeof session.id === 'string' ? session.id : '';
    // 子代理排除（P4b）与会话注入开关（/psyche off）：均跳过处理。
    if (sessionId === '' || isSubagentSession(session) || !isWhitelisted(sessionId)) return;
    if (getSessionState(sessionId).injectionEnabled === false) return;
    if (!event || typeof event !== 'object') return;
    const isUser = event.type === 'user/message'
      && event.data && typeof event.data === 'object'
      && event.data.source && typeof event.data.source === 'object' && event.data.source.kind === 'user';
    const isAssistant = event.type === 'assistant/message';
    if (!isUser && !isAssistant) return;
    const text = textOfContent(event.data && typeof event.data === 'object' ? event.data.content : undefined);
    if (text === '') return;
    const now = Date.now();
    const state = getSessionState(sessionId);

    // 情节记忆草稿：追加当天文本（≤3000 字）；dayISO 缺省或非今天时重置（天切换在 provider 做，这里防御）。
    try {
      const todayISO = timeInZone(now, config.timezone).dateISO;
      if (typeof state.dayISO !== 'string' || state.dayISO === '' || state.dayISO !== todayISO) {
        state.dayDraft = '';
        state.dayISO = todayISO;
      }
      const draft = typeof state.dayDraft === 'string' ? state.dayDraft : '';
      state.dayDraft = [...(draft + text)].slice(0, 3000).join('');
      saveSessionState(sessionId, state);
    } catch (error) {
      recordError(`情节草稿累积失败：${errorMessage(error)}`);
    }

    if (!isAssistant) return;
    // 先把困倦感推进到回复时刻（按日程类型结算增减），再叠加回复消耗（正向=更困）。
    const advE = advanceSleepiness(state, state.sleepinessCfg, mergedSchedule(sessionId), now, config.timezone, state.scheduleTypes);
    state.sleepiness = advE.sleepiness;
    state.sleepinessAt = advE.sleepinessAt;
    state.sleepiness = drainForReply(state, state.sleepinessCfg, [...text].length);
    state.sleepinessAt = now;
    sessionCache.set(sessionId, state);
    saveSessionState(sessionId, state);
  } catch (error) {
    recordError(`session/event 处理失败：${errorMessage(error)}`);
  }
}

/** 汇总最近事件文本供自动提炼（≤4000 字，最多 40 条）。 */
function transcriptOf(session) {
  try {
    if (!session || typeof session.seq !== 'number' || typeof session.eventAt !== 'function') return '';
    const parts = [];
    let total = 0;
    for (let seq = session.seq - 1; seq >= 0 && parts.length < SCAN_MAX_EVENTS; seq--) {
      const event = session.eventAt(seq);
      if (!event || typeof event !== 'object') continue;
      const text = textOfContent(event.data && typeof event.data === 'object' ? event.data.content : undefined);
      if (text === '') continue;
      const head = [...text].slice(0, MAX_TRANSCRIPT_CHARS - total).join('');
      parts.unshift(head);
      total += [...head].length;
      if (total >= MAX_TRANSCRIPT_CHARS) break;
    }
    return parts.join('\n');
  } catch {
    return '';
  }
}

/** provider/model 选择：优先配置值，缺省回退 agent.model.current()。 */
function pickModel(agent, cfg) {
  let provider = cfg && typeof cfg.provider === 'string' ? cfg.provider : '';
  let model = cfg && typeof cfg.model === 'string' ? cfg.model : '';
  if ((provider === '' || model === '') && agent && typeof agent.model === 'object' && typeof agent.model.current === 'function') {
    try {
      const current = agent.model.current();
      if (current && typeof current === 'object') {
        if (provider === '' && typeof current.provider === 'string') provider = current.provider;
        if (model === '' && typeof current.model === 'string') model = current.model;
        if ((provider === '' || model === '') && typeof current.id === 'string' && current.id.includes('/')) {
          const [p, ...rest] = current.id.split('/');
          if (provider === '') provider = p;
          if (model === '') model = rest.join('/');
        }
      } else if (typeof current === 'string' && current.includes('/')) {
        const [p, ...rest] = current.split('/');
        if (provider === '') provider = p;
        if (model === '') model = rest.join('/');
      }
    } catch {
      // 保留配置中的已有值。
    }
  }
  return { provider, model };
}

/* ------------------------------------------------ 情绪自动更新（MOOD-V2） */

/** 情绪更新提示词（中文，要求严格 JSON；MOOD-V2 §5.3.4 + 置信度门槛）。 */
const EMOTION_PROMPT = '你是对话伙伴的内心情绪维护者。根据最近这段对话，更新你的情绪分布（8 类各为整数百分比，和为 100）。平静是默认状态，没有明显刺激时平静应占主导；正面互动提升愉悦，吵架/冒犯提升愤怒，坏消息/难过提升悲伤，担忧提升恐惧，反感提升厌恶，意外信息提升惊讶，不屑提升轻蔑。输出严格 JSON：{"emotions":{"愉悦":..,"悲伤":..,"愤怒":..,"平静":..,"恐惧":..,"厌恶":..,"惊讶":..,"轻蔑":..},"confidence":0..100}。confidence 表示你这次判断有多确定（0=完全不确定，100=非常确定）。';

/** 剥掉 ```json 围栏（与 lib/memory.js 同款）。 */
function stripFences(s) {
  const t = String(s ?? '').trim();
  const m = t.match(/```(?:json)?\s*([\s\S]*?)```/);
  return m ? m[1].trim() : t;
}

/** 从流式 chunk 提取增量文本（与 lib/memory.js 的 chunkDelta 同款）。 */
function chunkDelta(chunk) {
  if (!chunk || typeof chunk !== 'object') return '';
  if (typeof chunk.delta === 'string') return chunk.delta;
  if (typeof chunk.text === 'string') return chunk.text;
  if (typeof chunk.content === 'string') return chunk.content;
  if (Array.isArray(chunk.content)) {
    return chunk.content.map((c) => (c && typeof c.text === 'string' ? c.text : '')).join('');
  }
  if (Array.isArray(chunk.choices)) {
    return chunk.choices
      .map((c) => (c && c.delta && typeof c.delta.content === 'string' ? c.delta.content : ''))
      .join('');
  }
  return '';
}

/**
 * 解析模型输出的严格 JSON 情绪更新：剥离围栏 → JSON.parse →
 * 取 emotions 的 8 个中文名键 → 数值钳 0..100 → 除 100 得分布；
 * confidence 经 lib parseConfidence（非法回 0）。
 * 返回 {values, reason, confidence}；任何一步失败返回 null（绝不 throw）。
 */
function parseEmotionJson(text) {
  try {
    if (typeof text !== 'string' || text.trim() === '') return null;
    const cleaned = stripFences(text);
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start === -1 || end <= start) return null;
    const obj = JSON.parse(cleaned.slice(start, end + 1));
    const emotions = obj && typeof obj === 'object' ? obj.emotions : null;
    if (!emotions || typeof emotions !== 'object' || Array.isArray(emotions)) return null;
    const values = {};
    for (const id of EMOTION_IDS) {
      const raw = emotions[EMOTION_NAMES[id]];
      if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
      values[id] = clamp(raw, 0, 100) / 100;
    }
    // 心情缘由链路已删除：reason 恒空串（仅兼容旧字段）。
    const confidence = clamp(parseConfidence(obj.confidence), 0, 100);
    return { values, reason: '', confidence };
  } catch {
    return null;
  }
}

/** 按 blend 混合模型分布与当前分布（blend=模型权重；返回未归一分布）。 */
function blendEmotions(modelValues, currentValues, blend) {
  const weight = clamp(Number.isFinite(blend) ? blend : 0.6, 0, 1);
  const out = {};
  for (const id of EMOTION_IDS) {
    out[id] = weight * (modelValues && Number.isFinite(modelValues[id]) ? modelValues[id] : 0)
      + (1 - weight) * (currentValues && Number.isFinite(currentValues[id]) ? currentValues[id] : 0);
  }
  return out;
}

/**
 * 组装最近一次交互文本（MOOD-V2 §5.3.2）：最后一条 user/message
 * （source.kind==='user'）文本 ≤400 字 + 其后最后一条 assistant/message ≤400 字。
 */
function recentExchange(session) {
  try {
    if (!session || typeof session.seq !== 'number' || typeof session.eventAt !== 'function') {
      return { userText: '', assistantText: '' };
    }
    const events = [];
    let scanned = 0;
    for (let seq = session.seq - 1; seq >= 0 && scanned < SCAN_MAX_EVENTS; seq--, scanned++) {
      const event = session.eventAt(seq);
      if (event && typeof event === 'object') events.push({ seq, event });
    }
    let userSeq = -1;
    let userText = '';
    for (const entry of events) {
      const { seq, event } = entry;
      const source = event.data && typeof event.data === 'object' ? event.data.source : undefined;
      if (event.type === 'user/message' && source && typeof source === 'object' && source.kind === 'user') {
        userText = [...textOfContent(event.data.content)].slice(0, 400).join('');
        userSeq = seq;
        break;
      }
    }
    if (userText === '') return { userText: '', assistantText: '' };
    let assistantText = '';
    for (const entry of events) {
      if (entry.seq > userSeq && entry.event.type === 'assistant/message') {
        assistantText = [...textOfContent(entry.event.data && typeof entry.event.data === 'object' ? entry.event.data.content : undefined)].slice(0, 400).join('');
        break;
      }
    }
    return { userText, assistantText };
  } catch {
    return { userText: '', assistantText: '' };
  }
}

/** 流式调用 llm 并拼接文本（复用 extractMemories 的消费方式）。 */
async function streamText(llm, selection, messages, signal) {
  const args = { messages };
  if (selection && typeof selection === 'object') {
    if (typeof selection.provider === 'string' && selection.provider !== '') args.provider = selection.provider;
    if (typeof selection.model === 'string' && selection.model !== '') args.model = selection.model;
  }
  let iter;
  try {
    iter = signal ? llm.stream(args, signal) : llm.stream(args);
  } catch {
    return '';
  }
  if (!iter || typeof iter[Symbol.asyncIterator] !== 'function') return '';
  let buffer = '';
  for await (const chunk of iter) {
    if (signal && signal.aborted) return '';
    const delta = chunkDelta(chunk);
    if (typeof delta === 'string') buffer += delta;
    if (buffer.length > 200000) buffer = buffer.slice(-100000);
  }
  return buffer;
}

/**
 * 情绪自动更新（MOOD-V2 §5.3）：turn-stopping 中 fire-and-forget；
 * 仅白名单 + updateEnabled + debounce 通过时执行；失败只记 errors，心情不变。
 */
function scheduleEmotionUpdate(ctx, agent, sessionId) {
  try {
    const emo = config.emotions;
    if (!emo || emo.updateEnabled !== true) return;
    if (!ctx.llm) {
      recordError('情绪自动更新未执行：llm 不可用');
      return;
    }
    const now = Date.now();
    const state = getSessionState(sessionId);
    const debounceMinutes = clamp(Number(emo.debounceMinutes ?? 2), 0.05, 1440);
    const debounceMs = debounceMinutes * 60_000;
    const last = state.lastMoodUpdate && Number.isFinite(state.lastMoodUpdate.at) ? state.lastMoodUpdate.at : 0;
    if (last > 0 && now - last < debounceMs) return;
    const { userText, assistantText } = recentExchange(agent.session);
    if (userText === '') return;
    const exchange = assistantText === '' ? userText : `${userText}\n${assistantText}`;
    const selection = pickModel(agent, emo);
    // M7 防抖占位：调度时立即写 lastMoodUpdate.at（reason 保持旧值）并落盘，
    // 防止慢模型期间重叠调度导致双写；异步完成后回填 reason/emotions 再存。
    state.lastMoodUpdate = {
      at: now,
      reason: (state.lastMoodUpdate && typeof state.lastMoodUpdate.reason === 'string') ? state.lastMoodUpdate.reason : '',
    };
    sessionCache.set(sessionId, state);
    saveSessionState(sessionId, state);
    const controller = new AbortController();
    const timeoutMs = clamp(Number(emo.timeoutMs) || 8000, 1000, 60000);
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    streamText(ctx.llm, selection, [
      { role: 'system', content: [{ type: 'text', text: EMOTION_PROMPT }] },
      { role: 'user', content: [{ type: 'text', text: exchange }] },
    ], controller.signal)
      .then((text) => {
        clearTimeout(timer);
        if (typeof text !== 'string' || text === '') return;
        const parsed = parseEmotionJson(text);
        if (!parsed) {
          recordError('情绪自动更新：模型输出不是严格 JSON，心情保持不变');
          return;
        }
        // 置信度门槛（透明与可预见 P3）：低于 minConfidence 跳过本次更新，
        // 状态与 moodHistory 均不写；记 toolLog 不算错误。
        const minConfidence = clamp(Number((config.emotions && config.emotions.minConfidence) ?? 50), 0, 100);
        if (parsed.confidence < minConfidence) {
          recordTool(sessionId, 'emotion-skip', `情绪更新置信度过低（${parsed.confidence}<${minConfidence}），已跳过`);
          return;
        }
        const fresh = getSessionState(sessionId);
        const nowMs = Date.now();
        const adv = advanceEmotions(fresh.emotionCategories, fresh.emotions, fresh.updatedAt, nowMs);
        const mixed = blendEmotions(parsed.values, adv.values, emo.blend);
        fresh.emotions = normalizeEmotions(mixed);
        fresh.updatedAt = nowMs;
        fresh.lastMoodUpdate = { at: nowMs, reason: '' };
        // 心情历史（透明与可预见）：最新在前，lib sanitize 落盘时裁到 10 条；缘由链路已删除（reason 恒空）。
        if (!Array.isArray(fresh.moodHistory)) fresh.moodHistory = [];
        fresh.moodHistory.unshift({ at: nowMs, reason: '' });
        sessionCache.set(sessionId, fresh);
        saveSessionState(sessionId, fresh);
      })
      .catch((error) => {
        clearTimeout(timer);
        recordError(`情绪自动更新失败：${errorMessage(error)}`);
      });
  } catch (error) {
    recordError(`情绪自动更新失败：${errorMessage(error)}`);
  }
}

/* ------------------------------------------------------------ HTTP 路由 */

async function handleState(ctx, request) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return badRequest('bad-method', '该路由仅支持 GET 请求');
  }
  try {
    let asked = '';
    try {
      asked = new URL(request.url ?? '', 'http://localhost').searchParams.get('session') ?? '';
    } catch {
      // 无 query 或畸形 URL：按缺省选择。
    }
    asked = typeof asked === 'string' ? asked.trim() : '';
    const sessions = await listSessions(ctx);
    let sessionId = asked;
    if (sessionId === '') {
      const whitelisted = sessions.filter((entry) => entry.whitelisted === true);
      if (whitelisted.length > 0) sessionId = whitelisted[0].id;
      else if (sessions.length > 0) sessionId = sessions[0].id;
    }
    const state = sessionId !== '' && isWhitelisted(sessionId) ? advancedStateView(sessionId) : null;
    const merged = mergedSchedule(sessionId);
    // 今日日程（GUI 只读展示）：todayItems 失败时降级为空形态，不影响主响应。
    let today = { dateISO: '', weekdayName: '', items: [] };
    try {
      today = todayItems(merged, Date.now(), config.timezone);
      // scope 标记：子表（本会话专属）条目标 'sub'，主表条目标 'master'。
      const subIds = new Set();
      if (sessionId !== '') {
        try {
          const sessionState = getSessionState(sessionId);
          for (const item of Array.isArray(sessionState.scheduleItems) ? sessionState.scheduleItems : []) {
            if (item && typeof item.id === 'string') subIds.add(item.id);
          }
        } catch {
          // 子表读取失败时按主表处理。
        }
      }
      today.items = today.items.map((item) => ({ ...item, scope: subIds.has(item.id) ? 'sub' : 'master' }));
    } catch (error) {
      recordError(`今日日程计算失败：${errorMessage(error)}`);
    }
    // 当前时刻视图（面板突出"现在"）：计算失败回退空形态，不抛穿。
    let now = { hhmm: '', weekdayName: '', active: null, next: null };
    try {
      const nowMs = Date.now();
      const nowTz = timeInZone(nowMs, config.timezone);
      now.hhmm = nowTz.hhmm;
      now.weekdayName = nowTz.weekdayName;
      const activity = currentActivity(merged, nowMs, config.timezone);
      now.active = activity && activity.kind === 'item' ? activity.item : null;
      const upcomingList = upcoming(merged, nowMs, config.timezone, 1);
      const first = Array.isArray(upcomingList) && upcomingList.length > 0 ? upcomingList[0] : null;
      now.next = first && first.item && typeof first.item === 'object' ? { ...first.item, label: first.label } : null;
    } catch (error) {
      recordError(`当前时刻计算失败：${errorMessage(error)}`);
    }
    // 心情历史（透明与可预见）：state 直接透传；无会话为空数组。
    const moodHistory = state && Array.isArray(state.moodHistory) ? state.moodHistory : [];
    // 情节记忆（EPISODIC-MEMORY §5）：面板展示——episodic 配置 + episodes 截前 50，
    // 每项追加 budget（episodeBudget）与 vividness（当前字数/预算）计算字段。
    const episodic = state && state.episodic && typeof state.episodic === 'object' ? state.episodic : null;
    let episodes = [];
    try {
      if (state && Array.isArray(state.episodes)) {
        const todayISO = timeInZone(Date.now(), config.timezone).dateISO;
        for (const episode of state.episodes.slice(0, 50)) {
          const n = daysBetween(episode.dayISO, todayISO);
          const budget = episodic && Number.isFinite(episodeBudget(Number(episode.origChars) || 0, n, episodic))
            ? episodeBudget(Number(episode.origChars) || 0, n, episodic)
            : 0;
          const vividness = budget > 0
            ? clamp(Math.round(([...String(episode.text ?? '')].length / budget) * 100), 0, 100)
            : 0;
          episodes.push({ ...episode, budget, vividness });
        }
      }
    } catch (error) {
      recordError(`情节记忆视图组装失败：${errorMessage(error)}`);
    }
    // 随机事件预览（透明与可预见）：选中会话的事件下次触发时间与概率；失败回退空行。
    let eventPreview = { enabled: false, rows: [] };
    if (sessionId !== '' && isWhitelisted(sessionId)) {
      try {
        const sessionState = getSessionState(sessionId);
        eventPreview = {
          enabled: sessionState.randomEventsEnabled === true,
          rows: previewEvents(sessionState.randomEvents, sessionState, Date.now(), config.timezone),
        };
      } catch (error) {
        recordError(`事件预览失败：${errorMessage(error)}`);
        eventPreview = { enabled: false, rows: [] };
      }
    }
    const diagnosticsForState = publicDiagnostics();
    // M2：lastInjection 只返回选中会话的条目（其余字段不变）。
    if (sessionId !== '') {
      diagnosticsForState.lastInjection = { [sessionId]: diagnosticsForState.lastInjection[sessionId] };
    } else {
      diagnosticsForState.lastInjection = {};
    }
    return json({ ok: true, config, schedule, sessions, state, today, now, moodHistory, episodic, episodes, eventPreview, diagnostics: diagnosticsForState });
  } catch (error) {
    recordError(`/state 失败：${errorMessage(error)}`);
    return json({
      ok: true,
      config,
      schedule,
      sessions: [],
      state: null,
      today: { dateISO: '', weekdayName: '', items: [] },
      now: { hhmm: '', weekdayName: '', active: null, next: null },
      moodHistory: [],
      episodic: null,
      episodes: [],
      eventPreview: { enabled: false, rows: [] },
      stateError: errorMessage(error),
      diagnostics: publicDiagnostics(),
    });
  }
}

/** 会话列表：sessionQuery 优先（含标题）；每个数据源独立 try/catch + 超时护栏，任何失败都降级并始终合并 live 会话兜底。 */
const LIST_TIMEOUT_MS = 4000;
const TIMEOUT = Symbol('timeout');

/** 会话标题缓存（readTitleSnapshots 冷读太慢，成功取到后缓存 10 分钟）。 */
const TITLE_TTL_MS = 10 * 60_000;
const MAX_TITLE_FETCH_IDS = 10;
const TITLES_FETCH_TIMEOUT_MS = 3000;
const titleCache = new Map();

function cachedTitle(id) {
  const hit = titleCache.get(id);
  if (hit !== undefined && Date.now() - hit.at <= TITLE_TTL_MS) return hit.title;
  if (hit !== undefined) titleCache.delete(id);
  return null;
}

function storeTitle(id, title) {
  titleCache.set(id, { title, at: Date.now() });
}

/** 从 readTitleSnapshots 的两种返回形态中提取 {id: title}。 */
function titlesFromSnapshots(snapshots) {
  const titles = {};
  if (Array.isArray(snapshots)) {
    for (const entry of snapshots) {
      if (entry === null || typeof entry !== 'object' || typeof entry.sessionId !== 'string') continue;
      const value = entry.value;
      if (value !== null && typeof value === 'object' && value.title !== null && typeof value.title === 'object' && typeof value.title.title === 'string') {
        titles[entry.sessionId] = value.title.title;
      } else if (typeof value?.title === 'string') titles[entry.sessionId] = value.title;
    }
  } else if (snapshots !== null && typeof snapshots === 'object') {
    for (const [id, value] of Object.entries(snapshots)) {
      if (typeof value === 'string') titles[id] = value;
      else if (value !== null && typeof value === 'object' && typeof value.title === 'string') titles[id] = value.title;
    }
  }
  return titles;
}

async function bounded(promise, ms) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve(promise),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(TIMEOUT), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function listSessions(ctx) {
  const rows = [];
  const seen = new Set();
  // 归档会话（DSH 工作区归档集合）不进入白名单列表。
  let archived = new Set();
  try {
    const registry = ctx && ctx.workspaceRegistry && typeof ctx.workspaceRegistry === 'object' ? ctx.workspaceRegistry : null;
    const archivedList = registry && Array.isArray(registry.archivedSessionIds) ? registry.archivedSessionIds : [];
    archived = new Set(archivedList.filter((id) => typeof id === 'string'));
  } catch {
    // 归档集合不可用：不做过滤，保证列表仍然可用。
  }
  const addRow = (item) => {
    let id;
    let createdAt = 0;
    if (typeof item === 'string') {
      id = item;
    } else if (item !== null && typeof item === 'object') {
      const header = item.header !== null && typeof item.header === 'object' ? item.header : null;
      id = typeof item.id === 'string' ? item.id : (header !== null && typeof header.id === 'string' ? header.id : undefined);
      const rawCreated = header !== null ? header.createdAt : item.createdAt;
      createdAt = Number.isFinite(rawCreated) ? rawCreated : 0;
    }
    if (typeof id !== 'string' || id === '' || seen.has(id) || archived.has(id)) return;
    seen.add(id);
    rows.push({ id, title: '', createdAt });
  };

  const service = ctx && ctx.sessionQuery && typeof ctx.sessionQuery.listSessions === 'function' ? ctx.sessionQuery : null;
  if (service !== null) {
    try {
      const result = await bounded(service.listSessions(), LIST_TIMEOUT_MS);
      if (result !== TIMEOUT && Array.isArray(result)) {
        for (const item of result) addRow(item);
      }
    } catch (error) {
      recordError(`列出会话失败：${errorMessage(error)}`);
    }
  }

  // 始终合并 live 会话：sessionQuery 失败/为空/形状异常时兜底；已有 id 去重跳过。
  if (ctx && ctx.sessions && typeof ctx.sessions.list === 'function') {
    try {
      const live = await bounded(ctx.sessions.list(), LIST_TIMEOUT_MS);
      if (live !== TIMEOUT && Array.isArray(live)) {
        for (const item of live) addRow(item);
      }
    } catch (error) {
      recordError(`列出活跃会话失败：${errorMessage(error)}`);
    }
  }

  rows.sort((a, b) => b.createdAt - a.createdAt);

  // 标题只从内存缓存取：冷读（readTitleSnapshots 会重放会话日志）太慢，
  // 已移到 /titles 路由按需懒加载 + 10 分钟缓存。
  for (const row of rows) {
    const cached = cachedTitle(row.id);
    if (cached !== null) row.title = cached;
  }

  for (const row of rows) row.whitelisted = isWhitelisted(row.id);
  return rows;
}

async function handleConfig(_ctx, request) {
  if (request.method === 'POST') {
    const patch = await readJsonBody(request);
    if (patch === null) return badRequest('config-invalid', '请求体必须是 JSON 对象');
    // 互斥组概率和硬拒绝（CRON-EVENTS 补充）：必须在 sanitize 之前对原始 patch 校验——
    // sanitizeEvents 的宽松缩放（磁盘迁移路径）会掩盖超和问题；非法整批拒绝、不落盘。
    if (patch.randomEvents !== undefined) {
      try {
        const group = validateEventGroups(patch.randomEvents);
        if (group && group.ok === false) {
          return badRequest('events-invalid', group.error || '随机事件互斥组配置无效');
        }
      } catch (error) {
        recordError(`事件组校验失败：${errorMessage(error)}`);
      }
    }
    let next;
    try {
      next = sanitizeConfig(deepMerge(config, patch));
    } catch (error) {
      return badRequest('config-invalid', `配置无效：${errorMessage(error)}`);
    }
    if (!saveConfig(next)) {
      return json({ ok: false, code: 'save-failed', error: '配置保存失败' }, 500);
    }
    config = next;
    log('config updated');
    return json({ ok: true, config });
  }
  if (request.method === 'GET' || request.method === 'HEAD') return json({ ok: true, config });
  return badRequest('bad-method', '该路由支持 GET 与 POST');
}

async function handleSchedule(_ctx, request) {
  if (request.method !== 'POST') return badRequest('bad-method', '该路由仅支持 POST 请求');
  const body = await readJsonBody(request);
  if (body === null) return badRequest('schedule-invalid', '请求体必须是 JSON 对象');
  const action = body.action;

  if (action === 'replace') {
    if (!Array.isArray(body.items)) return badRequest('schedule-invalid', 'replace 需要 items 数组');
    if (body.items.length > 200) return badRequest('schedule-invalid', '日程条目不能超过 200 条');
    const errors = [];
    const items = [];
    for (const entry of body.items) {
      const result = validateEntry(entry, false, { now: Date.now(), timezone: config.timezone });
      if (!result.ok) errors.push(result.error || '条目无效');
      else items.push(result.entry);
    }
    if (errors.length > 0) return badRequest('schedule-invalid', errors.join('；'));
    const doc = { version: 1, items };
    if (!saveSchedule(doc)) return json({ ok: false, code: 'save-failed', error: '日程保存失败' }, 500);
    schedule = doc;
    log(`schedule replaced (${doc.items.length} items)`);
    return json({ ok: true, schedule: doc });
  }

  if (action === 'apply') {
    if (!Array.isArray(body.ops) || body.ops.length === 0) return badRequest('schedule-invalid', 'apply 需要 ops 数组');
    const errors = [];
    let items = scheduleItems();
    let changed = 0;
    for (const op of body.ops) {
      if (op === null || typeof op !== 'object' || Array.isArray(op)) {
        errors.push('操作必须是对象');
        continue;
      }
      const opAction = op.action;
      if (opAction !== 'add' && opAction !== 'update' && opAction !== 'remove') {
        errors.push('操作类型必须是 add、update 或 remove');
        continue;
      }
      if (!Array.isArray(op.entries) || op.entries.length === 0) {
        errors.push('操作需要非空 entries 数组');
        continue;
      }
      const cleaned = [];
      for (const raw of op.entries) {
        if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
          errors.push('条目必须是对象');
          continue;
        }
        if (opAction === 'remove') {
          if (typeof raw.id !== 'string' || raw.id === '') {
            errors.push('删除日程必须提供 id');
            continue;
          }
          cleaned.push({ id: raw.id });
          continue;
        }
        const result = validateEntry(raw, opAction === 'update', { now: Date.now(), timezone: config.timezone });
        if (!result.ok) {
          errors.push(result.error || '条目无效');
          continue;
        }
        cleaned.push(result.entry);
      }
      if (cleaned.length === 0) continue;
      const result = applySchedule(items, opAction, cleaned);
      items = result.items;
      changed += result.changed;
      for (const error of result.errors) errors.push(error);
    }
    const doc = { version: 1, items };
    if (changed > 0) {
      if (!saveSchedule(doc)) return json({ ok: false, code: 'save-failed', error: '日程保存失败' }, 500);
      schedule = doc;
    }
    log(`schedule apply: ${changed} changed, ${errors.length} errors`);
    return json({ ok: true, schedule: doc, errors });
  }

  return badRequest('schedule-invalid', 'action 必须是 replace 或 apply');
}

async function handleSession(_ctx, request) {
  if (request.method !== 'POST') return badRequest('bad-method', '该路由仅支持 POST 请求');
  const body = await readJsonBody(request);
  if (body === null) return badRequest('session-invalid', '请求体必须是 JSON 对象');
  const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
  if (sessionId === '') return badRequest('session-invalid', '缺少 sessionId');
  if (!isWhitelisted(sessionId)) return json({ ok: false, code: 'not-whitelisted', error: '该会话不在白名单内，不记录任何变量' }, 403);
  const patch = body.patch;
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return badRequest('session-invalid', 'patch 必须是对象');

  const state = getSessionState(sessionId);
  const now = Date.now();
  let touched = false;
  let emotionTouched = false;
  // 困倦感：数字 = 直接值（0..100）；对象 sleepinessCfg = {drainPerReplyChar}（正向=更困）。
  // 兼容旧 energy 键：数字 → sleepiness = 100 − x；对象 energy.drainPerReplyChar → sleepinessCfg。
  if (typeof patch.sleepiness === 'number' && Number.isFinite(patch.sleepiness)) {
    state.sleepiness = clamp(patch.sleepiness, 0, 100);
    state.sleepinessAt = now;
    touched = true;
  } else if (typeof patch.energy === 'number' && Number.isFinite(patch.energy)) {
    state.sleepiness = clamp(100 - patch.energy, 0, 100);
    state.sleepinessAt = now;
    touched = true;
  }
  if (patch.sleepinessCfg !== null && typeof patch.sleepinessCfg === 'object' && !Array.isArray(patch.sleepinessCfg)) {
    // 只增不减模型：{drainPerReplyChar, idlePerHour} 两键（idlePerHour=空闲每小时增长，0..20）。
    const clean = sanitizeSleepinessCfg(patch.sleepinessCfg);
    if (typeof patch.sleepinessCfg.idlePerHour === 'number' && Number.isFinite(patch.sleepinessCfg.idlePerHour)) {
      clean.idlePerHour = clamp(patch.sleepinessCfg.idlePerHour, 0, 20);
    }
    state.sleepinessCfg = clean;
    touched = true;
  } else if (patch.energy !== null && typeof patch.energy === 'object' && !Array.isArray(patch.energy)) {
    state.sleepinessCfg = sanitizeSleepinessCfg({ drainPerReplyChar: patch.energy.drainPerReplyChar });
    touched = true;
  }
  // 会话人格（按会话覆盖全局 persona）：string → trim → 截断 2000 字。
  if (typeof patch.persona === 'string') {
    state.persona = [...patch.persona.trim()].slice(0, 2000).join('');
    touched = true;
  }
  // 会话级设置（SESSION-SCOPED §3）：各自 sanitize 后写入会话状态。
  if (typeof patch.personaEnabled === 'boolean') {
    state.personaEnabled = patch.personaEnabled;
    touched = true;
  }
  if (typeof patch.randomEventsEnabled === 'boolean') {
    state.randomEventsEnabled = patch.randomEventsEnabled;
    touched = true;
  }
  if (patch.randomEvents !== undefined && patch.randomEvents !== null) {
    // 明确拒绝（不再静默 sanitize 丢弃）：逐条校验 + 组校验，全合法才写入。
    if (!Array.isArray(patch.randomEvents)) {
      return badRequest('session-invalid', 'randomEvents 必须是数组');
    }
    if (patch.randomEvents.length > 50) {
      return badRequest('session-invalid', 'randomEvents 不能超过 50 个');
    }
    for (const event of patch.randomEvents) {
      if (event === null || typeof event !== 'object' || Array.isArray(event)) {
        return badRequest('session-invalid', 'randomEvents 条目必须是对象');
      }
      if (typeof event.id !== 'string' || event.id.trim() === '') {
        return badRequest('session-invalid', 'randomEvents 条目缺少 id');
      }
      if (typeof event.name !== 'string' || event.name.trim() === '') {
        return badRequest('session-invalid', 'randomEvents 条目缺少 name');
      }
      if (typeof event.text !== 'string' || event.text.trim() === '') {
        return badRequest('session-invalid', `randomEvents 条目「${event.name}」缺少 text`);
      }
      if (typeof event.cron === 'string' && event.cron.trim() !== '' && parseCron(event.cron.trim()) === null) {
        return badRequest('session-invalid', `randomEvents 条目「${event.name}」的 cron 无效`);
      }
    }
    try {
      const group = validateEventGroups(patch.randomEvents);
      if (group && group.ok === false) {
        return badRequest('session-invalid', group.error || '随机事件互斥组配置无效');
      }
    } catch (error) {
      recordError(`事件组校验失败：${errorMessage(error)}`);
    }
    state.randomEvents = sanitizeEvents(patch.randomEvents);
    touched = true;
  }
  if (patch.emotionCategories !== undefined && patch.emotionCategories !== null) {
    state.emotionCategories = sanitizeEmotionConfig({ categories: patch.emotionCategories }).categories;
    state.updatedAt = now; // 新保持时长自此刻生效。
    touched = true;
  }
  // 会话级日程类型速率：数组 → 按 id 与现有合并（提供的替换、未提供的保留）→ sanitize 写入。
  if (patch.scheduleTypes !== undefined && patch.scheduleTypes !== null) {
    if (!Array.isArray(patch.scheduleTypes)) {
      return badRequest('session-invalid', 'scheduleTypes 必须是数组');
    }
    const current = Array.isArray(state.scheduleTypes) ? state.scheduleTypes : [];
    const merged = current.map((type) => ({ ...type }));
    for (const incoming of patch.scheduleTypes) {
      if (incoming === null || typeof incoming !== 'object' || Array.isArray(incoming) || typeof incoming.id !== 'string' || incoming.id === '') {
        return badRequest('session-invalid', 'scheduleTypes 条目必须是含 id 的对象');
      }
      const index = merged.findIndex((type) => type.id === incoming.id);
      if (index === -1) merged.push({ ...incoming });
      else merged[index] = { ...merged[index], ...incoming };
    }
    state.scheduleTypes = sanitizeScheduleTypes(merged);
    touched = true;
  }
  // 情节记忆配置（EPISODIC-MEMORY §5）：逐字段钳制。
  if (patch.episodic !== null && typeof patch.episodic === 'object' && !Array.isArray(patch.episodic)) {
    const base = state.episodic && typeof state.episodic === 'object' ? state.episodic : EPISODIC_DEFAULTS;
    state.episodic = {
      enabled: typeof patch.episodic.enabled === 'boolean' ? patch.episodic.enabled : (base.enabled === true),
      threshold: clamp(Number(patch.episodic.threshold ?? base.threshold), 100, 5000),
      maxDayChars: clamp(Number(patch.episodic.maxDayChars ?? base.maxDayChars), 200, 4000),
      maxTotalChars: clamp(Number(patch.episodic.maxTotalChars ?? base.maxTotalChars), 500, 20000),
      tauDays: clamp(Number(patch.episodic.tauDays ?? base.tauDays), 1, 3650),
      minRatio: clamp(Number(patch.episodic.minRatio ?? base.minRatio), 0.01, 1),
    };
    touched = true;
  }
  // 情绪部分更新（MOOD-V2 §5.5）：唯一口径 0..1 分数（客户端已 ÷100 发送），逐值钳制后整体归一。
  if (patch.emotions !== null && typeof patch.emotions === 'object' && !Array.isArray(patch.emotions)) {
    for (const id of EMOTION_IDS) {
      const raw = patch.emotions[id];
      if (typeof raw !== 'number' || !Number.isFinite(raw)) continue;
      state.emotions[id] = clamp(raw, 0, 1);
      touched = true;
      emotionTouched = true;
    }
    if (emotionTouched) state.emotions = normalizeEmotions(state.emotions);
  }
  if (emotionTouched) state.updatedAt = now;
  if (touched) {
    if (!saveSessionState(sessionId, state)) {
      return json({ ok: false, code: 'save-failed', error: '状态保存失败' }, 500);
    }
    sessionCache.set(sessionId, state);
  }
  return json({ ok: true, state });
}

async function handleMemory(_ctx, request) {
  if (request.method !== 'POST') return badRequest('bad-method', '该路由仅支持 POST 请求');
  const body = await readJsonBody(request);
  if (body === null) return badRequest('memory-invalid', '请求体必须是 JSON 对象');
  const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
  if (sessionId === '') return badRequest('memory-invalid', '缺少 sessionId');
  if (!isWhitelisted(sessionId)) return json({ ok: false, code: 'not-whitelisted', error: '该会话不在白名单内，不记录任何变量' }, 403);
  const action = body.action;
  if (action !== 'add' && action !== 'update' && action !== 'remove') {
    return badRequest('memory-invalid', 'action 必须是 add、update 或 remove');
  }
  const state = getSessionState(sessionId);
  if (!Array.isArray(state.memories)) state.memories = [];
  const now = Date.now();

  if (action === 'add') {
    const clean = sanitizeCandidate(body.entry);
    if (!clean) return badRequest('memory-invalid', '记忆内容无效');
    state.memories = mergeCandidate(state.memories, clean);
  } else if (action === 'update') {
    const entry = body.entry;
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry) || typeof entry.id !== 'string' || entry.id === '') {
      return badRequest('memory-invalid', 'update 需要提供 entry.id');
    }
    const index = state.memories.findIndex((memory) => memory.id === entry.id);
    if (index === -1) return badRequest('memory-invalid', '找不到要更新的记忆');
    const old = state.memories[index];
    const merged = { ...old };
    for (const key of ['kind', 'text', 'keywords', 'importance', 'factKey']) {
      if (entry[key] !== undefined) merged[key] = entry[key];
    }
    const clean = sanitizeCandidate(merged);
    if (!clean) return badRequest('memory-invalid', '记忆内容无效');
    clean.id = old.id;
    clean.createdAt = old.createdAt;
    clean.lastRecalledAt = old.lastRecalledAt;
    state.memories[index] = clean;
  } else {
    const id = body.entry && typeof body.entry === 'object' ? body.entry.id : undefined;
    if (typeof id !== 'string' || id === '') return badRequest('memory-invalid', 'remove 需要提供 entry.id');
    const before = state.memories.length;
    state.memories = state.memories.filter((memory) => memory.id !== id);
    if (state.memories.length === before) return badRequest('memory-invalid', '找不到要删除的记忆');
  }

  state.memories = trimMemories(state.memories, now, config.memory ? config.memory.halfLifeDays : 30);
  state.updatedAt = now;
  if (!saveSessionState(sessionId, state)) {
    return json({ ok: false, code: 'save-failed', error: '状态保存失败' }, 500);
  }
  sessionCache.set(sessionId, state);
  return json({ ok: true, memories: state.memories });
}

async function handleDiagnostics(_ctx, request) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return badRequest('bad-method', '该路由仅支持 GET 请求');
  }
  return json({ ok: true, diagnostics: publicDiagnostics() });
}

/* ------------------------------------------------ 数据导出/导入（P5） */

/** 备份单个文件到备份目录（逐文件读+写，可靠且无需原子性）。 */
function backupFile(source, backupDir, relativePath) {
  if (!existsSync(source)) return;
  const target = join(backupDir, relativePath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, readFileSync(source));
}

/** 从备份目录逐文件复制回原位（导入失败时尽力恢复，M6）。 */
function restoreFromBackup(backupDir) {
  try {
    const root = dataDir();
    const restoreTree = (dir, relative) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const from = join(dir, entry.name);
        const to = join(root, relative, entry.name);
        if (entry.isDirectory()) {
          restoreTree(from, join(relative, entry.name));
        } else {
          mkdirSync(dirname(to), { recursive: true });
          writeFileSync(to, readFileSync(from));
        }
      }
    };
    restoreTree(backupDir, '');
    recordError('导入失败，已从备份恢复');
  } catch (error) {
    recordError(`从备份恢复失败：${errorMessage(error)}`);
  }
}

/** GET /export：导出全部数据（配置 + 主日程 + 全部会话状态，含非白名单历史）。 */
async function handleExport(_ctx, request) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return badRequest('bad-method', '该路由仅支持 GET 请求');
  }
  const sessionsExport = {};
  try {
    const sessionsDir = join(dataDir(), 'sessions');
    if (existsSync(sessionsDir)) {
      for (const name of readdirSync(sessionsDir)) {
        if (!name.endsWith('.json')) continue;
        try {
          const raw = JSON.parse(readFileSync(join(sessionsDir, name), 'utf8'));
          const id = raw && typeof raw.sessionId === 'string' ? raw.sessionId : '';
          if (id === '') continue;
          sessionsExport[id] = loadSessionState(id);
        } catch {
          // 损坏文件跳过，不中断导出。
        }
      }
    }
    // 缓存中的会话（文件可能尚未落盘）也导出。
    for (const [id, state] of sessionCache) {
      if (sessionsExport[id] === undefined) sessionsExport[id] = state;
    }
  } catch (error) {
    recordError(`导出会话失败：${errorMessage(error)}`);
  }
  return json({
    version: 1,
    exportedAt: Date.now(),
    config,
    schedule,
    sessions: sessionsExport,
  });
}

/** POST /import：备份现有数据到 .backup-<ts>/ 后整体替换（配置 + 主日程 + 会话状态）。 */
async function handleImport(_ctx, request) {
  if (request.method !== 'POST') return badRequest('bad-method', '该路由仅支持 POST 请求');
  const body = await readJsonBody(request);
  if (body === null) return badRequest('import-invalid', '请求体必须是 JSON 对象');
  const data = body.data;
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    return badRequest('import-invalid', 'data 必须是对象');
  }
  if (data.config === null || typeof data.config !== 'object' || Array.isArray(data.config)) {
    return badRequest('import-invalid', 'data.config 必须是对象');
  }
  if (data.schedule === null || typeof data.schedule !== 'object' || Array.isArray(data.schedule)) {
    return badRequest('import-invalid', 'data.schedule 必须是对象');
  }
  if (data.sessions === null || typeof data.sessions !== 'object' || Array.isArray(data.sessions)) {
    return badRequest('import-invalid', 'data.sessions 必须是对象');
  }

  // 清洗（复用 lib sanitize）。
  const cleanConfig = sanitizeConfig(data.config);
  const cleanSchedule = sanitizeScheduleDoc(data.schedule);
  const cleanSessions = {};
  for (const [id, raw] of Object.entries(data.sessions)) {
    if (typeof id !== 'string' || id === '') continue;
    const merged = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    cleanSessions[id] = sanitizeSessionState({ ...merged, sessionId: id });
  }
  if (Object.keys(cleanSessions).length === 0) {
    return badRequest('import-invalid', '没有可导入的会话状态');
  }
  if (Object.keys(cleanSessions).length > 200) {
    return badRequest('import-invalid', `会话数量超过 200（当前 ${Object.keys(cleanSessions).length}）`);
  }

  // 先备份现有数据（config.json / schedule.json / sessions/*）。
  const ts = Date.now();
  const backupDir = join(dataDir(), `.backup-${ts}`);
  try {
    backupFile(configFile(), backupDir, 'config.json');
    backupFile(scheduleFile(), backupDir, 'schedule.json');
    const sessionsDir = join(dataDir(), 'sessions');
    if (existsSync(sessionsDir)) {
      for (const name of readdirSync(sessionsDir)) {
        if (!name.endsWith('.json')) continue;
        backupFile(join(sessionsDir, name), backupDir, join('sessions', name));
      }
    }
  } catch (error) {
    return json({ ok: false, code: 'import-invalid', error: `备份现有数据失败：${errorMessage(error)}` }, 500);
  }

  // 写入新数据；会话写入失败时从备份目录尽力恢复。
  if (!saveConfig(cleanConfig)) {
    return json({ ok: false, code: 'save-failed', error: '配置写入失败' }, 500);
  }
  if (!saveSchedule(cleanSchedule)) {
    return json({ ok: false, code: 'save-failed', error: '日程写入失败' }, 500);
  }
  for (const [id, state] of Object.entries(cleanSessions)) {
    if (!saveSessionState(id, state)) {
      restoreFromBackup(backupDir);
      return json({ ok: false, code: 'import-failed', error: '导入失败，已尝试恢复' }, 500);
    }
  }

  // 更新内存视图。
  config = cleanConfig;
  schedule = cleanSchedule;
  sessionCache.clear();
  for (const [id, state] of Object.entries(cleanSessions)) sessionCache.set(id, state);
  log(`imported ${Object.keys(cleanSessions).length} sessions (backup .backup-${ts})`);
  return json({
    ok: true,
    summary: `已导入：配置、主日程、${Object.keys(cleanSessions).length} 个会话状态（旧数据备份至 .backup-${ts}）`,
  });
}

/** 懒加载会话标题：?ids=a,b,c（≤20 个），命中缓存立即返回，未命中走慢读并写缓存。 */
async function handleTitles(ctx, request) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return badRequest('bad-method', '该路由仅支持 GET 请求');
  }
  let idsParam = '';
  try {
    idsParam = new URL(request.url ?? '', 'http://localhost').searchParams.get('ids') ?? '';
  } catch {
    // 无 query：返回空标题表。
  }
  const ids = [];
  const seenIds = new Set();
  for (const piece of String(idsParam).split(',')) {
    const id = piece.trim();
    if (id === '' || seenIds.has(id)) continue;
    seenIds.add(id);
    ids.push(id);
    if (ids.length >= MAX_TITLE_FETCH_IDS) break;
  }
  const titles = {};
  const missing = [];
  for (const id of ids) {
    const cached = cachedTitle(id);
    if (cached !== null) titles[id] = cached;
    else missing.push(id);
  }
  const service = ctx && ctx.sessionQuery && typeof ctx.sessionQuery.readTitleSnapshots === 'function' ? ctx.sessionQuery : null;
  if (service !== null && missing.length > 0) {
    try {
      const snapshots = await bounded(service.readTitleSnapshots(missing), TITLES_FETCH_TIMEOUT_MS);
      if (snapshots !== TIMEOUT) {
        const fetched = titlesFromSnapshots(snapshots);
        for (const id of missing) {
          const title = typeof fetched[id] === 'string' ? fetched[id] : '';
          titles[id] = title;
          // 只缓存非空标题：缺失标题的会话允许在 TTL 内再次尝试（标题后补场景）。
          if (title !== '') storeTitle(id, title);
        }
      }
    } catch (error) {
      recordError(`标题懒加载失败：${errorMessage(error)}`);
    }
  }
  return json({ ok: true, titles });
}

/* ---------------------------------------------------------------- 挂载 */

/**
 * agent/turn-stopping：每轮收尾簿记。① memory.autoExtract 开启时
 * fire-and-forget 提炼记忆；② 情绪自动更新（MOOD-V2 §5.3，默认开）。
 * 两者都不 await，失败只记 diagnostics.errors。
 */
function makeTurnStopping(ctx) {
  return function onTurnStopping({ agent }) {
    try {
      const sessionId = agent && typeof agent === 'object' && agent.session && typeof agent.session === 'object'
        ? agent.session.id
        : undefined;
      if (typeof sessionId !== 'string' || sessionId === '') return;
      if (!isWhitelisted(sessionId)) return;

      // ① 记忆自动提炼（原有逻辑，默认关）。
      const mem = config.memory;
      if (mem && mem.enabled === true && mem.autoExtract === true) {
        if (!ctx.llm) {
          recordError('记忆自动提炼未执行：llm 不可用');
        } else {
          const transcript = transcriptOf(agent.session);
          if (transcript !== '') {
            const selection = pickModel(agent, mem);
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), EXTRACT_TIMEOUT_MS);
            extractMemories(ctx.llm, selection, transcript, controller.signal)
              .then((entries) => {
                clearTimeout(timer);
                if (!Array.isArray(entries) || entries.length === 0) return;
                const state = getSessionState(sessionId);
                const now = Date.now();
                const today = timeInZone(now, config.timezone).dateISO;
                if (state.memoryQuotaUsedDay !== today) {
                  state.memoryQuotaUsedDay = today;
                  state.memoryQuotaUsed = 0;
                }
                const quota = Number.isFinite(mem.dailyQuota) ? mem.dailyQuota : 0;
                let used = Number.isFinite(state.memoryQuotaUsed) ? state.memoryQuotaUsed : 0;
                let added = 0;
                for (const entry of entries) {
                  if (used >= quota) break;
                  const clean = sanitizeCandidate(entry);
                  if (!clean) continue;
                  state.memories = mergeCandidate(state.memories, clean);
                  used += 1;
                  added += 1;
                }
                if (added > 0) {
                  state.memoryQuotaUsed = used;
                  state.memories = trimMemories(state.memories, now, mem.halfLifeDays);
                  sessionCache.set(sessionId, state);
                  saveSessionState(sessionId, state);
                }
              })
              .catch((error) => {
                clearTimeout(timer);
                recordError(`记忆自动提炼失败：${errorMessage(error)}`);
              });
          }
        }
      }

      // ② 情绪自动更新（fire-and-forget，默认开）。
      scheduleEmotionUpdate(ctx, agent, sessionId);
    } catch (error) {
      recordError(`turn-stopping 处理失败：${errorMessage(error)}`);
    }
  };
}

/** 记录一次挂载阶段失败（仅日志，不落盘）。 */
function recordMountFailure(step, error) {
  log(`mount step failed: ${step}: ${errorMessage(error)}`);
}

function mount(ctx) {
  config = loadConfig();
  schedule = loadSchedule();
  toolSessionId = '';
  toolCtx = ctx;
  // 会话级设置（SESSION-SCOPED）：补种依赖 config 模板，挂载时清缓存，
  // 让所有会话状态在下次访问时按当前模板重新加载/补种（磁盘为准）。
  sessionCache.clear();

  // 每个注册独立 try/catch：任何一个失败都不再中断其余挂载步骤
  // （防止旧代注册残留导致重名冲突时整插件静默失去工具/监听器）。
  try {
    ctx.effect(
      () => ctx.systemPrompt.context({ name, order: 100, text: (assembly) => provider(assembly) }),
      `${name}: system prompt context`,
    );
  } catch (error) {
    recordMountFailure('context', error);
  }

  try {
    ctx.effect(() => {
      const register = (path, handler) => ctx.connection.fetch.register({
        path: `${BASE}${path}`,
        methods: ['GET', 'HEAD', 'POST'],
        requestBody: 'buffered',
        fetch: route(handler),
      });
      const disposers = [
        register('/state', (request) => handleState(ctx, request)),
        register('/config', (request) => handleConfig(ctx, request)),
        register('/schedule', (request) => handleSchedule(ctx, request)),
        register('/session', (request) => handleSession(ctx, request)),
        register('/memory', (request) => handleMemory(ctx, request)),
        register('/diagnostics', (request) => handleDiagnostics(ctx, request)),
        register('/titles', (request) => handleTitles(ctx, request)),
        register('/export', (request) => handleExport(ctx, request)),
        register('/import', (request) => handleImport(ctx, request)),
      ];
      return () => {
        for (const dispose of disposers) {
          try { dispose(); } catch { /* 继续注销其余 */ }
        }
      };
    }, `${name}: routes`);
  } catch (error) {
    recordMountFailure('routes', error);
  }

  try {
    ctx.effect(() => ctx.tools.register(scheduleSetTool, { when: toolWhen }), `${name}: tool: psyche_schedule_set`);
  } catch (error) {
    recordMountFailure('tool:psyche_schedule_set', error);
  }
  try {
    ctx.effect(() => ctx.tools.register(scheduleQueryTool, { when: toolWhen }), `${name}: tool: psyche_schedule_query`);
  } catch (error) {
    recordMountFailure('tool:psyche_schedule_query', error);
  }
  try {
    ctx.effect(() => ctx.tools.register(eventSetTool, { when: toolWhen }), `${name}: tool: psyche_event_set`);
  } catch (error) {
    recordMountFailure('tool:psyche_event_set', error);
  }
  try {
    ctx.effect(() => ctx.tools.register(eventQueryTool, { when: toolWhen }), `${name}: tool: psyche_event_query`);
  } catch (error) {
    recordMountFailure('tool:psyche_event_query', error);
  }
  try {
    ctx.effect(() => ctx.tools.register(configSetTool, { when: toolWhen }), `${name}: tool: psyche_config_set`);
  } catch (error) {
    recordMountFailure('tool:psyche_config_set', error);
  }
  try {
    ctx.effect(() => ctx.tools.register(configQueryTool, { when: toolWhen }), `${name}: tool: psyche_config_query`);
  } catch (error) {
    recordMountFailure('tool:psyche_config_query', error);
  }
  try {
    ctx.effect(() => ctx.tools.register(chatSearchTool, { when: toolWhen }), `${name}: tool: psyche_chat_search`);
  } catch (error) {
    recordMountFailure('tool:psyche_chat_search', error);
  }

  try {
    ctx.effect(() => ctx.on('session/event', onSessionEvent), `${name}: session/event listener`);
  } catch (error) {
    recordMountFailure('session/event', error);
  }
  try {
    ctx.effect(() => ctx.on('agent/turn-stopping', makeTurnStopping(ctx)), `${name}: agent/turn-stopping listener`);
  } catch (error) {
    recordMountFailure('turn-stopping', error);
  }

  // /psyche 指令（P4c）：在本会话打开/关闭状态注入；白名单仍保留，仅暂停本会话。
  try {
    ctx.plugin({
      name: 'psyche-flow-command',
      inject: ['commands'],
      apply(c) {
        c.effect(() => c.commands.register({
          name: 'psyche',
          description: '心灵流动：在本会话打开/关闭状态注入（/psyche off|on|auto）',
          input: { hint: 'off 关闭 / on 打开 / auto 恢复默认；留空查看状态' },
          handler: (inv) => {
            try {
              const session = inv && inv.agent && inv.agent.session;
              const arg = String((inv && inv.rawInput) || '').trim().toLowerCase();
              const id = session && typeof session.id === 'string' ? session.id : '';
              if (id === '') return { kind: 'error', text: '无法确定当前会话' };
              if (!isWhitelisted(id)) return { kind: 'success', text: '本会话不在白名单内，心灵流动未生效。' };
              const st = getSessionState(id);
              if (arg === '') {
                return {
                  kind: 'success',
                  text: st.injectionEnabled === false
                    ? '本会话注入已关闭。用 /psyche on 重新打开。'
                    : '本会话注入已开启。用 /psyche off 可暂停。',
                };
              }
              if (arg === 'off') {
                st.injectionEnabled = false;
                sessionCache.set(id, st);
                saveSessionState(id, st);
                return { kind: 'success', text: '本会话注入已关闭。用 /psyche on 重新打开。' };
              }
              if (arg === 'on' || arg === 'auto') {
                st.injectionEnabled = true;
                sessionCache.set(id, st);
                saveSessionState(id, st);
                return { kind: 'success', text: '本会话注入已开启。' };
              }
              return { kind: 'error', text: '用法：/psyche off|on|auto（留空查看状态）' };
            } catch (error) {
              return { kind: 'error', text: `操作失败：${errorMessage(error)}` };
            }
          },
        }), 'dsh-psyche-flow: /psyche');
      },
    });
  } catch (error) {
    recordMountFailure('/psyche command', error);
  }
}

export function apply(ctx) {
  // 挂载失败只 warn，绝不把 profile 带崩（CONTRACT §6）。
  try {
    mount(ctx);
  } catch (error) {
    console.warn(`[${name}] mount failed`, error);
  }
}

/** 仅供测试使用的内部工具（MOOD-V2 §5 测试要求；运行时不承诺稳定）。 */
export const __test = {
  parseEmotionJson,
  blendEmotions,
  recentExchange,
};
