import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULTS, clamp, dataDir, configFile, scheduleFile, sessionFile,
  loadJson, saveJson, sanitizeConfig, loadConfig, saveConfig,
  sanitizeScheduleDoc, loadSchedule, saveSchedule, sanitizeScheduleTypes,
  defaultSessionState, sanitizeSessionState, loadSessionState, saveSessionState,
  MAX_WHITELIST_SESSIONS,
} from '../lib/config.mjs';
import { DEFAULT_EMOTIONS } from '../lib/emotions.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-config-'));
process.env.DSH_HOME = tmp;

test('clamp：范围内原样、越界钳制、非有限数返回 min、min>max 交换', () => {
  assert.equal(clamp(5, 0, 10), 5);
  assert.equal(clamp(-5, 0, 10), 0);
  assert.equal(clamp(15, 0, 10), 10);
  assert.equal(clamp(NaN, 3, 9), 3);
  assert.equal(clamp(Infinity, 3, 9), 3);
  assert.equal(clamp('7', 0, 10), 7);
  assert.equal(clamp(5, 10, 0), 5); // min>max 自动交换后钳制
});

test('路径：dataDir/configFile/scheduleFile 跟随 DSH_HOME', () => {
  assert.equal(dataDir(), path.join(tmp, 'dsh-psyche-flow'));
  assert.equal(configFile(), path.join(tmp, 'dsh-psyche-flow', 'config.json'));
  assert.equal(scheduleFile(), path.join(tmp, 'dsh-psyche-flow', 'schedule.json'));
});

test('sessionFile：文件名净化与 120 字符截断', () => {
  assert.equal(sessionFile('a/b c'), path.join(tmp, 'dsh-psyche-flow', 'sessions', 'a_b_c.json'));
  assert.equal(sessionFile('会话/123'), path.join(tmp, 'dsh-psyche-flow', 'sessions', '___123.json'));
  const longId = 'x'.repeat(300);
  const base = path.basename(sessionFile(longId));
  assert.equal(base.endsWith('.json'), true);
  assert.equal([...base.replace(/\.json$/, '')].length, 120);
});

test('loadJson：文件不存在返回 fallback（原引用）', () => {
  const fb = { fallback: true };
  const out = loadJson(path.join(tmp, 'nope.json'), fb);
  assert.strictEqual(out, fb);
});

test('loadJson：损坏文件 → 备份 .corrupt-<ts> 且返回 fallback', () => {
  const file = path.join(tmp, 'corrupt.json');
  fs.writeFileSync(file, '{{{ 不是 json', 'utf8');
  const fb = { fallback: true };
  const out = loadJson(file, fb);
  assert.deepEqual(out, fb);
  const backups = fs.readdirSync(tmp).filter((f) => f.includes('corrupt.json.corrupt-'));
  assert.equal(backups.length, 1);
  assert.equal(fs.existsSync(file), false);
});

test('loadJson/saveJson：往返与嵌套目录自动创建', () => {
  const file = path.join(tmp, 'sub', 'dir', 'x.json');
  assert.equal(saveJson(file, { a: 1, b: '中文' }), true);
  assert.deepEqual(loadJson(file, null), { a: 1, b: '中文' });
});

test('sanitizeConfig：非对象 → 完整默认且 version 恒 1', () => {
  const out = sanitizeConfig(null);
  // sanitize 输出 = DEFAULTS（sleepinessCfg 无需补键）
  assert.deepEqual(out, { ...DEFAULTS, version: 1 });
  assert.notStrictEqual(out, DEFAULTS);
  assert.equal(Object.isFrozen(DEFAULTS), true);
});

test('sanitizeConfig：未知字段丢弃、缺省字段补默认', () => {
  const out = sanitizeConfig({ foo: 1, nested: { bar: 2 } });
  assert.equal('foo' in out, false);
  assert.equal('nested' in out, false);
  assert.equal(out.enabled, true);
  assert.equal(out.budgetChars, 1200);
  assert.deepEqual(out.memory, DEFAULTS.memory);
});

test('sanitizeConfig：budgetChars 200..4000、refreshMinutes 1..60 钳制', () => {
  assert.equal(sanitizeConfig({ budgetChars: 100 }).budgetChars, 200);
  assert.equal(sanitizeConfig({ budgetChars: 5000 }).budgetChars, 4000);
  assert.equal(sanitizeConfig({ budgetChars: 'abc' }).budgetChars, 1200);
  assert.equal(sanitizeConfig({ refreshMinutes: 0 }).refreshMinutes, 1);
  assert.equal(sanitizeConfig({ refreshMinutes: 100 }).refreshMinutes, 60);
});

test('sanitizeConfig：timezone 非法回退 Asia/Shanghai，合法保留', () => {
  assert.equal(sanitizeConfig({ timezone: 'Bad/Zone' }).timezone, 'Asia/Shanghai');
  assert.equal(sanitizeConfig({ timezone: 123 }).timezone, 'Asia/Shanghai');
  assert.equal(sanitizeConfig({ timezone: 'UTC' }).timezone, 'UTC');
});

test('sanitizeConfig：whitelist 去重去空、version 恒写 1', () => {
  const out = sanitizeConfig({ whitelist: ['a', 'b', 'a', '', ' c ', 7], version: 99 });
  assert.deepEqual(out.whitelist, ['a', 'b', 'c']);
  assert.equal(out.version, 1);
});

test('sanitizeConfig：whitelist 截断到最多 MAX_WHITELIST_SESSIONS=10 个', () => {
  assert.equal(MAX_WHITELIST_SESSIONS, 10);
  const twelve = Array.from({ length: 12 }, (_, i) => `s${i}`);
  const out = sanitizeConfig({ whitelist: twelve });
  assert.deepEqual(out.whitelist, twelve.slice(0, 10));
  // 恰好 10 个不截断
  const ten = sanitizeConfig({ whitelist: twelve.slice(0, 10) });
  assert.deepEqual(ten.whitelist, twelve.slice(0, 10));
});

test('sanitizeConfig：whitelist 去重去空后再截断（重复/空串不计入前 10 名额）', () => {
  const raw = ['s1', 's1', '', '  ', 's2', 's2', ...Array.from({ length: 12 }, (_, i) => `x${i}`)];
  // 清洗后 14 个：s1, s2, x0..x11 → 取前 10：s1, s2, x0..x7
  const out = sanitizeConfig({ whitelist: raw });
  assert.deepEqual(out.whitelist, ['s1', 's2', 'x0', 'x1', 'x2', 'x3', 'x4', 'x5', 'x6', 'x7']);
});

test('sanitizeConfig：whitelist 非数组/缺省仍为 []', () => {
  assert.deepEqual(sanitizeConfig({ whitelist: 'abc' }).whitelist, []);
  assert.deepEqual(sanitizeConfig({ whitelist: null }).whitelist, []);
  assert.deepEqual(sanitizeConfig({}).whitelist, []);
  assert.deepEqual(sanitizeConfig(null).whitelist, []);
});

test('sanitizeConfig：persona 留空即默认、非字符串回默认、自定义保留并截断 2000', () => {
  const DEFAULT_PERSONA = '你是一个真诚平和的伙伴，说话自然简洁，有自己的作息和情绪，随时间和对话自然流露。';
  assert.equal(sanitizeConfig(null).persona, DEFAULT_PERSONA);
  assert.equal(sanitizeConfig({ persona: 42 }).persona, DEFAULT_PERSONA);
  assert.equal(DEFAULTS.persona, DEFAULT_PERSONA);
  // 显式空串/空白串 → 回默认
  assert.equal(sanitizeConfig({ persona: '' }).persona, DEFAULT_PERSONA);
  assert.equal(sanitizeConfig({ persona: '   \n ' }).persona, DEFAULT_PERSONA);
  // 自定义文本保留（内容不 trim）并按字符截断 2000
  const long = sanitizeConfig({ persona: '人'.repeat(2500) });
  assert.equal([...long.persona].length, 2000);
  assert.equal(long.persona.startsWith('人'), true);
  const short = sanitizeConfig({ persona: '你是我的伙伴' });
  assert.equal(short.persona, '你是我的伙伴');
});

test('sanitizeConfig：personaEnabled 清洗——缺省/true/false/非布尔', () => {
  assert.equal(sanitizeConfig(null).personaEnabled, true);
  assert.equal(DEFAULTS.personaEnabled, true);
  assert.equal(sanitizeConfig({ personaEnabled: true }).personaEnabled, true);
  assert.equal(sanitizeConfig({ personaEnabled: false }).personaEnabled, false);
  assert.equal(sanitizeConfig({ personaEnabled: 'yes' }).personaEnabled, true);
  assert.equal(sanitizeConfig({ personaEnabled: 0 }).personaEnabled, true);
  assert.equal(sanitizeConfig({ personaEnabled: null }).personaEnabled, true);
});

test('sanitizeConfig：testing 键已移除（旧配置自然丢弃）', () => {
  const out = sanitizeConfig({ testing: { timeScale: 60, moodDebounceMinutes: 600 } });
  assert.equal('testing' in out, false);
  assert.equal('testing' in DEFAULTS, false);
});

test('sanitizeConfig：emotions.categories 编辑往返——halfLifeHours 0.1..720 保留新值不取整', () => {
  const out = sanitizeConfig({
    emotions: {
      categories: [
        { id: 'joy', halfLifeHours: 0.5 },
        { id: 'anger', halfLifeHours: 720 },
        { id: 'calm', halfLifeHours: 9 },
      ],
    },
  });
  assert.equal(out.emotions.categories.find((c) => c.id === 'joy').halfLifeHours, 0.5);
  assert.equal(out.emotions.categories.find((c) => c.id === 'anger').halfLifeHours, 720);
  // calm 恒 null（无半衰期，余量再归一）
  assert.equal(out.emotions.categories.find((c) => c.id === 'calm').halfLifeHours, null);
  // 往返：再次 sanitize 保持同一值
  const again = sanitizeConfig(out);
  assert.equal(again.emotions.categories.find((c) => c.id === 'joy').halfLifeHours, 0.5);
  // 越界钳 0.1..720
  assert.equal(sanitizeConfig({ emotions: { categories: [{ id: 'joy', halfLifeHours: 0.01 }] } })
    .emotions.categories.find((c) => c.id === 'joy').halfLifeHours, 0.1);
  assert.equal(sanitizeConfig({ emotions: { categories: [{ id: 'joy', halfLifeHours: 9999 }] } })
    .emotions.categories.find((c) => c.id === 'joy').halfLifeHours, 720);
});

test('sanitizeSessionState：eventLastHit/eventLastMinute ≤200 键、activeEffects ≤100 条', () => {
  const many = (n) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, 1]));
  const s = sanitizeSessionState({
    eventLastHit: many(250),
    eventLastMinute: Object.fromEntries(Array.from({ length: 250 }, (_, i) => [`k${i}`, '2026-12-01 09:00'])),
    activeEffects: Array.from({ length: 150 }, (_, i) => ({ eventId: `e${i}`, name: 'n', text: 't', endsAt: 1 })),
  });
  assert.equal(Object.keys(s.eventLastHit).length, 200);
  assert.equal(Object.keys(s.eventLastMinute).length, 200);
  assert.equal(s.activeEffects.length, 100);
  // 插入序保留前 200/前 100
  assert.equal('k0' in s.eventLastHit, true);
  assert.equal('k199' in s.eventLastHit, true);
  assert.equal('k200' in s.eventLastHit, false);
  assert.equal(s.activeEffects[0].eventId, 'e0');
  assert.equal(s.activeEffects[99].eventId, 'e99');
});

test('sanitizeScheduleTypes：按 id 去重（保留首个）、其余补默认', () => {
  const out = sanitizeScheduleTypes([
    { id: 'work', sleepinessPerHour: -9 },
    { id: 'work', sleepinessPerHour: -1 },
    { id: 'sport', sleepinessPerHour: -99 },
  ]);
  const works = out.filter((t) => t.id === 'work');
  assert.equal(works.length, 1);
  assert.equal(works[0].sleepinessPerHour, -9);
  assert.equal(out.find((t) => t.id === 'sport').sleepinessPerHour, -20);
  assert.equal(out.length, 7); // 其余 id 补默认
});

test('sanitizeConfig：emotions/sleepinessCfg/events/memory 子字段钳制', () => {
  const out = sanitizeConfig({
    emotions: { blend: 9, updateEnabled: 'x', debounceMinutes: 0, timeoutMs: 1, categories: [{ id: 'joy', baseline: 5 }] },
    sleepinessCfg: { drainPerReplyChar: 9 },
    randomEvents: [{ id: 'e', dailyProbability: 5, cooldownDays: 99, durationMinutes: 0, emotionDeltas: { joy: 9, bad: 'x' } }],    memory: { halfLifeDays: 0, maxRecall: 99, recallDebounceMinutes: 0 },
  });
  assert.equal(out.emotions.blend, 1);
  assert.equal(out.emotions.updateEnabled, true);
  assert.equal(out.emotions.debounceMinutes, 0.05); // 下限放宽到 0.05
  assert.equal(out.emotions.timeoutMs, 1000);
  assert.equal(out.emotions.categories.length, 8);
  assert.equal(out.emotions.categories.find((c) => c.id === 'joy').baseline, 1);
  assert.equal(out.emotions.categories.find((c) => c.id === 'calm').halfLifeHours, null);
  assert.deepEqual(out.sleepinessCfg, { drainPerReplyChar: 1, idlePerHour: 2 });
  assert.equal('energy' in out, false); // 旧键丢弃
  assert.equal(out.randomEvents[0].probability, 1); // 旧 dailyProbability 迁移并钳制
  assert.equal(out.randomEvents[0].cron, '0 9 * * *'); // 迁移默认 cron
  assert.equal('dailyProbability' in out.randomEvents[0], false);
  assert.equal(out.randomEvents[0].cooldownDays, 30);
  assert.equal(out.randomEvents[0].durationMinutes, 1);
  assert.deepEqual(out.randomEvents[0].emotionDeltas, { joy: 0.5 });
  assert.equal('moodOffsetDelta' in out.randomEvents[0], false);
  assert.equal('hormoneDeltas' in out.randomEvents[0], false);
  assert.equal(out.memory.halfLifeDays, 1);
  assert.equal(out.memory.maxRecall, 20);
  assert.equal(out.memory.recallDebounceMinutes, 1);
});

test('sanitizeConfig：旧键 hormones/emotionRules 丢弃、新键 emotions 补齐', () => {
  const out = sanitizeConfig({ hormones: [{ id: 'x' }], emotionRules: [{ id: 'r' }] });
  assert.equal('hormones' in out, false);
  assert.equal('emotionRules' in out, false);
  assert.deepEqual(
    out.emotions.categories.map((c) => c.id),
    ['joy', 'sadness', 'anger', 'calm', 'fear', 'disgust', 'surprise', 'contempt'],
  );
  assert.equal(out.emotions.updateEnabled, true);
  assert.equal(out.emotions.blend, 0.6);
});

test('sanitizeConfig：emotions.minConfidence 清洗与默认', () => {
  assert.equal(DEFAULTS.emotions.minConfidence, 50);
  assert.equal(sanitizeConfig(null).emotions.minConfidence, 50);
  assert.equal(sanitizeConfig({ emotions: { minConfidence: 0 } }).emotions.minConfidence, 0);
  assert.equal(sanitizeConfig({ emotions: { minConfidence: 101 } }).emotions.minConfidence, 100);
  assert.equal(sanitizeConfig({ emotions: { minConfidence: 'x' } }).emotions.minConfidence, 50);
});

test('sanitizeConfig：scheduleTypes 清洗——未知 id 丢弃、缺失补齐、钳制、旧键丢弃', () => {
  const out = sanitizeConfig({
    scheduleTypes: [
      { id: 'work', sleepinessPerHour: -99, emotionBias: { calm: 5, fear: 'x', junk: 1 } },
      { id: 'unknown-x', sleepinessPerHour: 5 },
      { id: 'normal' },
    ],
    energy: { sleepRestorePerHour: 99, restRestorePerHour: 99 },
  });
  assert.deepEqual(
    out.scheduleTypes.map((t) => t.id),
    ['sleep', 'rest', 'work', 'sport', 'social', 'leisure', 'normal'],
  );
  const work = out.scheduleTypes.find((t) => t.id === 'work');
  assert.equal(work.sleepinessPerHour, -20);
  assert.equal(work.emotionBias.calm, 1);
  assert.equal('fear' in work.emotionBias, false);
  assert.equal('junk' in work.emotionBias, false);
  const normal = out.scheduleTypes.find((t) => t.id === 'normal');
  assert.equal(normal.emotionBias, null);
  // 旧 energy 键被丢弃
  assert.equal('energy' in out, false);
  assert.deepEqual(out.sleepinessCfg, { drainPerReplyChar: 0.01, idlePerHour: 2 });
  // 缺省 → §1 完整默认七类（正向 = 更困）
  const def = sanitizeConfig(null).scheduleTypes;
  assert.equal(def.length, 7);
  assert.equal(def.find((t) => t.id === 'sleep').sleepinessPerHour, -12);
  assert.equal(def.find((t) => t.id === 'work').sleepinessPerHour, 6);
  assert.equal(def.find((t) => t.id === 'sleep').emotionBias.calm, 0.85);
  assert.equal(def.find((t) => t.id === 'normal').emotionBias, null);
});

test('loadConfig/saveConfig：往返', () => {
  assert.equal(saveConfig({ budgetChars: 999, enabled: false }), true);
  const out = loadConfig();
  assert.equal(out.enabled, false);
  assert.equal(out.budgetChars, 999);
});

test('sanitizeScheduleDoc / loadSchedule / saveSchedule：清洗与往返', () => {
  const valid = { id: 'u1', title: '睡觉', weekday: 2, start: '23:30', end: '07:30', type: 'sleep', note: '' };
  const doc = sanitizeScheduleDoc({ version: 9, items: [valid, { title: '坏条目' }, null] });
  assert.equal(doc.version, 1);
  assert.equal(doc.items.length, 1);
  assert.equal(saveSchedule({ items: [valid] }), true);
  assert.deepEqual(loadSchedule(), { version: 1, items: [valid] });
});

test('defaultSessionState：§3 字段完整、updatedAt/sleepinessAt 同一时刻', () => {
  const s = defaultSessionState('sid-1');
  assert.deepEqual(Object.keys(s).sort(), [
    'activeEffects', 'dayDraft', 'dayISO', 'emotionCategories', 'emotions', 'episodes', 'episodic',
    'eventLastHit', 'eventLastMinute', 'injectionEnabled', 'lastCompressDayISO', 'lastMoodUpdate',
    'lastRecallAt', 'memories', 'memoryQuotaUsed', 'memoryQuotaUsedDay', 'moodHistory', 'persona',
    'personaEnabled', 'randomEvents', 'randomEventsEnabled', 'scheduleItems', 'scheduleTypes', 'sessionId',
    'sleepiness', 'sleepinessAt', 'sleepinessCfg', 'updatedAt', 'version',
  ].sort());
  assert.equal(s.version, 1);
  assert.equal(s.sessionId, 'sid-1');
  assert.equal(s.updatedAt, s.sleepinessAt);
  assert.equal(typeof s.updatedAt, 'number');
  assert.equal(s.sleepiness, 0);
  assert.equal(s.lastRecallAt, 0);
  assert.equal(s.persona, '');
  assert.equal(s.injectionEnabled, true);
  assert.deepEqual(s.scheduleItems, []);
  assert.deepEqual(s.scheduleTypes, DEFAULTS.scheduleTypes);
  assert.deepEqual(s.moodHistory, []);
  assert.deepEqual(s.episodic, {
    enabled: true, threshold: 800, maxDayChars: 2000, maxTotalChars: 4000, tauDays: 30, minRatio: 0.1,
  });
  assert.deepEqual(s.episodes, []);
  assert.equal(s.dayDraft, '');
  assert.equal(s.dayISO, '');
  assert.equal(s.lastCompressDayISO, '');
  assert.deepEqual(s.emotions, DEFAULT_EMOTIONS());
  assert.deepEqual(s.lastMoodUpdate, { at: 0, reason: '' });
  assert.equal('moodOffset' in s, false);
  assert.equal('hormoneValues' in s, false);
  assert.equal('energy' in s, false);
  assert.equal('energyAt' in s, false);
  assert.deepEqual(s.activeEffects, []);
  assert.deepEqual(s.memories, []);
  assert.equal(s.memoryQuotaUsed, 0);
});

test('defaultSessionState：会话级设置默认值 = config DEFAULTS 模板（深拷贝隔离）', () => {
  const s = defaultSessionState('sid-2');
  assert.deepEqual(s.sleepinessCfg, { drainPerReplyChar: 0.01, idlePerHour: 2 });
  assert.equal(s.personaEnabled, true);
  assert.equal(s.randomEventsEnabled, true);
  assert.deepEqual(s.randomEvents, DEFAULTS.randomEvents);
  assert.deepEqual(s.emotionCategories, DEFAULTS.emotions.categories);
  assert.deepEqual(s.scheduleTypes, DEFAULTS.scheduleTypes);
  // 深拷贝：修改会话副本不影响全局模板
  s.sleepinessCfg.drainPerReplyChar = 1;
  s.randomEvents[0].name = '被改';
  s.emotionCategories[0].name = '被改';
  s.scheduleTypes[0].sleepinessPerHour = 99;
  assert.notEqual(DEFAULTS.sleepinessCfg.drainPerReplyChar, 1);
  assert.notEqual(DEFAULTS.randomEvents[0].name, '被改');
  assert.notEqual(DEFAULTS.emotions.categories[0].name, '被改');
  assert.notEqual(DEFAULTS.scheduleTypes[0].sleepinessPerHour, 99);
});

test('sanitizeSessionState：结构缺失补默认、旧字段丢弃、非法值钳制', () => {
  const s = sanitizeSessionState(null);
  assert.equal(s.sleepiness, 0);
  assert.deepEqual(s.emotions, DEFAULT_EMOTIONS());
  assert.deepEqual(s.lastMoodUpdate, { at: 0, reason: '' });
  assert.deepEqual(s.memories, []);
  assert.equal(s.persona, '');

  const s2 = sanitizeSessionState({
    sessionId: 's',
    sleepiness: 500,
    moodOffset: -500,
    hormoneValues: { dopamine: 150, cortisol: 'abc' },
    emotions: { joy: 1 },
    lastMoodUpdate: { at: 123456, reason: ' 聊了宠物 ' },
    memories: [{ text: '一段记忆', importance: 9 }],
    activeEffects: [{ eventId: 'e', name: 'n', text: 't', endsAt: 1 }],
    lastRollDay: '2026-12-01',
    eventLastMinute: { e1: '2026-12-01 09:00', bad: 7 },
    persona: '  我的会话人格  ',
  });
  assert.equal(s2.sleepiness, 100);
  assert.equal('moodOffset' in s2, false);
  assert.equal('hormoneValues' in s2, false);
  assert.equal('energy' in s2, false);
  assert.equal(s2.emotions.joy, 1);
  assert.equal(s2.emotions.calm, 0);
  assert.equal(Object.values(s2.emotions).reduce((a, b) => a + b, 0), 1);
  assert.equal(s2.lastMoodUpdate.at, 123456);
  assert.equal(s2.lastMoodUpdate.reason, '聊了宠物');
  assert.equal(s2.memories[0].importance, 5);
  assert.equal(s2.activeEffects[0].eventId, 'e');
  assert.equal('lastRollDay' in s2, false); // 旧字段丢弃
  assert.deepEqual(s2.eventLastMinute, { e1: '2026-12-01 09:00' }); // 非法值丢弃
  assert.equal(s2.persona, '我的会话人格'); // trim 后保留
  // lastMoodUpdate 非法 → 默认
  const s3 = sanitizeSessionState({ lastMoodUpdate: { at: 'x', reason: 7 } });
  assert.deepEqual(s3.lastMoodUpdate, { at: 0, reason: '' });
});

test('sanitizeSessionState：injectionEnabled 布尔清洗（缺省/非布尔回 true、false 保留）', () => {
  assert.equal(defaultSessionState('x').injectionEnabled, true);
  assert.equal(sanitizeSessionState(null).injectionEnabled, true);
  assert.equal(sanitizeSessionState({ injectionEnabled: false }).injectionEnabled, false);
  assert.equal(sanitizeSessionState({ injectionEnabled: 'x' }).injectionEnabled, true);
  assert.equal(sanitizeSessionState({ injectionEnabled: 0 }).injectionEnabled, true);
});

test('sanitizeSessionState：旧 energy 迁移——energy 75 → sleepiness 25、energyAt → sleepinessAt', () => {
  const s = sanitizeSessionState({ energy: 75, energyAt: 123456789 });
  assert.equal(s.sleepiness, 25);
  assert.equal(s.sleepinessAt, 123456789);
  assert.equal('energy' in s, false);
  assert.equal('energyAt' in s, false);
  assert.equal('energyCfg' in s, false);
  // 新字段优先于旧字段
  const both = sanitizeSessionState({ energy: 10, sleepiness: 60 });
  assert.equal(both.sleepiness, 60);
  // 旧 energy 越界 → clamp（energy 200 → sleepiness 0）
  assert.equal(sanitizeSessionState({ energy: 200 }).sleepiness, 0);
});

test('sanitizeSessionState：persona trim 后截断 2000 字、缺省/非法回空', () => {
  const long = sanitizeSessionState({ persona: `  ${'人'.repeat(2500)}  ` });
  assert.equal([...long.persona].length, 2000);
  assert.equal(long.persona.startsWith('人'), true);
  assert.equal(sanitizeSessionState({ persona: '   ' }).persona, '');
  assert.equal(sanitizeSessionState({ persona: 42 }).persona, '');
  assert.equal(sanitizeSessionState({}).persona, '');
});

test('sanitizeSessionState：scheduleItems 清洗——非法丢弃、≤200 条、缺省回空', () => {
  const valid = { id: 's1', title: '睡觉', weekday: 2, start: '23:30', end: '07:30', type: 'sleep', note: '' };
  const s = sanitizeSessionState({
    scheduleItems: [valid, { title: '坏条目' }, null, 5, { ...valid, id: 's2', title: '午睡', weekday: 3, start: '13:00', end: '14:00' }],
  });
  assert.equal(s.scheduleItems.length, 2);
  assert.equal(s.scheduleItems[0].id, 's1');
  assert.equal(s.scheduleItems[1].id, 's2');
  assert.deepEqual(sanitizeSessionState(null).scheduleItems, []);
  assert.deepEqual(sanitizeSessionState({ scheduleItems: 'x' }).scheduleItems, []);
  // 上限 200 条
  const many = Array.from({ length: 250 }, (_, i) => ({ title: `t${i}`, weekday: 2, start: '09:00', end: '10:00' }));
  assert.equal(sanitizeSessionState({ scheduleItems: many }).scheduleItems.length, 200);
});

test('sanitizeSessionState：scheduleTypes 清洗——补全七类、速率钳制、未知 id 丢弃', () => {
  const s = sanitizeSessionState({
    scheduleTypes: [
      { id: 'work', sleepinessPerHour: 99, emotionBias: { calm: 5, junk: 1 } },
      { id: 'unknown-x', sleepinessPerHour: 5 },
      { id: 'sport', sleepinessPerHour: -99 },
    ],
  });
  assert.deepEqual(
    s.scheduleTypes.map((t) => t.id),
    ['sleep', 'rest', 'work', 'sport', 'social', 'leisure', 'normal'],
  );
  const work = s.scheduleTypes.find((t) => t.id === 'work');
  assert.equal(work.sleepinessPerHour, 20); // 钳制
  assert.equal(work.emotionBias.calm, 1);
  assert.equal('junk' in work.emotionBias, false);
  assert.equal(s.scheduleTypes.find((t) => t.id === 'sport').sleepinessPerHour, -20);
  assert.equal(s.scheduleTypes.find((t) => t.id === 'sleep').sleepinessPerHour, -12); // 缺省补默认
  // 缺省/非法 → 完整默认七类
  assert.deepEqual(sanitizeSessionState(null).scheduleTypes, DEFAULTS.scheduleTypes);
  assert.deepEqual(sanitizeSessionState({ scheduleTypes: 'x' }).scheduleTypes, DEFAULTS.scheduleTypes);
});

test('sanitizeSessionState：moodHistory 清洗——新在前、≤10 条、非法丢弃、缺省回空', () => {
  const s = sanitizeSessionState({
    moodHistory: [
      { at: 1000, reason: '  旧一条 ' },
      { at: 5000, reason: '  ' },
      { at: 'x', reason: '非法时间' },
      { at: 2000, reason: '中'.repeat(250) },
      null,
      { at: -5, reason: '负时间' },
    ],
  });
  assert.equal(s.moodHistory.length, 3); // 5000 / 2000 / 1000（降序）
  assert.equal(s.moodHistory[0].at, 5000);
  assert.equal(s.moodHistory[0].reason, '');
  assert.equal(s.moodHistory[1].at, 2000);
  assert.equal(s.moodHistory[1].reason, '中'.repeat(200)); // 截断 200
  assert.equal(s.moodHistory[2].reason, '旧一条'); // trim
  assert.deepEqual(sanitizeSessionState(null).moodHistory, []);
  assert.deepEqual(sanitizeSessionState({ moodHistory: 'x' }).moodHistory, []);
  // 上限 10（新在前）
  const many = Array.from({ length: 15 }, (_, i) => ({ at: 1000 + i, reason: `r${i}` }));
  const capped = sanitizeSessionState({ moodHistory: many });
  assert.equal(capped.moodHistory.length, 10);
  assert.equal(capped.moodHistory[0].at, 1014);
  assert.equal(capped.moodHistory[9].at, 1005);
});

test('sanitizeSessionState：episodic 逐键钳制', () => {
  const low = sanitizeSessionState({ episodic: { enabled: 'x', threshold: 0, maxDayChars: 100, maxTotalChars: 100, tauDays: 0, minRatio: 0 } });
  assert.deepEqual(low.episodic, {
    enabled: true, threshold: 100, maxDayChars: 200, maxTotalChars: 500, tauDays: 1, minRatio: 0.05,
  });
  const high = sanitizeSessionState({ episodic: { threshold: 9999, maxDayChars: 9999, maxTotalChars: 99999, tauDays: 999, minRatio: 5 } });
  assert.deepEqual(high.episodic, {
    enabled: true, threshold: 5000, maxDayChars: 4000, maxTotalChars: 8000, tauDays: 365, minRatio: 1,
  });
  assert.equal(sanitizeSessionState({ episodic: { enabled: false } }).episodic.enabled, false);
  assert.deepEqual(sanitizeSessionState(null).episodic, {
    enabled: true, threshold: 800, maxDayChars: 2000, maxTotalChars: 4000, tauDays: 30, minRatio: 0.1,
  });
});

test('sanitizeSessionState：episodes 清洗——dayISO 校验、字段截断、新→旧、≤365', () => {
  const s = sanitizeSessionState({
    episodic: { maxDayChars: 200 },
    episodes: [
      { dayISO: '2026-12-01', text: '一'.repeat(250), detail: '二'.repeat(5000), keywords: ['a', 'a', '', 7], origChars: 100, createdAt: 2000 },
      { dayISO: 'bad-date', text: 'x' }, // dayISO 非法 → 整条丢弃
      { dayISO: '2026-11-01', text: '旧', createdAt: 1000 },
    ],
  });
  assert.equal(s.episodes.length, 2);
  assert.equal(s.episodes[0].dayISO, '2026-12-01'); // 新→旧
  assert.equal([...s.episodes[0].text].length, 200); // 按 maxDayChars 截断
  assert.equal([...s.episodes[0].detail].length, 4000);
  assert.deepEqual(s.episodes[0].keywords, ['a', 'a']); // 非字符串丢弃、空串丢弃、不强制去重
  assert.equal(s.episodes[1].lastRecalledAt, s.episodes[1].createdAt); // 缺省 = createdAt
  // 上限 365（丢弃最旧，保留最新）
  const many = Array.from({ length: 400 }, (_, i) => ({ dayISO: '2026-12-01', text: `t${i}`, createdAt: i + 1 }));
  const capped = sanitizeSessionState({ episodes: many }).episodes;
  assert.equal(capped.length, 365);
  assert.equal(capped[0].createdAt, 400);
  assert.equal(capped[364].createdAt, 36);
});

test('sanitizeSessionState：dayDraft ≤3000、dayISO/lastCompressDayISO 格式校验', () => {
  const s = sanitizeSessionState({
    dayDraft: '字'.repeat(4000),
    dayISO: '2026-12-01',
    lastCompressDayISO: '2026-11-30',
  });
  assert.equal([...s.dayDraft].length, 3000);
  assert.equal(s.dayISO, '2026-12-01');
  assert.equal(s.lastCompressDayISO, '2026-11-30');
  const bad = sanitizeSessionState({ dayISO: 'xxx', lastCompressDayISO: 7, dayDraft: 42 });
  assert.equal(bad.dayISO, '');
  assert.equal(bad.lastCompressDayISO, '');
  assert.equal(bad.dayDraft, '');
});

test('sanitizeSessionState：会话级设置五字段清洗（sleepinessCfg/emotionCategories/personaEnabled/randomEvents*/…）', () => {
  const s = sanitizeSessionState({
    sleepinessCfg: { drainPerReplyChar: 9 },
    emotionCategories: [{ id: 'joy', halfLifeHours: 0.5 }, { id: 'xxx' }],
    personaEnabled: 'x',
    randomEventsEnabled: false,
    randomEvents: [{ id: 'e', cron: 'banana', probability: 5 }],
  });
  assert.deepEqual(s.sleepinessCfg, { drainPerReplyChar: 1, idlePerHour: 2 });
  assert.equal(s.emotionCategories.length, 8); // 缺 id 补默认、未知 id 丢弃
  assert.equal(s.emotionCategories.find((c) => c.id === 'joy').halfLifeHours, 0.5);
  assert.equal(s.personaEnabled, true); // 非布尔回 true
  assert.equal(s.randomEventsEnabled, false); // 布尔保留
  assert.equal(s.randomEvents.length, 1);
  assert.equal(s.randomEvents[0].cron, '* * * * *');
  assert.equal(s.randomEvents[0].probability, 1);
  // 缺省 → 与 config DEFAULTS 相同的模板值（内容一致、新对象）
  const d = sanitizeSessionState(null);
  assert.deepEqual(d.sleepinessCfg, { drainPerReplyChar: 0.01, idlePerHour: 2 });
  assert.deepEqual(d.randomEvents, DEFAULTS.randomEvents);
  assert.deepEqual(d.emotionCategories, DEFAULTS.emotions.categories);
  assert.equal(d.personaEnabled, true);
  assert.equal(d.randomEventsEnabled, true);
});

test('saveSessionState / loadSessionState：往返与 sessionId 回填', () => {
  const out = loadSessionState('a/b 会话');
  assert.equal(out.sessionId, 'a/b 会话');
  assert.equal(out.sleepiness, 0);

  assert.equal(saveSessionState('a/b 会话', {
    sleepiness: 33, emotions: { calm: 0.5, joy: 0.5 }, lastRecallAt: 1720000000000,
    persona: '会话专属人格',
    scheduleItems: [{ id: 'u1', title: '睡觉', weekday: 2, start: '23:30', end: '07:30', type: 'sleep', note: '' }],
    sleepinessCfg: { drainPerReplyChar: 0.02 },
    personaEnabled: false,
    randomEventsEnabled: false,
    randomEvents: [{ id: 'e1', cron: '0 7 * * *', probability: 0.6 }],
    emotionCategories: [{ id: 'joy', halfLifeHours: 0.5 }],
    moodHistory: [{ at: 1720000000000, reason: '睡了很好的一觉' }],
    scheduleTypes: [{ id: 'work', sleepinessPerHour: 9, emotionBias: { calm: 0.9 } }],
  }), true);
  assert.equal(fs.existsSync(sessionFile('a/b 会话')), true);
  const loaded = loadSessionState('a/b 会话');
  assert.equal(loaded.sleepiness, 33);
  assert.equal(loaded.emotions.calm, 0.5);
  assert.equal(loaded.emotions.joy, 0.5);
  assert.equal(loaded.lastRecallAt, 1720000000000, 'lastRecallAt 往返保留（召回 debounce 持久化）');
  assert.equal(loaded.persona, '会话专属人格', 'persona 往返保留');
  assert.deepEqual(loaded.scheduleItems, [
    { id: 'u1', title: '睡觉', weekday: 2, start: '23:30', end: '07:30', type: 'sleep', note: '' },
  ], 'scheduleItems 往返保留');
  assert.deepEqual(loaded.sleepinessCfg, { drainPerReplyChar: 0.02, idlePerHour: 2 }, 'sleepinessCfg 往返保留');
  assert.equal(loaded.personaEnabled, false, 'personaEnabled 往返保留');
  assert.equal(loaded.randomEventsEnabled, false, 'randomEventsEnabled 往返保留');
  assert.equal(loaded.randomEvents.length, 1, 'randomEvents 往返保留');
  assert.equal(loaded.randomEvents[0].cron, '0 7 * * *');
  assert.equal(loaded.randomEvents[0].probability, 0.6);
  assert.equal(loaded.emotionCategories.find((c) => c.id === 'joy').halfLifeHours, 0.5, 'emotionCategories 往返保留');
  assert.deepEqual(loaded.moodHistory, [{ at: 1720000000000, reason: '睡了很好的一觉' }], 'moodHistory 往返保留');
  assert.equal(loaded.scheduleTypes.find((t) => t.id === 'work').sleepinessPerHour, 9, 'scheduleTypes 往返保留');
  assert.equal(loaded.scheduleTypes.find((t) => t.id === 'work').emotionBias.calm, 0.9);
  assert.equal(loaded.scheduleTypes.length, 7);
  assert.equal(loaded.sessionId, 'a/b 会话');
});
