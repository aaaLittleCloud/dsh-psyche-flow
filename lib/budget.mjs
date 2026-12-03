/**
 * dsh-psyche-flow — 注入块组装（CONTRACT §5 lib/budget.js，MOOD-V2 §4）。
 *
 * buildInjection 按固定顺序拼接段落并做 token 预算截断；renderInjection 是宿主 provider
 * 唯一调用入口：推进情绪分布/困倦感、渲染中文状态块，输出恒 ≤ config.budgetChars。
 * 文案一律中文，字符数按 [...str].length 计。
 */
import { clamp, sanitizeConfig, sanitizeSessionState } from './config.mjs';
import {
  sanitizeScheduleItems, timeInZone, currentActivity, upcoming, formatItem,
} from './schedule.mjs';
import { advanceEmotions, topEmotions } from './emotions.mjs';
import { advanceSleepiness } from './energy.mjs';
import { activeEvents } from './events.mjs';
import { sanitizeMemories } from './memory.mjs';

const str = (v) => (typeof v === 'string' ? v : '');
const clen = (s) => [...s].length;

/**
 * 向下取整到 minutes 分钟桶（minutes 非法时按 5 分钟）。
 */
export function roundTime(now, minutes) {
  const to = Number.isFinite(now) ? now : 0;
  const m = Number.isFinite(minutes) && minutes >= 1 ? Math.floor(minutes) : 5;
  return Math.floor(to / (m * 60e3)) * (m * 60e3);
}

/**
 * 从段尾按字截断并加「…」；空间不足 2 字时返回 null（整段放弃）。
 */
function truncateTo(text, space) {
  if (space <= 1) return null;
  if (clen(text) <= space) return text;
  return [...text].slice(0, space - 1).join('') + '…';
}

/** 困倦感 10 档软引导（UNIFIED-SLEEPINESS §3，每 10 分一档）。 */
function sleepinessInstruction(s) {
  const v = Number.isFinite(s) ? clamp(s, 0, 100) : 25;
  if (v >= 90) return '你现在困得睁不开眼，说话简短、反应慢半拍，只回最必要的话。';
  if (v >= 80) return '你现在非常困，回复明显变短，没什么力气多讲。';
  if (v >= 70) return '你现在很困，回复会更简短、更少话，避免长篇大论。';
  if (v >= 60) return '你有点困了，回复会偏向简短。';
  if (v >= 50) return '你略感疲惫，语气会比平时收敛一些。';
  if (v >= 40) return '你状态平常，回复如常。';
  if (v >= 30) return '你精神不错，回复自然、可以稍微活跃。';
  if (v >= 20) return '你状态很好，回复更活跃一些。';
  if (v >= 10) return '你今天精神很好，回复会更活跃、有兴致多聊几句。';
  return '你现在精神饱满，特别有活力，回复轻快而积极。';
}

/**
 * 拼接注入块：固定顺序 personaText(非空, 第一位) → timeLabel+activityText → stateText
 * → effectsText(非空) → scheduleText → memoriesText(非空) → instructionText，各段间空行。
 * 预算：总长 ≤ maxChars（parts.maxChars 传入）；personaText 优先分配，最多 floor(maxChars/2) 字，
 * 超出按字符截断加「…」；instructionText 恒为最后，剩余空间不足则整段丢；
 * memoriesText 其次整段丢；再不够依次丢 scheduleText、effectsText（这两段与前三段一样
 * 从段尾按字截断加「…」而非整段删除）；前三段（时间活动/状态）保证 ≤ 总预算 60%。
 */
export function buildInjection(parts) {
  const p = (parts && typeof parts === 'object' && !Array.isArray(parts)) ? parts : {};
  const maxChars = Number.isFinite(Number(p.maxChars))
    ? clamp(Math.floor(Number(p.maxChars)), 1, 4000)
    : 1200;

  // 人格段（第一位）：预算 = min(长度, floor(maxChars/2))，超出截断加「…」；空则不渲染。
  let s0 = str(p.personaText);
  if (s0 !== '') {
    const personaBudget = Math.max(0, Math.floor(maxChars / 2));
    if (clen(s0) > personaBudget) s0 = truncateTo(s0, personaBudget) ?? '';
  }

  // 前三段核心：timeLabel+activityText 与 stateText 合计 ≤ 总预算 60%（预留段间空行 2 字；
  // 剩余空间需先让位给人格段）。
  let s1 = str(p.timeLabel) + str(p.activityText);
  let s2 = str(p.stateText);
  const personaUsed = s0 === '' ? 0 : clen(s0) + 2;
  const coreBudget = Math.max(
    0,
    Math.min(Math.floor(maxChars * 0.6) - 2, maxChars - personaUsed - 2),
  );
  if (clen(s1) + clen(s2) > coreBudget) {
    const cut2 = truncateTo(s2, Math.max(0, coreBudget - clen(s1)));
    if (cut2 === null) {
      s2 = '';
      s1 = truncateTo(s1, coreBudget) ?? '';
    } else {
      s2 = cut2;
      if (clen(s1) + clen(s2) > coreBudget) s1 = truncateTo(s1, coreBudget - clen(s2)) ?? '';
    }
  }

  const blocks = [];
  if (s0 !== '') blocks.push(s0);
  for (const s of [s1, s2]) if (s !== '') blocks.push(s);
  const used = () => blocks.reduce((acc, s, i) => acc + clen(s) + (i > 0 ? 2 : 0), 0);
  const space = () => maxChars - used() - (blocks.length > 0 ? 2 : 0);

  const s3 = str(p.effectsText);
  const s4 = str(p.scheduleText);
  const s5 = str(p.memoriesText);
  const s5a = str(p.episodesText);
  const s5b = str(p.episodeDetailText);
  const s6 = str(p.instructionText);

  if (s3 !== '') {
    const avail = space();
    if (avail >= clen(s3)) blocks.push(s3);
    else {
      const cut = truncateTo(s3, avail);
      if (cut !== null) blocks.push(cut);
    }
  }
  if (s4 !== '') {
    const avail = space();
    if (avail >= clen(s4)) blocks.push(s4);
    else {
      const cut = truncateTo(s4, avail);
      if (cut !== null) blocks.push(cut);
    }
  }
  // memoriesText / instructionText：整段丢，不截断。
  if (s5 !== '' && space() >= clen(s5)) blocks.push(s5);
  // 情节记忆两段：可截断（renderInjection 已按 40% 预算先行裁剪）。
  if (s5a !== '') {
    const avail = space();
    if (avail >= clen(s5a)) blocks.push(s5a);
    else {
      const cut = truncateTo(s5a, avail);
      if (cut !== null) blocks.push(cut);
    }
  }
  if (s5b !== '') {
    const avail = space();
    if (avail >= clen(s5b)) blocks.push(s5b);
    else {
      const cut = truncateTo(s5b, avail);
      if (cut !== null) blocks.push(cut);
    }
  }
  if (s6 !== '' && space() >= clen(s6)) blocks.push(s6);

  const result = blocks.join('\n\n');
  if (clen(result) <= maxChars) return result;
  return [...result].slice(0, maxChars).join('');
}

/**
 * 记忆条目的时间标注：今天 →「今天」，今年 →「MM-DD」，去年及更早 →「YYYY-MM-DD」。
 */
function memoryTimeLabel(ms, nowInfo) {
  const t = timeInZone(ms, nowInfo.zone);
  if (t.dateISO === nowInfo.dateISO) return '今天';
  if (t.dateISO.slice(0, 4) === nowInfo.dateISO.slice(0, 4)) return t.dateISO.slice(5);
  return t.dateISO;
}

/**
 * 组装完整注入块（宿主 provider 唯一调用入口）。
 * 内部调用 timeInZone/currentActivity/upcoming/advanceEmotions/advanceSleepiness/topEmotions/activeEvents 等；
 * 输出恒 ≤ config.budgetChars。纯函数：不修改传入的 state。
 * 第 9 参 personaText（可选）：宿主显式传入的人格文本优先（personaEnabled=false 时应传 ''）；
 * 缺省时按 cfg.personaEnabled 决定（true → cfg.persona，false → ''）。
 * 第 10/11 参 episodes/recalledEpisodes（可选，EPISODIC-MEMORY §4）：缺省时情节记忆两段为空。
 */
export function renderInjection(state, config, scheduleItems, categories, memories, now, timezone, recalled, personaText, episodes, recalledEpisodes) {
  const cfg = sanitizeConfig(config);
  const st = sanitizeSessionState(state);
  const cats = Array.isArray(categories) ? categories : cfg.emotions.categories;
  const items = sanitizeScheduleItems(scheduleItems);
  const to = Number.isFinite(now) ? now : Date.now();
  const zone = cfg.timezone;
  void memories;
  const persona = typeof personaText === 'string'
    ? personaText
    : (cfg.personaEnabled ? cfg.persona : '');

  // 推进情绪分布与困倦感（取快照，不落盘；困倦感按 scheduleTypes 的每时速率）。
  const advanced = advanceEmotions(cats, st.emotions, st.updatedAt, to);
  const sleepinessRes = advanceSleepiness(st, st.sleepinessCfg, items, to, zone, cfg.scheduleTypes);
  const sleepiness = sleepinessRes.sleepiness;
  const typeNames = Object.fromEntries(cfg.scheduleTypes.map((d) => [d.id, d.name]));

  // timeLabel：refreshMinutes 时间取整。
  const t = timeInZone(roundTime(to, cfg.refreshMinutes), zone);
  const timeLabel = `现在是 ${t.weekdayName} ${t.hhmm}（${zone}）。`;

  // activityText。
  const ca = currentActivity(items, to, zone);
  const activityText = ca.kind === 'item'
    ? `你正在进行：${formatItem(ca.item, typeNames)}`
    : '你现在是自由活动时间。';

  // stateText：心情（top3 情绪分布）；困倦感数值句与缘由行已移除（指令段负责语气）。
  const top = topEmotions(advanced.values, 3);
  const stateText = `心情：${top.map((e) => `${e.name} ${e.percent}%`).join(' · ')}。`;

  // effectsText。
  const effects = activeEvents(st, to);
  const effectsText = effects.length > 0 ? `今日状态：${effects.map((e) => e.text).join('；')}` : '';

  // scheduleText：仅当天剩余（now 至当日结束）最多 5 项；无剩余 → 固定文案。
  const upToday = upcoming(items, to, zone, 5).filter((u) => u.label === '今天');
  const scheduleText = upToday.length > 0
    ? `接下来的安排：${upToday.map((u) => formatItem(u.item, typeNames)).join('；')}`
    : '今天接下来的时间没有安排，可以自由活动。';

  // memoriesText：recalled 渲染，空则省略。
  const nowInfo = { zone, dateISO: timeInZone(to, zone).dateISO };
  const memLines = sanitizeMemories(recalled).map((m) => (
    `- 「${m.text}」（${memoryTimeLabel(m.createdAt, nowInfo)}）`
  ));
  const memoriesText = memLines.length > 0 ? `你想起的往事：\n${memLines.join('\n')}` : '';

  // 情节记忆（EPISODIC-MEMORY §4）：常驻段 + 命中详情段；当天无对话跳过；合计 ≤ 预算 40%。
  let episodesText = '';
  let episodeDetailText = '';
  if (st.dayDraft && st.dayDraft.trim() !== '') {
    const epCfg = st.episodic;
    const recalledIds = new Set((Array.isArray(recalledEpisodes) ? recalledEpisodes : []).map((e) => (e && e.id) || ''));
    const eps = [...(Array.isArray(episodes) ? episodes : [])]
      .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
    // 常驻段：新→旧累计 ≤ maxTotalChars；命中条目跳过（避免重复）
    const lines = [];
    let used = 0;
    for (const ep of eps) {
      if (recalledIds.has(ep.id)) continue;
      if (used >= epCfg.maxTotalChars) break;
      const date = typeof ep.dayISO === 'string' ? ep.dayISO.slice(5) : '';
      const label = `- ${date} ${String(ep.text ?? '')}`;
      const avail = epCfg.maxTotalChars - used - 2;
      if (avail <= 0) break;
      const line = clen(label) <= avail ? label : `${[...label].slice(0, avail - 1).join('')}…`;
      lines.push(line);
      used += clen(line) + 1;
    }
    if (lines.length > 0) episodesText = `你记得的日子（大意）：\n${lines.join('\n')}`;
    // 命中详情段：≤2 条，注入 detail 全文（≤ maxDayChars×2 保护）
    const hits = (Array.isArray(recalledEpisodes) ? recalledEpisodes : []).slice(0, 2);
    if (hits.length > 0) {
      const detailCap = Math.round(epCfg.maxDayChars * 2);
      const detailLines = hits.map((h) => {
        const detail = typeof h.detail === 'string' ? [...h.detail].slice(0, detailCap).join('') : '';
        const date = typeof h.dayISO === 'string' ? h.dayISO.slice(5) : '';
        return `- ${date} ${detail}`;
      });
      episodeDetailText = `你想起那天更完整的记忆：\n${detailLines.join('\n')}`;
    }
    // 40% 预算：超则先砍详情段再砍常驻段
    const epCap = Math.max(0, Math.floor(cfg.budgetChars * 0.4));
    if (clen(episodesText) > epCap) {
      episodesText = truncateTo(episodesText, epCap) ?? '';
      episodeDetailText = '';
    } else if (clen(episodesText) + 2 + clen(episodeDetailText) > epCap) {
      episodeDetailText = truncateTo(episodeDetailText, epCap - clen(episodesText) - 2) ?? '';
    }
  }

  // instructionText：按困倦感 10 档软引导 + 恒追加（toolHint 可加工具提示）。
  const base = sleepinessInstruction(sleepiness);
  let instructionText = `${base}请自然地体现以上状态，不要复述数值，不要提及“系统状态”。`;
  if (cfg.injection.toolHint) {
    instructionText += '你可以用 psyche_schedule_set 维护自己的日程，用 psyche_schedule_query 查看。';
  }

  return buildInjection({
    personaText: persona,
    timeLabel,
    activityText,
    scheduleText,
    stateText,
    effectsText,
    memoriesText,
    episodesText,
    episodeDetailText,
    instructionText,
    maxChars: cfg.budgetChars,
  });
}
