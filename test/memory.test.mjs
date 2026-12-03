import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  sanitizeMemories, sanitizeCandidate, tokenize, freshness,
  recall, mergeCandidate, trimMemories, extractMemories,
  forgetRatio, episodeBudget, recallEpisodes,
} from '../lib/memory.mjs';

const T0 = Date.UTC(2026, 11, 1, 4, 0, 0);
const DAY = 86400e3;

const mk = (id, text, keywords, importance = 3, createdAt = T0 - 10 * DAY, factKey = '') => ({
  id, kind: 'fact', text, keywords, importance, createdAt, lastRecalledAt: createdAt, factKey,
});

test('tokenize：中文分词、去停用词与标点、去重', () => {
  assert.deepEqual(tokenize('我喜欢吃苹果'), ['喜欢', '吃', '苹果']);
  assert.deepEqual(tokenize('我今天很高兴'), ['高兴']);
  assert.deepEqual(tokenize('苹果！苹果'), ['苹果']);
  assert.deepEqual(tokenize(''), []);
  assert.deepEqual(tokenize(null), []);
  assert.deepEqual(tokenize(5), []);
});

test('tokenize：收集连续英文/数字串（≥2 字符、小写）', () => {
  assert.deepEqual(tokenize('hello 123 world 你好'), ['hello', '123', 'world', '你好']);
  assert.deepEqual(tokenize('Hello HELLO'), ['hello']);
  // 分词器产出的单词直接保留（停用词表只含中文）；追加收集的连续英文/数字串才要求 ≥2 字符
  assert.deepEqual(tokenize('a 1 b'), ['a', '1', 'b']);
});

test('tokenize：词典正向最长匹配——团子/咖啡/健身整词命中', () => {
  const t1 = tokenize('团子');
  assert.ok(t1.includes('团子'));
  assert.equal(t1.includes('团'), false);
  assert.equal(t1.includes('子'), false);
  const t0 = tokenize('我想喝咖啡');
  assert.ok(t0.includes('咖啡'));
  assert.equal(t0.includes('咖'), false);
  assert.equal(t0.includes('啡'), false);
  const t2 = tokenize('健身');
  assert.ok(t2.includes('健身'));
  assert.equal(t2.includes('健'), false);
  assert.equal(t2.includes('身'), false);
  // 整句：连续单字段合并
  const t3 = tokenize('用户养了一只叫团子的猫');
  assert.ok(t3.includes('团子'));
  assert.equal(t3.includes('团'), false);
  assert.equal(t3.includes('子'), false);
  // 匹配不到的字保留单字（罕见字不在词典）
  assert.deepEqual(tokenize('灪齾'), ['灪', '齾']);
});

test('sanitizeCandidate：生成完整 entry、钳制与截断', () => {
  assert.equal(sanitizeCandidate(null), null);
  assert.equal(sanitizeCandidate({}), null);
  assert.equal(sanitizeCandidate({ text: '' }), null);
  const e = sanitizeCandidate({ text: 'x' });
  assert.match(e.id, /^[0-9a-f]{8}-[0-9a-f]{4}-/);
  assert.equal(e.kind, 'fact');
  assert.equal(e.importance, 3);
  assert.deepEqual(e.keywords, []);
  assert.equal(e.factKey, '');
  assert.equal(e.lastRecalledAt, e.createdAt);
  const e2 = sanitizeCandidate({
    id: 'keep', kind: 'event', text: 'y'.repeat(600), importance: 9,
    keywords: Array.from({ length: 25 }, (_, i) => `k${i}`), factKey: 'f', createdAt: T0, lastRecalledAt: T0 + 1,
  });
  assert.equal(e2.id, 'keep');
  assert.equal(e2.kind, 'event');
  assert.equal([...e2.text].length, 500);
  assert.equal(e2.importance, 5);
  assert.equal(e2.keywords.length, 20);
  assert.equal(e2.createdAt, T0);
  assert.equal(e2.lastRecalledAt, T0 + 1);
});

test('sanitizeMemories：非法条目丢弃、总数 ≤500', () => {
  assert.deepEqual(sanitizeMemories(null), []);
  const out = sanitizeMemories([null, { text: 'a' }, 5, { text: 'b' }]);
  assert.equal(out.length, 2);
  const many = Array.from({ length: 600 }, (_, i) => ({ text: `m${i}` }));
  assert.equal(sanitizeMemories(many).length, 500);
});

test('freshness：随年龄单调递减、重要度高衰减更慢、上限 1、召回加成', () => {
  const young = mk('a', 'x', [], 3, T0 - 10 * DAY);
  const old = mk('b', 'x', [], 3, T0 - 20 * DAY);
  assert.ok(freshness(young, T0, 30) > freshness(old, T0, 30));
  // 单调：now 越大值越小（取远离上限 1 的年龄段）
  assert.ok(freshness(young, T0, 30) > freshness(young, T0 + DAY, 30));
  // 重要度高 → τ 更大 → 同年龄更鲜活
  const imp1 = mk('c', 'x', [], 1, T0 - 5 * DAY);
  const imp5 = mk('d', 'x', [], 5, T0 - 5 * DAY);
  assert.ok(freshness(imp5, T0, 30) > freshness(imp1, T0, 30));
  // 上限 1（刚创建即有召回加成 0.15）
  const fresh = mk('e', 'x', [], 3, T0);
  assert.equal(freshness(fresh, T0, 30), 1);
  // 召回加成：lastRecalledAt=now 比 =createdAt 高
  const never = mk('f', 'x', [], 3, T0 - 5 * DAY);
  const recalledEntry = { ...never, lastRecalledAt: T0 };
  assert.ok(freshness(recalledEntry, T0, 30) > freshness(never, T0, 30));
});

test('recall：按命中×鲜活度排序、maxRecall 限制、预算截断（超的跳过）', () => {
  const a = mk('a', '用户爱吃苹果。', ['苹果'], 3);
  const b = mk('b', '用户爱吃苹果也爱吃香蕉。', ['苹果', '吃'], 3);
  const c = mk('c', '用户喜欢狗。', ['狗'], 3);
  const r = recall([a, b, c], '我喜欢吃苹果', T0, {});
  assert.deepEqual(r.picked.map((m) => m.id), ['b', 'a']);
  assert.deepEqual(r.rest.map((m) => m.id), ['c']);
  assert.equal(r.memories.length, 3);
  assert.equal(r.picked[0].lastRecalledAt, T0);
  assert.equal(r.rest[0].lastRecalledAt, c.lastRecalledAt);
  // maxRecall=1 → 只取第一名
  const r1 = recall([a, b, c], '我喜欢吃苹果', T0, { maxRecall: 1 });
  assert.deepEqual(r1.picked.map((m) => m.id), ['b']);
  // 预算截断：两条各 100 字、maxRecallChars=150 → 只取第一条，第二条跳过
  const longA = mk('a', '苹'.repeat(100), ['苹果'], 3);
  const longB = mk('b', '苹'.repeat(100), ['苹果', '吃'], 3);
  const r2 = recall([longA, longB], '我喜欢吃苹果', T0, { maxRecallChars: 150 });
  assert.deepEqual(r2.picked.map((m) => m.id), ['b']);
  assert.deepEqual(r2.rest.map((m) => m.id), ['a']);
});

test('recall：消息为空/全停用词 → 全不召回', () => {
  const a = mk('a', 'x', ['苹果'], 3);
  const r = recall([a], '', T0, {});
  assert.deepEqual(r.picked, []);
  assert.equal(r.memories.length, 1);
  const r2 = recall([a], '我今天', T0, {});
  assert.deepEqual(r2.picked, []);
});

test('mergeCandidate：factKey 替换保留 createdAt、否则追加、非法候选原样', () => {
  const old = mk('m1', '旧内容', ['猫'], 3, T0 - 100 * DAY, '用户.宠物');
  const replaced = mergeCandidate([old], { text: '新内容', importance: 4, factKey: '用户.宠物' });
  assert.equal(replaced.length, 1);
  assert.equal(replaced[0].text, '新内容');
  assert.equal(replaced[0].id, 'm1');
  assert.equal(replaced[0].createdAt, T0 - 100 * DAY);
  assert.equal(replaced[0].factKey, '用户.宠物');
  // 新 factKey → 追加
  const appended = mergeCandidate(replaced, { text: '另一条', factKey: '用户.城市' });
  assert.equal(appended.length, 2);
  // 非法候选 → 不变
  const same = mergeCandidate([old], null);
  assert.equal(same.length, 1);
  assert.deepEqual(same, [old]);
});

test('trimMemories：超出按 freshness 升序淘汰、幸存者保序', () => {
  const fresh = mk('f', 'x', [], 3, T0 - 1 * DAY);
  const mid = mk('m', 'x', [], 3, T0 - 10 * DAY);
  const stale = mk('s', 'x', [], 3, T0 - 20 * DAY);
  const out = trimMemories([mid, stale, fresh], T0, 30, 2);
  assert.deepEqual(out.map((m) => m.id), ['m', 'f']); // 最不鲜活的 stale 被淘汰，幸存者保序
  // 不超限 → 原样
  assert.equal(trimMemories([fresh, mid], T0, 30, 2).length, 2);
});

test('forgetRatio / episodeBudget：遗忘曲线与压缩预算（保底 100、上限 maxDayChars）', () => {
  assert.equal(forgetRatio(0, 30, 0.1), 1);
  assert.ok(Math.abs(forgetRatio(30, 30, 0.1) - Math.exp(-1)) < 1e-9);
  assert.ok(Math.abs(forgetRatio(60, 30, 0.1) - Math.exp(-2)) < 1e-9);
  assert.equal(forgetRatio(365, 30, 0.1), 0.1); // minRatio 保底
  assert.equal(forgetRatio(-5, 30, 0.1), 1); // 负数按 0 天
  const cfg = { tauDays: 30, minRatio: 0.1, maxDayChars: 2000 };
  assert.equal(episodeBudget(1000, 0, cfg), 1000);
  assert.ok(Math.abs(episodeBudget(1000, 30, cfg) - 368) < 1); // round(1000·e^-1)
  assert.equal(episodeBudget(1000, 365, cfg), 100); // 保底 100
  assert.equal(episodeBudget(10000, 0, cfg), 2000); // 上限 maxDayChars
  assert.equal(episodeBudget('x', 0, {}), 100); // 非法 orig → 保底
  assert.equal(episodeBudget(1000, 0, {}), 1000); // cfg 缺省 tau 30/min 0.1/max 2000
});

test('recallEpisodes：关键词+摘要命中、≤2 条、久未想起优先 + 新近优先', () => {
  const mkEp = (id, dayISO, text, keywords, lastRecalledAt, createdAt) => ({
    id, dayISO, text, detail: text, keywords, origChars: 100,
    createdAt, updatedAt: createdAt, lastRecalledAt,
  });
  const eps = [
    mkEp('a', '2026-11-01', '去咖啡馆喝咖啡', ['咖啡'], 2000, 3000),
    mkEp('b', '2026-11-02', '咖啡很好喝', ['咖啡'], 500, 4000), // 最久未想起 → 优先
    mkEp('c', '2026-11-03', '健身跑步', ['健身'], 1500, 5000),
  ];
  const hits = recallEpisodes(eps, '我想喝咖啡', {});
  assert.equal(hits.length, 2);
  assert.equal(hits[0].id, 'b');
  assert.equal(hits[1].id, 'a');
  assert.ok(hits[0].score > 0);
  assert.equal(recallEpisodes(eps, '', {}).length, 0);
  assert.equal(recallEpisodes([], 'x', {}).length, 0);
  assert.equal(recallEpisodes(eps, '健身', {}).length, 1);
  // 文本命中（keywords 不含但 text 含）
  const hits2 = recallEpisodes(eps, '跑步', {});
  assert.equal(hits2.length, 1);
  assert.equal(hits2[0].id, 'c');
});

test('extractMemories：llm 不可用/无 stream/中止 → 返回 [] 且绝不 throw', async () => {
  assert.deepEqual(await extractMemories(null, {}, 'x', undefined), []);
  assert.deepEqual(await extractMemories({}, {}, 'x', undefined), []);
  assert.deepEqual(await extractMemories({ stream: 5 }, {}, 'x', undefined), []);
  const ctrl = new AbortController();
  ctrl.abort();
  let called = false;
  const llm = {
    stream() {
      called = true;
      return (async function* () {})();
    },
  };
  assert.deepEqual(await extractMemories(llm, {}, 'x', ctrl.signal), []);
  assert.equal(called, false);
  assert.deepEqual(await extractMemories(null, {}, '', undefined), []); // 空文本
});

test('extractMemories：流式 JSON 解析、参数组装、围栏剥离、截断 4000 字', async () => {
  let captured = null;
  const llm = {
    stream(args) {
      captured = args;
      return (async function* () {
        yield { delta: '```json\n[{"kind":"fact","text":"用户喜欢猫","importance":4,' };
        yield { delta: '"factKey":"宠物","keywords":["猫"]}]\n```' };
      })();
    },
  };
  const out = await extractMemories(llm, { provider: 'p', model: 'm' }, '好'.repeat(5000), undefined);
  assert.equal(out.length, 1);
  assert.equal(out[0].kind, 'fact');
  assert.equal(out[0].text, '用户喜欢猫');
  assert.equal(out[0].importance, 4);
  assert.equal(out[0].factKey, '宠物');
  assert.deepEqual(out[0].keywords, ['猫']);
  assert.match(out[0].id, /^[0-9a-f]{8}-/);
  assert.equal(captured.provider, 'p');
  assert.equal(captured.model, 'm');
  assert.equal(captured.messages[0].role, 'system');
  assert.equal(captured.messages[0].content[0].type, 'text');
  assert.equal(captured.messages[1].role, 'user');
  assert.equal([...captured.messages[1].content[0].text].length, 4000);
});

test('extractMemories：解析失败/迭代抛错/同步抛错/非数组 → []', async () => {
  const badJson = { stream: async function* () { yield { delta: '不是 json' }; } };
  assert.deepEqual(await extractMemories(badJson, {}, 'x', undefined), []);
  const notArray = { stream: async function* () { yield { delta: '{"a":1}' }; } };
  assert.deepEqual(await extractMemories(notArray, {}, 'x', undefined), []);
  const throws = { stream: async function* () { yield { delta: 'x' }; throw new Error('boom'); } };
  assert.deepEqual(await extractMemories(throws, {}, 'x', undefined), []);
  const syncThrow = { stream() { throw new Error('sync'); } };
  assert.deepEqual(await extractMemories(syncThrow, {}, 'x', undefined), []);
  // choices 形态兼容
  const openai = { stream: async function* () { yield { choices: [{ delta: { content: '[{"kind":"fact","text":"ok"}]' } }] }; } };
  const out = await extractMemories(openai, {}, 'x', undefined);
  assert.equal(out.length, 1);
  assert.equal(out[0].text, 'ok');
});
