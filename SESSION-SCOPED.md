# dsh-psyche-flow 会话级设置（SESSION-SCOPED）规格

> 目标：GUI 会话选择器以下的所有设置按会话独立（每个会话单独计算）。全局仅保留：白名单、时区、注入预算/刷新粒度、全局默认人格、记忆配置、情绪更新开关/混合比/防抖（模型费用控制）、主日程。

## 1. 会话状态新增字段（sessions/<id>.json）

- `energy: {drainPerReplyChar, resting}`（每会话困倦参数）
- `personaEnabled: true`（每会话人格注入开关；全局 config.personaEnabled 废弃为模板值）
- `randomEventsEnabled: true`
- `randomEvents: [事件数组]`
- `emotionCategories: [情绪类别数组]`（每会话情绪保持时长）

以上全部复用既有 sanitize（sanitizeEnergy/sanitizeEvents/sanitizeEmotionConfig 的 categories 部分）。

**模板与迁移**：lib 的 defaultSessionState 用现有默认常量填充这些字段（与 config DEFAULTS 相同的数值）。宿主 getSessionState 首次加载旧文件（缺这些字段）时，用 config 中的对应值补种并落盘（一次性迁移），保证旧会话沿用用户此前全局设置。

## 2. 宿主计算全部改读会话状态

- advanceEnergy：cfg 参数改 state.energy（每会话）。
- advanceEmotions：categories 改 state.emotionCategories。
- rollDailyEvents：构造视图 `{...config, randomEventsEnabled: state.randomEventsEnabled, randomEvents: state.randomEvents}` 传入。
- persona 注入：`state.personaEnabled === true ? (state.persona || config.persona) : ''`。
- renderInjection 相应参数（config.energy→state.energy、categories→state.emotionCategories）。

## 3. 接口

- POST /session patch 扩展：`energy`、`personaEnabled`、`randomEventsEnabled`、`randomEvents`、`emotionCategories`（各自 sanitize 后写入会话状态）。
- 面板各卡保存改走 /session（每会话）：困倦参数、随机事件列表/开关、情绪保持时长、人格开关。
- config 中同名键保留为**新会话模板**（/config 仍可改，说明"作为新会话默认值"）；`psyche_config_set` 对应键 description 注明。

## 4. 面板

- 「全局设置」卡改名为「会话设置」并置于会话选择器作用域内（顺序：白名单 → 会话选择区 → 情绪 → 日程表 → 人格设定 → 会话设置 → 随机事件 → 说明书）；全部读写目标为选中会话。
- 说明书同步：注明所有设置按会话独立，全局仅白名单/时区/预算/记忆/主日程/全局默认人格。

## 5. 测试

- lib：session 状态新字段清洗/默认/迁移。
- host：/session 各 patch；宿主计算读 state（改 state.energy 后注入块/推进变化）；旧文件迁移补种；config 模板不动新会话沿用 config 值。
- client：卡片保存目标 /session；标题「会话设置」。
