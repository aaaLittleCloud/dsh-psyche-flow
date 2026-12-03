# dsh-psyche-flow 情节记忆（EPISODIC-MEMORY）规格

> 用户方案 + 约束评审结论：以"天"为单位的事件压缩记忆。遗忘 = 信息粒度衰减（f(n) 压缩预算），关键词命中注入更详细版本。与既有碎片记忆共存。

## 1. 数据模型（会话状态新增字段，全部 sanitize）

- `episodic`: { enabled: true, threshold: 800（触发压缩的当天最少字数）, maxDayChars: 2000（单天摘要上限）, maxTotalChars: 4000（常驻段总预算）, tauDays: 30（遗忘半衰天数）, minRatio: 0.1（f(n) 保底比例） }
- `episodes`: [ { id, dayISO 'YYYY-MM-DD', text（摘要 ≤ maxDayChars）, detail（详情 ≤ 4000，命中时注入）, keywords ≤20, origChars, createdAt, updatedAt, lastRecalledAt } ]，≤365 条（超出丢弃最旧）
- `dayDraft`: ''（当天原始对话累积，≤3000 字截断）; `dayISO`: ''（草稿所属日）; `lastCompressDayISO`: ''（上次遗忘压缩日）

## 2. 遗忘曲线（lib/memory.mjs）

- `forgetRatio(n, tauDays, minRatio) = max(minRatio, exp(-n/tauDays))`（n=距当天天数，非负整数；n=0 → 1）
- `episodeBudget(origChars, n, cfg) = clamp(round(origChars * forgetRatio(n, tau, minRatio)), 100, maxDayChars)`——预算永不归零（保底 100 字）

## 3. 触发与压缩（宿主）

- 累积：onSessionEvent（白名单+注入开启会话）把 user/assistant 文本追加进 dayDraft（≤3000）；dayISO 记录草稿所属日。
- 天切换（provider 装配时检测 state.dayISO !== 今天）：
  a. 若 dayDraft 字数 ≥ threshold → fire-and-forget 模型压缩调用（bounded、超时/失败丢弃草稿并记 errors）→ 输出 {text 摘要≤2000, detail 详情≤2000, keywords} → episodes.unshift 新条目（dayISO=草稿日, origChars=草稿字数）→ 清 dayDraft。
  b. 若 < threshold → 直接丢弃草稿（当天对话太少不值得记）。
  c. 无论是否压缩，dayISO=今天并落盘（当日只触发一次）。
- 遗忘压缩（同一天切换时机，lastCompressDayISO !== 今天 时最多一次）：对每个 episode 计算 n=距今天天数与新预算；若 当前摘要字数 > 新预算 × 1.2 → 收集进批，**一次模型调用**批量重压缩（输入：各条旧摘要+目标字数；输出：新摘要+合并后的 detail 更新；失败跳过保持原文）→ lastCompressDayISO=今天。
- 压缩模型调用遵循情绪更新同款纪律（debounce 天级、超时 30s、失败静默、可在 episodic.enabled=false 关闭）。

## 4. 注入（lib/budget.mjs renderInjection）

- **常驻段**（新小节，在记忆召回之后或合并）：episodes 按新→旧取摘要，累计 ≤ maxTotalChars，超出的最旧条先被截断/跳过。措辞：「你记得的日子（大意）：- MM-DD 摘要」。当天无对话跳过。
- **命中详情段**：对当前用户输入关键词匹配（tokenize）episodes 的 keywords+text；命中取 ≤2 条（按 lastRecalledAt 久者优先 + 新鲜度），注入 **detail 全文**（≤maxDayChars×2 保护），并更新 lastRecalledAt。「你想起那天更完整的记忆：…」。命中条目跳过常驻段中的同条摘要（避免重复）。
- 总预算：情节记忆两段合计 ≤ 注入预算的 40%，超则先砍详情段再砍常驻段（renderInjection 已有截断机制之上再限）。

## 5. 接口

- POST /session patch：`episodic`（对象，逐字段 sanitize；enabled 布尔）。
- /state 返回 state.episodic + state.episodes（面板展示用）。
- psyche_config_set 的 memory 键增加 episodic 模板说明（新会话种子）。
- 既有 /memory 碎片记忆路由不变。

## 6. 面板（记忆卡内）

- 「情节记忆」区：开关（state.episodic.enabled → /session）+ 列表（每条：MM-DD · 摘要前 60 字 · 鲜活度 %（= 当前预算/原始字数）），无分页（≤365 截 50 显示）。
- 说明书补情节记忆说明（按天压缩、越久越短、命中想起更详细版本、当天无对话跳过）。

## 7. 测试

- lib：forgetRatio/episodeBudget 边界（n=0/30/60/365、minRatio 保底 100 字）；episodes/dayDraft sanitize（上限、字段钳制、dayISO 格式）；renderInjection 常驻/命中段、40% 预算、命中跳过重复。
- host：天切换压缩流程（mock llm：达到阈值 → 新 episode、草稿清空、dayISO 更新；不足阈值丢弃；失败丢弃+errors）；遗忘批压缩（旧条目超预算 1.2× → 一次调用批量更新、lastCompressDayISO）；注入含两段；/session patch episodic；/state 暴露。
- 客户端：开关与列表渲染（构造 /state 数据）。
