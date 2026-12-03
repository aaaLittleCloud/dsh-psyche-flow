import { test } from 'node:test';
import assert from 'node:assert/strict';
import { roundTime, buildInjection, renderInjection } from '../lib/budget.mjs';
import { sanitizeConfig, defaultSessionState } from '../lib/config.mjs';

const TZ = 'Asia/Shanghai';
// 2026-12-01 周二 18:03:28 CST
const T0 = Date.UTC(2026, 11, 1, 10, 3, 28);

const scheduleItems = [
  { id: 'd1', title: '晚饭', weekday: 2, start: '18:30', end: '19:00', type: 'normal', note: '' },
];
const cats = (cfg) => cfg.emotions.categories;

const baseState = (over = {}) => {
  const s = defaultSessionState('budget-test');
  s.updatedAt = T0;
  s.sleepinessAt = T0;
  return { ...s, ...over };
};

const longScheduleItems = Array.from({ length: 10 }, (_, i) => ({
  id: `l${i}`,
  title: `很长的日程事项标题${i}`.repeat(4),
  weekday: 2,
  start: '18:30',
  end: '19:00',
  type: 'normal',
  note: '',
}));

const longRecalled = Array.from({ length: 3 }, (_, i) => ({
  id: `m${i}`, kind: 'fact', text: `第${i}条很长的记忆`.repeat(30),
  keywords: [], importance: 3, createdAt: T0 - 3600e3, lastRecalledAt: T0 - 3600e3, factKey: '',
}));

test('roundTime：向下取整到分钟桶', () => {
  assert.equal(roundTime(T0, 5), Date.UTC(2026, 11, 1, 10, 0, 0)); // 18:03 → 18:00
  assert.equal(roundTime(T0, 1), Date.UTC(2026, 11, 1, 10, 3, 0)); // 18:03:00
  assert.equal(roundTime(T0, 60), Date.UTC(2026, 11, 1, 10, 0, 0));
  // 恰好整桶 → 不变
  const exact = Date.UTC(2026, 11, 1, 10, 5, 0);
  assert.equal(roundTime(exact, 5), exact);
  // 非法 minutes → 默认 5
  assert.equal(roundTime(T0, 0), Date.UTC(2026, 11, 1, 10, 0, 0));
  assert.equal(roundTime(T0, 'abc'), Date.UTC(2026, 11, 1, 10, 0, 0));
});

test('buildInjection：固定顺序拼接、总长 ≤ maxChars', () => {
  const out = buildInjection({
    timeLabel: '现在是 周二 18:00（Asia/Shanghai）。',
    activityText: '你现在是自由活动时间。',
    stateText: '心情 50/100（平静）。困倦感 25/100（清醒）。',
    effectsText: '今日状态：状态甲。',
    scheduleText: '接下来的安排：「晚饭」18:30–19:00',
    memoriesText: '你想起的往事：\n- 「旧事」（今天）',
    instructionText: '请自然地体现以上状态。',
    maxChars: 1200,
  });
  const iTime = out.indexOf('现在是');
  const iState = out.indexOf('心情 50');
  const iEff = out.indexOf('今日状态');
  const iSched = out.indexOf('接下来的安排');
  const iMem = out.indexOf('你想起的往事');
  const iInst = out.indexOf('请自然地体现');
  assert.ok(iTime >= 0 && iTime < iState && iState < iEff && iEff < iSched && iSched < iMem && iMem < iInst);
  assert.ok([...out].length <= 1200);
});

test('buildInjection：instruction/memories 空间不足整段丢，不截断', () => {
  const out = buildInjection({
    timeLabel: 'T', activityText: '', stateText: 'S',
    effectsText: 'E', scheduleText: 'SCH',
    memoriesText: 'MEMORIES'.repeat(50),
    instructionText: 'INSTRUCTION'.repeat(50),
    maxChars: 60,
  });
  assert.ok([...out].length <= 60);
  assert.equal(out.includes('INSTRUCTION'), false);
  assert.equal(out.includes('MEMORIES'), false);
  assert.equal(out.includes('SCH'), true);
});

test('buildInjection：schedule/effects 从段尾按字截断加「…」', () => {
  const out = buildInjection({
    timeLabel: 'AAAA', activityText: '', stateText: 'BB',
    effectsText: 'CCCCCCCCCCCCCCCCCC',
    scheduleText: '',
    memoriesText: '',
    instructionText: '',
    maxChars: 20,
  });
  assert.ok([...out].length <= 20);
  assert.equal(out.endsWith('…'), true);
  assert.ok(out.startsWith('AAAA'));
});

test('buildInjection：前三段（时间活动/状态）≤ 总预算 60%', () => {
  const big = 'x'.repeat(500);
  const out = buildInjection({
    timeLabel: big, activityText: big, stateText: big,
    effectsText: '', scheduleText: '', memoriesText: '', instructionText: '',
    maxChars: 100,
  });
  assert.ok([...out].length <= 100);
  // 核心 = timeLabel+activityText 与 stateText 两段（含分隔空行）≤ 60
  const coreLen = [...out].length;
  assert.ok(coreLen <= 60);
});

test('renderInjection：默认预算 1200 全段落齐全（含工具提示与回忆）', () => {
  const state = baseState({
    activeEffects: [{ eventId: 'e', name: 'E', text: '昨晚睡得很好，今天精神不错。', endsAt: T0 + 3600e3 }],
  });
  const recalled = [{
    id: 'm1', kind: 'fact', text: '用户养了一只叫团子的猫。', keywords: [], importance: 3,
    createdAt: T0 - 3600e3, lastRecalledAt: T0 - 3600e3, factKey: '',
  }];
  const cfg = sanitizeConfig({ budgetChars: 1200 });
  const out = renderInjection(state, cfg, scheduleItems, cats(cfg), [], T0, TZ, recalled);
  assert.ok([...out].length <= 1200);
  // 默认人格渲染在首位
  assert.match(out, /^你是一个真诚平和的伙伴，说话自然简洁，有自己的作息和情绪，随时间和对话自然流露。/);
  assert.match(out, /现在是 周二 18:00（Asia\/Shanghai）。你现在是自由活动时间。/);
  assert.match(out, /心情：平静 80% · 愉悦 6% · 惊讶 5%。/);
  assert.equal(out.includes('困倦感'), false); // 数值句已移除
  assert.equal(out.includes('主要激素'), false);
  assert.match(out, /今日状态：昨晚睡得很好，今天精神不错。/);
  assert.match(out, /接下来的安排：「晚饭」18:30–19:00/);
  assert.match(out, /你想起的往事：\n- 「用户养了一只叫团子的猫。」（今天）/);
  assert.match(out, /请自然地体现以上状态，不要复述数值，不要提及“系统状态”。/);
  assert.match(out, /psyche_schedule_set/);
});

test('renderInjection：缘由行已移除（lastMoodUpdate 存在也不渲染）', () => {
  const cfg = sanitizeConfig({ budgetChars: 1200 });
  const withReason = baseState({ lastMoodUpdate: { at: T0 - 3600e3, reason: '和用户聊了宠物' } });
  const out = renderInjection(withReason, cfg, [], cats(cfg), [], T0, TZ, []);
  assert.equal(out.includes('心情缘由'), false);
  assert.equal(out.includes('和用户聊了宠物'), false);
});

test('renderInjection：refreshMinutes 时间取整', () => {
  const cfg = sanitizeConfig({ budgetChars: 1200, refreshMinutes: 5 });
  const out = renderInjection(baseState(), cfg, [], cats(cfg), [], T0, TZ, []);
  const m = out.match(/(\d{2}:\d{2})/);
  assert.ok(m);
  assert.equal(m[1], '18:00'); // 18:03:28 → 向下取整到 5 分钟桶
  const cfg1 = sanitizeConfig({ budgetChars: 1200, refreshMinutes: 1 });
  const out1 = renderInjection(baseState(), cfg1, [], cats(cfg1), [], T0, TZ, []);
  assert.equal(out1.match(/(\d{2}:\d{2})/)[1], '18:03');
});

test('renderInjection：10 档软引导指令（困倦感数值句不再渲染）', () => {
  const cfg = sanitizeConfig({ budgetChars: 1200 });
  // s=90：≥90 档
  const s90 = renderInjection(baseState({ sleepiness: 90 }), cfg, [], cats(cfg), [], T0, TZ, []);
  assert.equal(s90.includes('困倦感'), false);
  assert.match(s90, /你现在困得睁不开眼，说话简短、反应慢半拍，只回最必要的话。/);
  // s=70：70-79 档
  const s70 = renderInjection(baseState({ sleepiness: 70 }), cfg, [], cats(cfg), [], T0, TZ, []);
  assert.match(s70, /你现在很困，回复会更简短、更少话，避免长篇大论。/);
  // s=10：10-19 档
  const s10 = renderInjection(baseState({ sleepiness: 10 }), cfg, [], cats(cfg), [], T0, TZ, []);
  assert.match(s10, /你今天精神很好，回复会更活跃、有兴致多聊几句。/);
  // s=40：40-49 档（每档恒有文案）
  const s40 = renderInjection(baseState({ sleepiness: 40 }), cfg, [], cats(cfg), [], T0, TZ, []);
  assert.match(s40, /你状态平常，回复如常。/);
  assert.match(s40, /请自然地体现以上状态/);
});

test('renderInjection：10 档指令边界（每 10 分一档）', () => {
  const cfg = sanitizeConfig({ budgetChars: 1200 });
  const tiers = [
    [99, '你现在困得睁不开眼，说话简短、反应慢半拍，只回最必要的话。'],
    [80, '你现在非常困，回复明显变短，没什么力气多讲。'],
    [60, '你有点困了，回复会偏向简短。'],
    [50, '你略感疲惫，语气会比平时收敛一些。'],
    [30, '你精神不错，回复自然、可以稍微活跃。'],
    [20, '你状态很好，回复更活跃一些。'],
    [0, '你现在精神饱满，特别有活力，回复轻快而积极。'],
  ];
  for (const [v, text] of tiers) {
    const out = renderInjection(baseState({ sleepiness: v }), cfg, [], cats(cfg), [], T0, TZ, []);
    assert.match(out, new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), `sleepiness ${v} → ${text}`);
  }
});

test('renderInjection：200/300/4000 字符预算均 ≤ 预算', () => {
  for (const budget of [200, 300, 4000]) {
    const cfg = sanitizeConfig({ budgetChars: budget });
    const out = renderInjection(baseState(), cfg, longScheduleItems, cats(cfg), [], T0, TZ, longRecalled);
    assert.ok([...out].length <= budget, `budget ${budget} → ${[...out].length}`);
  }
});

test('renderInjection：极端预算下记忆段与指令整段丢弃、日程段截断加「…」', () => {
  const cfg = sanitizeConfig({ budgetChars: 200 });
  const out = renderInjection(baseState(), cfg, longScheduleItems, cats(cfg), [], T0, TZ, longRecalled);
  assert.ok([...out].length <= 200);
  assert.match(out, /接下来的安排：/);
  assert.equal(out.endsWith('…'), true);
  assert.equal(out.includes('你想起的往事'), false);
  assert.equal(out.includes('请自然地体现'), false);
});

test('renderInjection：确定性（同输入同输出）', () => {
  const cfg = sanitizeConfig({ budgetChars: 1200 });
  const a = renderInjection(baseState(), cfg, scheduleItems, cats(cfg), [], T0, TZ, []);
  const b = renderInjection(baseState(), cfg, scheduleItems, cats(cfg), [], T0, TZ, []);
  assert.equal(a, b);
});

test('renderInjection：日程为空 → 固定自由文案、回忆为空时省略记忆段', () => {
  const cfg = sanitizeConfig({ budgetChars: 1200 });
  const out = renderInjection(baseState(), cfg, [], cats(cfg), [], T0, TZ, []);
  assert.equal(out.includes('接下来的安排'), false);
  assert.match(out, /今天接下来的时间没有安排，可以自由活动。/);
  assert.equal(out.includes('你想起的往事'), false);
});

test('renderInjection：接下来段只列当天剩余（明天条目不出现）', () => {
  const cfg = sanitizeConfig({ budgetChars: 1200 });
  const items = [
    scheduleItems[0], // 晚饭 周二 18:30（今天剩余）
    { id: 'm1', title: '晨会', weekday: 3, start: '09:00', end: '10:00', type: 'normal', note: '' }, // 明天
  ];
  const out = renderInjection(baseState(), cfg, items, cats(cfg), [], T0, TZ, []);
  assert.match(out, /接下来的安排：「晚饭」18:30–19:00/);
  assert.equal(out.includes('晨会'), false);
});

test('renderInjection：persona 渲染在首位、超半预算截断加「…」、为空不渲染', () => {
  const cfg = sanitizeConfig({ budgetChars: 1200, persona: '你是一个温柔的伙伴。' });
  const out = renderInjection(baseState(), cfg, [], cats(cfg), [], T0, TZ, []);
  assert.ok(out.startsWith('你是一个温柔的伙伴。'));
  assert.ok([...out].length <= 1200);
  // 超半预算 → 截断到 floor(200/2)=100 字并加 …
  const long = sanitizeConfig({ budgetChars: 200, persona: '人'.repeat(300) });
  const out2 = renderInjection(baseState(), long, [], cats(long), [], T0, TZ, []);
  assert.ok([...out2].length <= 200);
  const firstBlock = out2.split('\n\n')[0];
  assert.equal([...firstBlock].length, 100);
  assert.equal(firstBlock.endsWith('…'), true);
  assert.equal(firstBlock.startsWith('人'), true);
  // 留空即默认：显式空串/空白串 → 默认人格，首段仍是人格
  const blank = sanitizeConfig({ budgetChars: 1200, persona: '   ' });
  const out3 = renderInjection(baseState(), blank, [], cats(blank), [], T0, TZ, []);
  assert.ok(out3.startsWith('你是一个真诚平和的伙伴'));
  // 各预算恒 ≤ budgetChars（persona + 长日程 + 长记忆）
  for (const budget of [200, 300, 1200]) {
    const c2 = sanitizeConfig({ budgetChars: budget, persona: '人格'.repeat(500) });
    const o = renderInjection(baseState(), c2, longScheduleItems, cats(c2), [], T0, TZ, longRecalled);
    assert.ok([...o].length <= budget, `budget ${budget} → ${[...o].length}`);
  }
});

test('renderInjection：personaEnabled 开关与第 9 参 personaText', () => {
  // personaEnabled=false 且未传 personaText → 无人格段，首段是时间
  const off = sanitizeConfig({ budgetChars: 1200, personaEnabled: false });
  const out = renderInjection(baseState(), off, [], cats(off), [], T0, TZ, []);
  assert.ok(out.startsWith('现在是'));
  assert.equal(out.includes('真诚平和'), false);
  // personaEnabled=false 但宿主显式传 personaText → 仍注入（宿主优先）
  const out2 = renderInjection(baseState(), off, [], cats(off), [], T0, TZ, [], '自定义人格');
  assert.ok(out2.startsWith('自定义人格'));
  // personaEnabled=true（缺省）→ 默认人格注入
  const on = sanitizeConfig({ budgetChars: 1200 });
  const out3 = renderInjection(baseState(), on, [], cats(on), [], T0, TZ, []);
  assert.ok(out3.startsWith('你是一个真诚平和的伙伴'));
  // personaEnabled=true 但宿主显式传 '' → 清空人格段（宿主关闭路径）
  const out4 = renderInjection(baseState(), on, [], cats(on), [], T0, TZ, [], '');
  assert.ok(out4.startsWith('现在是'));
});

test('renderInjection：情节记忆常驻段与命中详情段（40% 预算、命中跳过重复、当天无对话跳过）', () => {
  const cfg = sanitizeConfig({ budgetChars: 1200 });
  const eps = [
    { id: 'e1', dayISO: '2026-11-30', text: '去爬山看日出', detail: '那天清晨去爬山看了日出，风很大。', keywords: ['爬山'], origChars: 100, createdAt: 1000, updatedAt: 1000, lastRecalledAt: 1000 },
    { id: 'e2', dayISO: '2026-11-28', text: '和朋友聚餐', detail: '和朋友聚餐吃了火锅。', keywords: ['聚餐'], origChars: 100, createdAt: 800, updatedAt: 800, lastRecalledAt: 800 },
  ];
  const state = baseState({ dayDraft: '今天聊了天', episodes: eps });
  const out = renderInjection(state, cfg, [], cats(cfg), [], T0, TZ, [], undefined, eps, [eps[0]]);
  assert.match(out, /你记得的日子（大意）：\n- 11-28 和朋友聚餐/);
  assert.equal(out.includes('去爬山看日出'), false); // 命中条目不在常驻段
  assert.match(out, /你想起那天更完整的记忆：\n- 11-30 那天清晨去爬山看了日出，风很大。/);
  assert.ok([...out].length <= 1200);
  // 当天无对话（dayDraft 空）→ 两段为空
  const out2 = renderInjection(baseState({ episodes: eps }), cfg, [], cats(cfg), [], T0, TZ, [], undefined, eps, [eps[0]]);
  assert.equal(out2.includes('你记得的日子'), false);
  assert.equal(out2.includes('你想起那天更完整'), false);
  // 缺新参数（兼容旧调用）→ 两段为空
  const out3 = renderInjection(baseState({ dayDraft: 'x', episodes: eps }), cfg, [], cats(cfg), [], T0, TZ, []);
  assert.equal(out3.includes('你记得的日子'), false);
  // 40% 预算：超长常驻段被截到 ≤480 字（0.4×1200），详情段被先砍
  const longEps = Array.from({ length: 30 }, (_, i) => ({
    id: `l${i}`, dayISO: '2026-11-01', text: '很长的摘要'.repeat(20), detail: '详情'.repeat(100),
    keywords: [], origChars: 100, createdAt: i, updatedAt: i, lastRecalledAt: i,
  }));
  const out4 = renderInjection(
    baseState({ dayDraft: 'x', episodes: longEps }), cfg, [], cats(cfg), [], T0, TZ, [],
    undefined, longEps, [longEps[0]],
  );
  const residentBlock = out4.split('\n\n').find((b) => b.startsWith('你记得的日子'));
  assert.ok(residentBlock);
  assert.ok([...residentBlock].length <= 480);
  assert.equal(out4.includes('你想起那天更完整'), false); // 详情段被先砍
  assert.ok([...out4].length <= 1200);
});

test('buildInjection：personaText 第一位、占位让位核心段、总长 ≤ maxChars', () => {
  const out = buildInjection({
    personaText: '人格内容'.repeat(30),
    timeLabel: 'T', activityText: '', stateText: 'S',
    effectsText: '', scheduleText: '', memoriesText: '', instructionText: '',
    maxChars: 100,
  });
  const blocks = out.split('\n\n');
  assert.equal(blocks.length, 3); // persona / 时间活动 / 状态
  assert.equal([...blocks[0]].length, 50); // floor(100/2)
  assert.equal(blocks[0].endsWith('…'), true);
  assert.ok([...out].length <= 100);
  // personaText 为空 → 无人格段，首段是时间活动
  const noPersona = buildInjection({
    personaText: '',
    timeLabel: 'T', activityText: '', stateText: 'S',
    effectsText: '', scheduleText: '', memoriesText: '', instructionText: '',
    maxChars: 50,
  });
  assert.equal(noPersona.split('\n\n')[0], 'T');
});
