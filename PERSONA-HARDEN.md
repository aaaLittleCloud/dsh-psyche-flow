# dsh-psyche-flow PERSONA + HARDEN 规格（v1.3）

> **历史设计记录**：本文件记录了人格与加固的设计决策；其中 persona 默认值已更新为短默认人格（留空即默认），当前实现以代码与测试为准。

> ① 新增人格提示词配置（SOUL.md 式）；② 第二轮逻辑加固（互斥组 cron 一致性 + 缺失上限补全）。

## 1. 人格提示词（persona）

- config.json 新增 `persona: string`（默认 `''`，上限 **2000 字**；sanitizeConfig 按字符数截断 2000）。
- **插入位置**：渲染进注入状态块（`<system-reminder>` 快照）的**最开头**——人格段在"现在时刻/当前活动"之前，随后才是情绪/困倦感/日程等状态。即模型看到顺序：人格 → 当前状态 → 行为指令。
- 预算：人格段优先分配，最多占 `budgetChars` 的 50%（min(2000, budgetChars/2)），超出按字符截断加「…」；人格为空则不渲染该段。整个注入块仍恒 ≤ budgetChars。
- 仅在白名单会话生效（注入机制天然保证）；面板可编辑（textarea，maxLength 2000，保存走 POST /config {persona}）。
- renderInjection 签名：parts 增加 `personaText`（第一位）。

## 2. 互斥组 cron 一致性（用户要求：互斥事件的定时必须一致）

- **语义**：同一非空 exclusiveGroup 的所有事件必须具有**完全相同的 cron 字符串**（否则同组事件可在不同分钟各自触发，"互斥"名存实亡）。
- **硬拒绝**（交互保存）：validateEventGroups 增加 cron 一致性检查——组内任一事件 cron ≠ 组首事件 cron → `{ok:false, error:'互斥组「X」内事件的定时不一致（cron 必须相同）'}`。宿主 /config 与 psyche_event_set 均走此校验。
- **磁盘加载宽松**（sanitizeEvents）：组内 cron 与组首不一致的成员**丢弃**（保留组首 cron 的成员；顺序不变；无 id 条目本就会被净化）。
- **客户端**：保存前按同一规则红字提示并禁用保存按钮。

## 3. 缺失上限补全（逐项）

1. `sanitizeEvents`：事件数组长度上限 **50**（超出丢弃尾部；若已存在上限则确认并测试）。
2. `sanitizeEvents`：cron 字符串长度上限 **100 字符**（超长按非法回退 `'* * * * *'`）。
3. `emotionDeltas` 键过滤：只保留 **EMOTION_IDS 8 键**（未知键丢弃）；`applyEmotionDeltas` 与 `normalizeEmotions` 输出对象**仅含 8 个情绪键**（多余键剥离），保证状态文件与展示口径一致。
4. `sanitizeSessionState`：`eventLastHit`/`eventLastMinute`/`ruleHits` 各上限 **200 键**（超出去重后按插入序保留前 200）；`activeEffects` 上限 **100 条**。
5. `sanitizeScheduleTypes`：按 id 去重（重复 id 保留首个；已实现则补测试）。
6. `psyche_event_set`：单次 entries 上限 **50**（与日程工具 MAX_TOOL_ENTRIES 同）。
7. `persona` 上限 2000（见 §1）。

## 4. 测试

- lib：persona 截断/预算优先与整体预算不变；互斥组 cron 一致硬拒绝/不一致成员丢弃；事件数 51→50、cron 超长回退、emotionDeltas 未知键剥离、normalize 输出仅 8 键；session 状态映射/activeEffects 上限裁剪。
- host：/config 与 psyche_event_set 对组内 cron 不一致返回 400/ok:false；persona 写入 /state 注入块首位（renderInjection 断言）。
- client：persona 卡片（textarea+保存）、组 cron 不一致红字禁存、说明书补人格说明。

## 5. 客户端 UI 与说明书

- 新增「人格设定」卡片（位置：白名单之后、今日日程之前或紧随其后皆可，样式与其余卡片一致）：textarea（占位示例"你是一个…"）+ 保存按钮 + 字数计数（n/2000）。
- 说明书新增「人格设定」一节：写人格 → 只在白名单会话生效、出现在状态块最开头、影响说话方式与情绪表达。
- 随机事件节补一句：同一互斥组的事件 cron 必须完全一致。
- zh/en 成对。
