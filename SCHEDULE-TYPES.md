# dsh-psyche-flow 日程分类影响（SCHEDULE-TYPES）规格

> **历史设计记录**：本文件记录了日程分类的设计决策，当前实现以代码与测试为准。

> 目标：日程条目按类别驱动情绪与困倦感。类型：`sleep 睡眠`、`rest 休息`、`work 工作`、`sport 运动`、`social 社交`、`leisure 娱乐`、`normal 其他`。
> 本文是本次改动的唯一权威定义；三个实现单元以本文为准。心情体系以 MOOD-V2.md 为基（情绪分布和为 1）。

## 1. 配置（config.json 新增 `scheduleTypes`，替换 energy 中的睡眠/休息恢复率）

```json
"scheduleTypes": [
  { "id": "sleep",   "name": "睡眠", "energyPerHour": 12,  "emotionBias": { "calm": 0.85, "joy": 0.02, "surprise": 0.02, "sadness": 0.02, "anger": 0.01, "fear": 0.01, "disgust": 0.01, "contempt": 0.01, "calm2": null } },
  { "id": "rest",    "name": "休息", "energyPerHour": 6,   "emotionBias": { "calm": 0.90, "joy": 0.04, "surprise": 0.02, "sadness": 0.01, "anger": 0.01, "fear": 0.01, "disgust": 0.005, "contempt": 0.005 } },
  { "id": "work",    "name": "工作", "energyPerHour": -6,  "emotionBias": { "calm": 0.55, "joy": 0.08, "anger": 0.08, "fear": 0.10, "surprise": 0.06, "sadness": 0.05, "disgust": 0.04, "contempt": 0.04 } },
  { "id": "sport",   "name": "运动", "energyPerHour": -8,  "emotionBias": { "joy": 0.50, "calm": 0.35, "surprise": 0.05, "sadness": 0.02, "anger": 0.02, "fear": 0.02, "disgust": 0.02, "contempt": 0.02 } },
  { "id": "social",  "name": "社交", "energyPerHour": -3,  "emotionBias": { "joy": 0.45, "calm": 0.40, "surprise": 0.06, "sadness": 0.03, "anger": 0.02, "fear": 0.02, "disgust": 0.01, "contempt": 0.01 } },
  { "id": "leisure", "name": "娱乐", "energyPerHour": -2,  "emotionBias": { "joy": 0.50, "calm": 0.38, "surprise": 0.05, "sadness": 0.02, "anger": 0.02, "fear": 0.01, "disgust": 0.01, "contempt": 0.01 } },
  { "id": "normal",  "name": "其他", "energyPerHour": 0,   "emotionBias": null }
]
```

- emotionBias 为 null → 该类型不影响情绪；否则对象含 8 键（值与情绪分布同域，读取时按 normalize 处理）。
- **删除** energy.sleepRestorePerHour / energy.restRestorePerHour（旧值不再读取；旧配置被 sanitize 丢弃这两键）。
- sanitizeScheduleTypes(raw)：按 id 清洗；未知 id 丢弃；缺 id 用默认补齐；energyPerHour 钳 −20..+20；emotionBias 每值钳 0..1。

## 2. 行为语义

- **困倦感（内部精力）**：活动期间按 `energyPerHour` 每小时增减（睡眠/休息恢复，工作/运动消耗）；原有的"向 resting 收敛 10%/小时"保留在无活动或 normal 时。drainForReply 不变。
- **情绪**：活动期间，情绪分布按 `emotionBias` 目标以 **0.20/小时** 的混合率漂移：`emotions ← normalize(blend(emotions, bias, rate×elapsedHours))`（blend 系数钳 ≤0.8）；emotionBias 为 null 不漂移。跨天睡眠按"当前是否在该活动内"结算（复用 currentActivity/currentIsSleep 语义）。

## 3. lib 改动（lib-builder）

- **lib/config.mjs**：DEFAULTS 增加 §1 scheduleTypes；删除 energy 的 sleepRestorePerHour/restRestorePerHour；sanitizeConfig 增 sanitizeScheduleTypes 并丢弃旧两键。
- **lib/emotions.mjs** 新增导出 `blendToward(emotions, target, rate)`：rate 钳 0..1；对每情绪 v ← v + (t−v)·rate；输出 normalizeEmotions；target 缺键按 v 不变。
- **lib/energy.mjs**：advanceEnergy 增加第 6 参 `scheduleTypes`（可选数组，缺省回退旧行为）：当前活动（sleep/rest 由 scheduleItems+timezone 判定，复用 currentIsSleep；其余类型用 currentActivity 判定）→ 每小时 rate = scheduleTypes 中该 id 的 energyPerHour（未配置 → 0）；无活动/normal 时保留 resting 收敛。旧 sleepRestorePerHour/restRestorePerHour 参数删除。
- **lib/schedule.mjs**：validateEntry 的 type 枚举扩展为 §1 七类；formatItem/formatScheduleText 的（睡眠）/（休息）标签逻辑改为通用（非 normal 类型显示括号标签，名称由调用方传入的 typeNames 映射决定——签名加可选参 typeNames={id:name}，缺省用内置中文映射：睡眠/休息/工作/运动/社交/娱乐/其他）。
- **测试**：config（scheduleTypes 清洗/旧键丢弃）、emotions（blendToward 数值/归一/rate 钳制）、energy（per-type 率/旧回退删除后行为/resting 收敛）、schedule（type 枚举/标签映射）。既有用例同步更新。

## 4. 宿主改动（host-builder）

- import blendToward；advancedStateView 与 provider 的推进链：advanceEnergy(state, config.energy, scheduleItems(), now, config.timezone, config.scheduleTypes)；若当前活动（currentActivity）为 item 且其 scheduleTypes 条目有 emotionBias → `state.emotions = blendToward(emotions, bias, Math.min(0.8, 0.20 * elapsedHours))`（elapsedHours = (now−updatedAt)/3600e3，≤0 不漂移）。
- 工具 psyche_schedule_set：type 枚举同步七类（description 更新：写明七类与各自含义）。
- /state 不变形（config 已含 scheduleTypes；today.items 已含 type）。
- **测试**：activity emotion drift（mock 当前活动 work → emotions 向 bias 漂移且和为 1）；energy per-type（sleep 恢复/无活动收敛）；工具 type 枚举接受新类型。既有用例同步。

## 5. 客户端改动（client-builder）

- 类型标签映射：从 config.scheduleTypes 构建 {id:name}（缺省回退内置中文映射）；今日日程条目标签、工具写入记录等所有类型标签渲染统一走该映射。
- ④困倦感设置卡：删除"睡眠每小时恢复/休息每小时恢复"两个输入（由日程类型决定）；文案更新为"各项活动的困倦影响由日程类型决定（见说明书）"。
- 说明书新增「日程类型与影响」一节（zh/en 成对）：七类列表 + 每小时困倦变化 + 情绪偏向示例（工作→平静下降/愤怒恐惧上升；运动→愉悦上升；睡眠/休息→恢复与回归平静）+ "在面板中日程只读，类型由 AI 用 psyche_schedule_set 写入"。
- 验证照旧。

## 6. 兼容

- 旧 config（含 energy.sleepRestorePerHour 等）加载后自动丢弃旧键、补 scheduleTypes。
- 旧日程条目的 type 值 normal/sleep/rest 兼容（映射新名称）。

## 7. 集成验证

三单元全绿后 lead 集成：node --test 全量、node --check、重载、实机验证（注入块情绪在工作时段缓慢漂移、睡眠恢复困倦）。
