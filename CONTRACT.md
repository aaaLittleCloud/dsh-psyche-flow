# dsh-psyche-flow 内部契约（CONTRACT v1）

> **历史设计记录**：本文件为初始设计契约，其中激素/关键词规则/每日概率等章节已被后续规格取代（MOOD-V2、SCHEDULE-TYPES、CRON-EVENTS、PERSONA-HARDEN），以当前实现与测试为准。

> 本文件是 P1（lib 纯逻辑）、P2（宿主 index.js）、P3（客户端 client.js）三个并行实现单元的**唯一权威接口定义**。
> 实现与本文件冲突时以本文件为准，并在交付说明中指出差异。除"实现说明"外，三个单元互不修改对方文件。
>
> 设计总览见 `../dsh-psyche-flow-plan.md`（与本文同目录上一级）。
> 宿主/客户端风格参考（只读，禁止修改）：
> - 宿主参考：`../dsh-response-injector/index.js`（路由/配置/拦截模式）、`../dsh-loan-cal/index.js` + `lib/tools.mjs`（工具注册模式）
> - 客户端参考：`../dsh-response-injector/client/client.js`（插槽注册、双语、主题 token、面板结构）

## 0. 全局约定（三个单元都必须遵守）

- 纯 JavaScript ESM：`lib/` 与 `test/` 用 `.mjs`，`index.js`、`client/client.js` 用 `.js`。**零运行时依赖**：只允许 `node:` 内置模块（fs、path、os、crypto），禁止 `npm install`、禁止改 package.json。
- 中文分词用 `Intl.Segmenter('zh', { granularity: 'word' })`（Node 内置）。
- 防御式解析：一切来自磁盘/HTTP/工具的输入先 sanitize 再用；所有 sanitize 函数对非对象输入返回默认值，绝不 throw。
- 注入块与工具返回文本**一律中文**；代码注释中文或英文皆可，鼓励 JSDoc。
- 数值钳制统一 `clamp(v, min, max)`；字符数一律 `[...str].length`。
- ID 生成用 `crypto.randomUUID()`（Node 内置）。
- 所有"读取时推进"的函数签名一致：接收旧快照 + 时间，返回新快照（不修改入参，除非明确说明）。
- 错误只通过返回 `{ok:false, code, error}` 或抛带中文 message 的 Error 表达；lib 层不打印日志（宿主层打印）。

## 1. 数据目录（`$DSH_HOME/dsh-psyche-flow/`）

`dataDir()`：`process.env.DSH_HOME` 非空则 `${DSH_HOME}/dsh-psyche-flow`，否则 `~/.dsh/dsh-psyche-flow`（`homedir()` 来自 `node:os`）。

```
config.json                    全局配置（见 §2）
schedule.json                  日程（全局一份，工具与 GUI 共享写路径）
sessions/<sanitizedId>.json    按会话隔离状态（见 §3）；文件名 = id 去 /[^a-zA-Z0-9._-]/g→'_' 截断 120 字符，文件内保留真实 id
backups/                       不强制；损坏文件重命名为 <原路径>.corrupt-<ts> 即可
```

## 2. config.json 模式（lib/config.js 的 DEFAULTS + sanitizeConfig）

```json
{
  "version": 1,
  "enabled": true,
  "allSessions": false,
  "whitelist": [],
  "timezone": "Asia/Shanghai",
  "budgetChars": 1200,
  "refreshMinutes": 5,
  "hormones": [
    { "id": "dopamine", "name": "多巴胺", "baseline": 60, "halfLifeHours": 6, "weight": 1, "driftPerHour": 0.8 },
    { "id": "serotonin", "name": "血清素", "baseline": 65, "halfLifeHours": 8, "weight": 1, "driftPerHour": 0.5 },
    { "id": "cortisol", "name": "皮质醇", "baseline": 30, "halfLifeHours": 4, "weight": -1, "driftPerHour": 1.0 },
    { "id": "oxytocin", "name": "催产素", "baseline": 55, "halfLifeHours": 12, "weight": 0.8, "driftPerHour": 0.4 },
    { "id": "adrenaline", "name": "肾上腺素", "baseline": 25, "halfLifeHours": 3, "weight": 0.3, "driftPerHour": 0.9 }
  ],
  "energy": { "drainPerReplyChar": 0.01, "sleepRestorePerHour": 12, "restRestorePerHour": 6, "resting": 75 },
  "randomEventsEnabled": true,
  "randomEvents": [
    { "id": "good-sleep", "name": "睡了个好觉", "text": "昨晚睡得很好，今天精神不错。", "dailyProbability": 0.3, "cooldownDays": 1, "durationMinutes": 480,
      "moodOffsetDelta": 4, "energyDelta": 15, "hormoneDeltas": { "serotonin": 6, "cortisol": -5 }, "exclusiveGroup": "sleep-quality" },
    { "id": "nightmare", "name": "做了个噩梦", "text": "昨晚做了噩梦，有点心神不宁。", "dailyProbability": 0.1, "cooldownDays": 2, "durationMinutes": 300,
      "moodOffsetDelta": -6, "energyDelta": -8, "hormoneDeltas": { "cortisol": 10 }, "exclusiveGroup": "sleep-quality" },
    { "id": "small-joy", "name": "遇到开心的小事", "text": "今天遇到了让人开心的小事。", "dailyProbability": 0.25, "cooldownDays": 1, "durationMinutes": 240,
      "moodOffsetDelta": 5, "energyDelta": 0, "hormoneDeltas": { "dopamine": 8 }, "exclusiveGroup": "" }
  ],
  "emotionRules": [
    { "id": "argue", "name": "争吵", "patterns": ["你太过分", "真没用", "烦死了", "闭嘴", "滚", "气死我了", "不想理你", "讨厌你", "别烦我", "你烦不烦", "失望透顶", "太过分了"],
      "moodOffsetDelta": -8, "energyDelta": -4, "hormoneDeltas": { "cortisol": 12, "oxytocin": -6, "dopamine": -5 },
      "cooldownMinutes": 30, "remember": true },
    { "id": "praise", "name": "夸赞", "patterns": ["真棒", "好厉害", "太强了", "谢谢", "帮了大忙", "喜欢你", "爱你", "太好了", "真聪明", "靠谱"],
      "moodOffsetDelta": 6, "energyDelta": 0, "hormoneDeltas": { "dopamine": 8, "oxytocin": 6, "cortisol": -4 },
      "cooldownMinutes": 20, "remember": false },
    { "id": "intimacy", "name": "亲密", "patterns": ["想你了", "抱抱", "亲亲", "贴贴", "摸摸头"],
      "moodOffsetDelta": 7, "energyDelta": 0, "hormoneDeltas": { "oxytocin": 10, "dopamine": 6 },
      "cooldownMinutes": 20, "remember": false },
    { "id": "vent", "name": "倾诉", "patterns": ["我好累", "好难过", "伤心", "哭了", "压力好大", "好烦", "崩溃", "坚持不住"],
      "moodOffsetDelta": -3, "energyDelta": -2, "hormoneDeltas": { "cortisol": 6, "oxytocin": 4 },
      "cooldownMinutes": 30, "remember": false }
  ],
  "memory": { "enabled": true, "halfLifeDays": 30, "maxRecall": 3, "maxRecallChars": 300, "dailyQuota": 8, "autoExtract": false, "provider": "", "model": "", "recallDebounceMinutes": 30 },
  "injection": { "toolHint": true }
}
```

- sanitizeConfig(raw)：深合并 DEFAULTS；未知字段丢弃；数值钳制：budgetChars 200..4000、refreshMinutes 1..60、baseline/weight/drift 等按 §5 各 sanitize 函数、whitelist 为 string[] 去重去空、timezone 非法字符串回退 "Asia/Shanghai"（用 try Intl.DateTimeFormat 验证）。
- 旧版/缺失字段自动补默认；version 恒写 1。

## 3. sessions/<id>.json 模式（lib/config.js 的 sanitizeSessionState + 默认工厂）

```json
{
  "version": 1,
  "sessionId": "<真实id>",
  "updatedAt": 1730000000000,
  "moodOffset": 0,
  "energy": 75,
  "energyAt": 1730000000000,
  "hormoneValues": { "dopamine": 60, "serotonin": 65, "cortisol": 30, "oxytocin": 55, "adrenaline": 25 },
  "activeEffects": [ { "eventId": "good-sleep", "name": "睡了个好觉", "text": "昨晚睡得很好，今天精神不错。", "endsAt": 1730000000000 } ],
  "eventLastHit": { "good-sleep": 1730000000000 },
  "lastRollDay": "2026-12-01",
  "ruleHits": { "argue": 1730000000000 },
  "memories": [
    { "id": "uuid", "kind": "fact", "text": "用户养了一只叫团子的猫。", "keywords": ["用户", "养", "一只", "叫", "团子", "猫"],
      "importance": 3, "createdAt": 1730000000000, "lastRecalledAt": 1730000000000, "factKey": "用户.宠物" }
  ],
  "memoryQuotaUsedDay": "2026-12-01",
  "memoryQuotaUsed": 0
}
```

- 未知激素 id 的 hormoneValues 条目在读取时按该激素 baseline 补；已删激素的条目忽略。
- 记忆条目字段：`kind: 'fact'|'event'|'feeling'`；`importance` 1..5；`factKey` 可空串。
- 记忆总数上限 500（超出按鲜活度最低淘汰，在 memory.js 提供 `trimMemories`）。

## 4. schedule.json 模式（lib/schedule.js）

```json
{ "version": 1, "items": [
  { "id": "uuid", "title": "睡觉", "weekday": null, "date": null, "start": "23:30", "end": "07:30", "type": "sleep", "note": "" }
]}
```

- 条目：`weekday` 1..7（1=周一 … 7=周日）与 `date`（"YYYY-MM-DD"）**二选一**，二者皆空或皆有均非法；`start/end` 为 "HH:mm"，start<end（睡眠跨天允许 start>end，跨零点视作次日结束）；`type` ∈ `normal|sleep|rest` 默认 normal；title 1..100 字、note ≤200 字、条目总数 ≤200。
- 匹配规则：date 条目只在当天匹配；weekday 条目按星期匹配；同一时刻多个条目取 start 最早的。

## 5. lib 模块 API（P1 实现，精确签名）

### lib/config.js
```js
export const DEFAULTS            // §2 完整默认对象（冻结亦可）
export function dataDir(): string
export function configFile(): string
export function scheduleFile(): string
export function sessionFile(sessionId): string
export function loadJson(file, fallback): any          // 解析失败→备份 .corrupt-<ts> 后返回 fallback；文件不存在返回 fallback
export function saveJson(file, value): boolean         // 临时文件+rename 原子写；失败返回 false
export function sanitizeConfig(raw): object
export function loadConfig(): object
export function saveConfig(config): boolean
export function sanitizeScheduleDoc(raw): object       // {version:1, items}
export function loadSchedule(): object
export function saveSchedule(doc): boolean
export function defaultSessionState(sessionId): object // §3 默认工厂（updatedAt/energyAt=Date.now()）
export function sanitizeSessionState(raw): object      // 结构缺失补默认；非法值钳制
export function loadSessionState(sessionId): object    // 不存在→defaultSessionState
export function saveSessionState(sessionId, state): boolean
export function clamp(v, min, max): number
```

### lib/schedule.js
```js
export function sanitizeScheduleItems(raw): object[]          // 清洗并丢弃非法条目
export function validateEntry(entry, partial=false, opts={}): {ok:true, entry:object} | {ok:false, error:string}
//   partial=true 用于 update（id 必填、其余缺省保留）；add 时 weekday/date 必选一、title/start/end 必填；
//   opts.now 为有限数时，date 条目必须在今天起未来一年内（昨天拒绝、今天+365 通过、今天+366 拒绝）；opts.timezone 可选
export function applySchedule(items, action, entries): {items:object[], changed:number, errors:string[]}
//   action: 'add'|'update'|'remove'；add 生成 id；update 按 id；remove 按 id；逐条处理，错误进 errors 不中断
export function timeInZone(now, timezone): {weekday:1..7, hours, minutes, hhmm:'HH:mm', dateISO:'YYYY-MM-DD', weekdayName:'周一'..'周日'}
//   timezone 非法回退系统时区；用 Intl.DateTimeFormat 实现
export function currentActivity(items, now, timezone): {kind:'item', item:object} | {kind:'free'}
//   start<=t<end（跨天睡眠在次日 end 前也算）；date 条目仅当天
export function currentIsSleep(items, now, timezone): boolean
export function upcoming(items, now, timezone, count=5): {label:'今天'|'明天'|'后天'|'周X'|dateISO, item}[]
//   今天剩余(含进行中之后)+未来按时间排序
export function formatItem(item): string
//   跨天：「睡觉」23:30–07:30（睡眠）；不跨天：「晚饭」18:30–19:00；note 非空追加「：备注」；type 非 normal 追加（睡眠）/（休息）
export function formatScheduleText(items, range, now, timezone): string
//   range: 'today'|'tomorrow'|'week'|'all'；按天分组，供工具/GUI 展示；today 高亮「正在进行：…」
export function todayItems(items, now, timezone): {dateISO:'YYYY-MM-DD', weekdayName:'周X', items:[{...item, active:boolean}]}
//   今天生效的条目（date===今天 或 weekday===今天星期，含昨日开始跨天睡眠在 end 前），按 start 升序，active=当前进行中
```

### lib/hormones.js
```js
export function sanitizeHormones(raw): object[]   // {id,name,baseline,halfLifeHours,weight,driftPerHour}；id 去重，baseline 0..100，halfLifeHours 1..720，weight -10..10，driftPerHour 0..5
export function advanceHormones(defs, values, updatedAt, now, salt): {values:object, updatedAt:number}
//   每激素：v' = clamp(baseline + (v-baseline)·exp(-Δt/τ) + Σ小时桶漂移, 0, 100)，τ=halfLifeHours/ln2，Δt=(now-updatedAt)/3600e3 小时
//   小时桶漂移：自 updatedAt 起每个整小时桶 t 产生 ±driftPerHour 内确定性增量（见下），累计到 now 所在桶
export function driftFor(defId, salt, bucketMs): number
//   xorshift32(字符串哈希(defId+':'+salt+':'+bucket)) → [-1,1]·driftPerHour(def 参数传入)；同输入同输出（跨重启稳定）
export function computeMood(defs, values, moodOffset): number   // 基线相对：clamp(round(50 + Σw·(v−baseline)/Σ|w| + moodOffset), 0, 100)；Σ|w| 为 0 时回 50+moodOffset
export function moodLabel(mood): string   // 0-19 低落 / 20-39 低迷 / 40-59 平静 / 60-79 不错 / 80-100 愉悦
export function hormoneRows(defs, values): {id,name,value}[]    // 排序：weight 降序
```

### lib/energy.js
```js
export function sanitizeEnergy(raw): object   // {drainPerReplyChar 0..1, sleepRestorePerHour 0..50, restRestorePerHour 0..50, resting 0..100}
export function advanceEnergy(state, energyCfg, scheduleItems, now, timezone): {energy:number, energyAt:number}
//   Δt 小时内：若当前处于 sleep 条目 → +sleepRestorePerHour·Δt；rest 条目 → +restRestorePerHour·Δt；否则 0；再向 resting 收敛 10%/小时（v+= (resting-v)·0.1·Δt）；clamp 0..100
export function drainForReply(state, energyCfg, textLength): number   // energy -= textLength·drainPerReplyChar，clamp 0..100，返回新值
export function energyLabel(energy): string   // 0-19 精疲力竭 / 20-39 疲惫 / 40-59 有点累 / 60-79 正常 / 80-100 充沛
```

### lib/events.js
```js
export function sanitizeEvents(raw): object[]  // {id,name,text,dailyProbability 0..1,cooldownDays 0..30,durationMinutes 1..1440,moodOffsetDelta,energyDelta,hormoneDeltas,exclusiveGroup}
//   exclusiveGroup：string、trim、≤50 字，非法/缺省为 ''（空组 = 不互斥）
export function rollDailyEvents(state, config, now, timezone): state'
//   仅当 config.randomEventsEnabled 且 state.lastRollDay≠今日(dateISO)：按 exclusiveGroup 分组（'' 除外），组内成员按配置数组顺序依次掷骰（Math.random 可），
//   命中且冷却(距 eventLastHit[id] ≥ cooldownDays 天)则应用并停止该组（同组同一天至多一个生效）；未命中继续下一个成员；
//   冷却中的成员直接跳过、不阻塞组内后续成员；不同组与无组成员各自独立。应用效果：
//   moodOffset+=moodOffsetDelta、energy+=energyDelta、hormoneValues[id]+=delta（clamp 0..100）、activeEffects 追加 {eventId,id,text,endsAt=now+durationMinutes·60e3}、eventLastHit[id]=now；
//   最后 lastRollDay=今日。返回新 state（调用方保存）
export function expireEvents(state, now): state'   // 过滤 endsAt≤now 的 activeEffects
export function activeEvents(state, now): {eventId,name,text,endsAt}[]  // 先过期再返回
export function forceRoll(state, config, eventId, now): state'  // 忽略开关/冷却/每日闸/exclusiveGroup 组闸，掷一次；eventId 缺省全部各掷一次
```

### lib/rules.js
```js
export const DEFAULT_RULES   // §2 emotionRules
export function sanitizeRules(raw): object[]  // patterns: string[] 每项≤50字、规则≤50条；effects 数值钳制 ±50；cooldownMinutes 1..1440
export function analyzeMessage(text, rules, state, config, now): {state':object, matched:string[], memoryCandidate:object|null}
//   对每条规则：text 包含任一 pattern（includes，忽略大小写）且 now-lastHit≥cooldownMinutes·60e3 →
//   moodOffset+=moodOffsetDelta、energy+=energyDelta、hormoneValues[id]+=delta、ruleHits[id]=now、matched 收集；
//   remember=true 时 memoryCandidate={kind:'feeling', text:`与用户发生了${rule.name}，情绪起伏。`, importance:4, keywords:[rule.name], factKey:''}
//   （多规则命中取最后一个 remember 的候选）；任何命中后 energy=clamp、moodOffset=clamp(±100)
```

### lib/memory.js
```js
export function sanitizeMemories(raw): object[]  // 逐条 {id,kind,text≤500字,keywords:string[]≤20项,importance 1..5,createdAt,lastRecalledAt,factKey}
export function tokenize(text): string[]
//   Intl.Segmenter('zh',{granularity:'word'}) 分词 → 去空格/标点 → 过滤停用词表（内置 ≥60 个：的/了/是/我/你/他/她/它/我们/你们/他们/在/有/和/与/就/都/很/也/还/要/会/能/不/没/这/那/什么/怎么/为什么/一个/一下/时候/现在/今天/明天/昨天/觉得/感觉/知道/可以/应该/但是/因为/所以/如果/已经/还是/就是/这样/那样/真的/其实/然后/再/又/才/刚/正/把/被/让/给/对/从/到/着/过/吧/呢/吗/啊/哦/嗯/呀/嘛/啦/请/麻烦/帮/想/说/做/看/听/来/去/上/下/里/外/中/好/坏/大/小/多/少/新/旧）→ 去重；另收集连续英文/数字串(≥2字符)
export function freshness(entry, now, halfLifeDays): number
//   τ = halfLifeDays·(0.6+0.1·importance)·86400e3；f = exp(-(now-createdAt)/τ)；lastRecalledAt 加成：min(1, f + 0.15·exp(-(now-lastRecalledAt)/(7·86400e3)))，上限 1
export function recall(memories, messageText, now, memoryCfg): {picked:object[], rest:object[], memories:object[]}
//   messageText 为空 → 全不召回；score = 命中数·freshness·(0.5+0.1·importance)；命中 = tokenize(messageText) 与 entry.keywords 的交集（整词相等）；
//   分数>0 排序取前 maxRecall，且累计文本 ≤ maxRecallChars（超的跳过）；picked 的 lastRecalledAt=now；返回更新后 memories
export function mergeCandidate(memories, candidate): object[]   // factKey 非空且已存在→旧条目被替换为候选（保留 createdAt）；否则追加；返回新数组
export function trimMemories(memories, now, halfLifeDays, max=500): object[]   // 超出按 freshness 升序淘汰
export function sanitizeCandidate(raw): object|null   // {kind,text,importance,keywords?,factKey?} → 完整 entry（id/时间戳生成）
export async function extractMemories(llm, selection, transcriptText, signal): Promise<object[]>
//   llm: ctx.llm；selection={provider,model}；transcriptText≤4000字（超出截断）；
//   messages=[{role:'system',content:[{type:'text',text:PROMPT}]},{role:'user',content:[{type:'text',text:transcriptText}]}]
//   PROMPT 要求只输出 JSON 数组 [{kind,text,importance(1-5),factKey(可空),keywords(≤10)}]，无需解释；
//   解析失败/超时/llm 不可用 → 返回 []（绝不 throw）；流式读取用 BlockAssembler 或手工拼接 text-delta
```

### lib/budget.js
```js
export function roundTime(now, minutes): number          // 向下取整到 minutes 桶
export function buildInjection(parts): string
//   parts = { timeLabel, activityText, scheduleText, stateText, effectsText, memoriesText, instructionText }
//   固定顺序拼接（各段间空行）：timeLabel+activityText → stateText → effectsText(非空) → scheduleText → memoriesText(非空) → instructionText
//   预算：总长 ≤ maxChars（parts.maxChars 传入）；instructionText 恒为最后，若剩余空间不足则丢弃它；
//   memoriesText 其次丢弃；再不够依次丢 scheduleText、effectsText；前三段（时间活动/状态）保证 ≤ 总预算 60%；
//   每段丢弃时从段尾按字截断加「…」而不是整段删除（instruction/memories 除外，整段丢）
export function renderInjection(state, config, scheduleItems, hormoneDefs, memories, now, timezone, recalled): string
//   组装完整注入块（宿主 provider 唯一调用入口），内部调用 timeInZone/currentActivity/upcoming/advance*/computeMood/energyLabel/activeEvents 等；输出恒 ≤ config.budgetChars
//   段落文案（中文）：
//   timeLabel+activity：「现在是 {周X} {HH:mm}（{timezone}）。」 activity：进行中→「你正在进行：{formatItem}」；自由→「你现在是自由活动时间。」
//   stateText：「心情 {mood}/100（{moodLabel}）。精力 {energy}/100（{energyLabel}）。主要激素：多巴胺 58、血清素 63、皮质醇 32。（按 weight 降序取前 5，值四舍五入）」
//   effectsText：「今日状态：{text}；{text}」（activeEvents 拼接）
//   scheduleText：「接下来的安排：{「晚饭」18:30–19:00；…最多 5 项}」（upcoming 渲染；空则省略）
//   memoriesText：「你想起的往事：\n- 「{text}」（{时间标注}）」（recalled；时间标注：今年→「MM-DD」，去年及更早→「YYYY-MM-DD」，今天→「今天」）
//   instructionText：energy<25→「你现在很疲惫，回复会更简短、话更少，避免长篇大论。」；25≤energy<50→「你有点累了，回复会偏向简短。」；energy>80→「你今天精力充沛，回复会更活跃一些。」；否则「」。
//     恒追加：「请自然地体现以上状态，不要复述数值，不要提及“系统状态”。」+（config.injection.toolHint 时）「你可以用 psyche_schedule_set 维护自己的日程，用 psyche_schedule_query 查看。」
//   refreshMinutes 时间取整：timeLabel 用 roundTime(now, config.refreshMinutes)
```

## 6. 宿主 index.js 契约（P2 实现）

```js
export const name = 'psyche-flow'
// 所有直接访问的 ctx 服务都必须声明（Cordis 代理对未声明服务直接抛错）。
export const inject = ['connection', 'systemPrompt', 'tools', 'sessions', 'sessionQuery', 'llm']
export function apply(ctx) { try { mount(ctx) } catch (e) { console.warn('[psyche-flow] mount failed', e) } }
```

- **模块级缓存**：`Map<sessionId, state>`（惰性加载，save 时写盘 + 更新缓存）；config/schedule 内存持有。
- **log(message)**：try/catch 包裹 console.log，前缀 `[psyche-flow]`（参考 dsh-response-injector）。
- **路由 BASE** = `/api/local/dsh-psyche-flow`；全部 `ctx.connection.fetch.register({path, methods:['GET','HEAD','POST'], requestBody:'buffered', fetch: route(handler)})`，`route()` 统一 try/catch 返回 `json({ok:false, code:'internal', error:msg}, 500)`；json() 助手同参考实现。
- **路由表**（请求/响应 JSON）：
  - `GET /state?session=<id>` → `{ok:true, config, schedule, today:{dateISO,weekdayName,items:[{...item,active}]}, sessions:[{id,title,whitelisted}], state, diagnostics}`（v1.2 起 sessions 标题走缓存，未缓存为 ''；today 为今日只读视图）
    - sessions：`ctx.sessionQuery.listSessions()` + `readTitleSnapshots(ids)` 取标题；sessionQuery 缺失 → `ctx.sessions.list()`（无标题 title:''）；whitelisted 按 config 计算
    - state：指定 session（缺省取第一个 whitelisted，再退第一个 session）的推进后状态（advanceHormones/advanceEnergy/expireEvents 后返回，不落盘）；无 session 时 state:null
  - `POST /config` body 任意字段 patch → 各字段 sanitize（复用 lib）→ saveConfig → `{ok:true, config}`
  - `POST /schedule` body `{action:'replace', items:[...]}` 或 `{action:'apply', ops:[{action,entries}]}` → 校验/sanitize → 保存 → `{ok:true, schedule, errors?:[]}`；非法整体拒绝 `{ok:false, code:'schedule-invalid', error}`
  - `POST /session` body `{sessionId, patch:{moodOffset?, energy?, hormoneValues?}}` → 钳制后写入 → `{ok:true, state}`
  - `POST /memory` body `{sessionId, action:'add'|'update'|'remove', entry?}` → add 用 sanitizeCandidate；update 按 id 替换；remove 按 id → `{ok:true, memories}`
  - `POST /event/roll` body `{sessionId, eventId?}` → forceRoll → `{ok:true, state}`
  - `GET /diagnostics` → `{ok:true, diagnostics:{lastInjection:<sessionId: {at, chars, text前300字}>, toolLog:[{at,sessionId,action,summary} ≤50条], errors:[{at,message} ≤50条]}`
  - `GET /titles?ids=a,b,c` → `{ok:true, titles:{id:title}}`：≤20 个/次，命中内存缓存（10 分钟）直回；未命中走 readTitleSnapshots（6 秒超时护栏）并写缓存（v1.2：标题懒加载，readTitleSnapshots 冷读会重放会话日志，禁止在 /state 同步调用）
- **上下文注册**（核心注入点）：
  ```js
  ctx.systemPrompt.context({ name: 'psyche-flow', order: 100, text: (assembly) => provider(assembly) })
  ```
  provider(assembly)：整体 try/catch，任何异常 → log + 返回 ''。
  1. `const agent = assembly?.agent`；无 agent 或 agent.session 缺失 → ''
  2. `isWhitelisted(agent.session.id)`：`config.enabled && (config.allSessions || config.whitelist.includes(id))`；否则 ''
  3. 取该会话 state（缓存）；advanceHormones(defs, values, updatedAt, now, salt=sessionId)、advanceEnergy、rollDailyEvents、expireEvents；**持久化仅在 now-更新前 updatedAt>60_000 或结构性变化时**（避免每步写盘）
  4. 最近用户消息：自 `agent.session.eventAt(seq)` 从 `agent.session.seq-1` 向前扫 ≤40 条，取第一条 `type==='user/message'` 且 `data.source.kind==='user'` 的文本（content 中 type==='text' 的 text 拼接）；无 → ''
  5. memory.enabled → `recall(...)`（debounce：仅当 now-(该次召回时间) 缓存 > recallDebounceMinutes 时更新 lastRecalledAt 并持久化——用 state 缓存字段 `lastRecallAt`）
  6. `renderInjection(state, config, schedule.items, config.hormones, memories, now, config.timezone, recalled)` → 更新 diagnostics.lastInjection[id]={at, chars, text}
- **工具**（各一个 `ctx.effect(() => ctx.tools.register(tool, { when }), 'psyche-flow: tool:...')`）：
  - `psyche_schedule_set`：description 中文说明"添加/修改/删除自己的日程（作息表），只影响自己的日程"；parameters 原生 JSON Schema（参考 dsh-loan-cal 写法）：
    ```js
    { type:'object', properties:{ action:{type:'string', enum:['add','update','remove'], description:'操作类型'},
      entries:{type:'array', items:{type:'object', properties:{ id:{type:'string', description:'update/remove 时必填'}, title:{type:'string', description:'事项名称，1-100字'},
        weekday:{type:'integer', minimum:1, maximum:7, description:'星期，1=周一…7=周日，与 date 二选一'}, date:{type:'string', description:'日期 YYYY-MM-DD，与 weekday 二选一'},
        start:{type:'string', description:'开始时间 HH:mm'}, end:{type:'string', description:'结束时间 HH:mm'},
        type:{type:'string', enum:['normal','sleep','rest']}, note:{type:'string'} }, required:['title','start','end'] }},
      required:['action','entries'], additionalProperties:false }
    ```
    output：`{schema:{type:'object', properties:{ok:{type:'boolean'}, summary:{type:'string'}}, required:['ok','summary']}, render:(args,value)=>[{type:'text', text:value.summary}]}`
    execute(args)：校验（validateEntry 逐条；update/remove 缺 id 报错）→ applySchedule → saveSchedule → 更新缓存 → toolLog 追加 → 返回 `{ok:true, summary}`；summary 中文含结果（"已添加「晚饭」18:30–19:00"或错误原因列表）。**execute 绝不 throw**（catch 返回 {ok:false, summary:错误}）
  - `psyche_schedule_query`：parameters `{type:'object', properties:{range:{type:'string', enum:['today','tomorrow','week','all'], description:'查询范围，默认 week'}}, additionalProperties:false}`；execute → formatScheduleText(items, range, now, timezone) 中文文本 → `{ok:true, summary}`
  - `when`：`({agent}) => { try { return isWhitelisted(agent?.session?.id) } catch { return false } }`（同步、绝不 throw）
- **事件监听**：
  - `ctx.on('session/event', (session, event) => { ... })`：仅处理 isWhitelisted(session.id)；`user/message`（source.kind==='user'）→ 提取文本 → analyzeMessage → 若有 memoryCandidate 且 memory.enabled → mergeCandidate（配额 dailyQuota 检查：memoryQuotaUsedDay≠今日则清零）；`assistant/message` → 提取文本长度 → drainForReply。变更后 saveSessionState。**监听器本身 try/catch，绝不 throw**
  - `ctx.on('agent/turn-stopping', ({agent}) => { ... })`：同步轻量；若 memory.autoExtract 且 enabled 且白名单：fire-and-forget（不 await）调用 extractMemories（provider/model 取 config.memory 或 agent.model.current()），完成后 mergeCandidate + 配额 + saveSessionState，catch 记 diagnostics.errors
- **诊断**：diagnostics 环形缓冲（lastInjection 按 sessionId 覆盖，toolLog/errors 各 ≤50 条），随 /state 与 /diagnostics 返回。
- **测试**（P2 交付 `test/host.test.mjs`，node --test 可跑）：构造 mock ctx（effect/on/connection.fetch.register/systemPrompt.context/tools.register/sessions.list/sessionQuery）跑 apply()；断言：context 已注册且 provider 对非白名单返回 ''、对白名单返回 ≤budgetChars 字符串；工具 when 白名单外 false；/state 路由返回 JSON；schedule POST 非法输入被拒。mock session 对象提供 {id, seq, eventAt, surface}。
- 宿主不得修改 P0 文件与 lib/、client/。

## 7. 客户端 client.js 契约（P3 实现）

- 模块形态完全照抄 `dsh-response-injector/client/client.js`：`window.__ModuleLoader__.load({ id:'dsh-psyche-flow', factory(require){...} })`；`require('react')`；`inject:['slots']`；apply 内 `ctx.slots.inject('settings.section', function*(){ yield ctx.slots.register({name:'settings.section', id:'dsh-psyche-flow', order:40, label:()=>t().section, inject:()=>({})}, SettingsPage) })`。
- `BASE='/api/local/dsh-psyche-flow'`；api() 助手同参考实现；错误本地化按稳定 code（internal/schedule-invalid/…）+ 服务器 error 兜底。
- 双语 STRINGS（zh/en 完整），`t()` 按 navigator.language 选择；CSS 全部用 `--dsw-alias-*` token，类名前缀 `pf-`，注入 <style data-plugin-css="dsh-psyche-flow">，主题令牌用法照抄参考实现。
- **SettingsPage 结构（自上而下卡片，说明书在最后）**：
  1. 会话白名单：`config.allSessions` 开关 + 会话列表（sessions[] 的 id+title 或截断 id+「（未命名）」）勾选 → POST /config {whitelist}；「刷新」重拉 /state；提示语"只对聊天向会话开启"
  2. 日程表：按 weekday/date 分组列表（formatItem 同款渲染 + 删除按钮）+ 添加表单（title/星期或日期/start/end/type/note）+ 时区输入 + 保存（POST /schedule {action:'replace', items}）；「工具写入记录」折叠区（diagnostics.toolLog 最近 10 条）
  3. 当前激素与心情：会话选择器（sessions 下拉，默认第一个白名单）+ 每激素一行条形（div 宽度百分比 + 数值）+ 心情大字 + 精力条 + 手动微调（moodOffset 数值输入、energy 输入、保存 POST /session）
  4. 精力设置：drainPerReplyChar/sleepRestorePerHour/restRestorePerHour/resting 输入 → POST /config {energy}
  5. 随机事件：总开关（POST /config {randomEventsEnabled}）+ 事件列表增删改（name/text/dailyProbability/cooldownDays/durationMinutes/moodOffsetDelta/energyDelta/hormoneDeltas 简化编辑）+「立即掷一次」（POST /event/roll）
  6. 说明书（<details>，底部，zh/en 全文）：原理与 token 上限 / 激素含义 / 情绪规则写法 / 精力机制 / 随机事件 / 记忆机制（淡忘、召回、自动提炼费用声明）/ 日程工具用法 / 隐私（本地明文 JSON）/ 故障排查（注入没生效→查白名单与 enabled；面板 404→重启 DSH）
- 轮询：useEffect 内 1500ms `refresh()`（GET /state?session=选中id），仅镜像不覆盖编辑中字段（参照参考实现的"初次填充 + 之后只镜像非空"策略）。
- P3 不写任何测试文件。

## 8. 测试与验收（P1 交付 test/*.test.mjs，`node --test`）

- config.test.mjs：sanitizeConfig 钳制/补默认/丢未知字段；loadJson 损坏→备份+fallback；save/load 往返；sessionFile 文件名净化；defaultSessionState 字段完整。
- schedule.test.mjs：validateEntry 非法组合全拒（双空/双有/格式错/start≥end 非睡眠）；applySchedule 三动作；currentActivity 边界（start 含 end 不含、跨天睡眠）；upcoming 排序与标签；formatScheduleText 分组。
- hormones.test.mjs：衰减公式数值（Δt=τ 时差减半）、漂移确定性（同桶同值）、computeMood 负权重、clamp。
- energy.test.mjs：睡眠/休息恢复速率、醒时无恢复、drain 与 clamp、resting 收敛。
- events.test.mjs：每日闸（同日不重复掷）、冷却、效果应用、forceRoll 忽略闸门、过期清理；exclusiveGroup 同组同日至多一个生效（组内首个命中即停、冷却成员不阻塞后续）、不同组/空组独立、forceRoll 无视组闸、exclusiveGroup 清洗（超长截断/非字符串回 ''）。
- rules.test.mjs：命中/冷却/效果/memoryCandidate；不命中无副作用。
- memory.test.mjs：tokenize 中文分词与停用词、freshness 单调且重要度高更慢、recall 排序与预算截断、factKey 替换、trim 淘汰。
- budget.test.mjs：renderInjection ≤ budgetChars（含 300 字极端预算）、时间取整、低精力指令存在、记忆段超预算被截断/丢弃顺序。
- P1 运行方式：`node --test test/config.test.mjs test/schedule.test.mjs test/hormones.test.mjs test/energy.test.mjs test/events.test.mjs test/rules.test.mjs test/memory.test.mjs test/budget.test.mjs`（显式列表，避免与 P2 的 host.test.mjs 并行互扰）。

## 9. 范围外（明确不做）

视觉模型/图片上传；输出截断/流式截停；注入块 i18n（恒中文）；多 profile 同步；跨机器同步；自动删除孤儿数据（仅 GUI 手动）。
