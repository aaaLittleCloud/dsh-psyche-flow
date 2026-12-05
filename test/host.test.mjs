/**
 * dsh-psyche-flow 宿主冒烟测试（P2，CONTRACT §6 测试要求）。
 *
 * 运行方式（在 dsh-psyche-flow 目录）：
 *   node --test test/host.test.mjs
 *
 * 每个用例使用独立的临时 DSH_HOME（config/schedule/sessions 隔离），
 * mock ctx 按 CONTRACT §6 的形状构造，effect 立即执行并捕获注册记录。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { apply, inject, name as pluginName, __test } from '../index.js';
import { timeInZone } from '../lib/schedule.mjs';

const BASE = '/api/local/dsh-psyche-flow';

/** mock ctx（按 CONTRACT §6 测试要求），并把 context/route/tool/监听器注册捕获进数组。 */
function makeMockCtx(sessions = [], sessionQuery = undefined, llm = undefined, workspaceRegistry = { archivedSessionIds: [] }) {
  const registrations = { context: [], routes: [], tools: [], listeners: [], effects: [], plugins: [], commands: [] };
  const ctx = {
    effect(fn, label) {
      const dispose = fn();
      registrations.effects.push({ label, dispose });
      return () => {
        if (typeof dispose === 'function') {
          try { dispose(); } catch { /* 继续 */ }
        }
      };
    },
    on(event, handler) {
      registrations.listeners.push({ event, handler });
      return () => {};
    },
    plugin(def) {
      registrations.plugins.push(def);
      def.apply({
        effect(fn) {
          const dispose = fn();
          return () => {
            if (typeof dispose === 'function') {
              try { dispose(); } catch { /* 继续 */ }
            }
          };
        },
        commands: {
          register(cmd) {
            registrations.commands.push(cmd);
            return () => {};
          },
        },
      });
    },
    connection: {
      fetch: {
        register(reg) {
          registrations.routes.push(reg);
          return () => {};
        },
      },
    },
    systemPrompt: {
      context(reg) {
        registrations.context.push(reg);
        return () => {};
      },
    },
    tools: {
      register(def, options) {
        registrations.tools.push({ def, options });
        return () => {};
      },
    },
    sessions: { list: async () => sessions },
    llm,
    sessionQuery,
    workspaceRegistry,
  };
  return { ctx, registrations };
}

/** 独立临时 DSH_HOME 下 apply 一次，fn 结束后清理。 */
async function withCtx(sessions, fn, sessionQuery = undefined, llm = undefined, workspaceRegistry = { archivedSessionIds: [] }) {
  const home = mkdtempSync(join(tmpdir(), 'dsh-psyche-flow-host-'));
  process.env.DSH_HOME = home;
  try {
    const mock = makeMockCtx(sessions, sessionQuery, llm, workspaceRegistry);
    apply(mock.ctx);
    return await fn(mock);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

/** 轮询直到 fn 返回真值（用于 fire-and-forget 异步断言）。 */
async function until(fn, { timeoutMs = 3000, intervalMs = 25 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

/** 直接写入会话状态文件（绕过路由，模拟历史/旧版本状态）。 */
function seedState(sessionId, state) {
  const sessionsDir = join(process.env.DSH_HOME, 'dsh-psyche-flow', 'sessions');
  mkdirSync(sessionsDir, { recursive: true });
  writeFileSync(join(sessionsDir, `${sessionId}.json`), JSON.stringify({ version: 1, sessionId, ...state }));
}

/** 构造一条覆盖当前时刻的条目（窗口夹在当天之内，避免跨零点语义差异）。 */
function coveringEntry(id, title, type, tz = 'Asia/Shanghai') {
  const nowTz = timeInZone(Date.now(), tz);
  const nowMs = Date.now();
  const dayStartMs = Date.parse(`${nowTz.dateISO}T00:00:00`);
  const dayEndMs = Date.parse(`${nowTz.dateISO}T23:59:00`);
  const startMs = Math.max(nowMs - 30 * 60_000, dayStartMs);
  const endMs = Math.min(nowMs + 30 * 60_000, dayEndMs);
  return {
    id,
    title,
    weekday: nowTz.weekday,
    start: timeInZone(startMs, tz).hhmm,
    end: timeInZone(endMs, tz).hhmm,
    type,
  };
}

/** 以给定 method/body 调用已注册路由（path 可带 query，注册表按裸路径查找）。 */
async function callRoute(registrations, path, { method = 'GET', body } = {}) {
  const barePath = path.split('?')[0];
  const reg = registrations.routes.find((r) => r.path === barePath);
  assert.ok(reg, `route ${barePath} 应已注册`);
  const request = new Request(`http://localhost${path}`, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return reg.fetch(request);
}

const text = (provider, sessionId) => provider({ agent: { session: { id: sessionId, seq: 0, eventAt: () => undefined } } });

test('导出：name / inject', () => {
  assert.equal(pluginName, 'psyche-flow');
  assert.deepEqual(Array.from(inject), ['connection', 'systemPrompt', 'tools', 'sessions', 'sessionQuery', 'llm', 'workspaceRegistry']);
});

test('apply 注册：上下文 + 9 条路由 + 7 个工具 + 2 个监听器', () => {
  return withCtx([], ({ registrations }) => {
    assert.equal(registrations.context.length, 1);
    const contextReg = registrations.context[0];
    assert.equal(contextReg.name, 'psyche-flow');
    assert.equal(contextReg.order, 100);
    assert.equal(typeof contextReg.text, 'function');

    assert.equal(registrations.routes.length, 9);
    for (const path of ['/state', '/config', '/schedule', '/session', '/memory', '/diagnostics', '/titles', '/export', '/import']) {
      const reg = registrations.routes.find((r) => r.path === `${BASE}${path}`);
      assert.ok(reg, `route ${path}`);
      assert.deepEqual(reg.methods, ['GET', 'HEAD', 'POST']);
      assert.equal(reg.requestBody, 'buffered');
    }

    const toolNames = registrations.tools.map((t) => t.def.name).sort();
    assert.deepEqual(toolNames, ['psyche_chat_search', 'psyche_config_query', 'psyche_config_set', 'psyche_event_query', 'psyche_event_set', 'psyche_schedule_query', 'psyche_schedule_set']);

    const events = registrations.listeners.map((l) => l.event).sort();
    assert.deepEqual(events, ['agent/turn-stopping', 'session/event']);
  });
});

test('provider：非白名单与畸形 assembly 返回空串，永不抛出', () => {
  return withCtx([{ id: 'chat-1' }], ({ registrations }) => {
    const provider = registrations.context[0].text;
    assert.equal(provider({ agent: { session: { id: 'chat-1', seq: 0, eventAt: () => undefined } } }), '');
    for (const value of [undefined, null, {}, { agent: null }, { agent: {} }, { agent: { session: null } }, { agent: { session: { id: 42, seq: 'x', eventAt: null } } }]) {
      assert.equal(provider(value), '');
    }
  });
});

test('provider：白名单返回 ≤budgetChars 的中文状态块，并写入 lastInjection', async () => {
  await withCtx([{ id: 'chat-1' }], async ({ registrations }) => {
    const provider = registrations.context[0].text;

    const configRes = await callRoute(registrations, `${BASE}/config`, { method: 'POST', body: { whitelist: ['chat-1'] } });
    const configBody = await configRes.json();
    assert.equal(configBody.ok, true);
    assert.ok(configBody.config.whitelist.includes('chat-1'));

    const injected = text(provider, 'chat-1');
    assert.equal(typeof injected, 'string');
    assert.ok([...injected].length > 0, '白名单会话应有注入');
    assert.ok([...injected].length <= configBody.config.budgetChars, '注入不超过 token 预算');
    assert.ok(/[\u4e00-\u9fff]/.test(injected), '注入内容应为中文');

    const diagRes = await callRoute(registrations, `${BASE}/diagnostics`, { method: 'GET' });
    const diagBody = await diagRes.json();
    assert.equal(diagBody.ok, true);
    const entry = diagBody.diagnostics.lastInjection['chat-1'];
    assert.ok(entry, 'lastInjection 按会话记录');
    assert.equal(entry.chars, [...injected].length);
    assert.equal(entry.text, injected, 'text 存完整注入文本（不再截断）');
    assert.ok(Array.isArray(diagBody.diagnostics.toolLog));
    assert.ok(Array.isArray(diagBody.diagnostics.errors));
  });
});

test('工具 when：白名单外 false、白名单内 true、异常不抛', async () => {
  await withCtx([], async ({ registrations }) => {
    const setTool = registrations.tools.find((t) => t.def.name === 'psyche_schedule_set');
    assert.ok(setTool);
    const when = setTool.options.when;
    assert.equal(when({}), false);
    assert.equal(when({ agent: null }), false);
    assert.equal(when({ agent: { session: { id: 'chat-1' } } }), false);

    await callRoute(registrations, `${BASE}/config`, { method: 'POST', body: { whitelist: ['chat-1'] } });
    assert.equal(when({ agent: { session: { id: 'chat-1' } } }), true);
    assert.equal(when({ agent: { session: { id: 'chat-2' } } }), false);

    const queryTool = registrations.tools.find((t) => t.def.name === 'psyche_schedule_query');
    assert.equal(queryTool.options.when({ agent: { session: { id: 'chat-2' } } }), false);
  });
});

test('工具定义：中文描述 + 参数 schema 与 CONTRACT §6 一致', () => {
  return withCtx([], ({ registrations }) => {
    const setTool = registrations.tools.find((t) => t.def.name === 'psyche_schedule_set');
    assert.ok(/[\u4e00-\u9fff]/.test(setTool.def.description), 'description 应为中文');
    assert.ok(setTool.def.description.includes('未来一年'), 'description 应说明 date 范围');
    assert.ok(setTool.def.description.includes('每周循环'), 'description 应说明 weekday 语义');
    assert.deepEqual(setTool.def.parameters.required, ['action', 'entries']);
    assert.equal(setTool.def.parameters.additionalProperties, false);
    assert.deepEqual(setTool.def.parameters.properties.action.enum, ['add', 'update', 'remove']);
    assert.deepEqual(setTool.def.parameters.properties.scope.enum, ['session', 'global'], 'scope 枚举 session/global');
    assert.ok(setTool.def.description.includes('明确要求'), 'description 应说明 global 仅用户明确要求时使用');
    const itemSchema = setTool.def.parameters.properties.entries.items;
    assert.deepEqual(itemSchema.required, ['title', 'start', 'end']);
    assert.equal(itemSchema.properties.weekday.minimum, 1);
    assert.equal(itemSchema.properties.weekday.maximum, 7);
    assert.deepEqual(itemSchema.properties.type.enum, ['normal', 'sleep', 'rest', 'work', 'sport', 'social', 'leisure'], 'type 七类枚举');
    assert.deepEqual(setTool.def.output.schema.required, ['ok', 'summary']);
    assert.equal(typeof setTool.def.output.render, 'function');

    const queryTool = registrations.tools.find((t) => t.def.name === 'psyche_schedule_query');
    assert.ok(/[\u4e00-\u9fff]/.test(queryTool.def.description), 'description 应为中文');
    assert.equal(queryTool.def.parameters.additionalProperties, false);
    assert.deepEqual(queryTool.def.parameters.properties.range.enum, ['today', 'tomorrow', 'week', 'all']);
    assert.deepEqual(queryTool.def.parameters.properties.scope.enum, ['session', 'global'], 'query scope 枚举 session/global');
    assert.deepEqual(queryTool.def.output.schema.required, ['ok', 'summary']);
  });
});

test('psyche_schedule_set：scope=global 写主表；query 三种视图', async () => {
  await withCtx([{ id: 'gsc-1' }], async ({ registrations }) => {
    await callRoute(registrations, `${BASE}/config`, { method: 'POST', body: { whitelist: ['gsc-1'] } });
    const setTool = registrations.tools.find((t) => t.def.name === 'psyche_schedule_set');
    const queryTool = registrations.tools.find((t) => t.def.name === 'psyche_schedule_query');
    setTool.options.when({ agent: { session: { id: 'gsc-1' } } });

    // global 写入主表。
    const globalAdd = await setTool.def.execute({ action: 'add', scope: 'global', entries: [coveringEntry('g-master-1', '全局会议', 'normal')] });
    assert.equal(globalAdd.ok, true, globalAdd.summary);
    assert.ok(globalAdd.summary.includes('已写入全局日程'), globalAdd.summary);
    assert.ok(globalAdd.summary.includes('仅因用户明确要求执行'), globalAdd.summary);

    // 缺省 scope 写入子表。
    const subAdd = await setTool.def.execute({ action: 'add', entries: [coveringEntry('g-sub-1', '专属练习', 'normal')] });
    assert.equal(subAdd.ok, true, subAdd.summary);
    assert.ok(subAdd.summary.includes('已写入本会话专属日程'), subAdd.summary);

    const body = await (await callRoute(registrations, `${BASE}/state?session=gsc-1`, { method: 'GET' })).json();
    assert.ok(body.schedule.items.some((item) => item.title === '全局会议'), '/state.schedule 含全局条目');
    assert.ok(body.state.scheduleItems.some((item) => item.title === '专属练习'), '子表含专属条目');
    const masterHit = body.today.items.find((item) => item.title === '全局会议');
    assert.ok(masterHit && masterHit.scope === 'master', '全局条目 scope=master');
    const subHit = body.today.items.find((item) => item.title === '专属练习');
    assert.ok(subHit && subHit.scope === 'sub', '子表条目 scope=sub');

    // query 三种视图。
    const qGlobal = await queryTool.def.execute({ range: 'all', scope: 'global' });
    assert.equal(qGlobal.ok, true);
    assert.ok(qGlobal.summary.includes('全局会议'), 'global 视图含主表');
    assert.equal(qGlobal.summary.includes('专属练习'), false, 'global 视图不含子表');
    const qSession = await queryTool.def.execute({ range: 'all', scope: 'session' });
    assert.equal(qSession.ok, true);
    assert.ok(qSession.summary.includes('专属练习'), 'session 视图含子表');
    assert.equal(qSession.summary.includes('全局会议'), false, 'session 视图不含主表');
    const qMerged = await queryTool.def.execute({ range: 'all' });
    assert.equal(qMerged.ok, true);
    assert.ok(qMerged.summary.includes('全局会议') && qMerged.summary.includes('专属练习'), '缺省合并视图两者都含');
  });
});

test('psyche_schedule_set：scope=global 无需当前会话也可执行', async () => {
  await withCtx([], async ({ registrations }) => {
    const setTool = registrations.tools.find((t) => t.def.name === 'psyche_schedule_set');
    // 不调用 when（toolSessionId 为空）。
    const add = await setTool.def.execute({ action: 'add', scope: 'global', entries: [coveringEntry('g2', '全局提醒', 'normal')] });
    assert.equal(add.ok, true, add.summary);
    const body = await (await callRoute(registrations, `${BASE}/state`, { method: 'GET' })).json();
    assert.ok(body.schedule.items.some((item) => item.title === '全局提醒'), '主表已写入');
  });
});

test('psyche_schedule_set：非法条目被拒（ok:false），合法条目写入本会话子表并可见', async () => {
  await withCtx([{ id: 'sched-1' }], async ({ registrations }) => {
    await callRoute(registrations, `${BASE}/config`, { method: 'POST', body: { whitelist: ['sched-1'] } });
    const setTool = registrations.tools.find((t) => t.def.name === 'psyche_schedule_set');
    setTool.options.when({ agent: { session: { id: 'sched-1' } } }); // 设置 toolSessionId

    const bad = await setTool.def.execute({ action: 'add', entries: [{ title: '无时间' }] });
    assert.equal(bad.ok, false);
    assert.ok(/[\u4e00-\u9fff]/.test(bad.summary), '错误 summary 应为中文');

    const badRemove = await setTool.def.execute({ action: 'remove', entries: [{ title: '缺 id' }] });
    assert.equal(badRemove.ok, false);

    const badAction = await setTool.def.execute({ action: 'nope', entries: [] });
    assert.equal(badAction.ok, false);

    const good = await setTool.def.execute({ action: 'add', entries: [coveringEntry('dinner-1', '晚饭', 'normal')] });
    assert.equal(good.ok, true, good.summary);
    assert.ok(good.summary.includes('已添加'), good.summary);
    assert.ok(good.summary.includes('本会话专属日程'), good.summary);

    const stateRes = await callRoute(registrations, `${BASE}/state?session=sched-1`, { method: 'GET' });
    const stateBody = await stateRes.json();
    assert.equal(stateBody.ok, true);
    assert.equal(stateBody.schedule.items.length, 0, '主表未被改动');
    assert.ok(stateBody.state.scheduleItems.some((item) => item.title === '晚饭'), '写入会话子表');
    const hit = stateBody.today.items.find((item) => item.title === '晚饭');
    assert.ok(hit, '合并视图 today 可见');
    assert.equal(hit.scope, 'sub', '子表条目标记 scope=sub');

    const queryTool = registrations.tools.find((t) => t.def.name === 'psyche_schedule_query');
    const query = await queryTool.def.execute({ range: 'week' });
    assert.equal(query.ok, true);
    assert.ok(query.summary.includes('晚饭'), '查询返回合并视图');
  });
});

test('/state：返回 config/schedule/sessions/state（含 emotions/energy）/diagnostics', async () => {
  await withCtx([{ id: 'chat-1' }], async ({ registrations }) => {
    await callRoute(registrations, `${BASE}/config`, { method: 'POST', body: { whitelist: ['chat-1'] } });
    const response = await callRoute(registrations, `${BASE}/state`, { method: 'GET' });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.ok, true);
    assert.ok(body.config && typeof body.config === 'object');
    assert.ok(body.schedule && Array.isArray(body.schedule.items));
    assert.ok(Array.isArray(body.sessions));
    assert.ok(body.sessions.some((s) => s.id === 'chat-1' && s.whitelisted === true), 'whitelisted 按 config 计算');
    assert.ok(body.state && body.state.sessionId === 'chat-1', '缺省选择第一个白名单会话');
    assert.ok(body.state.emotions && typeof body.state.emotions === 'object', 'state 应含 emotions 分布');
    const emoSum = Object.values(body.state.emotions).reduce((sum, v) => sum + v, 0);
    assert.ok(Math.abs(emoSum - 1) < 1e-6, `emotions 和为 1（实际 ${emoSum}）`);
    assert.ok(body.state.lastMoodUpdate && typeof body.state.lastMoodUpdate === 'object', 'state 应含 lastMoodUpdate');
    assert.equal(typeof body.state.sleepiness, 'number', '宿主必须提供 sleepiness 字段');
    assert.ok(body.state.sleepiness >= 0 && body.state.sleepiness <= 100);
    assert.ok(body.state.sleepiness < 1, `新会话困倦感基线 0（实际 ${body.state.sleepiness}）`);
    assert.ok(body.diagnostics && typeof body.diagnostics === 'object');
    assert.ok(body.today && typeof body.today === 'object', '/state 应返回 today 字段');
    assert.equal(typeof body.today.dateISO, 'string');
    assert.equal(typeof body.today.weekdayName, 'string');
    assert.ok(Array.isArray(body.today.items));
    assert.ok(Array.isArray(body.moodHistory), '/state 应含 moodHistory 数组');
    assert.ok(body.eventPreview && typeof body.eventPreview === 'object', '/state 应含 eventPreview');
    assert.equal(typeof body.eventPreview.enabled, 'boolean', 'eventPreview.enabled 布尔');
    assert.ok(Array.isArray(body.eventPreview.rows), 'eventPreview.rows 数组');

    const head = await callRoute(registrations, `${BASE}/state`, { method: 'HEAD' });
    assert.equal(head.status, 200);
  });
});

test('/state：没有会话时 state 为 null', async () => {
  await withCtx([], async ({ registrations }) => {
    const response = await callRoute(registrations, `${BASE}/state`, { method: 'GET' });
    const body = await response.json();
    assert.equal(body.ok, true);
    assert.equal(body.state, null);
    assert.ok(body.today && Array.isArray(body.today.items));
    assert.equal(body.today.items.length, 0, '空日程时 today.items 为空数组');
  });
});

test('/state：today 字段展示今日日程（含 active 标记）', async () => {
  await withCtx([], async ({ registrations }) => {
    const today = timeInZone(Date.now(), 'Asia/Shanghai');
    // 经 POST /schedule 造一条“今天 weekday”的日程（路由保留，工具走同一写路径）。
    const set = await callRoute(registrations, `${BASE}/schedule`, {
      method: 'POST',
      body: { action: 'replace', items: [{ title: '今天事项', weekday: today.weekday, start: '10:00', end: '11:00' }] },
    });
    assert.equal(set.status, 200);

    const body = await (await callRoute(registrations, `${BASE}/state`, { method: 'GET' })).json();
    assert.ok(body.today && typeof body.today === 'object');
    assert.equal(body.today.dateISO, today.dateISO);
    assert.equal(body.today.weekdayName, today.weekdayName);
    const hit = body.today.items.find((item) => item.title === '今天事项');
    assert.ok(hit, 'today.items 应包含今天的 weekday 日程');
    assert.equal(typeof hit.active, 'boolean', 'active 为布尔');
    assert.equal(hit.scope, 'master', '主表条目标记 scope=master');
  });
});

test('/state：now 字段形态与当前进行中条目（active）', async () => {
  await withCtx([], async ({ registrations }) => {
    const tz = 'Asia/Shanghai';
    const nowTz = timeInZone(Date.now(), tz);

    // 空日程：now 形态正确，active/next 均为 null。
    const empty = await (await callRoute(registrations, `${BASE}/state`, { method: 'GET' })).json();
    assert.ok(empty.now && typeof empty.now === 'object', '/state 应返回 now 字段');
    assert.equal(typeof empty.now.hhmm, 'string');
    assert.match(empty.now.hhmm, /^\d{2}:\d{2}$/, 'hhmm 应为 HH:mm 格式');
    assert.equal(typeof empty.now.weekdayName, 'string');
    assert.equal(empty.now.weekdayName, nowTz.weekdayName);
    assert.equal(empty.now.active, null);
    assert.equal(empty.now.next, null);

    // 造一条覆盖当前时刻的条目：窗口夹在当天之内（避免跨零点语义差异），恒命中。
    const nowMs = Date.now();
    const dayStartMs = Date.parse(`${nowTz.dateISO}T00:00:00`);
    const dayEndMs = Date.parse(`${nowTz.dateISO}T23:59:00`);
    const startMs = Math.max(nowMs - 30 * 60_000, dayStartMs);
    const endMs = Math.min(nowMs + 30 * 60_000, dayEndMs);
    const set = await callRoute(registrations, `${BASE}/schedule`, {
      method: 'POST',
      body: {
        action: 'replace',
        items: [{ id: 'now-active-1', title: '正在进行的安排', weekday: nowTz.weekday, start: timeInZone(startMs, tz).hhmm, end: timeInZone(endMs, tz).hhmm }],
      },
    });
    assert.equal(set.status, 200);

    const body = await (await callRoute(registrations, `${BASE}/state`, { method: 'GET' })).json();
    assert.ok(body.now.active, 'active 应命中当前进行中的条目');
    assert.equal(body.now.active.title, '正在进行的安排');
    assert.equal(typeof body.now.active.id, 'string');
    assert.equal(typeof body.now.active.start, 'string');
    assert.equal(typeof body.now.active.end, 'string');
  });
});

test('/state：now.next 指向稍后开始的条目（active 为 null）', async () => {
  await withCtx([], async ({ registrations }) => {
    const tz = 'Asia/Shanghai';
    const startTz = timeInZone(Date.now() + 30 * 60_000, tz);
    const endTz = timeInZone(Date.now() + 60 * 60_000, tz);
    // 30 分钟后开始、60 分钟后结束；若窗口跨零点（start>end 字符串）用睡眠条目规避校验。
    const crossMidnight = startTz.hhmm >= endTz.hhmm;
    const set = await callRoute(registrations, `${BASE}/schedule`, {
      method: 'POST',
      body: {
        action: 'replace',
        items: [{ id: 'now-next-1', title: '稍后开始', date: startTz.dateISO, start: startTz.hhmm, end: endTz.hhmm, type: crossMidnight ? 'sleep' : 'normal' }],
      },
    });
    assert.equal(set.status, 200);

    const body = await (await callRoute(registrations, `${BASE}/state`, { method: 'GET' })).json();
    assert.equal(body.now.active, null, '尚未开始 → active 为 null');
    assert.ok(body.now.next && body.now.next.title === '稍后开始', 'next 应指向稍后开始的条目');
    assert.equal(typeof body.now.next.label, 'string');
    assert.equal(typeof body.now.next.id, 'string');
  });
});

test('psyche_schedule_set：date 仅允许今天起未来一年内', async () => {
  await withCtx([{ id: 'sched-2' }], async ({ registrations }) => {
    await callRoute(registrations, `${BASE}/config`, { method: 'POST', body: { whitelist: ['sched-2'] } });
    const setTool = registrations.tools.find((t) => t.def.name === 'psyche_schedule_set');
    setTool.options.when({ agent: { session: { id: 'sched-2' } } }); // 设置 toolSessionId
    const day = 86_400_000;
    const todayISO = timeInZone(Date.now(), 'Asia/Shanghai').dateISO;
    const yesterdayISO = timeInZone(Date.now() - day, 'Asia/Shanghai').dateISO;
    const farISO = timeInZone(Date.now() + 367 * day, 'Asia/Shanghai').dateISO;

    const yesterday = await setTool.def.execute({ action: 'add', entries: [{ title: '昨天', date: yesterdayISO, start: '09:00', end: '10:00' }] });
    assert.equal(yesterday.ok, false, `昨天的 date 应被拒绝：${yesterday.summary}`);

    const far = await setTool.def.execute({ action: 'add', entries: [{ title: '太远', date: farISO, start: '09:00', end: '10:00' }] });
    assert.equal(far.ok, false, `一年后的 date 应被拒绝：${far.summary}`);

    const todayAdd = await setTool.def.execute({ action: 'add', entries: [{ title: '今天的安排', date: todayISO, start: '09:00', end: '10:00' }] });
    assert.equal(todayAdd.ok, true, todayAdd.summary);
    assert.ok(todayAdd.summary.includes('已添加'), todayAdd.summary);

    const body = await (await callRoute(registrations, `${BASE}/state?session=sched-2`, { method: 'GET' })).json();
    assert.ok(body.today.items.some((item) => item.title === '今天的安排'), '今天 date 条目应出现在 /state 的 today.items');
  });
});

test('/state：sessionQuery lenient {id,title} 形态 + map 快照标题（经 /titles 懒加载后可见）', async () => {
  const sessionQuery = {
    listSessions: async () => [{ id: 'chat-a', title: '列表标题' }, { id: 'chat-b' }],
    readTitleSnapshots: async () => ({ 'chat-a': '快照标题' }),
  };
  await withCtx([], async ({ registrations }) => {
    await callRoute(registrations, `${BASE}/config`, { method: 'POST', body: { whitelist: ['chat-a'] } });

    // 新语义：/state 的标题只来自缓存，未加载前为空。
    const before = await (await callRoute(registrations, `${BASE}/state`, { method: 'GET' })).json();
    assert.deepEqual(before.sessions.map((s) => s.title), ['', '']);

    // 懒加载标题后，/state 从缓存取到。
    const titlesBody = await (await callRoute(registrations, `${BASE}/titles?ids=chat-a,chat-b`, { method: 'GET' })).json();
    assert.equal(titlesBody.ok, true);
    assert.deepEqual(titlesBody.titles, { 'chat-a': '快照标题', 'chat-b': '' });

    const body = await (await callRoute(registrations, `${BASE}/state`, { method: 'GET' })).json();
    assert.deepEqual(body.sessions.map((s) => ({ id: s.id, title: s.title, whitelisted: s.whitelisted })), [
      { id: 'chat-a', title: '快照标题', whitelisted: true },
      { id: 'chat-b', title: '', whitelisted: false },
    ]);
  }, sessionQuery);
});

test('/state：SessionRecord（header.id/createdAt）+ 数组快照，按 createdAt 倒序', async () => {
  const sessionQuery = {
    listSessions: async () => [
      { header: { id: 's1', createdAt: 200 }, live: true, persisted: true },
      { header: { id: 's2', createdAt: 100 }, live: false, persisted: true },
    ],
    readTitleSnapshots: async () => [
      { sessionId: 's1', status: 'fulfilled', value: { title: { title: '标题一' } } },
      { sessionId: 's2', status: 'rejected', reason: new Error('x') },
    ],
  };
  await withCtx([], async ({ registrations }) => {
    // 端到端：先经 /titles 懒加载（数组形态快照），再 /state 从缓存读标题。
    const titlesBody = await (await callRoute(registrations, `${BASE}/titles?ids=s1`, { method: 'GET' })).json();
    assert.equal(titlesBody.ok, true);
    assert.deepEqual(titlesBody.titles, { s1: '标题一' });

    const body = await (await callRoute(registrations, `${BASE}/state`, { method: 'GET' })).json();
    assert.deepEqual(body.sessions.map((s) => ({ id: s.id, title: s.title, whitelisted: s.whitelisted })), [
      { id: 's1', title: '标题一', whitelisted: false },
      { id: 's2', title: '', whitelisted: false },
    ]);
    assert.ok(body.sessions[0].createdAt === 200 && body.sessions[1].createdAt === 100, '按 createdAt 倒序');
  }, sessionQuery);
});

test('/titles：缓存命中后不再调用 readTitleSnapshots', async () => {
  let calls = 0;
  const sessionQuery = {
    listSessions: async () => [],
    readTitleSnapshots: async () => {
      calls += 1;
      return { 'ttl-1': '缓存标题' };
    },
  };
  await withCtx([], async ({ registrations }) => {
    const first = await (await callRoute(registrations, `${BASE}/titles?ids=ttl-1`, { method: 'GET' })).json();
    assert.deepEqual(first.titles, { 'ttl-1': '缓存标题' });
    assert.equal(calls, 1);
    const second = await (await callRoute(registrations, `${BASE}/titles?ids=ttl-1`, { method: 'GET' })).json();
    assert.deepEqual(second.titles, { 'ttl-1': '缓存标题' });
    assert.equal(calls, 1, '命中缓存不得重复调用 readTitleSnapshots');
  }, sessionQuery);
});

test('/titles：ids 超过 10 个截断，只请求前 10', async () => {
  let requested = null;
  const ids15 = Array.from({ length: 15 }, (_, i) => `cap-${i}`);
  const sessionQuery = {
    listSessions: async () => [],
    readTitleSnapshots: async (ids) => {
      requested = ids;
      return Object.fromEntries(ids.map((id) => [id, `标题-${id}`]));
    },
  };
  await withCtx([], async ({ registrations }) => {
    const body = await (await callRoute(registrations, `${BASE}/titles?ids=${ids15.join(',')}`, { method: 'GET' })).json();
    assert.equal(body.ok, true);
    assert.equal(requested.length, 10, '只请求前 10 个 id');
    assert.deepEqual(requested, ids15.slice(0, 10));
    assert.equal(Object.keys(body.titles).length, 10);
    assert.equal(body.titles['cap-9'], '标题-cap-9');
    assert.equal(body.titles['cap-10'], undefined, '第 11 个 id 被截断');
  }, sessionQuery);
});

test('/titles：ids 缺失或畸形 → {ok:true, titles:{}}', async () => {
  const sessionQuery = {
    listSessions: async () => [],
    readTitleSnapshots: async () => ({ 'x': '不该被请求' }),
  };
  await withCtx([], async ({ registrations }) => {
    const missing = await (await callRoute(registrations, `${BASE}/titles`, { method: 'GET' })).json();
    assert.equal(missing.ok, true);
    assert.deepEqual(missing.titles, {});
    const blank = await (await callRoute(registrations, `${BASE}/titles?ids=`, { method: 'GET' })).json();
    assert.equal(blank.ok, true);
    assert.deepEqual(blank.titles, {});
    const commas = await (await callRoute(registrations, `${BASE}/titles?ids=,,,`, { method: 'GET' })).json();
    assert.equal(commas.ok, true);
    assert.deepEqual(commas.titles, {});
  }, sessionQuery);
});

test('/titles：map 形态快照兼容 {id:title} 与 {id:{title}}', async () => {
  const sessionQuery = {
    listSessions: async () => [],
    readTitleSnapshots: async () => ({ 'map-a': '直接标题', 'map-b': { title: '嵌套标题' } }),
  };
  await withCtx([], async ({ registrations }) => {
    const body = await (await callRoute(registrations, `${BASE}/titles?ids=map-a,map-b,map-c`, { method: 'GET' })).json();
    assert.equal(body.ok, true);
    assert.deepEqual(body.titles, { 'map-a': '直接标题', 'map-b': '嵌套标题', 'map-c': '' });
  }, sessionQuery);
});

test('/titles：readTitleSnapshots 抛错 → {ok:true, titles:{}}，不 500', async () => {
  const sessionQuery = {
    listSessions: async () => [],
    readTitleSnapshots: async () => {
      throw new Error('模拟慢读失败');
    },
  };
  await withCtx([], async ({ registrations }) => {
    const response = await callRoute(registrations, `${BASE}/titles?ids=err-1`, { method: 'GET' });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.ok, true);
    assert.deepEqual(body.titles, {});
    const diag = await (await callRoute(registrations, `${BASE}/diagnostics`, { method: 'GET' })).json();
    assert.ok(diag.diagnostics.errors.some((e) => e.message.includes('标题懒加载失败')), '错误应记入 diagnostics.errors');
  }, sessionQuery);
});

test('/state：sessionQuery 缺失时回退 ctx.sessions.list()', async () => {
  await withCtx([{ id: 'live1' }], async ({ registrations }) => {
    const body = await (await callRoute(registrations, `${BASE}/state`, { method: 'GET' })).json();
    assert.ok(body.sessions.some((s) => s.id === 'live1'));
    assert.equal(body.sessions.find((s) => s.id === 'live1').title, '');
  });
});

test('/state：sessionQuery 返回空数组时回退 ctx.sessions.list()', async () => {
  const sessionQuery = { listSessions: async () => [] };
  await withCtx([{ id: 'live1' }], async ({ registrations }) => {
    const body = await (await callRoute(registrations, `${BASE}/state`, { method: 'GET' })).json();
    assert.ok(body.sessions.some((s) => s.id === 'live1'));
  }, sessionQuery);
});

test('POST /schedule：非法条目被拒（ok:false, schedule-invalid），合法 replace 整体写入', async () => {
  await withCtx([], async ({ registrations }) => {
    const bad = await callRoute(registrations, `${BASE}/schedule`, {
      method: 'POST',
      body: { action: 'replace', items: [{ title: '缺少时间和日期' }] },
    });
    assert.equal(bad.status, 400);
    const badBody = await bad.json();
    assert.equal(badBody.ok, false);
    assert.equal(badBody.code, 'schedule-invalid');

    const badShape = await callRoute(registrations, `${BASE}/schedule`, { method: 'POST', body: { action: 'replace', items: '不是数组' } });
    assert.equal(badShape.status, 400);

    const badAction = await callRoute(registrations, `${BASE}/schedule`, { method: 'POST', body: { action: 'nope' } });
    assert.equal(badAction.status, 400);

    const good = await callRoute(registrations, `${BASE}/schedule`, {
      method: 'POST',
      body: { action: 'replace', items: [{ title: '睡觉', weekday: 1, start: '23:30', end: '07:30', type: 'sleep' }] },
    });
    assert.equal(good.status, 200);
    const goodBody = await good.json();
    assert.equal(goodBody.ok, true);
    assert.equal(goodBody.schedule.items.length, 1);
    assert.equal(goodBody.schedule.items[0].title, '睡觉');
  });
});

test('POST /session：emotions 归一化 + sleepiness 钳制（含旧 energy 键兼容），缺 sessionId 拒绝', async () => {
  await withCtx([], async ({ registrations }) => {
    await callRoute(registrations, `${BASE}/config`, { method: 'POST', body: { whitelist: ['sess-1'] } });
    const response = await callRoute(registrations, `${BASE}/session`, {
      method: 'POST',
      body: { sessionId: 'sess-1', patch: { emotions: { joy: 0.5, calm: 0.5, anger: 0.25 }, sleepiness: -5 } },
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.ok, true);
    assert.equal(body.state.sleepiness, 0, 'sleepiness 钳制到 0');
    // 唯一口径 0..1 分数：joy 0.5、calm 0.5、anger 0.25 → 归一（合并和 1.25）。
    assert.ok(body.state.emotions.joy > 0.2, `joy 已写入并高于基线（实际 ${body.state.emotions.joy}）`);
    assert.ok(body.state.emotions.anger > 0.1, `anger 已写入（实际 ${body.state.emotions.anger}）`);
    const emoSum = Object.values(body.state.emotions).reduce((sum, v) => sum + v, 0);
    assert.ok(Math.abs(emoSum - 1) < 1e-6, `归一后和为 1（实际 ${emoSum}）`);

    // 兼容旧 energy 键：数字 → sleepiness = 100 − x。
    const legacy = await callRoute(registrations, `${BASE}/session`, { method: 'POST', body: { sessionId: 'sess-1', patch: { energy: 25 } } });
    assert.equal(legacy.status, 200);
    const legacyBody = await legacy.json();
    assert.equal(legacyBody.state.sleepiness, 75, '旧 energy 25 → sleepiness 75');

    const bad = await callRoute(registrations, `${BASE}/session`, { method: 'POST', body: { sessionId: '' } });
    assert.equal(bad.status, 400);
  });
});

test('POST /memory：add/update/remove 流转，非法输入被拒', async () => {
  await withCtx([], async ({ registrations }) => {
    await callRoute(registrations, `${BASE}/config`, { method: 'POST', body: { whitelist: ['mem-1'] } });
    const add = await callRoute(registrations, `${BASE}/memory`, {
      method: 'POST',
      body: { sessionId: 'mem-1', action: 'add', entry: { kind: 'fact', text: '用户养了一只猫。', importance: 3, keywords: ['猫', '宠物'] } },
    });
    const addBody = await add.json();
    assert.equal(addBody.ok, true);
    assert.equal(addBody.memories.length, 1);
    const id = addBody.memories[0].id;
    assert.equal(addBody.memories[0].importance, 3, 'importance 保留');
    assert.ok(addBody.memories[0].keywords.includes('猫'), 'keywords 保留（面板口径）');

    const update = await callRoute(registrations, `${BASE}/memory`, {
      method: 'POST',
      body: { sessionId: 'mem-1', action: 'update', entry: { id, text: '用户养了两只猫。', importance: 4 } },
    });
    const updateBody = await update.json();
    assert.equal(updateBody.ok, true);
    assert.equal(updateBody.memories[0].text, '用户养了两只猫。');
    assert.equal(updateBody.memories[0].id, id, 'update 保留原 id');
    assert.equal(updateBody.memories[0].importance, 4, 'update 支持部分字段（importance）');

    const remove = await callRoute(registrations, `${BASE}/memory`, {
      method: 'POST',
      body: { sessionId: 'mem-1', action: 'remove', entry: { id } },
    });
    const removeBody = await remove.json();
    assert.equal(removeBody.ok, true);
    assert.equal(removeBody.memories.length, 0);

    const bad = await callRoute(registrations, `${BASE}/memory`, {
      method: 'POST',
      body: { sessionId: 'mem-1', action: 'add', entry: null },
    });
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).ok, false);

    // 空 text → 400（明确拒绝，不静默丢弃）。
    const emptyText = await callRoute(registrations, `${BASE}/memory`, {
      method: 'POST',
      body: { sessionId: 'mem-1', action: 'add', entry: { kind: 'fact', text: '   ' } },
    });
    assert.equal(emptyText.status, 400);
    assert.equal((await emptyText.json()).code, 'memory-invalid');
  });
});

test('lastInjection.recalled：关键词命中时记录召回记忆（id/80 字摘要/重要度）', async () => {
  await withCtx([{ id: 'recall-1' }], async ({ registrations }) => {
    await callRoute(registrations, `${BASE}/config`, { method: 'POST', body: { whitelist: ['recall-1'] } });
    // 写入带关键词的记忆。
    const add = await callRoute(registrations, `${BASE}/memory`, {
      method: 'POST',
      body: { sessionId: 'recall-1', action: 'add', entry: { kind: 'fact', text: '用户养了一只叫团子的猫。', importance: 3, keywords: ['团子', '猫'] } },
    });
    assert.equal((await add.json()).ok, true);

    // 用户消息含关键词 → recall 命中 → lastInjection.recalled 非空。
    const provider = registrations.context[0].text;
    const events = [
      { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '猫今天吃什么？' }] } },
    ];
    provider({ agent: { session: { id: 'recall-1', seq: 1, eventAt: (i) => events[i] } } });

    const diag = await (await callRoute(registrations, `${BASE}/diagnostics`, { method: 'GET' })).json();
    const entry = diag.diagnostics.lastInjection['recall-1'];
    assert.ok(entry, 'lastInjection 已记录');
    assert.ok(Array.isArray(entry.recalled), 'recalled 为数组');
    assert.ok(entry.recalled.length >= 1, '关键词命中应召回记忆');
    const hit = entry.recalled.find((r) => r.text.includes('团子'));
    assert.ok(hit, 'recalled 含命中的记忆');
    assert.equal(typeof hit.id, 'string', 'recalled 条目含 id');
    assert.ok([...hit.text].length <= 80, 'text 截断为前 80 字');
    assert.equal(hit.importance, 3, '重要度保留');
  });
});

test('随机事件 cron 化：匹配分钟（* * * * *）掷骰命中并应用效果，同分钟不重复掷', async () => {
  await withCtx([{ id: 'cron-1' }], async ({ registrations }) => {
    await callRoute(registrations, `${BASE}/config`, {
      method: 'POST',
      body: {
        whitelist: ['cron-1'],
        randomEvents: [{
          id: 'cron-hit', name: '准点小确幸', text: '这个小时心情不错。',
          cron: '* * * * *', probability: 1, cooldownDays: 0, durationMinutes: 5,
          sleepinessDelta: 3, emotionDeltas: { joy: 0.1 }, exclusiveGroup: '',
        }],
      },
    });
    const provider = registrations.context[0].text;
    const assembly = { agent: { session: { id: 'cron-1', seq: 0, eventAt: () => undefined } } };
    const injected = provider(assembly);
    assert.ok(typeof injected === 'string' && injected.length > 0, '白名单会话有注入');

    const body = await (await callRoute(registrations, `${BASE}/state?session=cron-1`, { method: 'GET' })).json();
    assert.ok(body.state.activeEffects.some((e) => e.eventId === 'cron-hit'), '命中后 activeEffects 记录事件');
    // joy 基线 0.06 + 0.10 → applyEmotionDeltas 归一：0.16/1.1 ≈ 0.1455。
    assert.ok(body.state.emotions.joy > 0.1 && body.state.emotions.joy < 0.2, `joy 因 emotionDeltas 上升（实际 ${body.state.emotions.joy}）`);
    assert.ok(Math.abs(body.state.sleepiness - 3) < 0.5, `sleepiness 0+3 → ≈3（实际 ${body.state.sleepiness}）`);
    assert.equal(typeof body.state.eventLastMinute['cron-hit'], 'string', 'eventLastMinute 已记录分钟闸');

    // 同分钟第二次访问：分钟闸阻止重掷 → 效果不叠加。
    provider(assembly);
    const after = await (await callRoute(registrations, `${BASE}/state?session=cron-1`, { method: 'GET' })).json();
    assert.equal(after.state.activeEffects.filter((e) => e.eventId === 'cron-hit').length, 1, '同分钟不重复命中');
    assert.ok(Math.abs(after.state.emotions.joy - body.state.emotions.joy) < 1e-6, 'joy 不叠加');
  });
});

test('随机事件 cron 化：cron 不匹配当前分钟时不掷骰（probability 1 也不触发）', async () => {
  await withCtx([{ id: 'cron-2' }], async ({ registrations }) => {
    const nowTz = timeInZone(Date.now(), 'Asia/Shanghai');
    const month = Number(nowTz.dateISO.slice(5, 7));
    const otherMonth = (month % 12) + 1; // 恒 ≠ 当前月份 → AND 语义下永不匹配（年内）。
    await callRoute(registrations, `${BASE}/config`, {
      method: 'POST',
      body: {
        whitelist: ['cron-2'],
        randomEvents: [{
          id: 'cron-none', name: '别触发', text: '不该出现。',
          cron: `${nowTz.minutes} ${nowTz.hours} * * ${otherMonth}`, probability: 1,
          cooldownDays: 0, durationMinutes: 5, sleepinessDelta: 3, emotionDeltas: { joy: 0.1 }, exclusiveGroup: '',
        }],
      },
    });
    const provider = registrations.context[0].text;
    provider({ agent: { session: { id: 'cron-2', seq: 0, eventAt: () => undefined } } });

    const body = await (await callRoute(registrations, `${BASE}/state?session=cron-2`, { method: 'GET' })).json();
    assert.equal(body.state.activeEffects.some((e) => e.eventId === 'cron-none'), false, 'cron 不匹配不触发');
    assert.ok(Math.abs(body.state.emotions.joy - 0.06) < 1e-6, 'joy 保持基线');
    assert.ok(body.state.sleepiness < 0.5, `sleepiness 保持基线 0（实际 ${body.state.sleepiness}）`);
  });
});

const makeEvent = (overrides = {}) => ({
  name: '测试事件',
  text: '发生了点什么。',
  cron: '0 9 * * *',
  probability: 0.5,
  cooldownDays: 0,
  durationMinutes: 60,
  sleepinessDelta: 0,
  emotionDeltas: {},
  exclusiveGroup: '',
  ...overrides,
});

test('POST /config：互斥组概率和超过 1 被拒（400 events-invalid，不落盘）', async () => {
  await withCtx([], async ({ registrations }) => {
    const response = await callRoute(registrations, `${BASE}/config`, {
      method: 'POST',
      body: {
        randomEvents: [
          makeEvent({ id: 'g1', name: '甲', exclusiveGroup: 'g', probability: 0.8 }),
          makeEvent({ id: 'g2', name: '乙', exclusiveGroup: 'g', probability: 0.8 }),
        ],
      },
    });
    assert.equal(response.status, 400);
    const body = await response.json();
    assert.equal(body.ok, false);
    assert.equal(body.code, 'events-invalid');
    const current = await (await callRoute(registrations, `${BASE}/config`, { method: 'GET' })).json();
    assert.equal(current.config.randomEvents.some((e) => e.id === 'g1'), false, '拒绝时不落盘');
  });
});

test('POST /config：互斥组内 cron 不一致被拒（400 events-invalid）', async () => {
  await withCtx([], async ({ registrations }) => {
    const response = await callRoute(registrations, `${BASE}/config`, {
      method: 'POST',
      body: {
        randomEvents: [
          makeEvent({ id: 'c1', name: '甲', exclusiveGroup: 'gc', cron: '0 9 * * *' }),
          makeEvent({ id: 'c2', name: '乙', exclusiveGroup: 'gc', cron: '0 18 * * *' }),
        ],
      },
    });
    assert.equal(response.status, 400);
    const body = await response.json();
    assert.equal(body.ok, false);
    assert.equal(body.code, 'events-invalid');
    assert.ok(body.error.includes('cron'), `错误应说明 cron 不一致（实际 ${body.error}）`);
    const current = await (await callRoute(registrations, `${BASE}/config`, { method: 'GET' })).json();
    assert.equal(current.config.randomEvents.some((e) => e.id === 'c1'), false, '拒绝时不落盘');
  });
});

test('psyche_event_set/query：会话级流转、非法 cron 与组和超 1 拒绝、when 门控', async () => {
  await withCtx([], async ({ registrations }) => {
    const setTool = registrations.tools.find((t) => t.def.name === 'psyche_event_set');
    const queryTool = registrations.tools.find((t) => t.def.name === 'psyche_event_query');
    assert.ok(setTool && queryTool, '两个事件工具已注册');

    // when 门控（与日程工具同模式）。
    assert.equal(setTool.options.when({ agent: { session: { id: 'evt-1' } } }), false);
    await callRoute(registrations, `${BASE}/config`, { method: 'POST', body: { whitelist: ['evt-1'] } });
    assert.equal(setTool.options.when({ agent: { session: { id: 'evt-1' } } }), true);
    assert.equal(queryTool.options.when({ agent: { session: { id: 'other' } } }), false);
    setTool.options.when({ agent: { session: { id: 'evt-1' } } }); // 设置 toolSessionId

    // toolSessionId 未设置时（本用例已设置，用另一个无 when 的实例不可行），
    // 由 '主/子日程' 之外的专属用例覆盖——此处直接验证会话级语义。

    // 非法 cron → 拒绝并说明。
    const badCron = await setTool.def.execute({ action: 'add', entries: [makeEvent({ cron: 'not-a-cron' })] });
    assert.equal(badCron.ok, false);
    assert.ok(badCron.summary.includes('cron'), badCron.summary);

    // 合法 add + query 可见（会话级）。
    const add = await setTool.def.execute({ action: 'add', entries: [makeEvent({ name: '晨间好心情', cron: '0 7 * * *', probability: 0.6, emotionDeltas: { joy: 0.1 } })] });
    assert.equal(add.ok, true, add.summary);
    assert.ok(add.summary.includes('已添加'), add.summary);
    assert.ok(add.summary.includes('本会话随机事件'), add.summary);

    const query = await queryTool.def.execute({});
    assert.equal(query.ok, true);
    assert.ok(query.summary.includes('晨间好心情'));
    assert.ok(query.summary.includes('0 7 * * *'));
    assert.ok(query.summary.includes('随机事件已开启'));

    const stateBody = await (await callRoute(registrations, `${BASE}/state?session=evt-1`, { method: 'GET' })).json();
    const added = stateBody.state.randomEvents.find((e) => e.name === '晨间好心情');
    assert.ok(added, '工具写入会话状态');
    assert.equal(stateBody.schedule === undefined || true, true);
    const cfgBody = await (await callRoute(registrations, `${BASE}/config`, { method: 'GET' })).json();
    assert.equal(cfgBody.config.randomEvents.some((e) => e.name === '晨间好心情'), false, 'config 模板未被改动');

    const update = await setTool.def.execute({ action: 'update', entries: [{ id: added.id, probability: 0.8 }] });
    assert.equal(update.ok, true, update.summary);

    const remove = await setTool.def.execute({ action: 'remove', entries: [{ id: added.id }] });
    assert.equal(remove.ok, true, remove.summary);
    const afterState = await (await callRoute(registrations, `${BASE}/state?session=evt-1`, { method: 'GET' })).json();
    assert.equal(afterState.state.randomEvents.some((e) => e.id === added.id), false, 'remove 生效');

    // 组和超 1 → 整批拒绝（绝不部分写入）。
    const groupBad = await setTool.def.execute({
      action: 'add',
      entries: [
        makeEvent({ name: '组一', exclusiveGroup: 'gz', probability: 0.8 }),
        makeEvent({ name: '组二', exclusiveGroup: 'gz', probability: 0.8 }),
      ],
    });
    assert.equal(groupBad.ok, false);
    assert.ok([...groupBad.summary].length > 0, '组和拒绝有中文说明');
    const afterGroup = await (await callRoute(registrations, `${BASE}/state?session=evt-1`, { method: 'GET' })).json();
    assert.equal(afterGroup.state.randomEvents.some((e) => e.name === '组一'), false, '组和超 1 时两条都不写入');
  });
});

test('psyche_event_set/query：toolSessionId 空 → 无法确定当前会话', async () => {
  await withCtx([], async ({ registrations }) => {
    const setTool = registrations.tools.find((t) => t.def.name === 'psyche_event_set');
    const queryTool = registrations.tools.find((t) => t.def.name === 'psyche_event_query');
    const setResult = await setTool.def.execute({ action: 'add', entries: [makeEvent({})] });
    assert.equal(setResult.ok, false);
    assert.ok(setResult.summary.includes('无法确定当前会话'), setResult.summary);
    const queryResult = await queryTool.def.execute({});
    assert.equal(queryResult.ok, false);
    assert.ok(queryResult.summary.includes('无法确定当前会话'), queryResult.summary);
  });
});

test('psyche_event_set：互斥组内 cron 不一致 → ok:false 且不写入', async () => {
  await withCtx([], async ({ registrations }) => {
    await callRoute(registrations, `${BASE}/config`, { method: 'POST', body: { whitelist: ['evt-2'] } });
    const setTool = registrations.tools.find((t) => t.def.name === 'psyche_event_set');
    setTool.options.when({ agent: { session: { id: 'evt-2' } } }); // 设置 toolSessionId
    const result = await setTool.def.execute({
      action: 'add',
      entries: [
        makeEvent({ name: '组甲', exclusiveGroup: 'gc', cron: '0 9 * * *' }),
        makeEvent({ name: '组乙', exclusiveGroup: 'gc', cron: '0 18 * * *' }),
      ],
    });
    assert.equal(result.ok, false);
    assert.ok(result.summary.includes('cron'), `summary 应说明 cron 不一致（实际 ${result.summary}）`);
    const stateBody = await (await callRoute(registrations, `${BASE}/state?session=evt-2`, { method: 'GET' })).json();
    assert.equal(stateBody.state.randomEvents.some((e) => e.name === '组甲'), false, 'cron 不一致时两条都不写入');
  });
});

test('psyche_event_set：单次 entries 超过 50 被拒', async () => {
  await withCtx([], async ({ registrations }) => {
    const setTool = registrations.tools.find((t) => t.def.name === 'psyche_event_set');
    const entries = Array.from({ length: 51 }, (_, i) => makeEvent({ name: `批量${i}`, cron: '0 9 * * *' }));
    const result = await setTool.def.execute({ action: 'add', entries });
    assert.equal(result.ok, false);
    assert.ok(result.summary.includes('50'), result.summary);
  });
});

test('persona：/config 写入后 /state 返回，注入块以人格段开头且 ≤budgetChars', async () => {
  await withCtx([{ id: 'chat-1' }], async ({ registrations }) => {
    const persona = '你是一个温柔体贴的伙伴，喜欢用轻柔的语气说话。';
    const cfgRes = await callRoute(registrations, `${BASE}/config`, { method: 'POST', body: { whitelist: ['chat-1'], persona } });
    assert.equal(cfgRes.status, 200);
    const cfgBody = await cfgRes.json();
    assert.equal(cfgBody.config.persona, persona, '/config 返回 persona');

    const stateBody = await (await callRoute(registrations, `${BASE}/state`, { method: 'GET' })).json();
    assert.equal(stateBody.config.persona, persona, '/state.config.persona 返回');

    const provider = registrations.context[0].text;
    const injected = provider({ agent: { session: { id: 'chat-1', seq: 0, eventAt: () => undefined } } });
    assert.equal(typeof injected, 'string');
    assert.ok(injected.startsWith(persona), `注入块应以人格段开头（实际前 40 字：${[...injected].slice(0, 40).join('')}）`);
    assert.ok([...injected].length <= cfgBody.config.budgetChars, '注入块整体 ≤budgetChars');
  });
});

test('personaEnabled=false：注入块不含人格段，以时间行开头', async () => {
  await withCtx([{ id: 'chat-1' }], async ({ registrations }) => {
    const persona = '你是一个温柔体贴的伙伴，喜欢用轻柔的语气说话。';
    await callRoute(registrations, `${BASE}/config`, { method: 'POST', body: { whitelist: ['chat-1'], persona, personaEnabled: false } });
    const provider = registrations.context[0].text;
    const injected = provider({ agent: { session: { id: 'chat-1', seq: 0, eventAt: () => undefined } } });
    assert.equal(typeof injected, 'string');
    assert.equal(injected.startsWith(persona), false, '开关关闭不注入人格段');
    assert.ok(injected.startsWith('现在是'), `应以时间行开头（实际前 20 字：${[...injected].slice(0, 20).join('')}）`);
  });
});

test('会话人格：/session 写入后注入块优先用会话 persona，空时回退全局默认', async () => {
  await withCtx([{ id: 'chat-1' }], async ({ registrations }) => {
    const globalPersona = '你是一个温柔体贴的伙伴，喜欢用轻柔的语气说话。';
    const sessionPersona = '你是一个活泼外向的伙伴，说话充满活力。';
    await callRoute(registrations, `${BASE}/config`, { method: 'POST', body: { whitelist: ['chat-1'], persona: globalPersona } });
    const provider = registrations.context[0].text;

    // 会话 persona 未设置 → 注入以全局人格开头。
    const fallback = provider({ agent: { session: { id: 'chat-1', seq: 0, eventAt: () => undefined } } });
    assert.ok(fallback.startsWith(globalPersona), `会话未设人格时应回退全局（实际前 30 字：${[...fallback].slice(0, 30).join('')}）`);

    // 写会话 persona → /state 返回 state.persona。
    const set = await callRoute(registrations, `${BASE}/session`, { method: 'POST', body: { sessionId: 'chat-1', patch: { persona: `  ${sessionPersona}  ` } } });
    assert.equal(set.status, 200);
    const setBody = await set.json();
    assert.equal(setBody.state.persona, sessionPersona, 'trim 后写入');

    const stateBody = await (await callRoute(registrations, `${BASE}/state?session=chat-1`, { method: 'GET' })).json();
    assert.equal(stateBody.state.persona, sessionPersona, '/state 返回会话 persona');

    // 注入以会话人格开头。
    const injected = provider({ agent: { session: { id: 'chat-1', seq: 0, eventAt: () => undefined } } });
    assert.ok(injected.startsWith(sessionPersona), `会话人格优先（实际前 30 字：${[...injected].slice(0, 30).join('')}）`);

    // 超长会话 persona 截断 2000 字。
    const longPersona = '长'.repeat(2100);
    await callRoute(registrations, `${BASE}/session`, { method: 'POST', body: { sessionId: 'chat-1', patch: { persona: longPersona } } });
    const clipped = await (await callRoute(registrations, `${BASE}/state?session=chat-1`, { method: 'GET' })).json();
    assert.equal([...clipped.state.persona].length, 2000, '会话 persona 截断到 2000 字');

    // personaEnabled=false（会话级开关经 /session）：会话与全局人格都不注入。
    await callRoute(registrations, `${BASE}/session`, { method: 'POST', body: { sessionId: 'chat-1', patch: { personaEnabled: false } } });
    const disabled = provider({ agent: { session: { id: 'chat-1', seq: 0, eventAt: () => undefined } } });
    assert.equal(disabled.startsWith(sessionPersona), false, '开关关闭不注入会话人格');
    assert.ok(disabled.startsWith('现在是'), '开关关闭以时间行开头');
  });
});

test('POST /session：会话级设置 5 键 patch 生效且 /state 反映', async () => {
  await withCtx([{ id: 'sc-1' }], async ({ registrations }) => {
    await callRoute(registrations, `${BASE}/config`, { method: 'POST', body: { whitelist: ['sc-1'] } });
    const response = await callRoute(registrations, `${BASE}/session`, {
      method: 'POST',
      body: {
        sessionId: 'sc-1',
        patch: {
          sleepinessCfg: { drainPerReplyChar: 0.05, idlePerHour: 3 },
          personaEnabled: false,
          randomEventsEnabled: false,
          randomEvents: [makeEvent({ id: 'se-1', name: '会话事件', cron: '0 9 * * *', probability: 0.5 })],
          emotionCategories: [{ id: 'joy', name: '愉悦', halfLifeHours: 3, baseline: 0.06 }],
        },
      },
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.ok, true);
    assert.equal(body.state.sleepinessCfg.drainPerReplyChar, 0.05, 'sleepinessCfg 写入');
    assert.equal(body.state.sleepinessCfg.idlePerHour, 3, 'idlePerHour 写入（双键）');
    assert.equal(body.state.personaEnabled, false, 'personaEnabled 写入');
    assert.equal(body.state.randomEventsEnabled, false, 'randomEventsEnabled 写入');
    assert.ok(body.state.randomEvents.some((e) => e.id === 'se-1'), 'randomEvents 写入');
    assert.ok(body.state.emotionCategories.some((c) => c.id === 'joy' && Math.abs(c.halfLifeHours - 3) < 1e-9), 'emotionCategories 写入（半衰期生效）');

    const stateBody = await (await callRoute(registrations, `${BASE}/state?session=sc-1`, { method: 'GET' })).json();
    assert.equal(stateBody.state.sleepinessCfg.drainPerReplyChar, 0.05, '/state 反映 sleepinessCfg');
    assert.equal(stateBody.state.sleepinessCfg.idlePerHour, 3, '/state 反映 idlePerHour');
    assert.equal(stateBody.state.personaEnabled, false, '/state 反映 personaEnabled');
    assert.equal(stateBody.state.randomEventsEnabled, false, '/state 反映 randomEventsEnabled');
    assert.ok(stateBody.state.randomEvents.some((e) => e.id === 'se-1'), '/state 反映 randomEvents');
    assert.ok(stateBody.state.emotionCategories.some((c) => c.id === 'joy' && Math.abs(c.halfLifeHours - 3) < 1e-9), '/state 反映 emotionCategories');
  });
});

test('POST /session：randomEvents 非法条目 → 明确拒绝（400 且状态不变）', async () => {
  await withCtx([{ id: 'sr-1' }], async ({ registrations }) => {
    await callRoute(registrations, `${BASE}/config`, { method: 'POST', body: { whitelist: ['sr-1'] } });
    const good = [makeEvent({ id: 'ok-1', name: '合法事件', cron: '0 9 * * *', probability: 0.5 })];

    // 缺 name → 400。
    const noName = await callRoute(registrations, `${BASE}/session`, {
      method: 'POST',
      body: { sessionId: 'sr-1', patch: { randomEvents: [makeEvent({ id: 'bad-1', name: '', cron: '0 9 * * *' })] } },
    });
    assert.equal(noName.status, 400);
    assert.equal((await noName.json()).code, 'session-invalid');

    // 非法 cron → 400。
    const badCron = await callRoute(registrations, `${BASE}/session`, {
      method: 'POST',
      body: { sessionId: 'sr-1', patch: { randomEvents: [makeEvent({ id: 'bad-2', name: '坏 cron', cron: 'not-a-cron' })] } },
    });
    assert.equal(badCron.status, 400);

    // 混合多行首条非法 → 400 且不部分写入。
    const mixed = await callRoute(registrations, `${BASE}/session`, {
      method: 'POST',
      body: {
        sessionId: 'sr-1',
        patch: {
          randomEvents: [
            makeEvent({ id: 'bad-3', name: '首条非法', cron: 'not-a-cron' }),
            makeEvent({ id: 'ok-2', name: '后条合法', cron: '0 9 * * *' }),
          ],
        },
      },
    });
    assert.equal(mixed.status, 400);
    const stateBody = await (await callRoute(registrations, `${BASE}/state?session=sr-1`, { method: 'GET' })).json();
    assert.equal(stateBody.state.randomEvents.some((e) => e.id === 'ok-2'), false, '拒绝时不部分写入');

    // 全合法 → 200 写入（对照）。
    const ok = await callRoute(registrations, `${BASE}/session`, {
      method: 'POST',
      body: { sessionId: 'sr-1', patch: { randomEvents: good } },
    });
    assert.equal(ok.status, 200);
    const okBody = await ok.json();
    assert.equal(okBody.state.randomEvents.some((e) => e.id === 'ok-1'), true, '合法列表写入');
  });
});

test('会话级困倦参数：改 state.sleepinessCfg 后注入块困倦指令变化', async () => {
  await withCtx([{ id: 'eng-1' }], async ({ registrations }) => {
    await callRoute(registrations, `${BASE}/config`, { method: 'POST', body: { whitelist: ['eng-1'] } });
    // 困倦感直接值 95（正向=更困，避开 90 档浮点边界）→ 注入块出现「困得睁不开眼」指令。
    await callRoute(registrations, `${BASE}/session`, { method: 'POST', body: { sessionId: 'eng-1', patch: { sleepiness: 95, sleepinessCfg: { drainPerReplyChar: 0.01 } } } });
    const provider = registrations.context[0].text;
    const injected = provider({ agent: { session: { id: 'eng-1', seq: 0, eventAt: () => undefined } } });
    assert.ok(injected.includes('困得睁不开眼'), '高困倦感应触发 90+ 档指令');
  });
});

test('旧文件迁移补种：缺 5 键的旧状态用 config 模板值补入并落盘', async () => {
  await withCtx([], async ({ registrations }) => {
    // 旧文件（含旧 energy 字段、无 sleepinessCfg/emotionCategories/personaEnabled/randomEventsEnabled/randomEvents）。
    seedState('old-1', {
      updatedAt: Date.now(),
      energy: 55,
      energyAt: Date.now(),
      emotions: { joy: 0.06, sadness: 0.03, anger: 0.02, calm: 0.8, fear: 0.02, disgust: 0.01, surprise: 0.05, contempt: 0.01 },
      memories: [],
    });
    // 模板改为非默认值，验证补种取自 config。
    await callRoute(registrations, `${BASE}/config`, {
      method: 'POST',
      body: {
        whitelist: ['old-1'],
        sleepinessCfg: { drainPerReplyChar: 0.07 },
        personaEnabled: false,
        randomEventsEnabled: false,
        randomEvents: [makeEvent({ id: 'tmpl-1', name: '模板事件', cron: '0 8 * * *', probability: 0.5 })],
        emotions: { categories: [{ id: 'joy', name: '愉悦', halfLifeHours: 9, baseline: 0.06 }] },
      },
    });
    const body = await (await callRoute(registrations, `${BASE}/state?session=old-1`, { method: 'GET' })).json();
    assert.ok(body.state, '旧文件加载');
    assert.ok(Math.abs(body.state.sleepiness - 45) < 0.01, `旧 energy 55 → sleepiness 45（实际 ${body.state.sleepiness}）`);
    assert.equal(body.state.sleepinessCfg.drainPerReplyChar, 0.07, 'sleepinessCfg.drainPerReplyChar 补种自 config 模板');
    assert.equal(body.state.personaEnabled, false, 'personaEnabled 补种自 config');
    assert.equal(body.state.randomEventsEnabled, false, 'randomEventsEnabled 补种自 config');
    assert.ok(body.state.randomEvents.some((e) => e.id === 'tmpl-1'), 'randomEvents 补种自 config');
    assert.ok(body.state.emotionCategories.some((c) => c.id === 'joy' && Math.abs(c.halfLifeHours - 9) < 1e-9), 'emotionCategories 补种自 config');
  });
});

test('roll 读会话状态：state.randomEventsEnabled=false 时不掷骰（config 模板开启也不掷）', async () => {
  await withCtx([{ id: 'rollx-1' }], async ({ registrations }) => {
    // config 模板：开关开 + 每分钟概率 1 的事件；会话：开关关。
    await callRoute(registrations, `${BASE}/config`, {
      method: 'POST',
      body: {
        whitelist: ['rollx-1'],
        randomEventsEnabled: true,
        randomEvents: [makeEvent({ id: 'cfg-hit', name: '模板事件', cron: '* * * * *', probability: 1 })],
      },
    });
    await callRoute(registrations, `${BASE}/session`, { method: 'POST', body: { sessionId: 'rollx-1', patch: { randomEventsEnabled: false } } });
    const provider = registrations.context[0].text;
    provider({ agent: { session: { id: 'rollx-1', seq: 0, eventAt: () => undefined } } });
    const body = await (await callRoute(registrations, `${BASE}/state?session=rollx-1`, { method: 'GET' })).json();
    assert.equal(body.state.activeEffects.some((e) => e.eventId === 'cfg-hit'), false, '会话开关关闭时不掷骰');
  });
});

test('psyche_config_set/query：合法 patch 生效、未知键忽略、whitelist 被拒、when 门控', async () => {
  await withCtx([], async ({ registrations }) => {
    const setTool = registrations.tools.find((t) => t.def.name === 'psyche_config_set');
    const queryTool = registrations.tools.find((t) => t.def.name === 'psyche_config_query');
    assert.ok(setTool && queryTool, '两个配置工具已注册');

    // when 门控（与其他工具同模式）。
    assert.equal(setTool.options.when({ agent: { session: { id: 'cfg-1' } } }), false);
    await callRoute(registrations, `${BASE}/config`, { method: 'POST', body: { whitelist: ['cfg-1'] } });
    assert.equal(setTool.options.when({ agent: { session: { id: 'cfg-1' } } }), true);
    assert.equal(queryTool.options.when({ agent: { session: { id: 'other' } } }), false);

    // patch 非对象 → 拒绝。
    const badPatch = await setTool.def.execute({ patch: '不是对象' });
    assert.equal(badPatch.ok, false);

    // 未知键忽略并提示；whitelist 属未知键被拒（不生效）。scope=template 写全局模板。
    const mixed = await setTool.def.execute({ scope: 'template', patch: { persona: '新的自己', whitelist: ['hacker-1'], allSessions: true, foo: 1 } });
    assert.equal(mixed.ok, true, mixed.summary);
    assert.ok(mixed.summary.includes('已忽略未知键'), mixed.summary);
    assert.ok(mixed.summary.includes('whitelist'), 'whitelist 键被拒并在 summary 提示');
    const cfgAfter = await (await callRoute(registrations, `${BASE}/config`, { method: 'GET' })).json();
    assert.equal(cfgAfter.config.persona, '新的自己', '合法键生效');
    assert.equal(cfgAfter.config.allSessions, false, 'allSessions 未被修改');
    assert.equal(cfgAfter.config.whitelist.includes('hacker-1'), false, 'whitelist 未被修改');

    // 非法数值被钳制（budgetChars 200..4000）。
    const clamped = await setTool.def.execute({ patch: { budgetChars: 99999, refreshMinutes: 0 } });
    assert.equal(clamped.ok, true, clamped.summary);
    const cfgClamped = await (await callRoute(registrations, `${BASE}/config`, { method: 'GET' })).json();
    assert.equal(cfgClamped.config.budgetChars, 4000, 'budgetChars 钳到 4000');
    assert.equal(cfgClamped.config.refreshMinutes, 1, 'refreshMinutes 钳到 1');

    // query 输出中文摘要。
    const query = await queryTool.def.execute({});
    assert.equal(query.ok, true);
    assert.ok(query.summary.includes('人格'), query.summary);
    assert.ok(query.summary.includes('情绪自动更新'), query.summary);
    assert.ok(query.summary.includes('随机事件'), query.summary);
    assert.ok(query.summary.includes('记忆'), query.summary);
    assert.ok(query.summary.includes('白名单'), query.summary);
  });
});

test('psyche_config_set scope：缺省=session 写会话、template 写模板、混合键分流、空会话拒绝', async () => {
  await withCtx([], async ({ registrations }) => {
    await callRoute(registrations, `${BASE}/config`, { method: 'POST', body: { whitelist: ['scfg-1'] } });
    const setTool = registrations.tools.find((t) => t.def.name === 'psyche_config_set');
    setTool.options.when({ agent: { session: { id: 'scfg-1' } } }); // 设置 toolSessionId

    // 空会话（toolSessionId 未设置）scope=session 会话键 → 拒绝。用另一个不经过 when 的实例不可行，
    // 通过新建 withCtx 验证（本用例末尾）。先验证缺省 scope=session。
    const sessionSet = await setTool.def.execute({ patch: { scheduleTypes: [{ id: 'sleep', name: '睡眠', sleepinessPerHour: -10, emotionBias: null }] } });
    assert.equal(sessionSet.ok, true, sessionSet.summary);
    assert.ok(sessionSet.summary.includes('已写入本会话设置'), sessionSet.summary);
    const stateBody = await (await callRoute(registrations, `${BASE}/state?session=scfg-1`, { method: 'GET' })).json();
    const sleepType = stateBody.state.scheduleTypes.find((t) => t.id === 'sleep');
    assert.equal(sleepType.sleepinessPerHour, -10, '会话 scheduleTypes 生效');
    const cfgBody = await (await callRoute(registrations, `${BASE}/config`, { method: 'GET' })).json();
    const cfgSleep = cfgBody.config.scheduleTypes.find((t) => t.id === 'sleep');
    assert.notEqual(cfgSleep.sleepinessPerHour, -10, 'config 模板未被改动');

    // scope=template 改模板（会话状态不变）。
    const templateSet = await setTool.def.execute({ scope: 'template', patch: { scheduleTypes: [{ id: 'sleep', name: '睡眠', sleepinessPerHour: -8, emotionBias: null }] } });
    assert.equal(templateSet.ok, true, templateSet.summary);
    assert.ok(templateSet.summary.includes('已写入全局模板'), templateSet.summary);
    const cfgAfter2 = await (await callRoute(registrations, `${BASE}/config`, { method: 'GET' })).json();
    assert.equal(cfgAfter2.config.scheduleTypes.find((t) => t.id === 'sleep').sleepinessPerHour, -8, '模板已更新');
    const stateBody2 = await (await callRoute(registrations, `${BASE}/state?session=scfg-1`, { method: 'GET' })).json();
    assert.equal(stateBody2.state.scheduleTypes.find((t) => t.id === 'sleep').sleepinessPerHour, -10, '会话状态不受模板写入影响');

    // 混合键（会话键 + 全局键）两种 scope 各自正确。
    const mixedSession = await setTool.def.execute({ patch: { persona: '会话人格', timezone: 'Asia/Tokyo' } });
    assert.equal(mixedSession.ok, true, mixedSession.summary);
    assert.ok(mixedSession.summary.includes('已写入本会话设置') && mixedSession.summary.includes('已写入全局模板'), '混合 summary 分别列出');
    const mixedState = await (await callRoute(registrations, `${BASE}/state?session=scfg-1`, { method: 'GET' })).json();
    assert.equal(mixedState.state.persona, '会话人格', 'persona 写会话');
    const mixedCfg = await (await callRoute(registrations, `${BASE}/config`, { method: 'GET' })).json();
    assert.equal(mixedCfg.config.timezone, 'Asia/Tokyo', 'timezone 写全局');

    // scope=template 的会话键写模板。
    const mixedTemplate = await setTool.def.execute({ scope: 'template', patch: { persona: '模板人格', timezone: 'Asia/Shanghai' } });
    assert.equal(mixedTemplate.ok, true, mixedTemplate.summary);
    assert.ok(!mixedTemplate.summary.includes('已写入本会话设置'), 'template 无会话写入说明');
    const mixedCfg2 = await (await callRoute(registrations, `${BASE}/config`, { method: 'GET' })).json();
    assert.equal(mixedCfg2.config.persona, '模板人格', 'template 的 persona 写全局');
    assert.equal(mixedCfg2.config.timezone, 'Asia/Shanghai', 'timezone 写全局');
  });
});

test('psyche_config_set scope=session：toolSessionId 空 → ok:false', async () => {
  await withCtx([], async ({ registrations }) => {
    await callRoute(registrations, `${BASE}/config`, { method: 'POST', body: { whitelist: ['scfg-2'] } });
    const setTool = registrations.tools.find((t) => t.def.name === 'psyche_config_set');
    const result = await setTool.def.execute({ patch: { persona: '无人会话' } });
    assert.equal(result.ok, false);
    assert.ok(result.summary.includes('无法确定当前会话'), result.summary);
  });
});

test('POST /session scheduleTypes：按 id 合并、非数组 400、推进用会话速率', async () => {
  await withCtx([], async ({ registrations }) => {
    await callRoute(registrations, `${BASE}/config`, { method: 'POST', body: { whitelist: ['st-1'] } });

    // 非数组 → 400。
    const bad = await callRoute(registrations, `${BASE}/session`, { method: 'POST', body: { sessionId: 'st-1', patch: { scheduleTypes: { id: 'sleep' } } } });
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).code, 'session-invalid');

    // 按 id 合并：只改 work，其余保留（sleep 仍默认 −12）。
    const res = await callRoute(registrations, `${BASE}/session`, {
      method: 'POST',
      body: { sessionId: 'st-1', patch: { scheduleTypes: [{ id: 'work', name: '工作', sleepinessPerHour: 8, emotionBias: null }] } },
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.state.scheduleTypes.find((t) => t.id === 'work').sleepinessPerHour, 8, 'work 已更新');
    assert.equal(body.state.scheduleTypes.find((t) => t.id === 'sleep').sleepinessPerHour, -12, '未提供的 sleep 保留默认');

    // 推进用会话速率：2h 前 + work 日程 → 0 + 8×2 ≈ 16（新基线 0）。
    seedState('st-2', { updatedAt: Date.now() - 2 * 3600e3, sleepinessAt: Date.now() - 2 * 3600e3 });
    await callRoute(registrations, `${BASE}/config`, { method: 'POST', body: { whitelist: ['st-1', 'st-2'] } });
    await callRoute(registrations, `${BASE}/schedule`, { method: 'POST', body: { action: 'replace', items: [coveringEntry('work-now', '赶工', 'work')] } });
    await callRoute(registrations, `${BASE}/session`, {
      method: 'POST',
      body: { sessionId: 'st-2', patch: { scheduleTypes: [{ id: 'work', name: '工作', sleepinessPerHour: 8, emotionBias: null }] } },
    });
    const advanced = await (await callRoute(registrations, `${BASE}/state?session=st-2`, { method: 'GET' })).json();
    assert.ok(advanced.state.sleepiness > 15 && advanced.state.sleepiness < 17, `工作 2h 用会话速率 8/h → ≈16（实际 ${advanced.state.sleepiness}）`);
  });
});

test('scheduleTypes 迁移补种：旧文件缺 scheduleTypes → 模板补入一次落盘', async () => {
  await withCtx([], async ({ registrations }) => {
    // 旧文件（无 sleepinessCfg → 触发 6 键同批补种）。
    seedState('mig-st', { updatedAt: Date.now(), energy: 55, energyAt: Date.now(), memories: [] });
    await callRoute(registrations, `${BASE}/config`, { method: 'POST', body: { whitelist: ['mig-st'] } });
    const body = await (await callRoute(registrations, `${BASE}/state?session=mig-st`, { method: 'GET' })).json();
    assert.ok(Array.isArray(body.state.scheduleTypes) && body.state.scheduleTypes.length === 7, 'scheduleTypes 补种 7 类');
    const work = body.state.scheduleTypes.find((t) => t.id === 'work');
    assert.equal(work.sleepinessPerHour, 6, '补种值来自 config 模板（work +6/h）');
  });
});

test('psyche_chat_search：命中格式化、无命中、limit 钳制、query 清洗、降级、when 门控', async () => {
  const T0 = new Date(2026, 11, 1, 9, 30).getTime(); // 2026-12-01 09:30 本地
  let lastRequest = null;
  const sessionQuery = {
    searchEvents: async (req) => {
      lastRequest = req;
      if (req.query === 'boom') throw new Error('后端故障');
      if (req.query.startsWith('猫')) {
        return [
          { time: T0, type: 'user/message', snippet: '我养了一只猫。' },
          { time: T0 + 60_000, type: 'assistant/message', surface: '猫很可爱。' },
          { time: T0 + 120_000, type: 'user/message', snippet: `第${'三'.repeat(200)}条`.slice(0, 300) },
        ];
      }
      return [];
    },
  };
  await withCtx([], async ({ registrations }) => {
    const tool = registrations.tools.find((t) => t.def.name === 'psyche_chat_search');
    assert.ok(tool, 'psyche_chat_search 已注册');

    // when 门控。
    assert.equal(tool.options.when({ agent: { session: { id: 'search-1' } } }), false);
    await callRoute(registrations, `${BASE}/config`, { method: 'POST', body: { whitelist: ['search-1'] } });
    assert.equal(tool.options.when({ agent: { session: { id: 'search-1' } } }), true);
    tool.options.when({ agent: { session: { id: 'search-1' } } }); // 设置 toolSessionId

    // query 空 → 拒绝。
    const empty = await tool.def.execute({ query: '   ' });
    assert.equal(empty.ok, false);

    // query 超 200 字截断。
    const longQuery = '长'.repeat(250);
    await tool.def.execute({ query: longQuery });
    assert.equal([...lastRequest.query].length, 200, 'query 截断到 200 字');

    // 命中格式化：时间 + 说话方 + 摘要 ≤120 字；limit 钳制（0 → 默认 5；99 → 10）。
    const hit = await tool.def.execute({ query: '猫', limit: 0 });
    assert.equal(hit.ok, true, hit.summary);
    assert.ok(hit.summary.includes('共命中 3 条'), hit.summary);
    assert.ok(hit.summary.includes('2026-12-01 09:30'), hit.summary);
    assert.ok(hit.summary.includes('用户：我养了一只猫。'), hit.summary);
    assert.ok(hit.summary.includes('AI：猫很可爱。'), hit.summary);

    const limited = await tool.def.execute({ query: '猫', limit: 2 });
    assert.ok(limited.summary.includes('共命中 3 条（最多显示 2 条）'), limited.summary);
    const rows2 = limited.summary.split('\n').filter((line) => line.startsWith('- '));
    assert.equal(rows2.length, 2, 'limit=2 只显示 2 条');

    // 默认 limit=5：3 条全显示；第三条超长摘要截断到 ≤120 字。
    const rowsAll = hit.summary.split('\n').filter((line) => line.startsWith('- '));
    assert.equal(rowsAll.length, 3, '默认显示全部命中');
    assert.ok([...rowsAll[2]].length <= 150, `单条摘要截断（≤120 字 + 前缀，实际 ${[...rowsAll[2]].length} 字）`);

    const limitMax = await tool.def.execute({ query: '猫', limit: 99 });
    assert.ok(limitMax.ok);
    assert.equal(lastRequest.limit, 10, 'limit 钳到 10');

    // 无命中。
    const none = await tool.def.execute({ query: '不存在的东西' });
    assert.equal(none.ok, true);
    assert.ok(none.summary.includes('没有找到与「不存在的东西」相关的记录。'), none.summary);

    // 后端抛错 → 降级 ok:false（L20：失败文案与能力缺失区分）。
    const boom = await tool.def.execute({ query: 'boom' });
    assert.equal(boom.ok, false);
    assert.equal(boom.summary, '聊天记录检索失败，请稍后重试');
  }, sessionQuery);
});

test('psyche_chat_search：sessionQuery.searchEvents 缺失 → 降级 ok:false', async () => {
  await withCtx([], async ({ registrations }) => {
    await callRoute(registrations, `${BASE}/config`, { method: 'POST', body: { whitelist: ['search-2'] } });
    const tool = registrations.tools.find((t) => t.def.name === 'psyche_chat_search');
    tool.options.when({ agent: { session: { id: 'search-2' } } });
    const result = await tool.def.execute({ query: '猫' });
    assert.equal(result.ok, false);
    assert.equal(result.summary, '当前环境不支持聊天记录检索');
  });
});

test('白名单门控：三个写路由对非白名单会话返回 403 且不产生状态文件', async () => {
  await withCtx([], async ({ registrations }) => {
    const stateFile = join(process.env.DSH_HOME, 'dsh-psyche-flow', 'sessions', 'blocked-1.json');
    const expectBlocked = async (path, body) => {
      const response = await callRoute(registrations, path, { method: 'POST', body });
      assert.equal(response.status, 403, `${path} 应返回 403`);
      const parsed = await response.json();
      assert.equal(parsed.ok, false);
      assert.equal(parsed.code, 'not-whitelisted');
      assert.equal(existsSync(stateFile), false, '非白名单会话不得产生任何状态文件');
    };
    await expectBlocked(`${BASE}/session`, { sessionId: 'blocked-1', patch: { emotions: { joy: 0.5 } } });
    await expectBlocked(`${BASE}/memory`, { sessionId: 'blocked-1', action: 'add', entry: { kind: 'fact', text: '不该写入。', importance: 3 } });
  });
});

test('白名单门控：/state?session=非白名单 返回 state:null', async () => {
  await withCtx([{ id: 'blocked-1' }], async ({ registrations }) => {
    const before = await (await callRoute(registrations, `${BASE}/state?session=blocked-1`, { method: 'GET' })).json();
    assert.equal(before.ok, true);
    assert.equal(before.state, null, '非白名单会话不返回状态');

    await callRoute(registrations, `${BASE}/config`, { method: 'POST', body: { whitelist: ['blocked-1'] } });
    const after = await (await callRoute(registrations, `${BASE}/state?session=blocked-1`, { method: 'GET' })).json();
    assert.ok(after.state && after.state.sessionId === 'blocked-1', '加入白名单后状态正常返回');
  });
});

test('session/event：user/message 不改情绪（MOOD-V2）；回复消耗困倦感', async () => {
  await withCtx([], async ({ registrations }) => {
    await callRoute(registrations, `${BASE}/config`, { method: 'POST', body: { whitelist: ['listener-1'] } });
    const listener = registrations.listeners.find((l) => l.event === 'session/event');
    assert.ok(listener);

    // 非白名单：不抛错、无副作用。
    assert.doesNotThrow(() => listener.handler({ id: 'other' }, {
      type: 'user/message',
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: '你太过分' }] },
    }));

    // 白名单内的 user/message：情绪规则已移除（MOOD-V2），不再改情绪/生成记忆。
    listener.handler({ id: 'listener-1' }, {
      type: 'user/message',
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: '你太过分' }] },
    });

    // assistant 消息消耗困倦感（drainForReply，按 [...text].length 计）。
    listener.handler({ id: 'listener-1' }, {
      type: 'assistant/message',
      data: { content: [{ type: 'text', text: '对不起，我刚刚说错话了。' }] },
    });

    const body = await (await callRoute(registrations, `${BASE}/state?session=listener-1`, { method: 'GET' })).json();
    assert.ok(body.state.sleepiness > 0 && body.state.sleepiness < 1, `困倦感为 0 再加回复消耗，实际 ${body.state.sleepiness}`);
    assert.equal(body.state.memories.length, 0, 'user 消息不再生成记忆');
    assert.ok(Math.abs(body.state.emotions.calm - 0.8) < 1e-6, `情绪保持基线平静 0.8（实际 ${body.state.emotions.calm}）`);
  });
});

test('agent/turn-stopping：默认配置下轻量返回、不抛错', () => {
  return withCtx([], ({ registrations }) => {
    const handler = registrations.listeners.find((l) => l.event === 'agent/turn-stopping').handler;
    assert.doesNotThrow(() => handler({ agent: { session: { id: 'chat-1', seq: 0, eventAt: () => undefined } } }));
  });
});

test('__test.parseEmotionJson：合法/非法 JSON 解析（围栏、中文键、钳制）', () => {
  const { parseEmotionJson } = __test;
  assert.ok(typeof parseEmotionJson === 'function', '__test.parseEmotionJson 已导出');

  const good = parseEmotionJson('```json\n{"emotions":{"愉悦":100,"悲伤":0,"愤怒":0,"平静":0,"恐惧":0,"厌恶":0,"惊讶":0,"轻蔑":0},"reason":"用户很开心","confidence":80}\n```');
  assert.ok(good, '带围栏的合法 JSON 应解析成功');
  assert.equal(good.values.joy, 1);
  assert.equal(good.values.calm, 0);
  assert.equal(good.reason, '', '心情缘由链路已删除（reason 恒空）');
  assert.equal(good.confidence, 80, 'confidence 解析');

  const noConfidence = parseEmotionJson('{"emotions":{"愉悦":100,"悲伤":0,"愤怒":0,"平静":0,"恐惧":0,"厌恶":0,"惊讶":0,"轻蔑":0}}');
  assert.equal(noConfidence.confidence, 0, 'confidence 缺失回 0');
  const badConfidence = parseEmotionJson('{"emotions":{"愉悦":100,"悲伤":0,"愤怒":0,"平静":0,"恐惧":0,"厌恶":0,"惊讶":0,"轻蔑":0},"confidence":"不确定"}');
  assert.equal(badConfidence.confidence, 0, 'confidence 非法回 0');

  const percent = parseEmotionJson('{"emotions":{"愉悦":80,"悲伤":5,"愤怒":5,"平静":5,"恐惧":5,"厌恶":0,"惊讶":0,"轻蔑":0},"reason":""}');
  assert.ok(percent);
  assert.ok(Math.abs(percent.values.joy - 0.8) < 1e-9, '百分比除以 100');

  const clamped = parseEmotionJson('{"emotions":{"愉悦":500,"悲伤":0,"愤怒":0,"平静":0,"恐惧":0,"厌恶":0,"惊讶":0,"轻蔑":0}}');
  assert.equal(clamped.values.joy, 1, '百分比钳制到 100');

  const reasonNotString = parseEmotionJson('{"emotions":{"愉悦":100,"悲伤":0,"愤怒":0,"平静":0,"恐惧":0,"厌恶":0,"惊讶":0,"轻蔑":0},"reason":123}');
  assert.ok(reasonNotString && reasonNotString.reason === '', 'reason 非字符串回退空串');

  assert.equal(parseEmotionJson('这不是 JSON'), null);
  assert.equal(parseEmotionJson(''), null);
  assert.equal(parseEmotionJson('[1,2,3]'), null);
  assert.equal(parseEmotionJson('{"emotions":{"愉悦":100}}'), null, '缺 7 个键应失败');
  assert.equal(parseEmotionJson('{"emotions":{"愉悦":"很多"}}'), null, '非数字应失败');
});

test('__test.blendEmotions：按 blend 权重混合（模型 0.6 + 当前 0.4）', () => {
  const { blendEmotions } = __test;
  const model = { joy: 1, sadness: 0, anger: 0, calm: 0, fear: 0, disgust: 0, surprise: 0, contempt: 0 };
  const current = { joy: 0.06, sadness: 0.03, anger: 0.02, calm: 0.8, fear: 0.02, disgust: 0.01, surprise: 0.05, contempt: 0.01 };
  const out = blendEmotions(model, current, 0.6);
  assert.ok(Math.abs(out.joy - 0.624) < 1e-9, `joy=0.6×1+0.4×0.06=0.624（实际 ${out.joy}）`);
  assert.ok(Math.abs(out.calm - 0.32) < 1e-9, `calm=0.6×0+0.4×0.8=0.32（实际 ${out.calm}）`);
  const full = blendEmotions(model, current, 9);
  assert.ok(Math.abs(full.joy - 1) < 1e-9, 'blend 钳制到 1');
});

test('__test.recentExchange：最后一条用户消息 ≤400 字 + 其后最后一条助手消息', () => {
  const { recentExchange } = __test;
  const events = [
    { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '旧消息' }] } },
    { type: 'assistant/message', data: { content: [{ type: 'text', text: '旧回复' }] } },
    { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '最后的问题'.repeat(100) }] } },
  ];
  const session = { seq: 3, eventAt: (i) => events[i] };
  const exchange = recentExchange(session);
  assert.equal([...exchange.userText].length, 400, '用户文本截断到 400 字');
  assert.ok(exchange.userText.startsWith('最后的问题'));
  assert.equal(exchange.assistantText, '', '最后用户消息之后没有助手消息');

  const withReply = recentExchange({ seq: 2, eventAt: (i) => [
    { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '你好' }] } },
    { type: 'assistant/message', data: { content: [{ type: 'text', text: '你好呀' }] } },
  ][i] });
  assert.equal(withReply.userText, '你好');
  assert.equal(withReply.assistantText, '你好呀');
});

test('情绪自动更新：mock llm 流式返回合法 JSON → 混合后保存并写 lastMoodUpdate', async () => {
  const llm = {
    stream: async function* () {
      yield { delta: '{"emotions":{"愉悦":100,"悲伤":0,"愤怒":0,"平静":0,' };
      yield { delta: '"恐惧":0,"厌恶":0,"惊讶":0,"轻蔑":0},"reason":"用户很开心","confidence":100}' };
    },
  };
  await withCtx([], async ({ registrations }) => {
    await callRoute(registrations, `${BASE}/config`, { method: 'POST', body: { whitelist: ['emo-1'] } });
    const handler = registrations.listeners.find((l) => l.event === 'agent/turn-stopping').handler;
    const events = [
      { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '今天很开心！' }] } },
      { type: 'assistant/message', data: { content: [{ type: 'text', text: '太好了！' }] } },
    ];
    handler({ agent: { session: { id: 'emo-1', seq: 2, eventAt: (i) => events[i] } } });

    const state = await until(async () => {
      const body = await (await callRoute(registrations, `${BASE}/state?session=emo-1`, { method: 'GET' })).json();
      // M7：调度时 at 已占位；异步完成后情绪分布已混合。
      return body.state && body.state.lastMoodUpdate && body.state.lastMoodUpdate.at > 0 && body.state.emotions.joy > 0.2 ? body.state : null;
    });
    assert.ok(state, '情绪更新应在 turn-stopping 后异步完成');
    assert.ok(Math.abs(state.emotions.joy - 0.624) < 0.01, `joy≈0.6×1+0.4×0.06=0.624（实际 ${state.emotions.joy}）`);
    assert.ok(Math.abs(state.emotions.calm - 0.32) < 0.01, `calm≈0.32（实际 ${state.emotions.calm}）`);
    assert.equal(state.lastMoodUpdate.reason, '', '心情缘由链路已删除');
    assert.ok(Array.isArray(state.moodHistory) && state.moodHistory.length >= 1, 'moodHistory 已记录');
    assert.equal(state.moodHistory[0].reason, '', '最新心情历史在最前（reason 恒空）');
  }, undefined, llm);
});

test('情绪自动更新：mock llm 返回非法 JSON → 心情不变并记 errors', async () => {
  const llm = {
    stream: async function* () {
      yield { delta: '这不是 JSON' };
    },
  };
  await withCtx([], async ({ registrations }) => {
    await callRoute(registrations, `${BASE}/config`, { method: 'POST', body: { whitelist: ['emo-2'] } });
    const handler = registrations.listeners.find((l) => l.event === 'agent/turn-stopping').handler;
    const events = [
      { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '随便聊聊' }] } },
    ];
    handler({ agent: { session: { id: 'emo-2', seq: 1, eventAt: (i) => events[i] } } });

    const errSeen = await until(async () => {
      const diag = await (await callRoute(registrations, `${BASE}/diagnostics`, { method: 'GET' })).json();
      return diag.diagnostics.errors.some((e) => e.message.includes('严格 JSON')) ? true : null;
    });
    assert.ok(errSeen, '非法 JSON 应记入 diagnostics.errors');

    const body = await (await callRoute(registrations, `${BASE}/state?session=emo-2`, { method: 'GET' })).json();
    assert.ok(Math.abs(body.state.emotions.calm - 0.8) < 1e-6, '心情保持基线（平静 0.8）');
    // M7：调度时 at 已占位（防重叠），失败后 reason 保持空。
    assert.ok(body.state.lastMoodUpdate.at > 0, 'at 已占位');
    assert.equal(body.state.lastMoodUpdate.reason, '', '失败后 reason 保持空');
  }, undefined, llm);
});

test('情绪更新置信度门槛：低置信度跳过（状态/moodHistory 不写，toolLog 记 emotion-skip）', async () => {
  const llm = {
    stream: async function* () {
      yield { delta: '{"emotions":{"愉悦":100,"悲伤":0,"愤怒":0,"平静":0,"恐惧":0,"厌恶":0,"惊讶":0,"轻蔑":0},"reason":"开心","confidence":10}' };
    },
  };
  await withCtx([], async ({ registrations }) => {
    await callRoute(registrations, `${BASE}/config`, { method: 'POST', body: { whitelist: ['conf-1'] } });
    const handler = registrations.listeners.find((l) => l.event === 'agent/turn-stopping').handler;
    const events = [
      { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '今天很开心！' }] } },
    ];
    handler({ agent: { session: { id: 'conf-1', seq: 1, eventAt: (i) => events[i] } } });

    const skipSeen = await until(async () => {
      const diag = await (await callRoute(registrations, `${BASE}/diagnostics`, { method: 'GET' })).json();
      return diag.diagnostics.toolLog.some((e) => e.action === 'emotion-skip') ? true : null;
    });
    assert.ok(skipSeen, 'toolLog 记 emotion-skip');

    const body = await (await callRoute(registrations, `${BASE}/state?session=conf-1`, { method: 'GET' })).json();
    assert.ok(Math.abs(body.state.emotions.calm - 0.8) < 1e-6, '低置信度时心情保持不变');
    // M7：调度时 at 已占位；跳过时 reason 保持空、moodHistory 不写。
    assert.ok(body.state.lastMoodUpdate.at > 0, 'at 已占位（防重叠）');
    assert.equal(body.state.lastMoodUpdate.reason, '', '跳过时 reason 保持空');
    assert.equal(body.moodHistory.length, 0, 'moodHistory 未写入');
  }, undefined, llm);
});

test('情绪更新置信度门槛：minConfidence=0 时永不跳过', async () => {
  let calls = 0;
  const llm = {
    stream: async function* () {
      calls += 1;
      yield { delta: '{"emotions":{"愉悦":100,"悲伤":0,"愤怒":0,"平静":0,"恐惧":0,"厌恶":0,"惊讶":0,"轻蔑":0},"reason":"开心","confidence":10}' };
    },
  };
  await withCtx([], async ({ registrations }) => {
    await callRoute(registrations, `${BASE}/config`, { method: 'POST', body: { whitelist: ['conf-2'], emotions: { minConfidence: 0 } } });
    const handler = registrations.listeners.find((l) => l.event === 'agent/turn-stopping').handler;
    const events = [
      { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '今天很开心！' }] } },
    ];
    handler({ agent: { session: { id: 'conf-2', seq: 1, eventAt: (i) => events[i] } } });

    const done = await until(async () => {
      const body = await (await callRoute(registrations, `${BASE}/state?session=conf-2`, { method: 'GET' })).json();
      return body.state && body.state.lastMoodUpdate && body.state.lastMoodUpdate.at > 0 ? true : null;
    });
    assert.ok(done, 'minConfidence=0 时低置信度也照常更新');
  }, undefined, llm);
});

test('情绪更新 debounce：config.emotions.debounceMinutes 生效（第二次被拦）', async () => {
  let calls = 0;
  const llm = {
    stream: async function* () {
      calls += 1;
      yield { delta: '{"emotions":{"愉悦":100,"悲伤":0,"愤怒":0,"平静":0,"恐惧":0,"厌恶":0,"惊讶":0,"轻蔑":0},"reason":"开心","confidence":100}' };
    },
  };
  await withCtx([], async ({ registrations }) => {
    await callRoute(registrations, `${BASE}/config`, {
      method: 'POST',
      body: { whitelist: ['deb-1'], emotions: { debounceMinutes: 600 } },
    });
    const handler = registrations.listeners.find((l) => l.event === 'agent/turn-stopping').handler;
    const events = [
      { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '今天很开心！' }] } },
    ];
    handler({ agent: { session: { id: 'deb-1', seq: 1, eventAt: (i) => events[i] } } });
    // 等 lastMoodUpdate 真正写入（而非仅 llm 被调用）再触发第二次。
    await until(async () => {
      const body = await (await callRoute(registrations, `${BASE}/state?session=deb-1`, { method: 'GET' })).json();
      return body.state && body.state.lastMoodUpdate && body.state.lastMoodUpdate.at > 0 ? true : null;
    });
    assert.equal(calls, 1, '第一次更新执行');

    // 真实时钟下立即第二次：距上次 < 600 分钟 → 被 debounce 拦截。
    handler({ agent: { session: { id: 'deb-1', seq: 1, eventAt: (i) => events[i] } } });
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(calls, 1, 'debounceMinutes=600 时第二次被拦');
  }, undefined, llm);
});

test('psyche_config_set：emotions.categories 修改半衰期生效且被钳制', async () => {
  await withCtx([], async ({ registrations }) => {
    const setTool = registrations.tools.find((t) => t.def.name === 'psyche_config_set');
    const result = await setTool.def.execute({
      patch: {
        emotions: {
          categories: [
            { id: 'joy', name: '愉悦', halfLifeHours: 0.01, baseline: 0.06 },
            { id: 'anger', name: '愤怒', halfLifeHours: 9999, baseline: 0.02 },
          ],
        },
      },
    });
    assert.equal(result.ok, true, result.summary);
    const cfg = await (await callRoute(registrations, `${BASE}/config`, { method: 'GET' })).json();
    const categories = cfg.config.emotions.categories;
    const joy = categories.find((c) => c.id === 'joy');
    const anger = categories.find((c) => c.id === 'anger');
    assert.ok(joy && Math.abs(joy.halfLifeHours - 0.1) < 1e-9, `joy 半衰期钳到 0.1（实际 ${joy && joy.halfLifeHours}）`);
    assert.ok(anger && Math.abs(anger.halfLifeHours - 720) < 1e-9, `anger 半衰期钳到 720（实际 ${anger && anger.halfLifeHours}）`);
    assert.equal(categories.length, 8, '缺失类别按默认补齐');
  });
});

test('旧 state 文件迁移：moodOffset/hormoneValues 丢弃，emotions 用基线', async () => {
  await withCtx([], async ({ registrations }) => {
    seedState('migrate-1', {
      updatedAt: Date.now(),
      moodOffset: -8,
      hormoneValues: { dopamine: 99, cortisol: 1 },
      energy: 55,
      energyAt: Date.now(),
      memories: [],
    });
    await callRoute(registrations, `${BASE}/config`, { method: 'POST', body: { whitelist: ['migrate-1'] } });
    const body = await (await callRoute(registrations, `${BASE}/state?session=migrate-1`, { method: 'GET' })).json();
    assert.ok(body.state, '迁移后状态可读');
    assert.equal(body.state.moodOffset, undefined, 'moodOffset 已丢弃');
    assert.equal(body.state.hormoneValues, undefined, 'hormoneValues 已丢弃');
    assert.ok(body.state.emotions && typeof body.state.emotions === 'object', 'emotions 已补基线');
    assert.ok(Math.abs(body.state.emotions.calm - 0.8) < 1e-6, `基线平静 0.8（实际 ${body.state.emotions.calm}）`);
    const sum = Object.values(body.state.emotions).reduce((a, b) => a + b, 0);
    assert.ok(Math.abs(sum - 1) < 1e-6, '分布和为 1');
    assert.ok(Math.abs(body.state.sleepiness - 45) < 0.01, `其余字段保留（旧 energy 55 → sleepiness 45，实际 ${body.state.sleepiness}）`);
  });
});

test('moodHistory：/state 初始为空数组，历史上限 10 条（lib sanitize 裁剪）', async () => {
  await withCtx([], async ({ registrations }) => {
    await callRoute(registrations, `${BASE}/config`, { method: 'POST', body: { whitelist: ['mh-1'] } });
    const fresh = await (await callRoute(registrations, `${BASE}/state?session=mh-1`, { method: 'GET' })).json();
    assert.ok(Array.isArray(fresh.moodHistory) && fresh.moodHistory.length === 0, '初始 moodHistory 为空数组');

    // 直写 12 条历史（最新在前）→ 读取时 sanitize 裁剪到 10 条（保留最新）。
    seedState('mh-2', {
      updatedAt: Date.now(),
      moodHistory: Array.from({ length: 12 }, (_, i) => ({ at: 2000 - i, reason: `第${12 - i}次` })),
      memories: [],
    });
    await callRoute(registrations, `${BASE}/config`, { method: 'POST', body: { whitelist: ['mh-2'] } });
    const clipped = await (await callRoute(registrations, `${BASE}/state?session=mh-2`, { method: 'GET' })).json();
    assert.equal(clipped.state.moodHistory.length, 10, 'moodHistory 裁剪到 10 条');
    assert.equal(clipped.moodHistory[0].reason, '第12次', '最新在前（保留最新 10 条）');
  });
});

test('eventPreview：行含 nextAt/probability，enabled 反射会话开关', async () => {
  await withCtx([{ id: 'evp-1' }], async ({ registrations }) => {
    await callRoute(registrations, `${BASE}/config`, { method: 'POST', body: { whitelist: ['evp-1'] } });
    const body = await (await callRoute(registrations, `${BASE}/state?session=evp-1`, { method: 'GET' })).json();
    assert.equal(body.eventPreview.enabled, true, '默认开启');
    assert.ok(Array.isArray(body.eventPreview.rows) && body.eventPreview.rows.length >= 1, '模板事件有预览行');
    for (const row of body.eventPreview.rows) {
      assert.ok(row.nextAt !== undefined, '行含 nextAt');
      assert.equal(typeof row.probability, 'number', '行含 probability');
    }

    await callRoute(registrations, `${BASE}/session`, { method: 'POST', body: { sessionId: 'evp-1', patch: { randomEventsEnabled: false } } });
    const off = await (await callRoute(registrations, `${BASE}/state?session=evp-1`, { method: 'GET' })).json();
    assert.equal(off.eventPreview.enabled, false, 'enabled 反射会话开关');
  });
});

test('lastInjection.text 全量：长注入（≥300 字）完整保存', async () => {
  await withCtx([{ id: 'full-1' }], async ({ registrations }) => {
    const persona = '你是我的伙伴。'.repeat(40); // 240 字人格段
    await callRoute(registrations, `${BASE}/config`, { method: 'POST', body: { whitelist: ['full-1'], persona } });
    const provider = registrations.context[0].text;
    const injected = provider({ agent: { session: { id: 'full-1', seq: 0, eventAt: () => undefined } } });
    assert.ok([...injected].length > 300, `注入长度应 ≥300 字（实际 ${[...injected].length}）`);
    const diag = await (await callRoute(registrations, `${BASE}/diagnostics`, { method: 'GET' })).json();
    const entry = diag.diagnostics.lastInjection['full-1'];
    assert.ok(entry, 'lastInjection 已记录');
    assert.equal(entry.text, injected, 'text 存完整注入文本');
    assert.ok([...entry.text].length > 300, 'text 长度 ≥300 字');
  });
});

test('日程分类情绪漂移：work 活动 2 小时后情绪向 bias 漂移且和为 1', async () => {
  await withCtx([], async ({ registrations }) => {
    // 2 小时前的最新状态（updatedAt/sleepinessAt 回拨 → elapsedHours≈2 → 漂移率 0.4）。
    seedState('drift-1', { updatedAt: Date.now() - 2 * 3600e3, energyAt: Date.now() - 2 * 3600e3 });
    await callRoute(registrations, `${BASE}/config`, { method: 'POST', body: { whitelist: ['drift-1'] } });
    const set = await callRoute(registrations, `${BASE}/schedule`, {
      method: 'POST',
      body: { action: 'replace', items: [coveringEntry('work-now', '加班中', 'work')] },
    });
    assert.equal(set.status, 200);

    const body = await (await callRoute(registrations, `${BASE}/state?session=drift-1`, { method: 'GET' })).json();
    // work bias：anger 0.08、calm 0.55（基线 anger 0.02、calm 0.80），rate=min(0.8, 0.2×2)≈0.4。
    const { anger, calm } = body.state.emotions;
    assert.ok(Math.abs(anger - 0.044) < 0.01, `anger=0.02+(0.08-0.02)×0.4≈0.044（实际 ${anger}）`);
    assert.ok(Math.abs(calm - 0.7) < 0.01, `calm=0.80+(0.55-0.80)×0.4≈0.70（实际 ${calm}）`);
    const sum = Object.values(body.state.emotions).reduce((a, b) => a + b, 0);
    assert.ok(Math.abs(sum - 1) < 1e-6, `漂移后分布和为 1（实际 ${sum}）`);
    // work sleepinessPerHour=+6 × 2h → 0+12≈12（新基线 0）。
    assert.ok(Math.abs(body.state.sleepiness - 12) < 0.5, `工作增加困倦感（实际 ${body.state.sleepiness}）`);
  });
});

test('日程分类困倦感：sleep 活动降低困倦、回归平静', async () => {
  await withCtx([], async ({ registrations }) => {
    seedState('sleepy-1', { updatedAt: Date.now() - 2 * 3600e3, energyAt: Date.now() - 2 * 3600e3 });
    await callRoute(registrations, `${BASE}/config`, { method: 'POST', body: { whitelist: ['sleepy-1'] } });
    const set = await callRoute(registrations, `${BASE}/schedule`, {
      method: 'POST',
      body: { action: 'replace', items: [coveringEntry('sleep-now', '补觉', 'sleep')] },
    });
    assert.equal(set.status, 200);

    const body = await (await callRoute(registrations, `${BASE}/state?session=sleepy-1`, { method: 'GET' })).json();
    assert.ok(Math.abs(body.state.sleepiness) < 0.5, `睡眠 −12/h×2 → 0−24 钳制到 0（实际 ${body.state.sleepiness}）`);    // sleep bias calm 0.85（基线 0.80），bias 8 键和为 0.95（规格原文），
    // blendToward 混合后 normalize：calm=(0.6×0.8+0.4×0.85)/(1−0.05×0.4)=0.82/0.98≈0.8367。
    assert.ok(Math.abs(body.state.emotions.calm - 0.8367) < 0.01, `睡眠回归平静 ≈0.8367（实际 ${body.state.emotions.calm}）`);
    const sum = Object.values(body.state.emotions).reduce((a, b) => a + b, 0);
    assert.ok(Math.abs(sum - 1) < 1e-6, '分布和为 1');
  });
});

test('困倦感只增不减：空闲按 idlePerHour 增长，不收敛', async () => {
  await withCtx([], async ({ registrations }) => {
    seedState('idle-1', { updatedAt: Date.now() - 2 * 3600e3, sleepinessAt: Date.now() - 2 * 3600e3, sleepiness: 10 });
    await callRoute(registrations, `${BASE}/config`, { method: 'POST', body: { whitelist: ['idle-1'] } });
    const body = await (await callRoute(registrations, `${BASE}/state?session=idle-1`, { method: 'GET' })).json();
    assert.ok(body.state.sleepiness > 13 && body.state.sleepiness < 15, `空闲 2h → 10+2×2≈14（实际 ${body.state.sleepiness}）`);
  });
});

test('psyche_schedule_set：type 接受七类新值，未知类型被拒', async () => {
  await withCtx([{ id: 'sched-3' }], async ({ registrations }) => {
    await callRoute(registrations, `${BASE}/config`, { method: 'POST', body: { whitelist: ['sched-3'] } });
    const setTool = registrations.tools.find((t) => t.def.name === 'psyche_schedule_set');
    setTool.options.when({ agent: { session: { id: 'sched-3' } } }); // 设置 toolSessionId
    for (const type of ['work', 'sport', 'social', 'leisure']) {
      const result = await setTool.def.execute({ action: 'add', entries: [{ title: `${type}安排`, weekday: 1, start: '09:00', end: '10:00', type }] });
      assert.equal(result.ok, true, `${type} 应被接受：${result.summary}`);
    }
    const bad = await setTool.def.execute({ action: 'add', entries: [{ title: '坏类型', weekday: 1, start: '09:00', end: '10:00', type: 'fishing' }] });
    assert.equal(bad.ok, false, '未知类型应被拒绝');
  });
});

test('主/子日程：专属日程会话隔离 + toolSessionId 空报错', async () => {
  await withCtx([{ id: 'sub-a' }, { id: 'sub-b' }], async ({ registrations }) => {
    await callRoute(registrations, `${BASE}/config`, { method: 'POST', body: { whitelist: ['sub-a', 'sub-b'] } });
    const setTool = registrations.tools.find((t) => t.def.name === 'psyche_schedule_set');
    const queryTool = registrations.tools.find((t) => t.def.name === 'psyche_schedule_query');

    // toolSessionId 为空（mount 重置后未经过 when）→ 报错。
    const empty = await setTool.def.execute({ action: 'add', entries: [coveringEntry('x1', '测试', 'normal')] });
    assert.equal(empty.ok, false);
    assert.ok(empty.summary.includes('无法确定当前会话'), empty.summary);
    const emptyQuery = await queryTool.def.execute({ range: 'week' });
    assert.equal(emptyQuery.ok, false);
    assert.ok(emptyQuery.summary.includes('无法确定当前会话'), emptyQuery.summary);

    // 写入会话 A 子表。
    setTool.options.when({ agent: { session: { id: 'sub-a' } } });
    const add = await setTool.def.execute({ action: 'add', entries: [coveringEntry('sub-item-1', '专属日程', 'normal')] });
    assert.equal(add.ok, true, add.summary);

    const bodyA = await (await callRoute(registrations, `${BASE}/state?session=sub-a`, { method: 'GET' })).json();
    const hitA = bodyA.today.items.find((item) => item.title === '专属日程');
    assert.ok(hitA, '会话 A 的合并视图可见专属日程');
    assert.equal(hitA.scope, 'sub', 'scope=sub');
    const bodyB = await (await callRoute(registrations, `${BASE}/state?session=sub-b`, { method: 'GET' })).json();
    assert.equal(bodyB.today.items.some((item) => item.title === '专属日程'), false, '会话 B 不可见');
    assert.equal(bodyB.schedule.items.length, 0, '主表未被改动');
  });
});

test('apply 外层 try/catch：ctx 缺 systemPrompt 时不抛、不崩', () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-psyche-flow-host-'));
  process.env.DSH_HOME = home;
  try {
    const { ctx } = makeMockCtx();
    const broken = { ...ctx };
    delete broken.systemPrompt;
    assert.doesNotThrow(() => apply(broken));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('路由对畸形请求体返回 400 而不抛出', async () => {
  await withCtx([], async ({ registrations }) => {
    const response = await callRoute(registrations, `${BASE}/config`, { method: 'POST', body: '这不是 JSON 对象' });
    assert.equal(response.status, 400);
    const body = await response.json();
    assert.equal(body.ok, false);

    const statePost = await callRoute(registrations, `${BASE}/state`, { method: 'POST', body: {} });
    assert.equal(statePost.status, 400);
  });
});

test('子代理排除：provider 与 toolWhen 对子代理会话拒绝（优先于白名单）', async () => {
  await withCtx([{ id: 'chat-1' }], async ({ registrations }) => {
    await callRoute(registrations, `${BASE}/config`, { method: 'POST', body: { whitelist: ['chat-1'] } });
    const provider = registrations.context[0].text;
    // 白名单内正常注入。
    assert.ok(provider({ agent: { session: { id: 'chat-1', seq: 0, eventAt: () => undefined } } }).length > 0);

    // 子代理（header.origin='subagent' 或 delegationDepth>0）→ 不注入。
    assert.equal(provider({ agent: { session: { id: 'chat-1', header: { origin: 'subagent' }, seq: 0, eventAt: () => undefined } } }), '', 'origin=subagent 不注入');
    assert.equal(provider({ agent: { session: { id: 'chat-1', header: { delegationDepth: 1 }, seq: 0, eventAt: () => undefined } } }), '', 'delegationDepth>0 不注入');
    assert.ok(provider({ agent: { session: { id: 'chat-1', header: { delegationDepth: 0 }, seq: 0, eventAt: () => undefined } } }).length > 0, 'depth=0 正常注入');

    const tool = registrations.tools.find((t) => t.def.name === 'psyche_schedule_set');
    assert.equal(tool.options.when({ agent: { session: { id: 'chat-1', header: { origin: 'subagent' } } } }), false, '子代理工具不可见');
    assert.equal(tool.options.when({ agent: { session: { id: 'chat-1' } } }), true, '普通会话工具可见');
  });
});

test('/psyche 指令：off 关闭注入（白名单保留）、on 恢复、留空查看、白名单外文案', async () => {
  await withCtx([{ id: 'psy-1' }], async ({ registrations }) => {
    await callRoute(registrations, `${BASE}/config`, { method: 'POST', body: { whitelist: ['psy-1'] } });
    const cmd = registrations.commands.find((c) => c.name === 'psyche');
    assert.ok(cmd, '/psyche 指令已注册');
    assert.equal(cmd.description.includes('心灵流动'), true, 'description 中文');

    const provider = registrations.context[0].text;
    const tool = registrations.tools.find((t) => t.def.name === 'psyche_schedule_set');
    const asm = { agent: { session: { id: 'psy-1', seq: 0, eventAt: () => undefined } } };
    assert.ok(provider(asm).length > 0, '初始注入开启');

    // 留空查看状态。
    const status = cmd.handler({ agent: { session: { id: 'psy-1' } }, rawInput: '' });
    assert.equal(status.kind, 'success');
    assert.ok(status.text.includes('已开启'), status.text);

    // off 关闭。
    const off = cmd.handler({ agent: { session: { id: 'psy-1' } }, rawInput: 'off' });
    assert.equal(off.kind, 'success');
    assert.ok(off.text.includes('已关闭'), off.text);
    assert.equal(provider(asm), '', 'off 后不注入');
    assert.equal(tool.options.when({ agent: { session: { id: 'psy-1' } } }), false, 'off 后工具不可见');
    // 注：lib sanitizeSessionState 尚未保留 injectionEnabled（待 lib 补字段），
    // /state 读回会丢该键；开关生效已由 provider 不注入/工具不可见证明。

    // on 恢复。
    const on = cmd.handler({ agent: { session: { id: 'psy-1' } }, rawInput: 'on' });
    assert.equal(on.kind, 'success');
    assert.ok(provider(asm).length > 0, 'on 后恢复注入');

    // auto 同 on。
    cmd.handler({ agent: { session: { id: 'psy-1' } }, rawInput: 'auto' });
    assert.ok(provider(asm).length > 0, 'auto 后恢复注入');

    // 非法参数。
    const bad = cmd.handler({ agent: { session: { id: 'psy-1' } }, rawInput: 'xxx' });
    assert.equal(bad.kind, 'error');

    // 白名单外文案。
    const outsider = cmd.handler({ agent: { session: { id: 'other-1' } }, rawInput: 'off' });
    assert.equal(outsider.kind, 'success');
    assert.ok(outsider.text.includes('不在白名单'), outsider.text);
  });
});

test('归档会话不出现在会话列表', async () => {
  const sessionQuery = {
    listSessions: async () => [
      { header: { id: 's1', createdAt: 200 }, live: true, persisted: true },
      { header: { id: 's2', createdAt: 100 }, live: false, persisted: true },
      { header: { id: 's3', createdAt: 50 }, live: false, persisted: true },
    ],
    readTitleSnapshots: async () => [],
  };
  await withCtx([], async ({ registrations }) => {
    const response = await callRoute(registrations, `${BASE}/state`);
    const body = await response.json();
    assert.ok(Array.isArray(body.sessions));
    assert.deepEqual(body.sessions.map((s) => s.id).sort(), ['s1', 's3']);
    assert.ok(!body.sessions.some((s) => s.id === 's2'), '归档会话 s2 不应出现');
  }, sessionQuery, undefined, { archivedSessionIds: ['s2', 's-missing'] });
});

test('deepMerge 原型键注入防护（发布审计 M1）', async () => {
  await withCtx([], async ({ registrations }) => {
    const res = await callRoute(registrations, `${BASE}/config`, {
      method: 'POST',
      body: JSON.parse('{"__proto__":{"allSessions":true},"constructor":{"prototype":{"polluted":1}},"whitelist":["x1"]}'),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.config.allSessions, false, 'allSessions 不得被原型键污染');
    assert.equal({}.polluted, undefined, 'Object.prototype 未被污染');
    assert.deepEqual(body.config.whitelist, ['x1'], '正常键仍然生效');
  });
});

test('lastInjection.at 使用真实时间', async () => {
  await withCtx([], async ({ registrations }) => {
    await callRoute(registrations, `${BASE}/config`, { method: 'POST', body: { whitelist: ['real-1'] } });
    const before = Date.now();
    const injected = text(registrations.context[0].text, 'real-1');
    assert.ok(injected.length > 0, '白名单会话应有注入');
    const after = Date.now();
    const diag = await (await callRoute(registrations, `${BASE}/diagnostics`, { method: 'GET' })).json();
    const entry = diag.diagnostics.lastInjection['real-1'];
    assert.ok(entry && Number.isFinite(entry.at), 'lastInjection 已记录');
    assert.ok(entry.at >= before && entry.at <= after, `at 应为真实时间（实际 ${entry.at}，区间 [${before}, ${after}]）`);
  });
});

test('数据导出：/export 含 config/schedule/sessions 形状', async () => {
  await withCtx([{ id: 'exp-1' }], async ({ registrations }) => {
    await callRoute(registrations, `${BASE}/config`, { method: 'POST', body: { whitelist: ['exp-1'] } });
    await callRoute(registrations, `${BASE}/memory`, { method: 'POST', body: { sessionId: 'exp-1', action: 'add', entry: { kind: 'fact', text: '导出前记忆。', importance: 2 } } });
    await callRoute(registrations, `${BASE}/schedule`, { method: 'POST', body: { action: 'replace', items: [coveringEntry('exp-item', '导出日程', 'normal')] } });

    const res = await callRoute(registrations, `${BASE}/export`, { method: 'GET' });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.version, 1);
    assert.ok(body.exportedAt && Number.isFinite(body.exportedAt));
    assert.ok(body.config && typeof body.config === 'object');
    assert.ok(body.schedule && Array.isArray(body.schedule.items));
    assert.ok(body.sessions && typeof body.sessions === 'object');
    assert.ok(body.sessions['exp-1'], '会话状态已导出');
    assert.ok(body.sessions['exp-1'].memories.some((m) => m.text === '导出前记忆。'), '记忆已导出');
  });
});

test('数据导入：备份现有数据、新值生效、坏 body 拒绝不覆盖', async () => {
  await withCtx([{ id: 'imp-1' }], async ({ registrations }) => {
    // 造初始数据并导出。
    await callRoute(registrations, `${BASE}/config`, { method: 'POST', body: { whitelist: ['imp-1'] } });
    const add = await callRoute(registrations, `${BASE}/memory`, { method: 'POST', body: { sessionId: 'imp-1', action: 'add', entry: { kind: 'fact', text: '导入测试记忆。', importance: 2 } } });
    const memoryId = (await add.json()).memories[0].id;
    const exported = await (await callRoute(registrations, `${BASE}/export`, { method: 'GET' })).json();

    // 破坏现状（清空白名单 + 删除记忆）。
    await callRoute(registrations, `${BASE}/config`, { method: 'POST', body: { whitelist: [] } });
    await callRoute(registrations, `${BASE}/memory`, { method: 'POST', body: { sessionId: 'imp-1', action: 'remove', entry: { id: memoryId } } });

    // 坏 body 拒绝且不覆盖。
    const bad = await callRoute(registrations, `${BASE}/import`, { method: 'POST', body: { data: { config: 42 } } });
    assert.equal(bad.status, 400);

    // 导入恢复。
    const imp = await callRoute(registrations, `${BASE}/import`, { method: 'POST', body: { data: exported } });
    assert.equal(imp.status, 200);
    const impBody = await imp.json();
    assert.equal(impBody.ok, true);
    assert.ok(impBody.summary.includes('已导入'), impBody.summary);
    assert.ok(impBody.summary.includes('.backup-'), impBody.summary);

    // 备份目录存在。
    const backups = readdirSync(join(process.env.DSH_HOME, 'dsh-psyche-flow')).filter((name) => name.startsWith('.backup-'));
    assert.ok(backups.length >= 1, '备份目录已创建');

    // /state 反映新数据：白名单恢复、记忆恢复。
    const stateBody = await (await callRoute(registrations, `${BASE}/state?session=imp-1`, { method: 'GET' })).json();
    assert.ok(stateBody.state.memories.some((m) => m.text === '导入测试记忆。'), '记忆已恢复');
    assert.ok(stateBody.sessions.some((s) => s.id === 'imp-1' && s.whitelisted === true), '白名单已恢复');
  });
});

test('M6：/import 会话数量超过 200 被拒', async () => {
  await withCtx([], async ({ registrations }) => {
    const sessions = {};
    for (let i = 0; i < 201; i += 1) sessions[`bulk-${i}`] = { sessionId: `bulk-${i}`, updatedAt: Date.now() };
    const response = await callRoute(registrations, `${BASE}/import`, {
      method: 'POST',
      body: { data: { config: {}, schedule: { version: 1, items: [] }, sessions } },
    });
    assert.equal(response.status, 400);
    const body = await response.json();
    assert.equal(body.ok, false);
    assert.equal(body.code, 'import-invalid');
  });
});

test('M7：慢模型期间二次 turn-stopping 被防抖占位拦截', async () => {
  let calls = 0;
  const llm = {
    stream: async function* () {
      calls += 1;
      // 慢模型：先等 300ms 再吐第一帧。
      await new Promise((resolve) => setTimeout(resolve, 300));
      yield { delta: '{"emotions":{"愉悦":100,"悲伤":0,"愤怒":0,"平静":0,"恐惧":0,"厌恶":0,"惊讶":0,"轻蔑":0},"reason":"开心","confidence":100}' };
    },
  };
  await withCtx([], async ({ registrations }) => {
    await callRoute(registrations, `${BASE}/config`, { method: 'POST', body: { whitelist: ['m7-1'] } });
    const handler = registrations.listeners.find((l) => l.event === 'agent/turn-stopping').handler;
    const events = [
      { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '今天很开心！' }] } },
    ];
    handler({ agent: { session: { id: 'm7-1', seq: 1, eventAt: (i) => events[i] } } });
    // 50ms 后调度占位已写入 → 第二次被 debounce 拦截（不产生第二次 llm 调用）。
    await new Promise((resolve) => setTimeout(resolve, 50));
    handler({ agent: { session: { id: 'm7-1', seq: 1, eventAt: (i) => events[i] } } });
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(calls, 1, '慢模型期间二次调度被占位防抖拦截');
    const body = await (await callRoute(registrations, `${BASE}/state?session=m7-1`, { method: 'GET' })).json();
    assert.equal(body.state.lastMoodUpdate.reason, '', '异步完成后 reason 恒空（缘由链路已删除）');
  }, undefined, llm);
});

/* ------------------------------------------------ 情节记忆（EPISODIC-MEMORY） */

const episodeLlm = {
  stream: async function* (args) {
    const input = args.messages[1].content[0].text;
    if (input.startsWith('[')) {
      const rows = JSON.parse(input);
      yield { delta: JSON.stringify(rows.map((r) => ({ id: r.id, text: `压缩摘要-${r.id}`, detail: '更新详情' }))) };
    } else {
      yield { delta: '{"text":"今天聊了很多。","detail":"细节……","keywords":["聊天","开心"]}' };
    }
  },
};

const yesterdayISO = () => timeInZone(Date.now() - 86400e3, 'Asia/Shanghai').dateISO;
const todayISO = () => timeInZone(Date.now(), 'Asia/Shanghai').dateISO;

test('情节记忆：onSessionEvent 累积草稿（user/assistant 文本）', async () => {
  await withCtx([], async ({ registrations }) => {
    await callRoute(registrations, `${BASE}/config`, { method: 'POST', body: { whitelist: ['ep-0'] } });
    const listener = registrations.listeners.find((l) => l.event === 'session/event');
    listener.handler({ id: 'ep-0' }, { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '你好呀' }] } });
    listener.handler({ id: 'ep-0' }, { type: 'assistant/message', data: { content: [{ type: 'text', text: '你好，我在。' }] } });
    const body = await (await callRoute(registrations, `${BASE}/state?session=ep-0`, { method: 'GET' })).json();
    assert.ok(typeof body.state.dayDraft === 'string' && body.state.dayDraft.includes('你好呀'), '用户文本进草稿');
    assert.ok(body.state.dayDraft.includes('你好，我在。'), '助手文本进草稿');
    assert.equal(body.state.dayISO, todayISO(), 'dayISO 为今天');
  });
});


test('情节记忆：天切换达到阈值 → 压缩成 episode', async () => {
  await withCtx([], async ({ registrations }) => {
    await callRoute(registrations, `${BASE}/config`, { method: 'POST', body: { whitelist: ['ep-1'] } });
    seedState('ep-1', { updatedAt: Date.now(), dayISO: yesterdayISO(), dayDraft: '聊'.repeat(900) });
    const provider = registrations.context[0].text;
    provider({ agent: { session: { id: 'ep-1', seq: 0, eventAt: () => undefined } } });

    const state = await until(async () => {
      const body = await (await callRoute(registrations, `${BASE}/state?session=ep-1`, { method: 'GET' })).json();
      return body.state && Array.isArray(body.state.episodes) && body.state.episodes.length >= 1 ? body.state : null;
    });
    assert.ok(state, '压缩后应产生 episode');
    assert.equal(state.episodes[0].dayISO, yesterdayISO(), 'episode 记录草稿所属日');
    assert.equal(state.episodes[0].text, '今天聊了很多。');
    assert.ok(Math.abs(state.episodes[0].origChars - 900) < 1, 'origChars 为草稿字数');
    assert.equal(state.dayDraft, '', '草稿已清空');
    assert.equal(state.dayISO, todayISO(), 'dayISO 更新为今天');
  }, undefined, episodeLlm);
});

test('情节记忆：草稿不足阈值 → 直接丢弃（不产生 episode）', async () => {
  await withCtx([], async ({ registrations }) => {
    await callRoute(registrations, `${BASE}/config`, { method: 'POST', body: { whitelist: ['ep-2'] } });
    seedState('ep-2', { updatedAt: Date.now(), dayISO: yesterdayISO(), dayDraft: '聊'.repeat(100) });
    const provider = registrations.context[0].text;
    provider({ agent: { session: { id: 'ep-2', seq: 0, eventAt: () => undefined } } });
    const body = await (await callRoute(registrations, `${BASE}/state?session=ep-2`, { method: 'GET' })).json();
    assert.ok(Array.isArray(body.state.episodes) && body.state.episodes.length === 0, '不足阈值不产生 episode');
    assert.equal(body.state.dayDraft, '', '草稿已丢弃');
    assert.equal(body.state.dayISO, todayISO(), 'dayISO 更新为今天');
  }, undefined, episodeLlm);
});

test('情节记忆：压缩失败 → 草稿丢弃并记 errors', async () => {
  const failingLlm = {
    stream: async function* () {
      throw new Error('模拟压缩失败');
    },
  };
  await withCtx([], async ({ registrations }) => {
    await callRoute(registrations, `${BASE}/config`, { method: 'POST', body: { whitelist: ['ep-3'] } });
    seedState('ep-3', { updatedAt: Date.now(), dayISO: yesterdayISO(), dayDraft: '聊'.repeat(900) });
    const provider = registrations.context[0].text;
    provider({ agent: { session: { id: 'ep-3', seq: 0, eventAt: () => undefined } } });
    const errSeen = await until(async () => {
      const diag = await (await callRoute(registrations, `${BASE}/diagnostics`, { method: 'GET' })).json();
      return diag.diagnostics.errors.some((e) => e.message.includes('情节记忆压缩')) ? true : null;
    });
    assert.ok(errSeen, '失败记 errors');
    const body = await (await callRoute(registrations, `${BASE}/state?session=ep-3`, { method: 'GET' })).json();
    assert.equal(body.state.episodes.length, 0, '失败不产生 episode');
    assert.equal(body.state.dayDraft, '', '草稿已丢弃');
  }, undefined, failingLlm);
});

test('情节记忆：遗忘批压缩（旧条目超预算 → 一次批量更新）', async () => {
  let batchCalls = 0;
  const llm = {
    stream: async function* (args) {
      const input = args.messages[1].content[0].text;
      if (input.startsWith('[')) {
        batchCalls += 1;
        const rows = JSON.parse(input);
        yield { delta: JSON.stringify(rows.map((r) => ({ id: r.id, text: `压缩摘要-${r.id}`, detail: '更新详情' }))) };
      } else {
        yield { delta: '{"text":"新一天","detail":"d","keywords":[]}' };
      }
    },
  };
  await withCtx([], async ({ registrations }) => {
    await callRoute(registrations, `${BASE}/config`, { method: 'POST', body: { whitelist: ['ep-4'] } });
    const oldDay = timeInZone(Date.now() - 30 * 86400e3, 'Asia/Shanghai').dateISO;
    seedState('ep-4', {
      updatedAt: Date.now(),
      dayISO: todayISO(),
      dayDraft: '',
      episodes: [{
        id: 'old-ep', dayISO: oldDay, text: '长'.repeat(2000), detail: '旧详情',
        keywords: [], origChars: 2000, createdAt: Date.now() - 30 * 86400e3, updatedAt: Date.now() - 30 * 86400e3, lastRecalledAt: 0,
      }],
    });
    const provider = registrations.context[0].text;
    provider({ agent: { session: { id: 'ep-4', seq: 0, eventAt: () => undefined } } });

    const updated = await until(async () => {
      const body = await (await callRoute(registrations, `${BASE}/state?session=ep-4`, { method: 'GET' })).json();
      return body.state && body.state.episodes[0] && body.state.episodes[0].text === '压缩摘要-old-ep' ? body.state : null;
    });
    assert.ok(updated, '旧摘要被压缩');
    assert.equal(batchCalls, 1, '批量压缩仅一次模型调用');
    assert.equal(updated.lastCompressDayISO, todayISO(), 'lastCompressDayISO 更新为今天');
  }, undefined, llm);
});

test('情节记忆注入：命中详情段 + 常驻段', async () => {
  await withCtx([], async ({ registrations }) => {
    await callRoute(registrations, `${BASE}/config`, { method: 'POST', body: { whitelist: ['ep-5'] } });
    seedState('ep-5', {
      updatedAt: Date.now(),
      dayISO: todayISO(),
      dayDraft: '今天聊了猫的事情。',
      episodes: [
        {
          id: 'cat-ep', dayISO: yesterdayISO(), text: '聊了猫的事情', detail: '那天详细聊了团子这只猫。',
          keywords: ['猫'], origChars: 800, createdAt: Date.now() - 86400e3, updatedAt: Date.now() - 86400e3, lastRecalledAt: 0,
        },
        {
          id: 'dog-ep', dayISO: timeInZone(Date.now() - 2 * 86400e3, 'Asia/Shanghai').dateISO, text: '遛了狗', detail: '那天去公园遛狗。',
          keywords: ['狗'], origChars: 700, createdAt: Date.now() - 2 * 86400e3, updatedAt: Date.now() - 2 * 86400e3, lastRecalledAt: 0,
        },
      ],
    });
    const provider = registrations.context[0].text;
    const events = [
      { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '猫今天吃什么？' }] } },
    ];
    const injected = provider({ agent: { session: { id: 'ep-5', seq: 1, eventAt: (i) => events[i] } } });
    assert.ok(injected.includes('你记得的日子'), '常驻段存在');
    assert.ok(injected.includes('你想起那天'), '命中详情段存在');
    assert.ok(injected.includes('团子'), '详情全文注入');
  });
});

test('情节记忆：/session patch episodic 与 /state 字段（budget/vividness）', async () => {
  await withCtx([], async ({ registrations }) => {
    await callRoute(registrations, `${BASE}/config`, { method: 'POST', body: { whitelist: ['ep-6'] } });
    const res = await callRoute(registrations, `${BASE}/session`, { method: 'POST', body: { sessionId: 'ep-6', patch: { episodic: { enabled: false, threshold: 500, tauDays: 60 } } } });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.state.episodic.enabled, false, 'episodic.enabled 写入');
    assert.equal(body.state.episodic.threshold, 500, 'threshold 写入');
    assert.equal(body.state.episodic.tauDays, 60, 'tauDays 写入');

    const oldDay = timeInZone(Date.now() - 30 * 86400e3, 'Asia/Shanghai').dateISO;
    seedState('ep-7', {
      updatedAt: Date.now(),
      dayISO: todayISO(),
      episodes: [
        { id: 'fresh', dayISO: yesterdayISO(), text: '满'.repeat(800), detail: '', keywords: [], origChars: 800, createdAt: Date.now() - 86400e3, updatedAt: Date.now() - 86400e3, lastRecalledAt: 0 },
        { id: 'old', dayISO: oldDay, text: '旧'.repeat(50), detail: '', keywords: [], origChars: 800, createdAt: Date.now() - 30 * 86400e3, updatedAt: Date.now() - 30 * 86400e3, lastRecalledAt: 0 },
      ],
    });
    await callRoute(registrations, `${BASE}/config`, { method: 'POST', body: { whitelist: ['ep-6', 'ep-7'] } });
    const view = await (await callRoute(registrations, `${BASE}/state?session=ep-7`, { method: 'GET' })).json();
    assert.ok(view.episodic && typeof view.episodic === 'object', '/state.episodic 存在');
    assert.ok(Array.isArray(view.episodes) && view.episodes.length === 2, '/state.episodes 存在');
    const fresh = view.episodes.find((e) => e.id === 'fresh');
    const old = view.episodes.find((e) => e.id === 'old');
    assert.equal(typeof fresh.budget, 'number', 'budget 数字');
    assert.equal(Number.isInteger(fresh.vividness), true, 'vividness 整数');
    assert.equal(fresh.vividness, 100, '昨天满额 → vividness 100');
    assert.ok(old.vividness < fresh.vividness, '30 天前鲜活度明显更低');
    assert.ok(old.budget < fresh.budget, '30 天前预算更小');
  });
});
