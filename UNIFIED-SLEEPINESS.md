# dsh-psyche-flow 单一困倦感变量（UNIFIED-SLEEPINESS）规格

> 目标：移除"精力(内部) ⇄ 困倦感(展示, 100−精力)"的双变量倒置。全插件只用一个变量 **sleepiness（困倦感，0=完全清醒，100=困到极限）**。同时软引导分档加密为 10 档。

## 1. 数据模型

- 会话状态：`sleepiness`（0..100，默认 **25** = 清醒常态）、`sleepinessAt`。**迁移**：旧文件含 energy → sleepiness = 100 − energy、sleepinessAt = energyAt；新文件直接有 sleepiness。旧键输出时丢弃。
- `energyCfg` → **`sleepinessCfg`** = { drainPerReplyChar: 0.01 }：回复每字使困倦感 **+** 该值（语义反转，正向=更困）。resting 概念彻底删除（收敛目标恒 25，用常量 `RESTING_SLEEPINESS = 25`）。
- 日程类型 `energyPerHour` → **`sleepinessPerHour`**（正向=更困）：睡眠 −12、休息 −6、工作 +6、运动 +8、社交 +3、娱乐 +2、其他 0（符号反转）。
- 事件 `energyDelta` → **`sleepinessDelta`**（正向=更困，钳 ±50，符号反转）：默认三事件对应反转。

## 2. 公式（lib/energy.mjs → 语义反转，文件名可保留）

- 空闲收敛：向 25 收敛（每小时 10% 步进如原公式，目标 25）。
- 回复消耗：sleepiness += len × drainPerReplyChar。
- 睡眠/休息：sleepiness −= |perHour|；工作/运动：+= perHour（按当前活动类型）。
- 困倦感标签（sleepinessLabel）档位不变（0-19 精神饱满 / 20-39 清醒 / 40-59 有点困 / 60-79 困倦 / 80-100 困得不行）。

## 3. 软引导 10 档（lib/budget.mjs instructionText）

按 sleepiness 每 10 分一档：
- ≥90：「你现在困得睁不开眼，说话简短、反应慢半拍，只回最必要的话。」
- 80-89：「你现在非常困，回复明显变短，没什么力气多讲。」
- 70-79：「你现在很困，回复会更简短、更少话，避免长篇大论。」
- 60-69：「你有点困了，回复会偏向简短。」
- 50-59：「你略感疲惫，语气会比平时收敛一些。」
- 40-49：「你状态平常，回复如常。」
- 30-39：「你精神不错，回复自然、可以稍微活跃。」
- 20-29：「你状态很好，回复更活跃一些。」
- 10-19：「你今天精神很好，回复会更活跃、有兴致多聊几句。」
- 0-9：「你现在精神饱满，特别有活力，回复轻快而积极。」

## 4. 接口

- POST /session：数字 patch = sleepiness 直接值；对象 patch.sleepinessCfg = {drainPerReplyChar}（正向=更困）。旧 `energy` 键接受并反转为 sleepiness（过渡，可拒绝也可兼容——**兼容**：patch.energy 数字 → sleepiness = 100 − x）。
- 工具 psyche_config_set：energy 键改为 sleepinessCfg 模板说明。
- /state.state 输出 sleepiness/sleepinessAt/sleepinessCfg（不再输出 energy 系列）。

## 5. 客户端

- 移除全部 100−x 反转：困倦感条 value=sleepiness；微调输入直接 sleepiness；事件编辑器困倦增量输入直接正负值（正向=更困），不再存取取负；保存目标字段 sleepiness/sleepinessCfg。
- 会话设置卡「回复消耗速率」输入 = sleepinessCfg.drainPerReplyChar（说明改为「回复越长越困」）。
- 说明书措辞同步（单一困倦感变量）。

## 6. 测试与文档

- lib/host/client 各层测试全部同步；新增迁移用例（旧 energy 75 → sleepiness 25）。
- README/manual 更新：单一变量说明 + 10 档引导。
