# dsh-psyche-flow 随机事件 cron 化（CRON-EVENTS）规格

> **历史设计记录**：本文件记录了 cron 事件的设计决策，当前实现以代码与测试为准。

> 随机事件从"每日概率"改为 cron 式定时触发。字段序按用户要求：**分钟 小时 星期 日期 月份**（`* * * * *`）。
> 本文为唯一权威定义；三单元以本文为准。

## 1. cron 语法（自定义轻量版）

- 5 个字段，空格分隔：`分钟(0-59) 小时(0-23) 星期(1-7, 1=周一) 日期(1-31) 月份(1-12)`。
- 每字段支持：`*`（任意）、单值（如 7）、逗号列表（如 `1,3,5`）、范围（如 `9-17`）、步进（`*/n` 或 `a-b/n`）。
- **全部字段按 AND 语义**（星期与日期同时指定时两者都须匹配；这是刻意简化，非标准 cron 的 OR 语义，需在 UI/说明书注明）。
- 例：`0 9 * * 1-5` 无效（月份 1-5，且 AND 语义下星期为 *）——UI 提示：想表达"工作日 9 点"应写 `0 9 1-5 * *`。
- 校验失败 → 事件被清洗丢弃该 cron（回退 `* * * * *`），UI 红框提示。

## 2. 事件字段变化

- **删除** `dailyProbability`；**新增**：
  - `cron`: string，默认 `'0 9 * * *'`（每天 9:00）；`'* * * * *'` 表示每分钟（合法但提示谨慎）。
  - `probability`: 0..1，默认 0.5 —— 每个匹配分钟掷一次骰的概率。
- 保留：id/name/text/cooldownDays/durationMinutes/energyDelta/emotionDeltas/exclusiveGroup。
- 默认三事件更新：
  - good-sleep：cron `'0 7 * * *'`，probability 0.6
  - nightmare：cron `'0 3 * * *'`，probability 0.4
  - small-joy：cron `'0 12 * * *'`，probability 0.5
- 迁移：旧事件有 dailyProbability 无 cron → cron `'0 9 * * *'`、probability = 旧值（钳 0..1）；cron 非法 → 回退 `'* * * * *'`。

## 3. 触发语义（惰性 + 每分钟至多一次）

- 状态访问时（provider/advancedStateView/rollDailyEvents 改名或同函数扩展）：
  1. 当前分钟标识 `minuteKey = 'YYYY-MM-DD HH:mm'`（timeInZone 时区）。
  2. 对每个事件：`cronMatches(cron, now, timezone)` 为真 且 `state.eventLastMinute[eventId] !== minuteKey` 且冷却到期 → 掷 probability；命中 → 应用效果（energyDelta/emotionDeltas/activeEffects/eventLastHit），无论命中与否都写 `eventLastMinute[eventId] = minuteKey`。
  3. `lastRollDay` 概念废弃（移除字段，迁移时丢弃）；每日闸由 cron 自然表达。
- forceRoll（面板"立即掷一次"）：忽略 cron 与 probability 与 lastMinute（同旧语义忽略每日闸），直接掷一次。
- 说明：事件在"匹配分钟 + 插件有会话活动（状态被访问）"时触发；文档与说明书注明此惰性语义。

## 4. lib 改动（lib-builder）

- lib/events.mjs：
  - 新增导出 `parseCron(cron)` → 5 字段结构或 null；`cronMatches(cron, now, timezone)`（纯函数，用 timeInZone）；`sanitizeEvents` 按 §2（含迁移 dailyProbability→probability、cron 校验回退）。
  - rollDailyEvents 改为按 §3（签名不变 `rollDailyEvents(state, config, now, timezone)`；state 用 `eventLastMinute` 替代 `lastRollDay`）。
- lib/config.mjs：DEFAULTS 三事件更新（§2）；sanitizeSessionState：丢 lastRollDay、加 eventLastMinute={}。
- 测试：parseCron（各语法/非法）、cronMatches（字段 AND、列表/范围/步进、星期 1=周一、跨分钟边界）、roll（匹配分钟掷一次、同分钟不重掷、冷却、probability 0/1）、迁移、forceRoll。
- 其余（emotions/energy/schedule/budget）不动。

## 5. 宿主改动（host-builder）

- 调用链不变（rollDailyEvents/forceRoll 签名一致）；确认 debug/stateSignature 覆盖 eventLastMinute（结构性签名里 lastRollDay → eventLastMinute）。
- 测试：按新语义更新既有事件用例；新增 cron 命中用例（mock 时构造 cron='* * * * *' 或特定分钟，或直接用 lib 的 cronMatches 于测试中计算当前分钟构造 cron）。
- 其余不动。

## 6. 客户端改动（client-builder）

- 事件编辑器 EventRow：删除 dailyProbability 输入；新增两个控件：
  - **cron 五段输入**：五个小文本框（占位 `*`），顺序 分钟/小时/星期/日期/月份，实时拼 cron 字符串；失焦校验（非法 → 红框 + 提示）。
  - **probability 输入**：0..1（步进 0.05，显示百分比）。
- 列表摘要行：`cron 文案 · 概率 X% · 互斥组 Y`（cron 原样显示 `0 7 * * *`）。
- 说明书「随机事件」节重写（zh/en）：cron 语法（字段序、AND 语义、示例：每天 9 点=`0 9 * * *`、工作日 9 点=`0 9 1-5 * *`、每周一三 20 点=`0 20 1,3 * *`）+ 概率含义 + 惰性触发说明（匹配分钟且插件有活动时触发，每分钟至多一次）+ 互斥组不变。
- 其余不动。验证照旧。

## 7. 集成

三单元全绿 → lead 集成：全量测试、重载、验证（改一个事件 cron 到下一分钟、probability 1，观察面板"立即掷一次"与自动触发行为）。
