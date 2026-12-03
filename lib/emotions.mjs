/**
 * dsh-psyche-flow — 情绪分布模型（MOOD-V2 §1/§2/§4）。
 *
 * 8 类情绪（joy/sadness/anger/calm/fear/disgust/surprise/contempt）构成百分比分布，
 * 和恒为 1；非平静情绪按各自半衰期指数回归基线，平静 = 余量再整体归一。
 * 全部纯函数：时间一律毫秒时间戳，绝不 throw。
 */

/** 8 类情绪 id（固定顺序）。 */
export const EMOTION_IDS = Object.freeze([
  'joy', 'sadness', 'anger', 'calm', 'fear', 'disgust', 'surprise', 'contempt',
]);

/** 情绪中文名。 */
export const EMOTION_NAMES = Object.freeze({
  joy: '愉悦',
  sadness: '悲伤',
  anger: '愤怒',
  calm: '平静',
  fear: '恐惧',
  disgust: '厌恶',
  surprise: '惊讶',
  contempt: '轻蔑',
});

/** §2 默认类别表（calm 无半衰期，余量再归一；半衰期已整体调快约三分之一）。 */
const DEFAULT_CATEGORIES = Object.freeze([
  { id: 'joy', name: '愉悦', halfLifeHours: 4, baseline: 0.06 },
  { id: 'sadness', name: '悲伤', halfLifeHours: 6, baseline: 0.03 },
  { id: 'anger', name: '愤怒', halfLifeHours: 1.5, baseline: 0.02 },
  { id: 'calm', name: '平静', halfLifeHours: null, baseline: 0.80 },
  { id: 'fear', name: '恐惧', halfLifeHours: 2, baseline: 0.02 },
  { id: 'disgust', name: '厌恶', halfLifeHours: 3, baseline: 0.01 },
  { id: 'surprise', name: '惊讶', halfLifeHours: 0.5, baseline: 0.05 },
  { id: 'contempt', name: '轻蔑', halfLifeHours: 4, baseline: 0.01 },
]);

/** 基线分布（长时间无刺激回归于此，和为 1.00）。 */
const BASELINE_VALUES = Object.freeze({
  calm: 0.80, joy: 0.06, surprise: 0.05, sadness: 0.03,
  anger: 0.02, fear: 0.02, disgust: 0.01, contempt: 0.01,
});

/** 数值字段：非有限数回退默认值，否则钳制到 [min,max]。 */
function num(v, def, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, n));
}

/** 基线分布对象（每次返回新对象）。 */
export function DEFAULT_EMOTIONS() {
  return { ...BASELINE_VALUES };
}

/** 内部：把 categories 数组解析为 id → {halfLifeHours, baseline} 映射（缺失项用默认）。 */
function resolveCategories(categories) {
  const map = {};
  for (const cat of DEFAULT_CATEGORIES) {
    map[cat.id] = { halfLifeHours: cat.halfLifeHours, baseline: cat.baseline };
  }
  if (Array.isArray(categories)) {
    for (const item of categories) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      if (typeof item.id !== 'string' || !EMOTION_IDS.includes(item.id)) continue;
      const def = map[item.id];
      let halfLifeHours = def.halfLifeHours;
      if (item.id !== 'calm') {
        const n = Number(item.halfLifeHours);
        if (Number.isFinite(n)) halfLifeHours = num(n, def.halfLifeHours, 0.1, 720);
      }
      map[item.id] = {
        halfLifeHours: item.id === 'calm' ? null : halfLifeHours,
        baseline: num(item.baseline, def.baseline, 0, 1),
      };
    }
  }
  return map;
}

/**
 * 解析模型置信度（0..100 有限数值，clamp 后返回；非法输入回 0）。
 */
export function parseConfidence(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.min(100, Math.max(0, n));
}

/**
 * 清洗情绪配置 → §2 完整结构：
 * {updateEnabled, blend 0..1, provider, model, debounceMinutes 0.05..1440, timeoutMs 1000..60000,
 *  minConfidence 0..100 默认 50, categories[8 项，按 EMOTION_IDS 顺序，缺失用默认；calm.halfLifeHours 恒 null]}。
 */
export function sanitizeEmotionConfig(raw) {
  const r = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
  let categories;
  if (Array.isArray(r.categories)) {
    const byId = new Map();
    for (const item of r.categories) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      if (typeof item.id !== 'string' || !EMOTION_IDS.includes(item.id)) continue;
      byId.set(item.id, item);
    }
    categories = EMOTION_IDS.map((id) => {
      const item = byId.get(id);
      const def = DEFAULT_CATEGORIES.find((c) => c.id === id);
      const name = item && typeof item.name === 'string' && item.name.trim() !== ''
        ? item.name.trim()
        : EMOTION_NAMES[id];
      let halfLifeHours = def.halfLifeHours;
      if (id !== 'calm') {
        const n = item ? Number(item.halfLifeHours) : NaN;
        if (Number.isFinite(n)) halfLifeHours = num(n, def.halfLifeHours, 0.1, 720);
      }
      return {
        id,
        name,
        halfLifeHours: id === 'calm' ? null : halfLifeHours,
        baseline: num(item ? item.baseline : NaN, def.baseline, 0, 1),
      };
    });
  } else {
    categories = DEFAULT_CATEGORIES.map((c) => ({ ...c }));
  }
  return {
    updateEnabled: typeof r.updateEnabled === 'boolean' ? r.updateEnabled : true,
    blend: num(r.blend, 0.6, 0, 1),
    provider: typeof r.provider === 'string' ? r.provider.trim().slice(0, 200) : '',
    model: typeof r.model === 'string' ? r.model.trim().slice(0, 200) : '',
    // 下限放宽到 0.05（测试模式/虚拟时钟下支持亚分钟 debounce；保留旧字段向后兼容）
    debounceMinutes: num(r.debounceMinutes, 2, 0.05, 1440),
    timeoutMs: Math.round(num(r.timeoutMs, 8000, 1000, 60000)),
    minConfidence: num(r.minConfidence, 50, 0, 100),
    categories,
  };
}

/**
 * 归一化：8 值 clamp≥0 后除以总和，和恒 1；全 0 → 基线分布。
 * 缺失/非法值按 0 处理。
 */
export function normalizeEmotions(values) {
  const src = (values && typeof values === 'object' && !Array.isArray(values)) ? values : {};
  const raw = {};
  let sum = 0;
  for (const id of EMOTION_IDS) {
    const n = Number(src[id]);
    const v = Number.isFinite(n) ? Math.max(0, n) : 0;
    raw[id] = v;
    sum += v;
  }
  if (sum === 0) return DEFAULT_EMOTIONS();
  const out = {};
  for (const id of EMOTION_IDS) out[id] = raw[id] / sum;
  return out;
}

/**
 * 事件效果应用：在分布上叠加 deltas（百分点），逐值 clamp≥0 后整体归一。
 * values/deltas 缺失或非法不 throw。
 */
export function applyEmotionDeltas(values, deltas) {
  const base = normalizeEmotions(values);
  const d = (deltas && typeof deltas === 'object' && !Array.isArray(deltas)) ? deltas : {};
  const out = {};
  for (const id of EMOTION_IDS) {
    const dn = Number(d[id]);
    out[id] = Math.max(0, base[id] + (Number.isFinite(dn) ? dn : 0));
  }
  return normalizeEmotions(out);
}

/**
 * 向目标分布混合：rate 钳 0..1；对每情绪 v ← v + (t−v)·rate；输出 normalizeEmotions；
 * target 缺键/非法值保持 v 不变（SCHEDULE-TYPES §3，情绪漂移用）。
 */
export function blendToward(emotions, target, rate) {
  const base = normalizeEmotions(emotions);
  const t = (target && typeof target === 'object' && !Array.isArray(target)) ? target : {};
  const r = Number.isFinite(rate) ? Math.min(1, Math.max(0, rate)) : 0;
  const out = {};
  for (const id of EMOTION_IDS) {
    const tn = Number(t[id]);
    if (Number.isFinite(tn)) out[id] = base[id] + (Math.max(0, tn) - base[id]) * r;
    else out[id] = base[id];
  }
  return normalizeEmotions(out);
}

/**
 * 读取时推进：对每个非平静情绪 i，p ← base + (p−base)·exp(−Δt/τ)（Δt 小时）；
 * calm = max(0, 1 − Σ非平静 p)；最后整体归一。返回 {values, updatedAt:now}。
 * 缺失值按基线起步；now ≤ updatedAt 时不衰减（仅归一）。
 */
export function advanceEmotions(categories, values, updatedAt, now) {
  const cats = resolveCategories(categories);
  const src = (values && typeof values === 'object' && !Array.isArray(values)) ? values : {};
  const to = Number.isFinite(now) ? now : Date.now();
  const from = Number.isFinite(updatedAt) ? updatedAt : to;
  const dtHours = to > from ? (to - from) / 3600e3 : 0;
  const out = {};
  let nonCalmSum = 0;
  for (const id of EMOTION_IDS) {
    if (id === 'calm') continue;
    const cat = cats[id];
    const n = Number(src[id]);
    const v = Number.isFinite(n) ? Math.max(0, n) : cat.baseline;
    let p = v;
    if (dtHours > 0) {
      const tau = cat.halfLifeHours / Math.LN2;
      p = cat.baseline + (v - cat.baseline) * Math.exp(-dtHours / tau);
    }
    p = Math.max(0, p);
    out[id] = p;
    nonCalmSum += p;
  }
  out.calm = Math.max(0, 1 - nonCalmSum);
  return { values: normalizeEmotions(out), updatedAt: to };
}

/**
 * 前 n 名情绪（按占比降序，同值按 EMOTION_IDS 顺序）：[{id, name, percent(整数)}]。
 */
export function topEmotions(values, n = 3) {
  const dist = normalizeEmotions(values);
  const cap = Number.isInteger(n) ? Math.max(1, n) : 3;
  return EMOTION_IDS
    .map((id) => ({ id, name: EMOTION_NAMES[id], value: dist[id], percent: Math.round(dist[id] * 100) }))
    .sort((a, b) => b.value - a.value || EMOTION_IDS.indexOf(a.id) - EMOTION_IDS.indexOf(b.id))
    .slice(0, cap)
    .map(({ id, name, percent }) => ({ id, name, percent }));
}
