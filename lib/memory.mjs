/**
 * dsh-psyche-flow — 淡忘记忆（CONTRACT §5 lib/memory.js）。
 *
 * 中文分词用 Intl.Segmenter('zh', {granularity:'word'})；鲜活度按重要性加权的半衰期
 * 指数衰减；recall 按命中×鲜活度×重要性排序取前 maxRecall；extractMemories 是可选的
 * LLM 辅助函数，任何异常一律返回 []（绝不 throw）。
 */
import crypto from 'node:crypto';
import { DICT, STOP_WORDS } from './dict.mjs';

/** 数值字段：非有限数回退默认值，否则钳制到 [min,max]。 */
function num(v, def, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, n));
}

/** 停用词集合（来自 dict.mjs 的 STOP_WORDS）。 */
const STOPWORDS = new Set(STOP_WORDS);

/** 词典集合 + 最长词长（正向最长匹配用）。 */
const DICT_SET = new Set(DICT);
const DICT_MAX_LEN = DICT.reduce((max, w) => Math.max(max, [...w].length), 2);

const SEGMENTER = new Intl.Segmenter('zh', { granularity: 'word' });

/** 归一化 token：纯 ASCII 字母数字统一小写，其余去首尾空白。 */
function normalizeToken(s) {
  const t = String(s ?? '').trim();
  if (t === '') return '';
  if (/^[A-Za-z0-9]+$/.test(t)) return t.toLowerCase();
  return t;
}

/** 是否为单字 CJK 汉字。 */
function isSingleHan(s) {
  return [...s].length === 1 && /[\u4e00-\u9fff]/.test(s);
}

/** 正向最长匹配：把连续单字按 DICT 合并（优先更长匹配；匹配不到保留单字）。 */
function fmmMerge(chars) {
  const out = [];
  let i = 0;
  while (i < chars.length) {
    let matched = null;
    for (let len = Math.min(DICT_MAX_LEN, chars.length - i); len >= 2; len -= 1) {
      const word = chars.slice(i, i + len).join('');
      if (DICT_SET.has(word)) {
        matched = word;
        break;
      }
    }
    if (matched) {
      out.push(matched);
      i += [...matched].length;
    } else {
      out.push(chars[i]);
      i += 1;
    }
  }
  return out;
}

/**
 * 两段式中文分词：先 Intl.Segmenter 分词，再对相邻的连续 CJK 单字段做正向最长匹配
 * （对照 DICT 合并成词，优先更长匹配；匹配不到的字保留单字）；
 * 去空格/标点 → 过滤停用词 → 去重；另收集连续英文/数字串（≥2 字符）。
 * 非字符串输入返回 []。
 */
export function tokenize(text) {
  if (typeof text !== 'string' || text === '') return [];
  // 第一段：Intl.Segmenter 粗分
  const segs = [];
  for (const { segment } of SEGMENTER.segment(text)) {
    const token = normalizeToken(segment);
    if (token === '') continue;
    segs.push(token);
  }
  // 第二段：相邻连续单字 CJK → 正向最长匹配合并
  const merged = [];
  let i = 0;
  while (i < segs.length) {
    if (isSingleHan(segs[i])) {
      let j = i;
      while (j < segs.length && isSingleHan(segs[j])) j += 1;
      merged.push(...fmmMerge(segs.slice(i, j)));
      i = j;
    } else {
      merged.push(segs[i]);
      i += 1;
    }
  }
  // 过滤：去标点/停用词/去重
  const out = [];
  const seen = new Set();
  for (const token of merged) {
    const t = normalizeToken(token);
    if (t === '') continue;
    if (!/[\p{L}\p{N}]/u.test(t)) continue;
    if (STOPWORDS.has(t)) continue;
    if (seen.has(t)) continue;
    seen.add(t);
    out.push(t);
  }
  // 连续英文/数字串（≥2 字符），保持非中文文本行为不变
  for (const m of text.matchAll(/[A-Za-z0-9]{2,}/g)) {
    const token = normalizeToken(m[0]);
    if (token === '' || seen.has(token)) continue;
    seen.add(token);
    out.push(token);
  }
  return out;
}

/** 清洗记忆条目数组：逐条 sanitizeCandidate，总数 ≤500。 */
export function sanitizeMemories(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    const entry = sanitizeCandidate(item);
    if (entry) {
      out.push(entry);
      if (out.length >= 500) break;
    }
  }
  return out;
}

/**
 * 清洗记忆候选 → 完整 entry（id/时间戳生成）；text 为空或输入非对象返回 null。
 * kind ∈ fact|event|feeling；importance 1..5；keywords ≤20 项；text ≤500 字；factKey 可空串。
 */
export function sanitizeCandidate(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const text = typeof raw.text === 'string' ? raw.text.trim() : '';
  if (text === '') return null;
  const createdAt = Number.isFinite(raw.createdAt) ? raw.createdAt : Date.now();
  const keywords = [];
  if (Array.isArray(raw.keywords)) {
    for (const k of raw.keywords) {
      if (typeof k !== 'string') continue;
      const s = k.trim();
      if (s === '') continue;
      keywords.push([...s].slice(0, 50).join(''));
      if (keywords.length >= 20) break;
    }
  }
  return {
    id: typeof raw.id === 'string' && raw.id.trim() !== '' ? raw.id.trim() : crypto.randomUUID(),
    kind: ['fact', 'event', 'feeling'].includes(raw.kind) ? raw.kind : 'fact',
    text: [...text].slice(0, 500).join(''),
    keywords,
    importance: Math.round(num(raw.importance, 3, 1, 5)),
    createdAt,
    lastRecalledAt: Number.isFinite(raw.lastRecalledAt) ? raw.lastRecalledAt : createdAt,
    factKey: typeof raw.factKey === 'string' ? raw.factKey.trim().slice(0, 100) : '',
  };
}

/**
 * 鲜活度：τ = halfLifeDays·(0.6+0.1·importance)·86400e3；f = exp(-(now-createdAt)/τ)；
 * lastRecalledAt 加成 min(1, f + 0.15·exp(-(now-lastRecalledAt)/(7·86400e3)))，上限 1。
 */
export function freshness(entry, now, halfLifeDays) {
  const e = (entry && typeof entry === 'object') ? entry : {};
  const imp = Math.round(num(e.importance, 1, 1, 5));
  const hl = num(halfLifeDays, 30, 1, 3650);
  const to = Number.isFinite(now) ? now : Date.now();
  const created = Number.isFinite(e.createdAt) ? e.createdAt : to;
  const tau = hl * (0.6 + 0.1 * imp) * 86400e3;
  const f = Math.exp(-(to - created) / tau);
  const last = Number.isFinite(e.lastRecalledAt) ? e.lastRecalledAt : created;
  const bonus = 0.15 * Math.exp(-(to - last) / (7 * 86400e3));
  return Math.min(1, f + bonus);
}

/**
 * 召回：messageText 为空 → 全不召回；score = 命中数·freshness·(0.5+0.1·importance)；
 * 命中 = tokenize(messageText) 与 entry.keywords 的整词交集；
 * 分数>0 排序取前 maxRecall，且累计文本 ≤ maxRecallChars（超的跳过）；
 * picked 的 lastRecalledAt=now；返回 {picked, rest, memories}，不修改入参。
 */
export function recall(memories, messageText, now, memoryCfg) {
  const list = sanitizeMemories(memories);
  const cfg = (memoryCfg && typeof memoryCfg === 'object' && !Array.isArray(memoryCfg)) ? memoryCfg : {};
  const maxRecall = Math.max(0, Math.round(num(cfg.maxRecall, 3, 0, 100)));
  const maxRecallChars = Math.max(0, Math.round(num(cfg.maxRecallChars, 300, 0, 1e6)));
  const halfLifeDays = num(cfg.halfLifeDays, 30, 1, 3650);
  const to = Number.isFinite(now) ? now : Date.now();
  const tokens = tokenize(messageText);
  if (tokens.length === 0) return { picked: [], rest: list, memories: list.slice() };

  const scored = list.map((entry, index) => {
    const keywords = Array.isArray(entry.keywords) ? entry.keywords : [];
    let hits = 0;
    for (const kw of keywords) {
      const k = normalizeToken(kw);
      if (k !== '' && tokens.includes(k)) hits += 1;
    }
    const score = hits > 0 ? hits * freshness(entry, to, halfLifeDays) * (0.5 + 0.1 * entry.importance) : 0;
    return { entry, index, score };
  });

  const candidates = scored
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index);

  const picked = [];
  const pickedIndexes = new Set();
  let usedChars = 0;
  for (const s of candidates) {
    if (picked.length >= maxRecall) break;
    const len = [...s.entry.text].length;
    if (usedChars + len > maxRecallChars) continue;
    picked.push({ ...s.entry, lastRecalledAt: to });
    pickedIndexes.add(s.index);
    usedChars += len;
  }

  const rest = list.filter((_, i) => !pickedIndexes.has(i));
  const updated = list.map((e, i) => (pickedIndexes.has(i) ? { ...e, lastRecalledAt: to } : e));
  return { picked, rest, memories: updated };
}

/**
 * 合并候选：factKey 非空且已存在 → 旧条目被替换为候选（保留原 id 与 createdAt）；
 * 否则追加；candidate 非法时原样返回新数组。
 */
export function mergeCandidate(memories, candidate) {
  const list = sanitizeMemories(memories);
  const cand = sanitizeCandidate(candidate);
  if (!cand) return list;
  if (cand.factKey !== '') {
    const idx = list.findIndex((m) => m.factKey === cand.factKey);
    if (idx >= 0) {
      const out = list.slice();
      out[idx] = { ...cand, id: list[idx].id, createdAt: list[idx].createdAt };
      return out;
    }
  }
  return [...list, cand];
}

/** 超出上限按 freshness 升序淘汰（最不鲜活的先出）；幸存者保持原相对顺序。 */
export function trimMemories(memories, now, halfLifeDays, max = 500) {
  const list = sanitizeMemories(memories);
  const cap = Math.max(0, Math.round(num(max, 500, 0, 1e6)));
  const to = Number.isFinite(now) ? now : Date.now();
  const hl = num(halfLifeDays, 30, 1, 3650);
  if (list.length <= cap) return list;
  const ranked = list
    .map((entry, index) => ({ entry, index, f: freshness(entry, to, hl) }))
    .sort((a, b) => a.f - b.f || a.entry.createdAt - b.entry.createdAt || a.index - b.index);
  const drop = new Set(ranked.slice(0, list.length - cap).map((r) => r.index));
  return list.filter((_, i) => !drop.has(i));
}

/**
 * 情节记忆遗忘比例：max(minRatio, exp(-n/tauDays))（n=距当天天数，非负整数；n=0 → 1）。
 */
export function forgetRatio(n, tauDays, minRatio) {
  const tau = Number.isFinite(tauDays) && tauDays > 0 ? tauDays : 30;
  const min = Number.isFinite(minRatio) ? Math.min(1, Math.max(0, minRatio)) : 0.1;
  const days = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  return Math.max(min, Math.exp(-days / tau));
}

/**
 * 情节记忆压缩预算：clamp(round(origChars × forgetRatio(n, tau, minRatio)), 100, maxDayChars)。
 * 预算永不归零（保底 100 字）；cfg = {tauDays, minRatio, maxDayChars}（缺失回默认）。
 */
export function episodeBudget(origChars, n, cfg) {
  const c = (cfg && typeof cfg === 'object' && !Array.isArray(cfg)) ? cfg : {};
  const tauDays = Number.isFinite(c.tauDays) && c.tauDays > 0 ? c.tauDays : 30;
  const minRatio = Number.isFinite(c.minRatio) ? Math.min(1, Math.max(0, c.minRatio)) : 0.1;
  const maxDayChars = Number.isFinite(c.maxDayChars) ? Math.max(100, Math.round(c.maxDayChars)) : 2000;
  const orig = Number.isFinite(origChars) && origChars > 0 ? origChars : 0;
  const raw = Math.round(orig * forgetRatio(n, tauDays, minRatio));
  return Math.min(Math.max(raw, 100), maxDayChars);
}

/**
 * 情节记忆命中召回：tokenize(inputText) 与 episode.keywords + episode.text 的整词交集计分；
 * 命中按（久未想起优先 lastRecalledAt 升序，其次新近优先 createdAt 降序）排序，
 * 取 ≤2 条返回（条目附 score 字段供内部使用，不修改入参）。
 */
export function recallEpisodes(episodes, inputText, opts) {
  void opts;
  if (!Array.isArray(episodes)) return [];
  const tokens = tokenize(inputText);
  if (tokens.length === 0) return [];
  const hits = [];
  for (const ep of episodes) {
    if (!ep || typeof ep !== 'object' || Array.isArray(ep)) continue;
    const keywords = Array.isArray(ep.keywords) ? ep.keywords : [];
    const text = typeof ep.text === 'string' ? ep.text : '';
    let score = 0;
    for (const kw of keywords) {
      const k = normalizeToken(kw);
      if (k !== '' && tokens.includes(k)) score += 1;
    }
    for (const t of tokenize(text)) {
      if (tokens.includes(t)) score += 1;
    }
    if (score > 0) hits.push({ ep, score });
  }
  hits.sort(
    (a, b) => (a.ep.lastRecalledAt ?? 0) - (b.ep.lastRecalledAt ?? 0)
      || (b.ep.createdAt ?? 0) - (a.ep.createdAt ?? 0),
  );
  return hits.slice(0, 2).map(({ ep, score }) => ({ ...ep, score }));
}

const EXTRACT_PROMPT = [
  '你是一个记忆提炼助手。请阅读用户与 AI 的对话，提炼值得长期记住的事实、事件或感受。',
  '只输出一个 JSON 数组，不要输出任何解释或额外文字；没有值得记住的内容时输出 []。',
  '数组元素格式：{"kind":"fact|event|feeling","text":"一句话记忆","importance":1到5的整数,',
  '"factKey":"可空字符串，同主题条目用同一 factKey 以便覆盖","keywords":["关键词，最多10个"]}',
].join('\n');

/** 从流式 chunk 中提取增量文本（兼容 delta/text/content/choices 等常见形态）。 */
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

/** 剥掉 ```json 围栏。 */
function stripFences(s) {
  const t = String(s ?? '').trim();
  const m = t.match(/```(?:json)?\s*([\s\S]*?)```/);
  return m ? m[1].trim() : t;
}

/**
 * 可选的 LLM 提炼：llm 为 {stream: async function*()} 形态；transcriptText ≤4000 字（超出截断）；
 * 解析失败/超时/llm 不可用/signal 中止 → 返回 []（绝不 throw）。
 */
export async function extractMemories(llm, selection, transcriptText, signal) {
  try {
    const text = typeof transcriptText === 'string'
      ? [...transcriptText].slice(0, 4000).join('')
      : '';
    if (text.trim() === '') return [];
    if (!llm || typeof llm.stream !== 'function') return [];
    if (signal && signal.aborted) return [];
    const args = {
      messages: [
        { role: 'system', content: [{ type: 'text', text: EXTRACT_PROMPT }] },
        { role: 'user', content: [{ type: 'text', text }] },
      ],
    };
    if (selection && typeof selection === 'object') {
      if (typeof selection.provider === 'string' && selection.provider !== '') args.provider = selection.provider;
      if (typeof selection.model === 'string' && selection.model !== '') args.model = selection.model;
    }
    let iter;
    try {
      iter = signal ? llm.stream(args, signal) : llm.stream(args);
    } catch {
      return [];
    }
    if (!iter || typeof iter[Symbol.asyncIterator] !== 'function') return [];
    let buffer = '';
    for await (const chunk of iter) {
      if (signal && signal.aborted) return [];
      const delta = chunkDelta(chunk);
      if (typeof delta === 'string') buffer += delta;
      if (buffer.length > 200000) buffer = buffer.slice(-100000);
    }
    const parsed = JSON.parse(stripFences(buffer));
    if (!Array.isArray(parsed)) return [];
    return parsed.map(sanitizeCandidate).filter(Boolean).slice(0, 50);
  } catch {
    return [];
  }
}
