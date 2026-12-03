# dsh-psyche-flow 心情体系 V2 规格（MOOD-V2）

> **历史设计记录**：本文件记录了 V2 心情体系的设计决策，当前实现以代码与测试为准。

> 用户决策（2026-12-01）：① 情绪 = 8 类分布（愉悦/悲伤/愤怒/平静/恐惧/厌恶/惊讶/轻蔑），百分比和为 1（天然有界，防爆炸/消失）；② 每类情绪随时间按各自半衰期递减回归平静；③ **彻底移除激素系统**；④ 每次对话结束由模型自动更新情绪分布（默认开，失败自动跳过）；⑤ 移除关键词情绪规则。
> 本文件是本次重构的唯一权威接口定义；三个实现单元（lib-builder / host-builder / client-builder）以本文为准。其余契约沿用 CONTRACT.md（日程/困倦感/白名单/路由不变）。

## 1. 情绪模型

- 8 类：`joy 愉悦`、`sadness 悲伤`、`anger 愤怒`、`calm 平静`、`fear 恐惧`、`disgust 厌恶`、`surprise 惊讶`、`contempt 轻蔑`。
- **基线分布**（长时间无刺激回归于此，平静占主导）：
  `calm 0.80, joy 0.06, surprise 0.05, sadness 0.03, anger 0.02, fear 0.02, disgust 0.01, contempt 0.01`（合计 1.00）。
- **每类半衰期（小时）**（非平静类向基线指数递减；平静 = 余量再归一）：`surprise 1, anger 2, fear 3, disgust 4, contempt 5, joy 6, sadness 8`。
- 衰减公式（读取时推进，不落盘高频）：对每个非平静情绪 i：
  `p_i ← base_i + (p_i − base_i) · exp(−Δt/τ_i)`，Δt 小时；然后 `calm = max(0, 1 − Σ非平静 p)`；最后整体归一化（除以总和）。
- 分布永远满足：8 值 ∈ [0,1]，和为 1。

## 2. 配置（config.json）

- `emotions: { updateEnabled: true, blend: 0.6, provider: '', model: '', debounceMinutes: 2, timeoutMs: 8000,
  categories: [ {id:'joy',name:'愉悦',halfLifeHours:6,baseline:0.06}, {id:'sadness',name:'悲伤',halfLifeHours:8,baseline:0.03}, {id:'anger',name:'愤怒',halfLifeHours:2,baseline:0.02}, {id:'calm',name:'平静',halfLifeHours:null,baseline:0.80}, {id:'fear',name:'恐惧',halfLifeHours:3,baseline:0.02}, {id:'disgust',name:'厌恶',halfLifeHours:4,baseline:0.01}, {id:'surprise',name:'惊讶',halfLifeHours:1,baseline:0.05}, {id:'contempt',name:'轻蔑',halfLifeHours:5,baseline:0.01} ] }`
- **删除**：`hormones`、`emotionRules` 字段（sanitizeConfig 不再输出；旧配置中的这两个键直接丢弃，其余字段保留）。
- 随机事件效果重构：删除 `moodOffsetDelta` 与 `hormoneDeltas`；新增 `emotionDeltas: {joy:0.15,...}`（百分点，应用时 clamp 后归一化）；`energyDelta`（内部精力）不变。默认事件更新：
  - good-sleep：`emotionDeltas:{joy:+0.05, calm:+0.05}`, energyDelta:15, exclusiveGroup:'sleep-quality'
  - nightmare：`emotionDeltas:{fear:+0.20, sadness:+0.10, calm:-0.30}`, energyDelta:-8, exclusiveGroup:'sleep-quality'
  - small-joy：`emotionDeltas:{joy:+0.15}`, energyDelta:0, exclusiveGroup:''
- memory 子配置不变；energy/injection/whitelist 不变。

## 3. 会话状态（sessions/<id>.json）

- **删除**：`moodOffset`、`hormoneValues`。
- **新增**：`emotions: {joy,sadness,anger,calm,fear,disgust,surprise,contempt}`（初始 = 基线分布）、`lastMoodUpdate: {at:0, reason:''}`。
- sanitizeSessionState：旧文件的 moodOffset/hormoneValues 丢弃；emotions 缺失/非法 → 基线；lastMoodUpdate 缺失 → {at:0,reason:''}。
- energy/energyAt/memories/random events 字段不变。

## 4. lib 改动（lib-builder）

- **新建 lib/emotions.mjs**，导出：
  - `EMOTION_IDS = ['joy','sadness','anger','calm','fear','disgust','surprise','contempt']`、`EMOTION_NAMES = {joy:'愉悦',...}`、`DEFAULT_EMOTIONS()` → 基线分布对象。
  - `sanitizeEmotionConfig(raw)` → §2 完整结构（categories 8 项，缺失用默认；blend 0..1；updateEnabled 布尔；数值钳制）。
  - `advanceEmotions(categories, values, updatedAt, now)` → 按 §1 衰减 + 归一，返回 {values, updatedAt:now}。
  - `normalizeEmotions(values)` → 和为 1（全 0 → 基线）。
  - `applyEmotionDeltas(values, deltas)` → clamp≥0 后 normalize（事件效果用）。
  - `topEmotions(values, n=3)` → [{id,name,percent(整数)}] 降序。
  - `primaryEmotion(values)` → top1 {id,name,percent}。
- **lib/events.mjs**：事件效果改为 emotionDeltas 应用（applyEmotionDeltas）；sanitizeEvents 相应清洗（删除 moodOffsetDelta/hormoneDeltas，新增 emotionDeltas 对象、每值 clamp −0.5..0.5）；forceRoll/rollDailyEvents 效果结算同步。
- **lib/config.mjs**：DEFAULTS 按 §2（删除 hormones/emotionRules，新增 emotions；randomEvents 三例更新）；sanitizeConfig 相应调整；sanitizeSessionState 按 §3。
- **lib/budget.mjs renderInjection**：
  - stateText 心情段改为：「心情：{top3 拼接 `名称 百分比%`，用 · 分隔}」。例：「心情：平静 62% · 愉悦 20% · 惊讶 8%」。
  - 若 lastMoodUpdate.reason 非空且 at 距今 <24h：stateText 追加一行「心情缘由：{reason}」。
  - 删除激素行（原「主要激素：…」整行移除）；困倦感行不变。
  - renderInjection 签名：参数中的 hormoneDefs 改为 categories（emotions.categories），state.hormoneValues 改为 state.emotions；内部不再 import hormones。
- **删除文件**：lib/hormones.mjs、lib/rules.mjs、test/hormones.test.mjs、test/rules.test.mjs。
- **测试**：新建 test/emotions.test.mjs（衰减半衰期数值/归一和恒 1/applyEmotionDeltas/topEmotions/sanitize）；config.test.mjs 更新（无 hormones/emotionRules、emotions 配置、旧字段丢弃、session 状态迁移）；events.test.mjs 更新（emotionDeltas 效果、旧字段被清洗）；budget.test.mjs 更新（心情行文案、缘由行、激素行消失）。
- 保持：schedule/energy/memory/csv 等其余模块与测试不变（energy 的内部精力与困倦感呈现不变）。

## 5. 宿主改动（host-builder）

- import 更新：删除 analyzeMessage/computeMood/advanceHormones；新增 advanceEmotions、normalizeEmotions、applyEmotionDeltas?（事件在 lib 内部处理，宿主只用 advanceEmotions/topEmotions/primaryEmotion、sanitizeEmotionConfig 经 config 间接）、DEFAULT_EMOTIONS。
- `onSessionEvent`：**删除** user/message 的规则结算与 memoryCandidate 逻辑；保留 assistant/message 的困倦消耗（drainForReply）。user/message 现在不直接改情绪（情绪由模型更新）。
- `agent/turn-stopping`：保留 memory.autoExtract 逻辑；**新增情绪自动更新**：
  1. 仅白名单会话、config.emotions.updateEnabled、距上次 lastMoodUpdate.at ≥ debounceMinutes；
  2. 组装最近一次交互文本（最后一条 user/message(source.kind==='user') 文本 ≤400 字 + 其后最后一条 assistant/message 文本 ≤400 字），无用户文本则跳过；
  3. 模型选择：config.emotions.provider/model，缺省 agent.model.current()；llm 不可用 → 记录错误跳过；
  4. 提示词（中文，要求严格 JSON）：「你是对话伙伴的内心情绪维护者。根据最近这段对话，更新你的情绪分布（8 类各为整数百分比，和为 100）。平静是默认状态，没有明显刺激时平静应占主导；正面互动提升愉悦，吵架/冒犯提升愤怒，坏消息/难过提升悲伤，担忧提升恐惧，反感提升厌恶，意外信息提升惊讶，不屑提升轻蔑。输出严格 JSON：{"emotions":{"愉悦":..,"悲伤":..,"愤怒":..,"平静":..,"恐惧":..,"厌恶":..,"惊讶":..,"轻蔑":..},"reason":"一句话说明为什么这样调整"}」；
  5. `ctx.llm.stream({provider, model, messages:[{role:'system',...},{role:'user',content:[{type:'text',text:交互文本}]}]})`，timeoutMs 超时 abort；流式拼接文本（复用 extractMemories 的拼接方式）；
  6. 解析：剥离代码围栏 → JSON.parse → 取 emotions 的 8 个中文名键 → 数值钳 0..100 → 除 100 得分布 → 与当前（先 advanceEmotions 推进后的）分布按 blend 混合（0.6×模型+0.4×当前）→ normalizeEmotions → 存盘 + lastMoodUpdate={at:now,reason}；
  7. 全程 fire-and-forget（turn-stopping 不 await）、try/catch、失败只记 diagnostics.errors（心情保持不变）。
- `/session` POST：删除 moodOffset/hormoneValues 处理；新增 `emotions` 部分更新（每值 clamp 0..1 → normalizeEmotions 整体归一 → 存盘）。
- `advancedStateView`：推进用 advanceEmotions；返回 state 含 emotions + lastMoodUpdate（无 mood 计算字段）。
- `/state` 响应不变形（state 内容变化即可）。
- **测试**：删除规则命中用例；新增——mock llm 流式返回合法 JSON → 调用 turn-stopping 捕获的处理器（或直接导出内部函数供测）→ 断言 emotions 混合后保存且 lastMoodUpdate 写入；JSON 非法 → 心情不变并记 errors；/session emotions 归一化；旧 state 文件（含 moodOffset/hormoneValues）读取后迁移为基线 emotions。

## 6. 客户端改动（client-builder）

- ③卡改「当前情绪」：8 类情绪百分比条（Bar 复用，value=percent×100，标签中文名 + 百分比）+ 主情绪大字（top1）+ 困倦感条（不变）+ 「上次心情更新」行（at 相对时间 + reason）+ 手动调整折叠区（8 个百分比输入 + 保存 → POST /session {sessionId, patch:{emotions}}，保存后归一由服务端处理，前端输入 0-100 整数）。
- 删除：激素条、mood 大字（computeMood 客户端兜底删除）、激素相关字符串与 moodLabels；事件编辑器：hormone 行 → **情绪行**（下拉 8 类情绪 + 增量输入，单位百分点 −50..+50，保存组装 emotionDeltas；种子 toEventDraft 读 emotionDeltas，不再做符号反转，直接百分比点语义）。
- 说明书重写情绪章节（8 类、半衰期回归平静、模型每次对话自动更新 + 费用声明 + 可关、分布和为 1 防爆炸）；随机事件节同步（emotionDeltas 语义）。
- 其余（白名单/日程只读+现在条/困倦感设置/多选下拉）不变。
- 验证：node --check；zh/en 键数一致；死代码审计（hormone/moodLabel/computeMood 0 引用）。

## 7. 兼容与迁移

- 旧 config.json（含 hormones/emotionRules/hormoneDeltas）加载后被 sanitize 自动丢弃旧键、补新键。
- 旧 session 状态文件：moodOffset/hormoneValues 丢弃，emotions 用基线。
- 注入块：激素行消失；心情行变为分布 + 缘由。
- 测试总量将变化（删 hormones/rules 测试，新增 emotions 测试）。

## 8. 交付验证

- 三单元各自测试全绿后 lead 集成：全量 node --test、node --check、重载插件、实机验证（注入块显示心情分布与缘由；面板 8 情绪条；模型更新在真实对话中生效）。
