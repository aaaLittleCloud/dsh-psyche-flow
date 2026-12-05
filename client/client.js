/**
 * dsh-psyche-flow — client half.
 *
 * Settings panel with six cards plus a shared session picker, manual at the
 * bottom:
 *   1. Session whitelist   — multi-select dropdown, max 10 sessions
 *      Session picker      — shared selector driving the cards below
 *   2. Emotions            — emotion bars, primary emotion, sleepiness,
 *                            decay-rate settings, tweaks / reset
 *   3. Schedule            — read-only today view + tool-write log
 *   4. Persona             — per-session persona text + injection switch
 *   5. Memory              — per-session memory list & editor
 *   6. Random events       — master switch, accordion event editor,
 *                            cron fields
 *   7. Manual              — zh/en full text
 *
 * Data flow follows the host reference client: the mount fetch seeds the
 * editable drafts, the 1500 ms poll only mirrors server values for fields
 * that are not currently being edited, and every successful write refreshes
 * immediately. Host errors travel as stable codes (internal,
 * schedule-invalid) and are localized here; the server text is the fallback.
 *
 * All styling uses the app's own `--dsw-alias-*` theme tokens and the `pf-`
 * class prefix. Pure JavaScript, no build step, no npm dependencies.
 *
 * @module dsh-psyche-flow/client
 */

window.__ModuleLoader__.load({
  id: 'dsh-psyche-flow',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useRef, useState } = React

    const BASE = '/api/local/dsh-psyche-flow'

    /** Module-level snapshot cache: reopening Settings renders the last
     * known data instantly while a background fetch refreshes it. */
    let cachedBody = null

    /** Hard cap on whitelisted sessions shown in the panel. */
    const MAX_WHITELIST = 10

    /** Default persona (mirrors the lib default); shown as the placeholder. */
    const DEFAULT_PERSONA = '你是一个真诚平和的伙伴，说话自然简洁，有自己的作息和情绪，随时间和对话自然流露。'

    /* ------------------------------------------------------------- helpers */

    const clamp = (v, min, max) => Math.min(max, Math.max(min, v))

    /** Coerce a raw value to a finite number inside [min, max]. */
    function toNum(value, fallback, min = -Infinity, max = Infinity) {
      const n = Number(value)
      if (!Number.isFinite(n)) return fallback
      return clamp(n, min, max)
    }

    function newId() {
      if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return crypto.randomUUID()
      }
      return `ev-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
    }

    const pad2 = (n) => String(n).padStart(2, '0')

    /** Compact MM-DD label for history/preview rows. */
    function fmtMd(ts) {
      const d = new Date(ts)
      if (Number.isNaN(d.getTime())) return '--'
      return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
    }

    /** MM-DD HH:mm label (cooldown/history rows). */
    function fmtMdHm(ts) {
      const d = new Date(ts)
      if (Number.isNaN(d.getTime())) return '--'
      return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
    }

    /** Whole days between a YYYY-MM-DD day and today (≥0). */
    function daysAgoOf(dayISO) {
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dayISO ?? ''))
      if (m === null) return 0
      const target = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
      const now = new Date()
      const today = new Date(now.getFullYear(), now.getMonth(), now.getDate())
      return Math.max(0, Math.round((today.getTime() - target.getTime()) / 86400000))
    }

    /** Vividness (0..100) of one episode: host-provided value wins; missing
     * values are computed locally from the forget curve. */
    function episodicVividnessOf(ep, episodicCfg) {
      if (ep !== null && typeof ep === 'object' && typeof ep.vividness === 'number' && Number.isFinite(ep.vividness)) {
        return Math.round(clamp(ep.vividness, 0, 100))
      }
      const cfg = episodicCfg !== null && typeof episodicCfg === 'object' ? episodicCfg : {}
      const orig = Number(ep?.origChars) || 0
      const tau = Number(cfg.tauDays) || 30
      const maxDay = Number(cfg.maxDayChars) || 2000
      const n = daysAgoOf(typeof ep?.dayISO === 'string' ? ep.dayISO : '')
      const ratio = Math.max(Number(cfg.minRatio) || 0.1, Math.exp(-n / tau))
      const budget = clamp(Math.round(orig * ratio), 100, maxDay)
      const textLen = [...String(ep?.text ?? '')].length
      if (budget <= 0 || textLen === 0) return 0
      return Math.min(100, Math.round((textLen / budget) * 100))
    }

    function fmtTime(ts) {
      const d = new Date(ts)
      if (Number.isNaN(d.getTime())) return '--'
      return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
    }

    /** V2 emotion system: the eight categories in canonical order. */
    const EMOTION_IDS = ['joy', 'sadness', 'anger', 'calm', 'fear', 'disgust', 'surprise', 'contempt']

    /** Localized display name for one emotion id. */
    function emotionName(copy, id) {
      const index = EMOTION_IDS.indexOf(id)
      return index >= 0 ? copy.emotionNames[index] : id
    }

    /** Compact relative time for the "last mood update" line. */
    function relativeTime(ts, copy) {
      const diff = Date.now() - ts
      if (diff < 60000) return copy.relJustNow // 负 diff（测试模式改回真实时间后的"未来"时间戳）同样显示"刚刚"
      const mins = Math.floor(diff / 60000)
      if (mins < 60) return copy.relMinutes(mins)
      const hours = Math.floor(mins / 60)
      if (hours < 24) return copy.relHours(hours)
      return copy.relDays(Math.floor(hours / 24))
    }

    function energyLabelOf(copy, value) {
      if (value < 20) return copy.energyLabels[0]
      if (value < 40) return copy.energyLabels[1]
      if (value < 60) return copy.energyLabels[2]
      if (value < 80) return copy.energyLabels[3]
      return copy.energyLabels[4]
    }

    /** Race a promise against a timeout; rejects with a plain Error. */
    function withTimeout(promise, ms) {
      return Promise.race([promise, new Promise((resolve, reject) => { setTimeout(() => reject(new Error('timeout')), ms) })])
    }

    /** Session display label: the title when present, else a short id;
     * long labels are truncated and the full text rides in `title`. */
    function sessionRowLabel(session) {
      const id = String(session.id ?? '')
      const rawTitle = typeof session.title === 'string' && session.title.trim() !== '' ? session.title.trim() : ''
      const full = rawTitle !== '' ? rawTitle : id
      const chars = [...full]
      return { text: chars.length > 28 ? `${chars.slice(0, 27).join('')}…` : full, title: full }
    }

    /** First whitelisted session (else the first session) for a /state body. */
    function pickSessionId(body) {
      const list = Array.isArray(body?.sessions) ? body.sessions : []
      let chosen = typeof body?.state?.sessionId === 'string' && body.state.sessionId !== '' ? body.state.sessionId : ''
      if (chosen === '') {
        const whitelisted = list.filter((s) => s.whitelisted === true)
        if (whitelisted.length > 0) chosen = whitelisted[0].id
        else if (list.length > 0) chosen = list[0].id
      }
      return chosen
    }

    function toEnergyForm(raw) {
      const e = raw !== null && typeof raw === 'object' ? raw : {}
      return {
        drainPerReplyChar: String(e.drainPerReplyChar ?? 0.01),
        idlePerHour: String(e.idlePerHour ?? 0.5),
      }
    }

    /** Fallback half-life hours per emotion (mirrors lib defaults; calm is
     * the remainder baseline and never decays). */
    const DEFAULT_HALF_LIFE = { surprise: 1, anger: 2, fear: 3, disgust: 4, contempt: 5, joy: 6, sadness: 8 }

    /** Activity types edited in the sleepiness card (positive = sleepier). */
    const ACT_RATE_IDS = ['sleep', 'rest', 'work', 'sport', 'social', 'leisure', 'normal']
    const ACT_RATE_FALLBACK = { sleep: -12, rest: -6, work: 6, sport: 8, social: 3, leisure: 2, normal: 0 }

    function toActRateForm(rawList) {
      const list = Array.isArray(rawList) ? rawList : []
      const form = {}
      for (const id of ACT_RATE_IDS) {
        const t = list.find((x) => x !== null && typeof x === 'object' && x.id === id)
        const v = t !== undefined ? Number(t.sleepinessPerHour) : NaN
        form[id] = String(Number.isFinite(v) ? v : ACT_RATE_FALLBACK[id])
      }
      return form
    }

    function toDecayForm(rawCategories) {
      const list = Array.isArray(rawCategories) ? rawCategories : []
      const form = {}
      for (const id of EMOTION_IDS) {
        if (id === 'calm') continue
        const cat = list.find((c) => c !== null && typeof c === 'object' && c.id === id)
        const v = cat !== undefined ? Number(cat.halfLifeHours) : NaN
        form[id] = String(Number.isFinite(v) && v > 0 ? v : DEFAULT_HALF_LIFE[id])
      }
      return form
    }

    function toSessionForm(st) {
      const s = st !== null && typeof st === 'object' ? st : {}
      const raw = Number(s.sleepiness)
      return { sleepiness: String(Math.round(clamp(Number.isFinite(raw) ? raw : 0, 0, 100))) }
    }

    /** Seven slider percentages (calm excluded — it fills the remainder). */
    function toEmotionForm(st) {
      const src = st !== null && typeof st === 'object' && st.emotions !== null && typeof st.emotions === 'object' ? st.emotions : {}
      const form = {}
      for (const id of EMOTION_IDS) {
        if (id === 'calm') continue
        const v = Number(src[id])
        form[id] = String(Math.round(clamp(Number.isFinite(v) ? v : 0, 0, 1) * 100))
      }
      return form
    }

    function toEventDraft(ev) {
      const source = ev !== null && typeof ev === 'object' ? ev : {}
      const deltas = source.emotionDeltas !== null && typeof source.emotionDeltas === 'object' && !Array.isArray(source.emotionDeltas) ? source.emotionDeltas : {}
      return {
        id: typeof source.id === 'string' && source.id !== '' ? source.id : newId(),
        name: typeof source.name === 'string' ? source.name : '',
        text: typeof source.text === 'string' ? source.text : '',
        exclusiveGroup: typeof source.exclusiveGroup === 'string' ? source.exclusiveGroup : '',
        cron: typeof source.cron === 'string' && source.cron.trim() !== '' ? source.cron.trim() : '0 9 * * *',
        probability: String(source.probability ?? 0.5),
        cooldownDays: String(source.cooldownDays ?? 1),
        durationMinutes: String(source.durationMinutes ?? 60),
        // The host stores sleepinessDelta directly (positive = sleepier).
        sleepinessDelta: String(Number(source.sleepinessDelta) || 0),
        // emotionDeltas is stored as fractions (−0.5..0.5); the editor uses
        // percentage points (−50..50), so seeding converts, no sign flip.
        emotionRows: Object.keys(deltas).map((id) => ({ id, delta: String(Math.round((Number(deltas[id]) || 0) * 100)) })),
      }
    }

    /* -------------------------------------------------------------- strings */

    const STRINGS = {
      zh: {
        section: '心灵流动',
        loading: '加载中…',
        loadFailed: '无法加载插件数据。请确认插件已启用并重启 DSH，然后刷新本页。',
        saved: '已保存。',
        refresh: '刷新',
        refreshedLabel: '已刷新',
        injectionPreviewTitle: '注入预览',
        previewEmpty: '该会话暂无注入（刚启用或尚未对话时为空）。',
        previewMeta: (n, budget, time) => `${n} 字 · 预算 ${budget} · 时间 ${time}`,
        moodHistoryTitle: '心情历史',
        eventPreviewTitle: '掷骰预告',
        eventPreviewOff: '随机事件已关闭。',
        eventPreviewEmpty: '未来 24 小时无匹配。',
        eventPreviewCooldown: (label) => `冷却中（至 ${label}）`,
        memoryTitle: '记忆',
        memorySearch: '搜索记忆…',
        memoryAdd: '添加',
        memoryEdit: '编辑',
        memoryDelete: '删除',
        memoryDeleteConfirm: '确认删除',
        memoryEmpty: '暂无记忆。',
        memoryText: '记忆文本',
        memoryImportanceLabel: '重要度（1–5）',
        memoryKeywords: '关键词（逗号分隔）',
        memoryImportance: (n) => `重要度 ★${n}`,
        memoryCreated: (md) => `创建 ${md}`,
        memoryRecalledAt: (md) => `上次想起 ${md}`,
        memoryRecalledBadge: '上次想起',
        memorySave: '保存记忆',
        memoryCancel: '取消',
        memoryTooMany: (shown, total) => `仅显示前 ${shown} 条（共 ${total} 条）`,
        memRequiredError: '记忆文本为必填。',
        episodicTitle: '情节记忆',
        episodicEmpty: '暂无情节记忆。',
        episodicVividness: (n) => `鲜活度 ${n}%`,
        emotionSumError: '七类情绪之和不能超过 100%',
        dataTitle: '数据',
        dataExport: '导出数据',
        dataImport: '导入数据',
        dataImportConfirm: '确认导入（将覆盖当前数据，自动备份）',
        dataImportHint: '导入将覆盖当前全部数据，旧数据会自动备份。',
        dataCancel: '取消',
        dataExportDone: '已导出。',
        dataImportDone: '导入成功。',
        dataImportError: '文件不是有效的 JSON。',
        remove: '删除',
        addEvent: '＋ 添加事件',
        saveEvents: '保存事件',
        unnamedEvent: '未命名事件',
        pickSession: '选择会话',
        switchHint: (label) => `切换至「${label}」后，情绪、困倦感与记忆将按新会话显示与记录。确认切换？`,
        switchConfirm: '确认切换',
        switchCancel: '取消',
        whitelistTitle: '会话白名单',
        clearAll: '清空',
        wlSelected: (n) => `已选择 ${n} 个，点击修改`,
        wlMaxHint: '最多选择 10 个会话',
        wlPickHint: '请先在「会话白名单」中选择要记录变量的会话',
        wlConfirm: '确认修改',
        wlConfirmHint: '确认后，所选会话将开始记录情绪、困倦感与记忆。',
        noSessions: '暂未发现会话。',
        personaTitle: '人格设定',
        personaHint: '留空使用全局默认人格。',
        personaEnabledLabel: '启用人格注入',
        savePersona: '保存人格',
        todayScheduleTitle: '日程表',
        nowBadge: (hhmm) => `现在 ${hhmm}`,
        nowFree: '现在是自由活动时间。',
        nowNext: (label, start, title) => `下一项：${label !== '' ? `${label} ` : ''}${start} ${title}`,
        todayEmptyRelax: '今天没有安排，享受空闲时光。',
        itemActiveBadge: '正在进行',
        subBadge: '专属',
        scheduleHint: '专属日程由 AI 用 psyche_schedule_set 写入本会话；主日程全局共享，仅在你明确要求时由 AI 修改。',
        sessionMindTitle: '情绪',
        emotionNames: ['愉悦', '悲伤', '愤怒', '平静', '恐惧', '厌恶', '惊讶', '轻蔑'],
        primaryEmotionLabel: '主情绪',
        moodUpdate: (time, reason) => `上次心情更新：${time}${reason !== '' ? ` · ${reason}` : ''}`,
        moodUpdateNone: '暂无',
        relJustNow: '刚刚',
        relMinutes: (n) => `${n} 分钟前`,
        relHours: (n) => `${n} 小时前`,
        relDays: (n) => `${n} 天前`,
        emotionAdjustTitle: '情绪设置',
        saveEmotions: '保存情绪',
        resetEmotionsLabel: '重置为基线',
        decayTitle: '情绪保持时长（小时）',
        decayHint: '数值越大，这种情绪保持越久；越小消退越快。',
        saveDecay: '保存',
        energyPrefix: '困倦感',
        energyAdjust: '困倦感（0–100）',
        save: '保存',
        sleepinessTitle: '困倦感设置',
        noState: '所选会话暂无状态。',
        energyLabels: ['精神饱满', '清醒', '有点困', '困倦', '困得不行'],
        calmRemainder: (n) => `平静 = ${n}%`,
        fieldDrain: '回复消耗速率（回复越长越困）',
        fieldIdle: '空闲增长速率（每小时）',
        actRateTitle: '活动速率',
        actRateHint: '正向=更困',
        actRateNames: ['睡眠', '休息', '工作', '运动', '社交', '娱乐', '其他'],
        eventsTitle: '随机事件',
        eventsEnabled: '启用随机事件',
        eventsEmpty: '暂无事件。',
        eventsEditor: '编辑事件列表',
        evName: '名称',
        evText: '文本',
        evCron: '触发时间（cron）',
        cronLabels: ['分钟', '小时', '星期', '日期', '月份'],
        cronInvalidHint: 'cron 无效：分钟 0-59、小时 0-23、星期 1-7（1=周一）、日期 1-31、月份 1-12；支持 *、单值、逗号列表、范围与步进（*/n 或 a-b/n）；星期与日期/月份只能设置一侧。',
        evGroupProbError: (g) => `互斥组「${g}」概率总和超过 1`,
        evCronConsistencyError: (g) => `互斥组「${g}」内事件的定时必须一致（cron 相同）`,
        evRequiredError: (list) => `第 ${list} 行：名称与文本为必填。`,
        evCronProbability: '概率（0–1）',
        evProbShort: '概率',
        evCooldown: '冷却天数（0–30）',
        evDuration: '持续分钟（1–1440）',
        evSleepinessDelta: '困倦增量（正向=更困）',
        evEmotions: '情绪影响',
        evEmotionDelta: '增量（百分点）',
        addEmotionLabel: '＋ 添加情绪影响',
        evExclusiveGroup: '互斥组',
        evExclusivePlaceholder: '留空 = 不互斥；同组事件同一时刻只会发生一个，且定时（cron）必须一致（例：睡了个好觉 与 做了个噩梦 填同一组名）',
        errors: {
          internal: '插件内部错误。',
          'schedule-invalid': '日程数据无效：请检查星期/日期二选一、时间格式与标题填写。',
          network: '网络错误，请检查连接。',
        },
        manualTitle: '说明书',
        manual: [
          {
            title: '一、这是什么',
            lines: [
              '给白名单会话里的 AI 赋予「会累、会开心、有作息」的人格：它的情绪、困倦感与日程会随时间自然变化，并体现在每一次回复的语气里。',
              '所有状态只存在本机、不联网；你随时可以在面板里查看或关掉。',
              '会话选择区以下的设置（情绪、困倦、人格、事件、情绪保持时长等）均按会话独立保存；全局仅保留白名单、时区、预算、记忆、主日程与全局默认人格。',
            ],
          },
          {
            title: '二、快速上手（三步）',
            lines: [
              '① 在「会话白名单」勾选想记录的会话（最多 10 个，点「确认修改」生效）。',
              '② 在会话选择区选一个会话，再打开「情绪」「日程表」「人格设定」等卡查看状态。',
              '③ 正常聊天：每轮对话结束后，AI 会自行回看对话并调整情绪。',
            ],
          },
          {
            title: '三、人格设定',
            lines: [
              '每个会话都可以单独设定人格：在「人格设定」卡里写（例如：温柔耐心的伙伴），留空则使用全局默认人格（输入框灰色提示文字即默认）。',
              '它只在白名单会话中生效，出现在状态信息的最开头，影响 AI 的说话方式与情绪表达。',
              '人格注入可以关闭，避免与其他人格插件冲突（开关在「人格设定」卡里）。',
              '全局默认人格只能让 AI 修改：对白名单会话说「把我的人格改成…」，AI 会用 psyche_config_set 写入。',
            ],
          },
          {
            title: '四、情绪是什么',
            lines: [
              '情绪是 8 种心情的百分比（愉悦、悲伤、愤怒、平静、恐惧、厌恶、惊讶、轻蔑），加起来永远是 100%，不会爆炸也不会归零。',
              '没有新刺激时，情绪会慢慢回到「平静」；不同情绪恢复速度不同（惊讶最快、悲伤最慢）。',
              '每轮对话结束后，AI 会自己回看聊天内容调整情绪，并写一句「缘由」说明为什么（面板「上次心情更新」可见）。',
              '调整失败时自动跳过、情绪保持不变；此功能可在配置里关闭（会调用模型，产生少量费用）。',
              '手动调整用滑动条，平静自动补足剩余百分比。',
              '其余 7 类情绪可单独设置保持时长（小时），数值越大保持越久；平静为基线，不衰减——在「情绪设置」折叠区里改。',
            ],
          },
          {
            title: '五、困倦感',
            lines: [
              '困倦感是单一变量：0 = 完全清醒，100 = 困到极限，默认 0。',
              '困倦只增不减：空闲时每小时缓慢增加、回复增加、工作/运动等增加更多；只有睡眠/休息类日程会让它减少。',
              '各类活动速率可在困倦感设置里调整（正向=更困，负向=恢复）。',
              '软引导按困倦感每 10 分一档（0-9 精神饱满 … 90+ 困得睁不开眼），困倦越高回复越简短。',
            ],
          },
          {
            title: '六、日程与类型',
            lines: [
              '日程分「主日程」（全局共享，所有会话都一样）与「专属日程」（只属于当前会话，面板里带「专属」徽标）。',
              '面板里的「日程表」是只读的，最上面「现在」那一行会跟着时间走，进行中的事项会高亮。',
              '想改日程？直接对 AI 说，例如：「帮我把健身加到每周一、三、五 20:00」；AI 会用工具批量写入（专属日程），支持未来一年内的任意日期和每周循环。',
              '每条日程都有一个类型（睡眠、休息、工作、运动、社交、娱乐、其他），类型决定这段时间的困倦与情绪：运动 → 更累但更开心；工作 → 平静下降；睡眠/休息 → 恢复并回归平静。',
              'AI 也能帮你改设置：直接对白名单会话说「把情绪更新关掉」「把我的人格改成…」，AI 会用 psyche_config_set 修改（会话白名单本身只能在面板改）。它还能帮你查找本会话的聊天记录（如问「我之前说过什么关于…？」）。',
            ],
          },
          {
            title: '七、随机事件（定时掷骰）',
            lines: [
              '事件按 cron 定时「掷骰」：cron 决定什么时候掷，概率决定掷中才发生。',
              '五个字段顺序是 分钟 小时 星期 日期 月份；星期与日期/月份互斥，只能设置一侧。例：每天 9 点 = 0 9 * * *，工作日 9 点 = 0 9 1-5 * *。',
              '同一互斥组的事件不会同时发生：组内概率之和不能超过 1，且定时（cron）必须完全一致。',
              '不会配置时，直接告诉 AI 想要的效果，由它代写。',
            ],
          },
          {
            title: '八、记忆',
            lines: [
              'AI 会记住对话里重要的事，时间越久记忆越模糊，但不会因为聊天太长而把重要的事挤掉。',
              '在「记忆」卡按会话检视、搜索、添加、编辑、删除。',
              '情节记忆按天压缩对话成事件记忆，越久越简短；当天无对话不生成；命中关键词时注入更完整的细节。',
            ],
          },
          {
            title: '九、白名单与数据',
            lines: [
              '只有勾选（并确认）的会话才会注入状态、记录变量；取消勾选后该会话停止更新，历史数据保留。',
              '会话内可发 `/psyche off` 临时关闭注入（该会话不再注入、不再更新），`/psyche on` 恢复（`/psyche auto` 等同 on）；直接发 `/psyche` 查看当前状态。',
              '所有数据保存在本机 $DSH_HOME/dsh-psyche-flow/ 目录下，是明文 JSON 文件，请勿存放敏感信息。',
              '归档的会话不会出现在列表里。',
            ],
          },
          {
            title: '十、常见问题',
            lines: [
              '状态没注入：检查白名单是否勾选并确认、插件是否启用。',
              '情绪或日程没变化：等当前这轮对话结束（AI 在每轮结束后才更新）。',
              '面板空白：升级插件后需要重启 DSH。',
              '想彻底停用：取消所有勾选并确认。',
            ],
          },
        ],
      },
      en: {
        section: 'Psyche flow',
        loading: 'Loading…',
        loadFailed: 'Cannot load plugin data. Make sure the plugin is enabled, restart DSH, then refresh this page.',
        saved: 'Saved.',
        refresh: 'Refresh',
        refreshedLabel: 'Refreshed',
        injectionPreviewTitle: 'Injection preview',
        previewEmpty: 'No injection for this session yet (it appears after the first turn).',
        previewMeta: (n, budget, time) => `${n} chars · budget ${budget} · ${time}`,
        moodHistoryTitle: 'Mood history',
        eventPreviewTitle: 'Dice roll preview',
        eventPreviewOff: 'Random events are disabled.',
        eventPreviewEmpty: 'No matches in the next 24 hours.',
        eventPreviewCooldown: (label) => `on cooldown (until ${label})`,
        memoryTitle: 'Memory',
        memorySearch: 'Search memories…',
        memoryAdd: 'Add',
        memoryEdit: 'Edit',
        memoryDelete: 'Delete',
        memoryDeleteConfirm: 'Confirm delete',
        memoryEmpty: 'No memories yet.',
        memoryText: 'Memory text',
        memoryImportanceLabel: 'Importance (1–5)',
        memoryKeywords: 'Keywords (comma-separated)',
        memoryImportance: (n) => `Importance ★${n}`,
        memoryCreated: (md) => `created ${md}`,
        memoryRecalledAt: (md) => `last recalled ${md}`,
        memoryRecalledBadge: 'Last recall',
        memorySave: 'Save memory',
        memoryCancel: 'Cancel',
        memoryTooMany: (shown, total) => `Showing first ${shown} of ${total}`,
        memRequiredError: 'Memory text is required.',
        episodicTitle: 'Episodic memory',
        episodicEmpty: 'No episodic memories yet.',
        episodicVividness: (n) => `vividness ${n}%`,
        emotionSumError: 'The seven emotions cannot sum above 100%.',
        dataTitle: 'Data',
        dataExport: 'Export data',
        dataImport: 'Import data',
        dataImportConfirm: 'Confirm import (overwrites current data, auto-backup)',
        dataImportHint: 'Importing overwrites all current data; the old data is backed up automatically.',
        dataCancel: 'Cancel',
        dataExportDone: 'Exported.',
        dataImportDone: 'Import complete.',
        dataImportError: 'The file is not valid JSON.',
        remove: 'Remove',
        addEvent: '＋ Add event',
        saveEvents: 'Save events',
        unnamedEvent: 'Unnamed event',
        pickSession: 'Select session',
        switchHint: (label) => `After switching to "${label}", emotions, sleepiness and memories follow the new session. Confirm?`,
        switchConfirm: 'Confirm switch',
        switchCancel: 'Cancel',
        whitelistTitle: 'Session whitelist',
        clearAll: 'Clear',
        wlSelected: (n) => `${n} selected, click to edit`,
        wlMaxHint: 'At most 10 sessions can be selected.',
        wlPickHint: 'Pick the sessions to track in "Session whitelist" first.',
        wlConfirm: 'Confirm changes',
        wlConfirmHint: 'After confirming, the selected sessions start recording emotions, sleepiness and memories.',
        noSessions: 'No sessions found.',
        personaTitle: 'Persona',
        personaHint: 'Leave blank to use the global default persona.',
        personaEnabledLabel: 'Enable persona injection',
        savePersona: 'Save persona',
        todayScheduleTitle: 'Schedule',
        nowBadge: (hhmm) => `Now ${hhmm}`,
        nowFree: 'Free time now.',
        nowNext: (label, start, title) => `Next: ${label !== '' ? `${label} ` : ''}${start} ${title}`,
        todayEmptyRelax: 'Nothing planned today — enjoy the free time.',
        itemActiveBadge: 'Now',
        subBadge: 'Exclusive',
        scheduleHint: 'Exclusive entries are written by the AI via psyche_schedule_set for this session; the master schedule is shared globally and changed by the AI only on your explicit request.',
        sessionMindTitle: 'Emotions',
        emotionNames: ['Joy', 'Sadness', 'Anger', 'Calm', 'Fear', 'Disgust', 'Surprise', 'Contempt'],
        primaryEmotionLabel: 'Primary emotion',
        moodUpdate: (time, reason) => `Last mood update: ${time}${reason !== '' ? ` · ${reason}` : ''}`,
        moodUpdateNone: 'None',
        relJustNow: 'Just now',
        relMinutes: (n) => `${n} min ago`,
        relHours: (n) => `${n} h ago`,
        relDays: (n) => `${n} d ago`,
        emotionAdjustTitle: 'Emotion settings',
        saveEmotions: 'Save emotions',
        resetEmotionsLabel: 'Reset to baseline',
        decayTitle: 'Emotion duration (hours)',
        decayHint: 'The larger the value, the longer this emotion persists; the smaller, the faster it fades.',
        saveDecay: 'Save decay rates',
        energyPrefix: 'Sleepiness',
        energyAdjust: 'Sleepiness (0–100)',
        save: 'Save',
        sleepinessTitle: 'Sleepiness settings',
        noState: 'No state for the selected session.',
        energyLabels: ['Wide awake', 'Alert', 'A bit drowsy', 'Sleepy', 'Struggling to stay awake'],
        calmRemainder: (n) => `Calm = ${n}%`,
        fieldDrain: 'Reply drain rate (longer replies make you sleepier)',
        fieldIdle: 'Idle increase per hour',
        actRateTitle: 'Activity rates',
        actRateHint: 'positive = sleepier',
        actRateNames: ['Sleep', 'Rest', 'Work', 'Sport', 'Social', 'Leisure', 'Other'],
        eventsTitle: 'Random events',
        eventsEnabled: 'Enable random events',
        eventsEmpty: 'No events.',
        eventsEditor: 'Edit event list',
        evName: 'Name',
        evText: 'Text',
        evCron: 'Trigger time (cron)',
        cronLabels: ['Min', 'Hour', 'Weekday', 'Day', 'Month'],
        cronInvalidHint: 'Invalid cron: minute 0-59, hour 0-23, weekday 1-7 (1=Mon), day 1-31, month 1-12; supports *, single values, comma lists, ranges and steps (*/n or a-b/n); weekday and day/month are mutually exclusive — set only one side.',
        evGroupProbError: (g) => `Exclusive group "${g}" has probabilities summing above 1`,
        evCronConsistencyError: (g) => `Events in exclusive group "${g}" must share the same cron`,
        evRequiredError: (list) => `Row ${list}: name and text are required.`,
        evCronProbability: 'Probability (0–1)',
        evProbShort: 'Probability',
        evCooldown: 'Cooldown days (0–30)',
        evDuration: 'Duration minutes (1–1440)',
        evSleepinessDelta: 'Sleepiness delta (+ = sleepier)',
        evEmotions: 'Emotion effects',
        evEmotionDelta: 'Delta (percentage points)',
        addEmotionLabel: '＋ Add emotion effect',
        evExclusiveGroup: 'Exclusive group',
        evExclusivePlaceholder: 'Empty = no exclusion; only one event of a group can happen on a day (e.g. good sleep and nightmare share a group name)',
        errors: {
          internal: 'Internal plugin error.',
          'schedule-invalid': 'Invalid schedule data: pick exactly one of weekday/date, and check times and title.',
          network: 'Network error. Check your connection.',
        },
        manualTitle: 'Manual',
        manual: [
          {
            title: '1. What this is',
            lines: [
              'This plugin gives the AI in whitelisted chats a living persona — emotions, sleepiness and a daily schedule that change over time and show up in the tone of every reply.',
              'Everything stays on this machine and nothing is uploaded; you can view it or turn it off in this panel at any time.',
              'Settings below the session selector (emotions, sleepiness, persona, events, decay rates, …) are stored per session; only the whitelist, timezone, budget, memory, master schedule and global default persona remain global.',
            ],
          },
          {
            title: '2. Quick start (3 steps)',
            lines: [
              '① Tick the sessions you want tracked in "Session whitelist" (max 10, click "Confirm changes" to apply).',
              '② Pick a session in the session selector, then open "Emotions", "Schedule" and "Persona" to see how the AI feels right now.',
              '③ Just chat — after every conversation the AI reviews the exchange and updates its emotions by itself.',
            ],
          },
          {
            title: '3. Persona',
            lines: [
              'Each session can have its own persona: write one in the "Persona" card (e.g. a gentle, patient companion); leave it blank to use the global default (the grey placeholder text).',
              'It only applies in whitelisted sessions, appears at the very beginning of the status block, and shapes how the AI speaks and expresses emotions.',
              'Persona injection can be turned off to avoid conflicts with other persona plugins (the switch is in the "Persona" card).',
              'The global default persona can only be changed by the AI: say "change my persona to …" in a whitelisted chat and it writes it via psyche_config_set.',
            ],
          },
          {
            title: '4. Emotions',
            lines: [
              'Emotions are percentages of 8 moods (joy, sadness, anger, calm, fear, disgust, surprise, contempt) that always add up to 100% — they can never explode or vanish.',
              'Without new stimulation, emotions drift back to "calm"; each one recovers at its own speed (surprise fastest, sadness slowest).',
              'After each conversation the AI reviews the chat, adjusts its emotions and writes a one-line reason (visible as "Last mood update" in the panel).',
              'Failed updates are skipped silently; this can be turned off in the config (it calls a model and costs a little).',
              'Manual adjustments use sliders; calm automatically fills the remaining percentage.',
              'The other 7 emotions can each have their own duration (in hours); the larger the value, the longer it persists. Calm is the baseline and never decays — edit inside "Emotion settings".',
            ],
          },
          {
            title: '5. Sleepiness',
            lines: [
              'Sleepiness is a single value: 0 = wide awake, 100 = exhausted; the default is 0.',
              'It only grows: slowly every idle hour, more with replies, and even more during work/sport; only sleep/rest schedule entries reduce it.',
              'Each activity\'s rate can be tuned in the sleepiness settings (positive = sleepier, negative = recovery).',
              'Soft guidance has 10 tiers, one per 10 points (0-9 full of energy … 90+ barely keeping your eyes open): the sleepier it gets, the shorter the replies.',
            ],
          },
          {
            title: '6. Schedule & types',
            lines: [
              'The schedule has a "master" part (shared globally, identical for every session) and "exclusive" entries (only for the current session, marked with an "Exclusive" badge in the panel).',
              '"Schedule" is read-only; the "Now" row at the top follows the clock and the ongoing item is highlighted.',
              'To change it, just tell the AI, e.g. "add gym to every Monday, Wednesday and Friday at 20:00"; it batch-writes exclusive entries via its tools and supports any date within the next year plus weekly repeats.',
              'Each entry has a type (sleep, rest, work, sport, social, leisure, other) which shapes sleepiness and emotions during that time: sport → more tired but happier; work → calm drops; sleep/rest → recovery back to calm.',
              'The AI can also change settings for you: say in a whitelisted chat "turn off emotion updates" or "change my persona to …" and it will use psyche_config_set (the whitelist itself can only be changed in this panel). It can also search this chat\'s history for you (e.g. "what did I say earlier about …?").',
            ],
          },
          {
            title: '7. Random events (timed dice roll)',
            lines: [
              'Events roll a timed die: cron decides when to roll, probability decides whether a hit actually happens.',
              'Field order is minute hour weekday day month; weekday and day/month are mutually exclusive — set only one side. e.g. daily at 9 = 0 9 * * *, workdays at 9 = 0 9 1-5 * *.',
              'Events of one exclusive group never happen together: the group\'s probabilities must not sum above 1 and its cron must be identical across the group.',
              'No need to configure it yourself: describe the effect you want and the AI will write it for you.',
            ],
          },
          {
            title: '8. Memory',
            lines: [
              'The AI remembers important things from your chats; memories fade over time but important ones are never crowded out by long conversations.',
              'Inspect, search, add, edit and delete memories per session in the "Memory" card.',
              'Episodic memory compresses each day of conversation into an event memory; older days get shorter. Days without conversation are skipped, and keyword hits inject the fuller detail.',
            ],
          },
          {
            title: '9. Whitelist & data',
            lines: [
              'Only ticked (and confirmed) sessions get the state injected and variables recorded; unticking stops updates while history is kept.',
              'Inside a chat you can send `/psyche off` to pause injection for that session (no injection, no updates) and `/psyche on` to resume (`/psyche auto` equals on); a bare `/psyche` shows the current status.',
              'All data lives in local plaintext JSON files under $DSH_HOME/dsh-psyche-flow/ — do not store sensitive information there.',
              'Archived sessions do not appear in the list.',
            ],
          },
          {
            title: '10. Common questions',
            lines: [
              'No injection: check the whitelist is ticked & confirmed and the plugin is enabled.',
              'Emotions or schedule unchanged: wait for the current conversation to finish (updates happen after each turn).',
              'Panel is blank: restart DSH after upgrading the plugin.',
              'To fully disable: untick all sessions and confirm.',
            ],
          },
        ],
      },
    }

    /** Active copy for the current interface language. */
    function t() {
      const language = typeof navigator === 'object' && typeof navigator.language === 'string' ? navigator.language : 'en'
      return language.toLowerCase().startsWith('zh') ? STRINGS.zh : STRINGS.en
    }

    /** Localize a host error envelope by its code; server text is the fallback. */
    function localizeError(cause) {
      const body = cause !== null && typeof cause === 'object' && cause.body !== null && typeof cause.body === 'object' ? cause.body : null
      if (body !== null && typeof body.code === 'string') {
        const copy = t().errors[body.code]
        if (typeof copy === 'function') return copy(body.params ?? {})
        if (typeof copy === 'string') return copy
      }
      return cause instanceof Error ? cause.message : String(cause)
    }

    /** Message for a failed initial load: network failures, HTTP 404 and
     * empty (non-JSON) bodies get the "restart DSH" hint; error envelopes
     * with a stable code are localized normally. */
    function loadErrorMessage(cause) {
      const status = cause !== null && typeof cause === 'object' && typeof cause.status === 'number' ? cause.status : null
      const body = cause !== null && typeof cause === 'object' ? cause.body : null
      const bodyless = body === null || body === undefined || (typeof body === 'object' && Object.keys(body).length === 0)
      const isNetwork = (cause !== null && typeof cause === 'object' && cause.network === true) || cause instanceof TypeError
      if (isNetwork || status === 404 || bodyless) return t().loadFailed
      return localizeError(cause)
    }

    /* ------------------------------------------------------- theme + css */

    const CSS = [
      '.pf-cfg{display:flex;flex-direction:column;gap:16px;max-width:720px;color:var(--dsw-alias-label-primary);font-size:13px;line-height:20px;user-select:none}',
      '.pf-cfg__card{display:flex;flex-direction:column;gap:12px;padding:14px 16px;border:1px solid var(--dsw-alias-border-l2);border-radius:12px}',
      '.pf-cfg__cardHead{display:flex;align-items:center;gap:8px;min-height:30px;flex-wrap:wrap}',
      '.pf-cfg__cardTitle{font-size:13px;font-weight:500;color:var(--dsw-alias-label-primary)}',
      '.pf-cfg__inp{box-sizing:border-box;width:100%;min-height:30px;padding:4px 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;outline:none;user-select:text}',
      '.pf-cfg__inp:focus{border-color:var(--dsw-alias-state-business-primary)}',
      '.pf-cfg__inp:focus-visible,.pf-cfg__area:focus-visible,.pf-cfg__sel:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:-1px;border-color:var(--dsw-alias-state-business-primary)}',
      '.pf-cfg__btn:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:1px}',
      '.pf-cfg__area{box-sizing:border-box;width:100%;min-height:72px;padding:6px 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;resize:vertical;outline:none;user-select:text}',
      '.pf-cfg__area:focus{border-color:var(--dsw-alias-state-business-primary)}',
      '.pf-cfg__area:disabled{opacity:.5;cursor:default}',
      '.pf-cfg__area.is-err{border-color:var(--dsw-alias-state-error-primary)}',
      '.pf-cfg__sel{box-sizing:border-box;min-height:30px;padding:2px 8px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;outline:none;cursor:pointer;user-select:none}',
      '.pf-cfg__sel:focus{border-color:var(--dsw-alias-state-business-primary)}',
      '.pf-cfg__sel option{background:var(--dsw-alias-bg-module-platform,#fff);color:var(--dsw-alias-label-primary,#1f2328);cursor:pointer}',
      '.pf-cfg__btn{border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-primary);border-radius:8px;padding:5px 14px;font:inherit;font-size:12px;line-height:20px;cursor:pointer;white-space:nowrap;display:inline-flex;align-items:center;justify-content:center;min-height:30px;box-sizing:border-box}',
      '.pf-cfg__btn:hover:not(:disabled):not(.is-primary):not(.is-danger):not(.is-danger-solid):not(.is-ghost){background:var(--dsw-alias-interactive-bg-hover)}',
      '.pf-cfg__btn:disabled{opacity:.5;cursor:default}',
      '.pf-cfg__btn.is-primary{border-color:var(--dsw-alias-button-info-fill);background:var(--dsw-alias-button-info-fill);color:#fff}',
      '.pf-cfg__btn.is-primary:hover:not(:disabled){border-color:var(--dsw-alias-button-info-hover);background:var(--dsw-alias-button-info-hover)}',
      '.pf-cfg__btn.is-danger{color:var(--dsw-alias-label-tertiary)}',
      '.pf-cfg__btn.is-danger:hover:not(:disabled){background:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-state-error-primary);color:#fff}',
      '.pf-cfg__btn.is-ghost{border-style:dashed;color:var(--dsw-alias-label-secondary)}',
      '.pf-cfg__btn.is-danger-solid{border-color:var(--dsw-alias-state-error-primary);background:var(--dsw-alias-state-error-primary);color:#fff}',
      '.pf-cfg__btn.is-danger-solid:hover:not(:disabled){filter:brightness(.85)}',
      '.pf-cfg__btn.is-sm{padding:2px 10px}',
      '.pf-cfg__actions{display:flex;align-items:stretch;gap:10px;flex-wrap:wrap}',
      '.pf-cfg__toggle{display:flex;align-items:center;gap:6px;font-size:12px;color:var(--dsw-alias-label-secondary);cursor:pointer}',
      '.pf-cfg__toggle input[type=checkbox]{width:14px;height:14px;margin:0;accent-color:var(--dsw-alias-state-business-primary);cursor:pointer}',
      '.pf-cfg__msg{font-size:12px;color:var(--dsw-alias-state-success-primary);align-self:center;line-height:20px}',
      '.pf-cfg__msg.is-err{color:var(--dsw-alias-state-error-primary)}',
      '.pf-cfg__hint{margin:0;font-size:12px;line-height:20px;color:var(--dsw-alias-label-tertiary)}',
      '.pf-cfg__hint.is-warn{color:var(--dsw-alias-state-warning-primary,#b8860b)}',
      '.pf-cfg__count{font-size:11px;color:var(--dsw-alias-label-tertiary)}',
      '.pf-cfg__badge{flex:none;padding:0 6px;border:1px solid var(--dsw-alias-border-l2);border-radius:999px;background:transparent;color:var(--dsw-alias-label-secondary);font-size:11px;line-height:16px}',
      '.pf-tl{display:flex;flex-direction:column}',
      '.pf-tl__row{display:flex;align-items:flex-start;gap:14px;padding:8px 10px;border:1px solid transparent;border-radius:8px}',
      '.pf-tl__time{flex:none;width:88px;text-align:right;padding-top:1px;font-size:12px;line-height:20px;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums;white-space:nowrap}',
      '.pf-tl__content{flex:1;min-width:0}',
      '.pf-tl__line{display:flex;align-items:center;gap:10px;flex-wrap:wrap;min-height:20px}',
      '.pf-tl__title{font-size:13px;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}',
      '.pf-tl__row.is-active .pf-tl__title{font-weight:600}',
      '.pf-tl__nowText{font-weight:600;color:var(--dsw-alias-state-business-primary)}',
      '.pf-tl__timeNow{color:var(--dsw-alias-state-business-primary);font-weight:600}',
      '.pf-tl__next{font-size:11px;color:var(--dsw-alias-label-tertiary)}',
      '.pf-tl__empty{display:flex;flex-direction:column;gap:4px;padding:2px 0}',
      '.pf-cfg__tag{flex:none;padding:0 6px;border:1px solid var(--dsw-alias-border-l2);border-radius:999px;background:transparent;color:var(--dsw-alias-label-secondary);font-size:11px;line-height:16px}',
      '.pf-cfg__grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}',
      '.pf-cfg__gridFull{grid-column:1/-1}',
      '.pf-cfg__field{display:flex;flex-direction:column;gap:3px;font-size:11px;color:var(--dsw-alias-label-tertiary)}',
      '.pf-cfg__drop{position:relative;display:inline-flex;align-items:stretch;gap:6px}',
      '.pf-cfg__dropTrig{min-width:180px;text-align:left}',
      '.pf-cfg__dropPanel{position:absolute;top:100%;left:0;z-index:20;margin-top:4px;min-width:260px;max-height:320px;overflow-y:auto;overflow-x:hidden;display:flex;flex-direction:column;gap:4px;padding:8px;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-module-platform,#fff);box-shadow:0 6px 20px rgba(0,0,0,.12)}',
      '.pf-cfg__wlActions{display:flex;flex-direction:column;gap:6px;margin-top:8px}',
      '.pf-cfg__dropOpt{width:100%;max-width:100%;padding:5px 8px;border-radius:6px;overflow-wrap:anywhere;word-break:break-all}',
      '.pf-cfg__dropOpt:hover{background:var(--dsw-alias-interactive-bg-hover)}',
      '.pf-cfg__switch{display:flex;flex-direction:column;gap:8px;padding:8px 10px;border:1px dashed var(--dsw-alias-border-l2);border-radius:8px}',
      '.pf-cfg__emots{display:flex;flex-direction:column;gap:6px}',
      '.pf-cfg__emotsLabel{font-size:11px;color:var(--dsw-alias-label-tertiary)}',
      '.pf-cfg__emotRow{display:flex;align-items:center;gap:6px}',
      '.pf-cfg__emotRow .pf-cfg__sel{flex:1;min-width:0}',
      '.pf-cfg__emotDelta{width:96px;flex:none}',
      '.pf-cronRow{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:6px}',
      '.pf-cronField{text-align:center}',
      '.pf-emoRow{display:flex;align-items:center;gap:10px}',
      '.pf-emoName{flex:none;min-width:56px;font-size:12px;color:var(--dsw-alias-label-secondary)}',
      '.pf-emoRange{flex:1;min-width:0;accent-color:var(--dsw-alias-state-business-primary)}',
      '.pf-emoVal{flex:none;width:44px;text-align:right;font-size:11px;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}',
      '.pf-cfg__inp.is-err{border-color:var(--dsw-alias-state-error-primary)}',
      '.pf-cfg__mood{font-size:30px;font-weight:600;line-height:36px;font-variant-numeric:tabular-nums}',
      '.pf-cfg__moodLabel{font-size:12px;color:var(--dsw-alias-label-secondary)}',
      '.pf-cfg__statusHead{display:flex;align-items:baseline;gap:8px}',
      '.pf-bar{display:flex;align-items:center;gap:10px;font-size:12px}',
      '.pf-bar__name{flex:none;min-width:64px;max-width:96px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-secondary)}',
      '.pf-bar__track{flex:1;height:10px;border-radius:4px;background:var(--dsw-alias-interactive-bg-hover);overflow:hidden}',
      '.pf-bar__fill{height:100%;border-radius:4px;background:var(--dsw-alias-state-business-primary);transition:width .4s ease}',
      '.pf-bar__value{flex:none;width:34px;text-align:right;color:var(--dsw-alias-label-primary);font-variant-numeric:tabular-nums}',
      '.pf-bar__label{flex:none;font-size:11px;color:var(--dsw-alias-label-tertiary)}',
      '.pf-cfg__details{font-size:12px;color:var(--dsw-alias-label-tertiary)}',
      '.pf-cfg__details summary{cursor:pointer;font-size:12px;color:var(--dsw-alias-label-secondary);user-select:none}',
      '.pf-cfg__details summary:hover{color:var(--dsw-alias-label-primary)}',
      '.pf-cfg__detailsBody{display:flex;flex-direction:column;gap:8px;margin-top:8px}',
      '.pf-cfg__event{display:flex;flex-direction:column;gap:6px;padding:8px 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:10px}',
      '.pf-cfg__eventHead{display:flex;align-items:center;gap:6px}',
      '.pf-ev{display:flex;flex-direction:column;gap:6px}',
      '.pf-ev__head{display:flex;align-items:center;gap:8px;width:100%;padding:6px 8px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;text-align:left;cursor:pointer}',
      '.pf-ev__head:hover{background:var(--dsw-alias-interactive-bg-hover)}',
      '.pf-ev__chevron{flex:none;width:12px;color:var(--dsw-alias-label-tertiary)}',
      '.pf-ev__name{flex:none;max-width:40%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500}',
      '.pf-ev__sum{flex:1;min-width:0;font-size:11px;color:var(--dsw-alias-label-tertiary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.pf-cfg__manual{font-size:12px;color:var(--dsw-alias-label-tertiary);padding:0 2px;user-select:text}',
      '.pf-cfg__manual summary{cursor:pointer;font-size:12px;color:var(--dsw-alias-label-secondary);user-select:none}',
      '.pf-cfg__manual summary:hover{color:var(--dsw-alias-label-primary)}',
      '.pf-cfg__manualBody{margin-top:8px;display:flex;flex-direction:column;gap:12px}',
      '.pf-cfg__manualHead{font-weight:500;color:var(--dsw-alias-label-secondary);margin-bottom:2px}',
      '.pf-cfg__manualP{margin:0;line-height:20px}',
      '.pf-cfg__preview{margin:0;max-height:240px;overflow:auto;padding:10px 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-interactive-bg-hover);font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12px;line-height:18px;white-space:pre-wrap;word-break:break-word;color:var(--dsw-alias-label-primary);user-select:text}',
      '.pf-cfg__moodHist{display:flex;flex-direction:column;gap:2px}',
      '.pf-cfg__moodHistTitle{font-size:11px;color:var(--dsw-alias-label-tertiary)}',
      '.pf-cfg__moodHistRow{font-size:11px;line-height:18px;color:var(--dsw-alias-label-tertiary)}',
      '.pf-cfg__prevRow{font-size:12px;line-height:20px;color:var(--dsw-alias-label-secondary)}',
      '.pf-cfg__memForm{display:flex;flex-direction:column;gap:8px;padding:8px 10px;border:1px dashed var(--dsw-alias-border-l2);border-radius:8px}',
      '.pf-cfg__memRow{display:flex;flex-direction:column;gap:4px;padding:8px 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px}',
      '.pf-cfg__memTop{display:flex;align-items:flex-start;gap:8px}',
      '.pf-cfg__memText{flex:1;min-width:0;font-size:13px;line-height:20px;overflow-wrap:anywhere}',
      '.pf-cfg__memBtns{flex:none;display:flex;gap:6px}',
      '.pf-cfg__memMeta{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:11px;color:var(--dsw-alias-label-tertiary)}',
      '.pf-cfg__memKw{display:flex;gap:4px;flex-wrap:wrap}',
      '.pf-cfg__episodic{display:flex;flex-direction:column;gap:6px;padding:8px 10px;border:1px dashed var(--dsw-alias-border-l2);border-radius:8px}',
      '.pf-cfg__epiRow{font-size:12px;line-height:20px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}',
    ].join('\n')

    let cssInjected = false
    function injectCss() {
      if (cssInjected || typeof document === 'undefined') return
      cssInjected = true
      try {
        if (document.querySelector('style[data-plugin-css="dsh-psyche-flow"]') !== null) return
        const tag = document.createElement('style')
        tag.dataset.plugin = 'dsh-psyche-flow'
        tag.dataset.pluginCss = 'dsh-psyche-flow'
        tag.textContent = CSS
        document.head.appendChild(tag)
      } catch {
        // Styling must never break the plugin.
      }
    }

    async function api(path, options = {}) {
      let response
      try {
        response = await fetch(`${BASE}${path}`, {
          credentials: 'include',
          ...options,
          headers: { 'content-type': 'application/json', ...(options.headers ?? {}) },
        })
      } catch (cause) {
        // Network failure: tag it so callers can distinguish it from a
        // server error envelope; localizeError maps the stable code.
        throw Object.assign(
          new Error(cause instanceof Error ? cause.message : 'network'),
          { body: { code: 'network', error: cause instanceof Error ? cause.message : String(cause) }, status: 0, network: true },
        )
      }
      const body = await response.json().catch(() => ({}))
      if (!response.ok || body?.ok === false) {
        throw Object.assign(
          new Error(typeof body?.error === 'string' ? body.error : `HTTP ${response.status}`),
          { body, status: response.status },
        )
      }
      return body
    }

    /* ------------------------------------------------------ small pieces */

    function Field(props) {
      return h(
        'label',
        { className: 'pf-cfg__field' + (props.full ? ' pf-cfg__gridFull' : ''), style: props.style },
        h('span', null, props.label),
        props.children,
      )
    }

    function Bar(props) {
      const value = Math.round(clamp(Number(props.value) || 0, 0, 100))
      return h(
        'div',
        {
          className: 'pf-bar',
          title: props.title ?? props.name,
          role: 'progressbar',
          'aria-label': props.name,
          'aria-valuemin': 0,
          'aria-valuemax': 100,
          'aria-valuenow': value,
        },
        h('span', { className: 'pf-bar__name' }, props.name),
        h('div', { className: 'pf-bar__track' },
          h('div', { className: 'pf-bar__fill', style: { width: `${value}%` } }),
        ),
        h('span', { className: 'pf-bar__value' }, String(value)),
        typeof props.label === 'string' && props.label !== '' ? h('span', { className: 'pf-bar__label' }, props.label) : null,
      )
    }

    function EventRow(props) {
      const copy = t()
      const event = props.event
      const rows = Array.isArray(event.emotionRows) ? event.emotionRows : []
      const set = (key) => (ev) => props.onChange(props.index, { ...event, [key]: ev.target.value })
      const cronParts = cronPartsOf(event.cron)
      const cronErrs = Array.isArray(props.cronErrs) ? props.cronErrs : null
      const cronInvalid = cronErrs !== null
      const cronErrAt = (i) => cronErrs !== null && cronErrs[i] === false
      const setCronField = (i) => (ev) => {
        const parts = cronPartsOf(event.cron)
        const raw = ev.target.value.trim()
        // Field order: 0 minute, 1 hour, 2 weekday, 3 day, 4 month.
        // Weekday and day/month are mutually exclusive: filling one side
        // clears the other (same-side fields may both be set).
        if (i === 2) {
          parts[2] = raw
          if (raw !== '') { parts[3] = ''; parts[4] = '' }
        } else if (i === 3 || i === 4) {
          parts[i] = raw
          if (raw !== '') parts[2] = ''
        } else {
          parts[i] = raw
        }
        props.onChange(props.index, { ...event, cron: parts.map((p) => (p === '' ? '*' : p)).join(' ') })
      }
      const setEmotion = (rowIndex, patch) => {
        props.onChange(props.index, { ...event, emotionRows: rows.map((row, i) => (i === rowIndex ? { ...row, ...patch } : row)) })
      }
      const addEmotion = () => {
        props.onChange(props.index, { ...event, emotionRows: [...rows, { id: EMOTION_IDS[0] ?? '', delta: '0' }] })
      }
      const removeEmotion = (rowIndex) => {
        props.onChange(props.index, { ...event, emotionRows: rows.filter((_, i) => i !== rowIndex) })
      }
      return h(
        'div',
        { className: 'pf-cfg__event' },
        h('div', { className: 'pf-cfg__eventHead' },
          h('span', { className: 'pf-cfg__count' }, `#${props.index + 1}`),
          h('span', { style: { flex: 1 } }),
          h('button', { type: 'button', className: 'pf-cfg__btn is-sm is-danger', onClick: () => props.onRemove(props.index) }, copy.remove),
        ),
        h('div', { className: 'pf-cfg__grid' },
          h(Field, { label: copy.evName }, h('input', { name: `pf-ev-name-${props.index}`, className: 'pf-cfg__inp' + (props.requiredMissing === true ? ' is-err' : ''), value: event.name, onChange: set('name') })),
          h(Field, { label: copy.evText }, h('input', { name: `pf-ev-text-${props.index}`, className: 'pf-cfg__inp' + (props.requiredMissing === true ? ' is-err' : ''), value: event.text, onChange: set('text') })),
          h(Field, { label: copy.evExclusiveGroup, full: true },
            h('input', { name: `pf-ev-group-${props.index}`, className: 'pf-cfg__inp', maxLength: 50, placeholder: copy.evExclusivePlaceholder, value: event.exclusiveGroup, onChange: set('exclusiveGroup') }),
          ),
          h('div', { className: 'pf-cfg__gridFull' },
            h('div', { className: 'pf-cfg__field' },
              h('span', null, copy.evCron),
              h('div', { className: 'pf-cronRow' },
                copy.cronLabels.map((label, i) => h('div', { key: i, className: 'pf-cfg__field' },
                  h('span', null, label),
                  h('input', { name: `pf-ev-cron-${props.index}-${i}`, className: 'pf-cfg__inp pf-cronField' + (cronErrAt(i) ? ' is-err' : ''), placeholder: '*', value: cronParts[i], onChange: setCronField(i) }),
                )),
              ),
              cronInvalid ? h('p', { className: 'pf-cfg__hint is-warn' }, copy.cronInvalidHint) : null,
            ),
          ),
          h(Field, { label: copy.evCronProbability }, h('input', { name: `pf-ev-prob-${props.index}`, className: 'pf-cfg__inp', type: 'number', min: 0, max: 1, step: 0.05, value: event.probability, onChange: set('probability') })),
          h(Field, { label: copy.evCooldown }, h('input', { name: `pf-ev-cool-${props.index}`, className: 'pf-cfg__inp', type: 'number', min: 0, max: 30, step: 1, value: event.cooldownDays, onChange: set('cooldownDays') })),
          h(Field, { label: copy.evDuration }, h('input', { name: `pf-ev-dur-${props.index}`, className: 'pf-cfg__inp', type: 'number', min: 1, max: 1440, step: 5, value: event.durationMinutes, onChange: set('durationMinutes') })),
          h(Field, { label: copy.evSleepinessDelta }, h('input', { name: `pf-ev-sl-${props.index}`, className: 'pf-cfg__inp', type: 'number', min: -50, max: 50, step: 1, value: event.sleepinessDelta, onChange: set('sleepinessDelta') })),
        ),
        h('div', { className: 'pf-cfg__emots' },
          h('span', { className: 'pf-cfg__emotsLabel' }, copy.evEmotions),
          rows.map((row, rowIndex) => {
            const known = EMOTION_IDS.includes(row.id)
            return h('div', { key: `${row.id}-${rowIndex}`, className: 'pf-cfg__emotRow' },
              h('select', { name: `pf-ev-eid-${props.index}-${rowIndex}`, className: 'pf-cfg__sel', 'aria-label': copy.evEmotions, value: row.id, onChange: (e) => setEmotion(rowIndex, { id: e.target.value }) },
                row.id !== '' && !known ? h('option', { value: row.id }, row.id) : null,
                EMOTION_IDS.map((id) => h('option', { key: id, value: id }, emotionName(copy, id))),
              ),
              h('input', { name: `pf-ev-ed-${props.index}-${rowIndex}`, className: 'pf-cfg__inp pf-cfg__emotDelta', type: 'number', min: -50, max: 50, step: 1, value: row.delta, 'aria-label': copy.evEmotionDelta, onChange: (e) => setEmotion(rowIndex, { delta: e.target.value }) }),
              h('button', { type: 'button', className: 'pf-cfg__btn is-sm is-danger', onClick: () => removeEmotion(rowIndex), title: copy.remove }, '✕'),
            )
          }),
          h('div', null,
            h('button', { type: 'button', className: 'pf-cfg__btn is-sm is-ghost', onClick: addEmotion }, copy.addEmotionLabel),
          ),
        ),
      )
    }

    /** Field order and numeric ranges for the lightweight cron grammar
     * (minute 0-59, hour 0-23, weekday 1-7 with 1=Mon, day 1-31, month 1-12). */
    const CRON_FIELD_RANGES = [[0, 59], [0, 23], [1, 7], [1, 31], [1, 12]]

    function cronFieldOk(value, min, max) {
      const v = typeof value === 'string' ? value.trim() : ''
      if (v === '') return false
      if (v === '*') return true
      if (v.startsWith('*/')) return /^\d+$/.test(v.slice(2)) && Number(v.slice(2)) >= 1
      const inRange = (s) => /^\d+$/.test(s) && Number(s) >= min && Number(s) <= max
      for (const raw of v.split(',')) {
        const item = raw.trim()
        if (inRange(item)) continue
        const range = /^(\d+)-(\d+)$/.exec(item)
        if (range !== null) {
          const a = Number(range[1])
          const b = Number(range[2])
          if (a >= min && a <= max && b >= min && b <= max && a <= b) continue
          return false
        }
        const rangeStep = /^(\d+)-(\d+)\/(\d+)$/.exec(item)
        if (rangeStep !== null) {
          const a = Number(rangeStep[1])
          const b = Number(rangeStep[2])
          if (a >= min && a <= max && b >= min && b <= max && a <= b && Number(rangeStep[3]) >= 1) continue
          return false
        }
        return false
      }
      return true
    }

    /** Validate a 5-field cron string; returns per-field results, never throws. */
    function validateCron(cron) {
      const parts = String(cron ?? '').trim().split(/\s+/)
      if (parts.length !== 5) return { ok: false, parts: ['*', '*', '*', '*', '*'], fieldOk: [true, true, true, true, true] }
      const fieldOk = parts.map((p, i) => cronFieldOk(p, CRON_FIELD_RANGES[i][0], CRON_FIELD_RANGES[i][1]))
      // Weekday (index 2) and day/month (3, 4) are mutually exclusive.
      if (parts[2] !== '*' && (parts[3] !== '*' || parts[4] !== '*')) {
        fieldOk[2] = false
        fieldOk[3] = false
        fieldOk[4] = false
      }
      return { ok: fieldOk.every(Boolean), parts, fieldOk }
    }

    /** Normalize a cron string into five display parts: '*' fields appear
     * as empty strings (the inputs use '*' as their placeholder). */
    function cronPartsOf(cron) {
      const parts = String(cron ?? '').trim().split(/\s+/).filter((p) => p !== '')
      const display = parts.map((p) => (p === '*' ? '' : p))
      while (display.length < 5) display.push('')
      return display.slice(0, 5)
    }

    /** Exclusive-group issues that block saving: probability sums above 1
     * and cron mismatches within a group. */
    function eventGroupIssuesOf(events) {
      const groups = new Map()
      for (const e of Array.isArray(events) ? events : []) {
        const g = typeof e?.exclusiveGroup === 'string' && e.exclusiveGroup.trim() !== '' ? e.exclusiveGroup.trim() : ''
        if (g === '') continue
        const p = toNum(e?.probability, 0.5, 0, 1)
        const cron = String(e?.cron ?? '').trim()
        const entry = groups.get(g) ?? { sum: 0, firstCron: null, mismatched: false }
        entry.sum += p
        if (entry.firstCron === null) entry.firstCron = cron
        else if (entry.firstCron !== cron) entry.mismatched = true
        groups.set(g, entry)
      }
      const issues = []
      for (const [group, info] of groups) {
        if (info.sum > 1 + 1e-9) issues.push({ type: 'sum', group, sum: info.sum })
        if (info.mismatched) issues.push({ type: 'cron', group })
      }
      return issues
    }

    /** Compact one-line summary shown on a collapsed event accordion row. */
    function evSummary(event, copy) {
      const cron = typeof event.cron === 'string' && event.cron.trim() !== '' ? event.cron.trim() : '0 9 * * *'
      const p = Math.round(toNum(event.probability, 0.5, 0, 1) * 100)
      const g = typeof event.exclusiveGroup === 'string' && event.exclusiveGroup.trim() !== '' ? event.exclusiveGroup.trim() : '—'
      return `${cron} · ${copy.evProbShort} ${p}% · ${copy.evExclusiveGroup} ${g}`
    }

    /* ----------------------------------------------------------------- page */

    /** One timeline row of the read-only "today" schedule. */
    function TimelineItemRow(props) {
      const copy = t()
      const item = props.item
      const active = props.active === true
      const typeNames = props.typeNames !== null && typeof props.typeNames === 'object' ? props.typeNames : {}
      const typeName = typeof item.type === 'string' ? typeNames[item.type] : ''
      const tag = typeof typeName === 'string' && typeName !== '' && item.type !== 'normal' ? h('span', { className: 'pf-cfg__tag' }, typeName) : null
      return h('div', { className: 'pf-tl__row' + (active ? ' is-active' : '') },
        h('div', { className: 'pf-tl__time' }, `${item.start}–${item.end}`),
        h('div', { className: 'pf-tl__content' },
          h('div', { className: 'pf-tl__line' },
            h('span', { className: 'pf-tl__title' }, typeof item.title === 'string' ? item.title : ''),
            tag,
            item.scope === 'sub' ? h('span', { className: 'pf-cfg__badge' }, copy.subBadge) : null,
            active ? h('span', { className: 'pf-cfg__badge' }, copy.itemActiveBadge) : null,
          ),
        ),
      )
    }

    /** "Now / free time" marker inserted into the timeline at the right spot. */
    function TimelineMarkerRow(props) {
      const copy = t()
      const now = props.now
      const next = now.next !== null && typeof now.next === 'object' ? now.next : null
      const nextLine = next !== null && typeof next.title === 'string'
        ? copy.nowNext(typeof next.label === 'string' ? next.label : '', `${next.start ?? ''}`, next.title)
        : ''
      return h('div', { className: 'pf-tl__row pf-tl__mark' },
        h('div', { className: 'pf-tl__time pf-tl__timeNow' }, copy.nowBadge(typeof now.hhmm === 'string' ? now.hhmm : '')),
        h('div', { className: 'pf-tl__content' },
          h('div', { className: 'pf-tl__line' },
            h('span', { className: 'pf-tl__nowText' }, copy.nowFree),
          ),
          nextLine !== '' ? h('div', { className: 'pf-tl__next' }, nextLine) : null,
        ),
      )
    }

    function SettingsPage() {
      const [config, setConfig] = useState(null)
      const [sessions, setSessions] = useState([])
      const [state, setState] = useState(null)
      const [diagnostics, setDiagnostics] = useState({ toolLog: [], errors: [] })
      const [moodHistory, setMoodHistory] = useState([])
      const [eventPreview, setEventPreview] = useState(null)
      const [memories, setMemories] = useState([])
      const [episodes, setEpisodes] = useState([])
      const [memSearch, setMemSearch] = useState('')
      const [memFormOpen, setMemFormOpen] = useState(false)
      const [memEditingId, setMemEditingId] = useState(null)
      const [memForm, setMemForm] = useState({ text: '', importance: '3', keywords: '' })
      const [memConfirmId, setMemConfirmId] = useState('')
      const [memRequiredAttempted, setMemRequiredAttempted] = useState(false)
      const [importData, setImportData] = useState(null)
      const fileInputRef = useRef(null)
      const [today, setToday] = useState(null)
      const [now, setNow] = useState(null)
      const [eventDraft, setEventDraft] = useState([])
      const [evRequiredAttempted, setEvRequiredAttempted] = useState(false)
      const [energyForm, setEnergyForm] = useState({ drainPerReplyChar: '0.01', idlePerHour: '0.5' })
      const [actRateForm, setActRateForm] = useState(() => toActRateForm(null))
      const [sessionForm, setSessionForm] = useState({ sleepiness: '0' })
      const [emotionForm, setEmotionForm] = useState(() => toEmotionForm(null))
      const [personaForm, setPersonaForm] = useState('')
      const [decayForm, setDecayForm] = useState(() => toDecayForm(null))
      const [selectedId, setSelectedId] = useState('')
      const [loadError, setLoadError] = useState('')
      const [msgs, setMsgs] = useState({})
      const [busy, setBusy] = useState({})
      const [dirty, setDirty] = useState({ events: false, energy: false, session: false, emotions: false, persona: false, decay: false })
      const [titlesReady, setTitlesReady] = useState(false)
      const [wlOpen, setWlOpen] = useState(false)
      const [wlDraft, setWlDraft] = useState([])
      const [wlDraftDirty, setWlDraftDirty] = useState(false)
      const [refreshCooling, setRefreshCooling] = useState(false)
      const [pendingId, setPendingId] = useState('')
      const [expandedEventId, setExpandedEventId] = useState(null)
      const [cronFieldErrs, setCronFieldErrs] = useState({})

      const selectedRef = useRef('')
      const dirtyRef = useRef({ events: false, energy: false, session: false, emotions: false, persona: false, decay: false })
      const cancelledRef = useRef(false)
      const wlRef = useRef(null)
      /** Timeout that clears the "refreshed" feedback text. */
      const refreshTimerRef = useRef(null)
      /** The events editor <details>, to reset the accordion on reopen. */
      const eventsDetailsRef = useRef(null)
      /** Unsaved mood/energy drafts per session, so switching sessions
       * never loses edits; cleared when a draft is saved. */
      const sessionDraftsRef = useRef(new Map())
      /** Mirror of the sessions list for the poll/enrichment closures. */
      const sessionsRef = useRef([])
      /** Session ids whose titles were already requested via /titles. */
      const requestedTitlesRef = useRef(new Set())

      const updateSessions = (list) => {
        sessionsRef.current = list
        setSessions(list)
      }

      /** Keep known titles when a fresh /state lacks them (host cache miss). */
      const mergeKnownTitles = (list) => {
        const known = new Map()
        for (const s of sessionsRef.current) {
          if (typeof s.title === 'string' && s.title !== '') known.set(s.id, s.title)
        }
        return list.map((s) => (typeof s.title !== 'string' || s.title === '' ? (known.has(s.id) ? { ...s, title: known.get(s.id) } : s) : s))
      }

      /** Lazy-load missing session titles (≤20 per batch) via /titles and
       * merge them in; already-requested ids are never asked twice. */
      const enrichTitles = async () => {
        const missing = sessionsRef.current
          .filter((s) => typeof s.title !== 'string' || s.title === '')
          .map((s) => s.id)
          .filter((id) => !requestedTitlesRef.current.has(id))
          .slice(0, 10)
        // No pending title requests: the whitelist dropdown may render.
        if (missing.length === 0) {
          setTitlesReady(true)
          return
        }
        for (const id of missing) requestedTitlesRef.current.add(id)
        try {
          const body = await withTimeout(api(`/titles?ids=${missing.map(encodeURIComponent).join(',')}`), 15000)
          if (cancelledRef.current) return
          const titles = body !== null && typeof body === 'object' && body.titles !== null && typeof body.titles === 'object' ? body.titles : {}
          const merged = sessionsRef.current.map((s) => (typeof s.title !== 'string' || s.title === '' ? { ...s, title: typeof titles[s.id] === 'string' ? titles[s.id] : '' } : s))
          updateSessions(merged)
          if (cachedBody !== null) cachedBody = { ...cachedBody, sessions: merged }
          // New untitled ids may have appeared (host cache helps); retry.
          enrichTitles()
        } catch {
          // Timeout or failure: fall back to ids so the list still renders.
          setTitlesReady(true)
        }
      }

      /**
       * Mirror server data into the view. Drafts being edited (dirty) are
       * left untouched; everything else follows the 1500 ms poll.
       */
      const applyBody = (body, initial) => {
        const d = dirtyRef.current
        if (body !== null && typeof body === 'object') {
          if (body.config !== null && typeof body.config === 'object') setConfig(body.config)
          updateSessions(Array.isArray(body.sessions) ? body.sessions : [])
          setState(body.state !== null && typeof body.state === 'object' ? body.state : null)
          setToday(body.today !== null && typeof body.today === 'object' ? body.today : null)
          setNow(body.now !== null && typeof body.now === 'object' ? body.now : null)
          setDiagnostics(body.diagnostics !== null && typeof body.diagnostics === 'object' ? body.diagnostics : { toolLog: [], errors: [] })
          setMoodHistory(Array.isArray(body.moodHistory) ? body.moodHistory.slice(0, 10) : [])
          setEventPreview(body.eventPreview !== null && typeof body.eventPreview === 'object' ? body.eventPreview : null)
          setMemories(Array.isArray(body.state?.memories) ? body.state.memories : [])
          setEpisodes(Array.isArray(body.state?.episodes) ? body.state.episodes : [])
          if (initial || d.events !== true) {
            setEventDraft(Array.isArray(body.state?.randomEvents) ? body.state.randomEvents.map(toEventDraft) : [])
            setEvRequiredAttempted(false)
          }
          if (initial || d.energy !== true) {
            setEnergyForm(toEnergyForm(body.state?.sleepinessCfg))
            setActRateForm(toActRateForm(body.state?.scheduleTypes))
          }
          if (initial || d.session !== true) setSessionForm(toSessionForm(body.state))
          if (initial || d.emotions !== true) setEmotionForm(toEmotionForm(body.state))
          if (initial || d.persona !== true) {
            const rawPersona = typeof body.state?.persona === 'string' ? body.state.persona : ''
            setPersonaForm(rawPersona)
          }
          if (initial || d.decay !== true) setDecayForm(toDecayForm(body.state?.emotionCategories))
        }
      }

      /** Shared pipeline for every /state body: merge known titles, seed or
       * mirror state, update the module cache, then enrich titles. */
      const ingest = (body, initial) => {
        const fresh = { ...body, sessions: mergeKnownTitles(Array.isArray(body.sessions) ? body.sessions : []) }
        if (initial) {
          const chosen = pickSessionId(fresh)
          setSelectedId(chosen)
          selectedRef.current = chosen
        }
        applyBody(fresh, initial)
        cachedBody = fresh
        setLoadError('')
        enrichTitles()
      }

      const refreshSeqRef = useRef(0)

      const refresh = async () => {
        const seq = refreshSeqRef.current + 1
        refreshSeqRef.current = seq
        try {
          const id = selectedRef.current
          const body = await api(`/state${id !== '' ? `?session=${encodeURIComponent(id)}` : ''}`)
          if (cancelledRef.current || seq !== refreshSeqRef.current) return
          ingest(body, false)
        } catch {
          // Background polling failures stay silent; card messages surface writes.
        }
      }

      useEffect(() => {
        injectCss()
        cancelledRef.current = false
        // Progressive render: seed every card from the module cache right
        // away, then fetch fresh data in the background.
        if (cachedBody !== null) {
          applyBody(cachedBody, true)
          const chosen = pickSessionId(cachedBody)
          setSelectedId(chosen)
          selectedRef.current = chosen
          const cachedSessions = Array.isArray(cachedBody.sessions) ? cachedBody.sessions : []
          setTitlesReady(cachedSessions.every((s) => typeof s.title === 'string' && s.title !== ''))
          enrichTitles()
        }
        const load = async (initial) => {
          try {
            const body = await api(`/state${selectedRef.current !== '' ? `?session=${encodeURIComponent(selectedRef.current)}` : ''}`)
            if (cancelledRef.current) return
            ingest(body, initial)
          } catch (cause) {
            if (initial) setLoadError(loadErrorMessage(cause))
          }
        }
        load(true)
        const timer = setInterval(() => load(false), 1500)
        return () => {
          cancelledRef.current = true
          clearInterval(timer)
          if (refreshTimerRef.current !== null) {
            clearTimeout(refreshTimerRef.current)
            refreshTimerRef.current = null
          }
        }
      }, [])

      const markDirty = (key, value) => {
        dirtyRef.current = { ...dirtyRef.current, [key]: value }
        setDirty((prev) => ({ ...prev, [key]: value }))
      }

      /** Run a write for one card; manage busy flag and localized messages. */
      const run = async (card, fn) => {
        setBusy((b) => ({ ...b, [card]: true }))
        setMsgs((m) => ({ ...m, [card]: { ok: '', err: '' } }))
        try {
          const out = await fn()
          if (out !== null && typeof out === 'object' && typeof out.err === 'string') {
            setMsgs((m) => ({ ...m, [card]: { ok: '', err: out.err } }))
          } else {
            const okText = typeof out === 'string' && out !== '' ? out : out !== null && typeof out === 'object' && typeof out.msg === 'string' ? out.msg : t().saved
            setMsgs((m) => ({ ...m, [card]: { ok: okText, err: '' } }))
          }
          return true
        } catch (cause) {
          setMsgs((m) => ({ ...m, [card]: { ok: '', err: localizeError(cause) } }))
          return false
        } finally {
          setBusy((b) => ({ ...b, [card]: false }))
        }
      }

      const renderMsg = (card) => {
        const m = msgs[card]
        if (!m || (m.ok === '' && m.err === '')) return null
        return m.err !== '' ? h('span', { className: 'pf-cfg__msg is-err', 'aria-live': 'polite' }, m.err) : h('span', { className: 'pf-cfg__msg', 'aria-live': 'polite' }, m.ok)
      }

      /* ---------------------------------------------------- ① whitelist */

      const manualRefresh = () => {
        if (refreshCooling) return
        // Force a fresh /titles pass so the refresh visibly re-fetches
        // session titles, then show a short-lived confirmation.
        requestedTitlesRef.current.clear()
        refresh()
        setRefreshCooling(true)
        if (refreshTimerRef.current !== null) clearTimeout(refreshTimerRef.current)
        refreshTimerRef.current = setTimeout(() => {
          refreshTimerRef.current = null
          setRefreshCooling(false)
        }, 3000)
      }

      const toggleWhitelist = () => {
        // Only open/close the panel. The draft is never re-initialized here:
        // it follows config.whitelist exclusively via the mirror effect
        // (closed panel + !wlDraftDirty), and wlDraftDirty is cleared only
        // by confirm/cancel — so clearing the draft survives reopening.
        setWlOpen((prev) => !prev)
      }

      const onToggleSession = (id, checked) => {
        // Draft only; the confirm button posts the batch.
        setWlDraft((prev) => {
          const next = checked ? [...prev, id] : prev.filter((x) => x !== id)
          return [...new Set(next)].slice(0, MAX_WHITELIST)
        })
        setWlDraftDirty(true)
      }

      const clearWhitelistDraft = () => {
        setWlDraft([])
        setWlDraftDirty(true)
      }

      const cancelWhitelist = () => {
        setWlDraft(Array.isArray(config?.whitelist) ? config.whitelist.slice() : [])
        setWlDraftDirty(false)
        setWlOpen(false)
      }

      const confirmWhitelist = () => {
        run('wl', async () => {
          await api('/config', { method: 'POST', body: JSON.stringify({ whitelist: [...wlDraft].slice(0, MAX_WHITELIST) }) })
          setWlDraftDirty(false)
          setWlOpen(false)
          await refresh()
        })
      }

      // Close the whitelist dropdown on outside clicks.
      useEffect(() => {
        if (!wlOpen) return undefined
        const onDoc = (event) => {
          if (wlRef.current !== null && !wlRef.current.contains(event.target)) setWlOpen(false)
        }
        document.addEventListener('mousedown', onDoc)
        return () => document.removeEventListener('mousedown', onDoc)
      }, [wlOpen])

      // Keep the draft mirrored to the saved whitelist while the panel is
      // closed and there are no unconfirmed edits.
      useEffect(() => {
        if (!wlOpen && !wlDraftDirty) {
          setWlDraft(Array.isArray(config?.whitelist) ? config.whitelist.slice() : [])
        }
      }, [config])

      // Collapse all event accordions whenever the editor details reopens.
      useEffect(() => {
        const el = eventsDetailsRef.current
        if (el === null) return undefined
        const onToggle = () => { if (el.open) setExpandedEventId(null) }
        el.addEventListener('toggle', onToggle)
        return () => el.removeEventListener('toggle', onToggle)
      }, [config !== null])

      /* ------------------------------------------------------- ③ session */

      const changeSession = (event) => {
        // Two-step: stage the target, ask for confirmation, then switch.
        setPendingId(event.target.value)
      }

      const cancelSessionSwitch = () => {
        setPendingId('')
      }

      const confirmSessionSwitch = async () => {
        const id = pendingId
        if (id === '') return
        const previous = selectedRef.current
        // Stash the unsaved tweak drafts of the session we are leaving so
        // switching away never loses them (restored on the way back).
        if (previous !== '' && previous !== id) {
          const stash = sessionDraftsRef.current.get(previous) ?? {}
          if (dirtyRef.current.session === true) stash.sleepiness = { ...sessionForm }
          if (dirtyRef.current.emotions === true) stash.emotions = { ...emotionForm }
          if (dirtyRef.current.persona === true) stash.persona = personaForm
          if (dirtyRef.current.energy === true) stash.energy = { cfg: { ...energyForm }, act: { ...actRateForm } }
          if (dirtyRef.current.decay === true) stash.decay = { ...decayForm }
          if (dirtyRef.current.events === true) stash.events = eventDraft.map((e) => ({ ...e }))
          if (stash.sleepiness !== undefined || stash.emotions !== undefined || stash.persona !== undefined || stash.energy !== undefined || stash.decay !== undefined || stash.events !== undefined) sessionDraftsRef.current.set(previous, stash)
        }
        setPendingId('')
        setSelectedId(id)
        selectedRef.current = id
        try {
          const body = await api(`/state?session=${encodeURIComponent(id)}`)
          if (cancelledRef.current) return
          const fresh = { ...body, sessions: mergeKnownTitles(Array.isArray(body.sessions) ? body.sessions : []) }
          setState(fresh.state !== null && typeof fresh.state === 'object' ? fresh.state : null)
          setToday(fresh.today !== null && typeof fresh.today === 'object' ? fresh.today : null)
          setNow(fresh.now !== null && typeof fresh.now === 'object' ? fresh.now : null)
          updateSessions(Array.isArray(fresh.sessions) ? fresh.sessions : [])
          setDiagnostics(fresh.diagnostics !== null && typeof fresh.diagnostics === 'object' ? fresh.diagnostics : { toolLog: [], errors: [] })
          setMoodHistory(Array.isArray(fresh.moodHistory) ? fresh.moodHistory.slice(0, 10) : [])
          setEventPreview(fresh.eventPreview !== null && typeof fresh.eventPreview === 'object' ? fresh.eventPreview : null)
          setMemories(Array.isArray(fresh.state?.memories) ? fresh.state.memories : [])
          setEpisodes(Array.isArray(fresh.state?.episodes) ? fresh.state.episodes : [])
          setMemConfirmId('')
          setMemFormOpen(false)
          setMemEditingId(null)
          const cached = sessionDraftsRef.current.get(id)
          if (cached !== undefined) {
            if (cached.sleepiness !== undefined) {
              setSessionForm({ ...cached.sleepiness })
              markDirty('session', true)
            } else {
              setSessionForm(toSessionForm(fresh.state))
              markDirty('session', false)
            }
            if (cached.emotions !== undefined) {
              setEmotionForm({ ...cached.emotions })
              markDirty('emotions', true)
            } else {
              setEmotionForm(toEmotionForm(fresh.state))
              markDirty('emotions', false)
            }
            if (cached.persona !== undefined) {
              setPersonaForm(cached.persona)
              markDirty('persona', true)
            } else {
              setPersonaForm(typeof fresh.state?.persona === 'string' ? fresh.state.persona : '')
              markDirty('persona', false)
            }
            if (cached.energy !== undefined) {
              if (cached.energy.cfg !== undefined) {
                setEnergyForm({ ...cached.energy.cfg })
                setActRateForm(cached.energy.act !== undefined ? { ...cached.energy.act } : toActRateForm(fresh.state?.scheduleTypes))
              } else {
                setEnergyForm({ ...cached.energy })
                setActRateForm(toActRateForm(fresh.state?.scheduleTypes))
              }
              markDirty('energy', true)
            } else {
              setEnergyForm(toEnergyForm(fresh.state?.sleepinessCfg))
              setActRateForm(toActRateForm(fresh.state?.scheduleTypes))
              markDirty('energy', false)
            }
            if (cached.decay !== undefined) {
              setDecayForm({ ...cached.decay })
              markDirty('decay', true)
            } else {
              setDecayForm(toDecayForm(fresh.state?.emotionCategories))
              markDirty('decay', false)
            }
            if (cached.events !== undefined) {
              setEventDraft(cached.events.map((e) => ({ ...e })))
              markDirty('events', true)
              setEvRequiredAttempted(false)
            } else {
              setEventDraft(Array.isArray(fresh.state?.randomEvents) ? fresh.state.randomEvents.map(toEventDraft) : [])
              markDirty('events', false)
              setEvRequiredAttempted(false)
            }
          } else {
            setSessionForm(toSessionForm(fresh.state))
            setEmotionForm(toEmotionForm(fresh.state))
            setPersonaForm(typeof fresh.state?.persona === 'string' ? fresh.state.persona : '')
            setEnergyForm(toEnergyForm(fresh.state?.sleepinessCfg))
            setActRateForm(toActRateForm(fresh.state?.scheduleTypes))
            setDecayForm(toDecayForm(fresh.state?.emotionCategories))
            setEventDraft(Array.isArray(fresh.state?.randomEvents) ? fresh.state.randomEvents.map(toEventDraft) : [])
            setEvRequiredAttempted(false)
            markDirty('session', false)
            markDirty('emotions', false)
            markDirty('persona', false)
            markDirty('energy', false)
            markDirty('decay', false)
            markDirty('events', false)
          }
          cachedBody = fresh
          setLoadError('')
          enrichTitles()
        } catch {
          // Keep the current view; the poll will retry.
        }
      }

      const saveSleepiness = async () => {
        const id = selectedRef.current
        if (!dirtyRef.current.session && !dirtyRef.current.energy) return
        if (id === '') {
          setMsgs((m) => ({ ...m, sleep: { ok: '', err: t().noState } }))
          return
        }
        setBusy((b) => ({ ...b, sleep: true }))
        setMsgs((m) => ({ ...m, sleep: { ok: '', err: '' } }))
        try {
          const patch = {}
          if (dirtyRef.current.session === true) patch.sleepiness = toNum(sessionForm.sleepiness, 0, 0, 100)
          if (dirtyRef.current.energy === true) {
            patch.sleepinessCfg = {
              drainPerReplyChar: toNum(energyForm.drainPerReplyChar, 0.01, 0, 1),
              idlePerHour: toNum(energyForm.idlePerHour, 0.5, 0, 20),
            }
            patch.scheduleTypes = ACT_RATE_IDS.map((id) => ({ id, sleepinessPerHour: toNum(actRateForm[id], ACT_RATE_FALLBACK[id], -20, 20) }))
          }
          await api('/session', { method: 'POST', body: JSON.stringify({ sessionId: id, patch }) })
          const stash = sessionDraftsRef.current.get(id)
          if (stash !== undefined) {
            delete stash.sleepiness
            delete stash.energy
          }
          markDirty('session', false)
          markDirty('energy', false)
          await refresh()
          setMsgs((m) => ({ ...m, sleep: { ok: t().saved, err: '' } }))
        } catch (cause) {
          setMsgs((m) => ({ ...m, sleep: { ok: '', err: localizeError(cause) } }))
        } finally {
          setBusy((b) => ({ ...b, sleep: false }))
        }
      }

      const saveEmotions = () => {
        const id = selectedRef.current
        if (id === '') return
        run('emo', async () => {
          let sum = 0
          const emotions = {}
          for (const eid of EMOTION_IDS) {
            if (eid === 'calm') continue
            // Slider percentages become fractions; calm fills the rest.
            const pct = toNum(emotionForm[eid], 0, 0, 100)
            emotions[eid] = pct / 100
            sum += pct
          }
          if (sum > 100) return { err: t().emotionSumError }
          emotions.calm = Math.max(0, 100 - sum) / 100
          await api('/session', { method: 'POST', body: JSON.stringify({ sessionId: id, patch: { emotions } }) })
          const stash = sessionDraftsRef.current.get(id)
          if (stash !== undefined) delete stash.emotions
          markDirty('emotions', false)
          await refresh()
        })
      }

      const resetEmotions = () => {
        const id = selectedRef.current
        if (id === '') return
        run('emo', async () => {
          // Baselines come from the session's emotion categories (falling
          // back to the config template); a missing set yields zeros and
          // the host re-normalizes.
          const categories = Array.isArray(state?.emotionCategories) && state.emotionCategories.length > 0
            ? state.emotionCategories
            : (Array.isArray(config?.emotions?.categories) ? config.emotions.categories : [])
          const emotions = {}
          for (const eid of EMOTION_IDS) {
            const cat = categories.find((c) => c.id === eid)
            const base = cat !== undefined ? Number(cat.baseline) : 0
            emotions[eid] = Number.isFinite(base) ? clamp(base, 0, 1) : 0
          }
          await api('/session', { method: 'POST', body: JSON.stringify({ sessionId: id, patch: { emotions, sleepiness: 0 } }) })
          const stash = sessionDraftsRef.current.get(id)
          if (stash !== undefined) {
            delete stash.emotions
            delete stash.sleepiness
          }
          markDirty('emotions', false)
          setSessionForm({ sleepiness: '0' })
          markDirty('session', false)
          await refresh()
        })
      }

      const savePersona = () => {
        const id = selectedRef.current
        if (id === '') return
        run('persona', async () => {
          await api('/session', { method: 'POST', body: JSON.stringify({ sessionId: id, patch: { persona: [...personaForm].slice(0, 2000).join('') } }) })
          const stash = sessionDraftsRef.current.get(id)
          if (stash !== undefined) delete stash.persona
          markDirty('persona', false)
          await refresh()
        })
      }

      const openMemAdd = () => {
        setMemEditingId(null)
        setMemForm({ text: '', importance: '3', keywords: '' })
        setMemRequiredAttempted(false)
        setMemFormOpen(true)
      }

      const openMemEdit = (mem) => {
        setMemEditingId(typeof mem.id === 'string' ? mem.id : null)
        setMemForm({
          text: typeof mem.text === 'string' ? mem.text : '',
          importance: String(toNum(mem.importance, 3, 1, 5)),
          keywords: Array.isArray(mem.keywords) ? mem.keywords.join(', ') : '',
        })
        setMemRequiredAttempted(false)
        setMemFormOpen(true)
      }

      const cancelMemForm = () => {
        setMemFormOpen(false)
        setMemEditingId(null)
        setMemRequiredAttempted(false)
        setMemForm({ text: '', importance: '3', keywords: '' })
      }

      const saveMem = () => {
        const id = selectedRef.current
        if (id === '') return
        if (String(memForm.text).trim() === '') {
          setMemRequiredAttempted(true)
          setMsgs((m) => ({ ...m, mem: { ok: '', err: t().memRequiredError } }))
          return
        }
        run('mem', async () => {
          const keywords = String(memForm.keywords).split(/[,，]/).map((k) => k.trim()).filter((k) => k !== '').slice(0, 20)
          const entry = {
            text: String(memForm.text).slice(0, 500),
            importance: toNum(memForm.importance, 3, 1, 5),
            keywords,
          }
          await api('/memory', {
            method: 'POST',
            body: JSON.stringify(memEditingId !== null
              ? { sessionId: id, action: 'update', entry: { ...entry, id: memEditingId } }
              : { sessionId: id, action: 'add', entry }),
          })
          setMemRequiredAttempted(false)
          setMemFormOpen(false)
          setMemEditingId(null)
          await refresh()
        })
      }

      const removeMem = (mem) => {
        const id = selectedRef.current
        if (id === '') return
        if (memConfirmId !== mem.id) {
          setMemConfirmId(mem.id)
          return
        }
        run('mem', async () => {
          await api('/memory', { method: 'POST', body: JSON.stringify({ sessionId: id, action: 'remove', entry: { id: mem.id } }) })
          setMemConfirmId('')
          await refresh()
        })
      }

      const exportData = () => {
        run('data', async () => {
          const body = await api('/export')
          const now = new Date()
          const stamp = `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}-${pad2(now.getHours())}${pad2(now.getMinutes())}`
          const blob = new Blob([JSON.stringify(body, null, 2)], { type: 'application/json' })
          const url = URL.createObjectURL(blob)
          const a = document.createElement('a')
          a.href = url
          a.download = `dsh-psyche-flow-backup-${stamp}.json`
          document.body.appendChild(a)
          a.click()
          a.remove()
          URL.revokeObjectURL(url)
          return t().dataExportDone
        })
      }

      const onImportFile = (event) => {
        const file = event.target.files !== null && event.target.files[0] !== undefined ? event.target.files[0] : null
        event.target.value = ''
        if (file === null) return
        const reader = new FileReader()
        reader.onload = () => {
          try {
            setImportData(JSON.parse(String(reader.result)))
            setMsgs((m) => ({ ...m, data: { ok: '', err: '' } }))
          } catch {
            setImportData(null)
            setMsgs((m) => ({ ...m, data: { ok: '', err: t().dataImportError } }))
          }
        }
        reader.onerror = () => setMsgs((m) => ({ ...m, data: { ok: '', err: t().dataImportError } }))
        reader.readAsText(file)
      }

      const confirmImport = () => {
        if (importData === null) return
        run('data', async () => {
          const body = await api('/import', { method: 'POST', body: JSON.stringify({ data: importData }) })
          setImportData(null)
          await refresh()
          return typeof body.summary === 'string' && body.summary !== '' ? `${t().dataImportDone} ${body.summary}` : t().dataImportDone
        })
      }

      const cancelImport = () => setImportData(null)

      const onEpisodicEnabled = (event) => {
        const id = selectedRef.current
        if (id === '') return
        run('epi', async () => {
          const base = state !== null && state.episodic !== null && typeof state.episodic === 'object' ? state.episodic : {}
          await api('/session', { method: 'POST', body: JSON.stringify({ sessionId: id, patch: { episodic: { ...base, enabled: event.target.checked } } }) })
          await refresh()
        })
      }

      const onPersonaEnabled = (event) => {
        const id = selectedRef.current
        if (id === '') return
        // Silent save: toggling shows no success message; failures still
        // surface in the shared persona message slot.
        setBusy((b) => ({ ...b, persona: true }))
        ;(async () => {
          try {
            await api('/session', { method: 'POST', body: JSON.stringify({ sessionId: id, patch: { personaEnabled: event.target.checked } }) })
            await refresh()
          } catch (cause) {
            setMsgs((m) => ({ ...m, persona: { ok: '', err: localizeError(cause) } }))
          } finally {
            setBusy((b) => ({ ...b, persona: false }))
          }
        })()
      }

      const saveDecay = () => {
        const id = selectedRef.current
        if (id === '') return
        run('decay', async () => {
          const categories = EMOTION_IDS.filter((id) => id !== 'calm').map((cat) => ({ id: cat, halfLifeHours: toNum(decayForm[cat], DEFAULT_HALF_LIFE[cat], 0.1, 720) }))
          await api('/session', { method: 'POST', body: JSON.stringify({ sessionId: id, patch: { emotionCategories: categories } }) })
          const stash = sessionDraftsRef.current.get(id)
          if (stash !== undefined) delete stash.decay
          markDirty('decay', false)
          await refresh()
        })
      }

      /* ------------------------------------------------------- ④ energy */

      /* ------------------------------------------------------- ⑤ events */

      const onEventsEnabled = (event) => {
        const id = selectedRef.current
        if (id === '') return
        run('ev', async () => {
          await api('/session', { method: 'POST', body: JSON.stringify({ sessionId: id, patch: { randomEventsEnabled: event.target.checked } }) })
          await refresh()
        })
      }

      const addEvent = () => {
        // De-dup: a second click while an untouched draft row is still open
        // must not create another row — re-focus the existing draft instead.
        const existing = eventDraft.find((e) => typeof e.id === 'string' && e.id.startsWith('new-') && e.name === '' && e.text === '' && e.exclusiveGroup === '' && e.cron === '0 9 * * *' && e.probability === '0.5' && e.cooldownDays === '1' && e.durationMinutes === '60' && e.sleepinessDelta === '0' && (!Array.isArray(e.emotionRows) || e.emotionRows.length === 0))
        if (existing !== undefined) {
          setExpandedEventId(existing.id)
          return
        }
        const id = 'new-' + newId()
        setEventDraft((prev) => [...prev, {
          id,
          name: '',
          text: '',
          exclusiveGroup: '',
          cron: '0 9 * * *',
          probability: '0.5',
          cooldownDays: '1',
          durationMinutes: '60',
          sleepinessDelta: '0',
          emotionRows: [],
        }])
        // New events start in the expanded edit state.
        setExpandedEventId(id)
        markDirty('events', true)
      }

      const changeEvent = (index, event) => {
        setEventDraft((prev) => prev.map((e, i) => (i === index ? event : e)))
        setCronFieldErrs((prev) => {
          if (prev[event.id] === undefined) return prev
          const next = { ...prev }
          delete next[event.id]
          return next
        })
        markDirty('events', true)
      }

      const removeEvent = (index) => {
        const id = eventDraft[index]?.id
        setEventDraft((prev) => prev.filter((_, i) => i !== index))
        if (id !== undefined) setExpandedEventId((cur) => (cur === id ? null : cur))
        markDirty('events', true)
      }

      const saveEvents = () => {
        // Validation only surfaces on save attempts: fresh run, clear any
        // previous per-field red borders first.
        setCronFieldErrs({})
        // Required fields: every row needs a non-empty name and text.
        const requiredMissing = []
        for (let i = 0; i < eventDraft.length; i += 1) {
          const e = eventDraft[i]
          if (String(e.name ?? '').trim() === '' || String(e.text ?? '').trim() === '') requiredMissing.push(i + 1)
        }
        if (requiredMissing.length > 0) {
          setEvRequiredAttempted(true)
          setMsgs((m) => ({ ...m, ev: { ok: '', err: t().evRequiredError(requiredMissing.join('、')) } }))
          return
        }
        const groupIssues = eventGroupIssuesOf(eventDraft)
        if (groupIssues.length > 0) {
          setMsgs((m) => ({ ...m, ev: { ok: '', err: groupIssues.map((i) => (i.type === 'sum' ? t().evGroupProbError(i.group) : t().evCronConsistencyError(i.group))).join('；') } }))
          return
        }
        const items = []
        for (let i = 0; i < eventDraft.length; i += 1) {
          const e = eventDraft[i]
          const parsedCron = validateCron(e.cron)
          if (!parsedCron.ok) {
            setCronFieldErrs((prev) => ({ ...prev, [e.id]: parsedCron.fieldOk }))
            setMsgs((m) => ({ ...m, ev: { ok: '', err: t().cronInvalidHint } }))
            return
          }
          // Assemble the structured rows back into {id: delta}; percentage
          // points (input) become fractions (−0.5..0.5) for the host.
          const deltas = {}
          for (const row of Array.isArray(e.emotionRows) ? e.emotionRows : []) {
            if (typeof row.id !== 'string' || row.id === '') continue
            deltas[row.id] = toNum(row.delta, 0, -50, 50) / 100
          }
          items.push({
            // Strip the local 'new-' draft prefix before persisting.
            id: typeof e.id === 'string' && e.id.startsWith('new-') ? e.id.slice(4) : (typeof e.id === 'string' && e.id !== '' ? e.id : newId()),
            name: e.name !== '' ? e.name : t().unnamedEvent,
            text: e.text,
            exclusiveGroup: [...String(e.exclusiveGroup ?? '')].slice(0, 50).join(''),
            cron: String(e.cron ?? '').trim(),
            probability: toNum(e.probability, 0.5, 0, 1),
            cooldownDays: toNum(e.cooldownDays, 1, 0, 30),
            durationMinutes: toNum(e.durationMinutes, 60, 1, 1440),
            sleepinessDelta: toNum(e.sleepinessDelta, 0, -50, 50),
            emotionDeltas: deltas,
          })
        }
        run('ev', async () => {
          const id = selectedRef.current
          if (id === '') return
          await api('/session', { method: 'POST', body: JSON.stringify({ sessionId: id, patch: { randomEvents: items } }) })
          const stash = sessionDraftsRef.current.get(id)
          if (stash !== undefined) delete stash.events
          markDirty('events', false)
          setEvRequiredAttempted(false)
          setCronFieldErrs({})
          await refresh()
        })
      }

      /* --------------------------------------------------------- render */

      const copy = t()
      const hasConfig = config !== null
      const whitelist = hasConfig && Array.isArray(config.whitelist) ? config.whitelist : []
      const sleepiness = Math.round(clamp(state !== null && typeof state.sleepiness === 'number' ? state.sleepiness : 0, 0, 100))
      const emotions = state !== null && state.emotions !== null && typeof state.emotions === 'object' ? state.emotions : {}
      let topEmotionId = ''
      let topEmotionValue = -1
      for (const id of EMOTION_IDS) {
        const v = Number(emotions[id])
        if (Number.isFinite(v) && v > topEmotionValue) { topEmotionValue = v; topEmotionId = id }
      }
      const topPercent = topEmotionId !== '' ? Math.round(clamp(topEmotionValue, 0, 1) * 100) : null
      const moodUpdateInfo = state !== null && state.lastMoodUpdate !== null && typeof state.lastMoodUpdate === 'object' ? state.lastMoodUpdate : null
      const moodUpdateAt = moodUpdateInfo !== null ? Number(moodUpdateInfo.at) : 0
      const moodUpdateText = state === null
        ? ''
        : !Number.isFinite(moodUpdateAt) || moodUpdateAt <= 0
          ? copy.moodUpdate(copy.moodUpdateNone, '')
          : copy.moodUpdate(relativeTime(moodUpdateAt, copy), typeof moodUpdateInfo.reason === 'string' ? moodUpdateInfo.reason : '')
      const emotionSliderSum = EMOTION_IDS.filter((id) => id !== 'calm').reduce((s, id) => s + Math.round(toNum(emotionForm[id], 0, 0, 100)), 0)
      const calmRemainder = Math.max(0, 100 - emotionSliderSum)
      const todayItems = today !== null && Array.isArray(today.items) ? today.items : []
      // {id:name} for schedule-type tags: host config only (the host always
      // ships localized names, so no client-side fallback is needed).
      const scheduleTypeNames = (() => {
        const map = {}
        if (hasConfig && Array.isArray(config.scheduleTypes)) {
          for (const t of config.scheduleTypes) {
            if (t !== null && typeof t === 'object' && typeof t.id === 'string' && typeof t.name === 'string' && t.name !== '') {
              map[t.id] = t.name
            }
          }
        }
        return map
      })()
      const hasNow = now !== null && typeof now.hhmm === 'string' && now.hhmm !== ''
      const activeItem = now !== null && now.active !== null && typeof now.active === 'object' ? now.active : null
      const isActiveItem = (item) => {
        if (activeItem === null) return false
        if (typeof activeItem.id === 'string' && typeof item.id === 'string') return activeItem.id === item.id
        return activeItem.start === item.start && activeItem.title === item.title
      }
      const timelineRows = []
      if (todayItems.length > 0) {
        // Insert the "now / free" marker before the first not-yet-ended item
        // (end > now.hhmm, string compare); append when all are ended.
        let markerIndex = todayItems.length
        if (hasNow && activeItem === null) {
          for (let i = 0; i < todayItems.length; i += 1) {
            const end = typeof todayItems[i].end === 'string' ? todayItems[i].end : ''
            if (end > now.hhmm) { markerIndex = i; break }
          }
        }
        for (let i = 0; i < todayItems.length; i += 1) {
          if (hasNow && activeItem === null && i === markerIndex) timelineRows.push({ kind: 'marker' })
          const item = todayItems[i]
          timelineRows.push({ kind: 'item', item, active: isActiveItem(item) })
        }
        if (hasNow && activeItem === null && markerIndex === todayItems.length) timelineRows.push({ kind: 'marker' })
      }
      const nextLineForEmpty = hasNow && now.next !== null && typeof now.next === 'object' && typeof now.next.title === 'string'
        ? copy.nowNext(typeof now.next.label === 'string' ? now.next.label : '', `${now.next.start ?? ''}`, now.next.title)
        : ''
      const todayTitle = copy.todayScheduleTitle
      const wlTriggerText = () => copy.wlSelected(wlDraft.length)
      const wlSessions = sessions.filter((s) => s.whitelisted === true)
      const lastInjection = diagnostics !== null && diagnostics.lastInjection !== null && typeof diagnostics.lastInjection === 'object' && typeof diagnostics.lastInjection[selectedId] === 'object'
        ? diagnostics.lastInjection[selectedId]
        : null
      const recalledIds = new Set((lastInjection !== null && Array.isArray(lastInjection.recalled) ? lastInjection.recalled : []).map((r) => r.id))
      const memFiltered = memories.filter((m) => {
        if (memSearch === '') return true
        const q = memSearch.toLowerCase()
        const hay = `${typeof m.text === 'string' ? m.text : ''} ${Array.isArray(m.keywords) ? m.keywords.join(' ') : ''}`.toLowerCase()
        return hay.includes(q)
      })
      const memShown = memFiltered.slice(0, 100)
      const pendingSession = pendingId !== '' && pendingId !== selectedId ? sessions.find((s) => s.id === pendingId) : undefined
      const evRequiredMissing = eventDraft.map((e, i) => (String(e.name ?? '').trim() === '' || String(e.text ?? '').trim() === '' ? i : -1)).filter((i) => i >= 0)
      const loadingLine = () => h('p', { className: 'pf-cfg__hint' }, copy.loading)
      const topError = !hasConfig && loadError !== ''
        ? h('div', { className: 'pf-cfg__card' }, h('p', { className: 'pf-cfg__msg is-err', 'aria-live': 'polite' }, loadError))
        : null

      return h(
        'div',
        { className: 'pf-cfg' },

        topError,

        /* ① session whitelist */
        h('div', { className: 'pf-cfg__card' },
          h('div', { className: 'pf-cfg__cardHead' },
            h('span', { className: 'pf-cfg__cardTitle' }, copy.whitelistTitle),
            h('span', { style: { flex: 1 } }),
            h('button', { type: 'button', className: 'pf-cfg__btn is-sm', style: { minWidth: '64px' }, onClick: manualRefresh, disabled: busy.wl === true || refreshCooling }, refreshCooling ? copy.refreshedLabel : copy.refresh),
          ),
          !hasConfig || sessions.length === 0 || !titlesReady
            ? loadingLine()
            : [
                h('div', { key: 'drop', className: 'pf-cfg__drop', ref: wlRef },
                  h('button', { type: 'button', className: 'pf-cfg__btn pf-cfg__dropTrig', disabled: busy.wl === true, 'aria-expanded': wlOpen, onClick: toggleWhitelist }, wlTriggerText()),
                  h('button', { type: 'button', className: 'pf-cfg__btn is-sm', onClick: (event) => { event.stopPropagation(); clearWhitelistDraft() }, disabled: busy.wl === true || wlDraft.length === 0 }, copy.clearAll),
                  wlOpen
                    ? h('div', { className: 'pf-cfg__dropPanel' },
                        sessions.map((s, index) => {
                          const lbl = sessionRowLabel(s)
                          const capped = !wlDraft.includes(s.id) && wlDraft.length >= MAX_WHITELIST
                          const counted = capped
                          return h('label', { key: s.id, className: 'pf-cfg__toggle pf-cfg__dropOpt', title: capped || counted ? copy.wlMaxHint : lbl.title },
                            h('input', {
                              name: `pf-session-${s.id}`,
                              type: 'checkbox',
                              checked: wlDraft.includes(s.id),
                              disabled: busy.wl === true || capped || counted,
                              onChange: (event) => onToggleSession(s.id, event.target.checked),
                            }),
                            lbl.text,
                          )
                        }),
                      )
                    : null,
                ),
                wlDraftDirty
                  ? h('div', { key: 'actions', className: 'pf-cfg__wlActions' },
                      h('p', { className: 'pf-cfg__hint' }, copy.wlConfirmHint),
                      h('div', { className: 'pf-cfg__actions' },
                        h('button', { type: 'button', className: 'pf-cfg__btn is-sm', onClick: cancelWhitelist, disabled: busy.wl === true }, copy.switchCancel),
                        h('button', { type: 'button', className: 'pf-cfg__btn is-sm is-danger-solid', onClick: confirmWhitelist, disabled: busy.wl === true || !wlDraftDirty }, copy.wlConfirm),
                      ),
                    )
                  : null,
              ],
          whitelist.length > MAX_WHITELIST ? h('p', { className: 'pf-cfg__hint is-warn' }, copy.wlMaxHint) : null,
          renderMsg('wl'),
        ),

        /* session picker — shared by the cards below */
        h('div', { className: 'pf-cfg__card' },
          h('div', { className: 'pf-cfg__cardHead' },
            h('span', { className: 'pf-cfg__cardTitle' }, copy.pickSession),
            h('span', { style: { flex: 1 } }),
            h('select', { name: 'pf-session', className: 'pf-cfg__sel', style: { maxWidth: '220px' }, 'aria-label': copy.pickSession, value: pendingId !== '' ? pendingId : selectedId, disabled: !hasConfig || (sessions.length > 0 && wlSessions.length === 0), onChange: changeSession },
              sessions.length === 0 ? h('option', { value: '' }, !hasConfig ? copy.loading : copy.noSessions) : null,
              selectedId === '' && pendingId === '' ? h('option', { value: '', disabled: true }, copy.pickSession) : null,
              selectedId !== '' && !wlSessions.some((s) => s.id === selectedId)
                ? h('option', { value: selectedId }, sessionRowLabel(sessions.find((s) => s.id === selectedId) ?? { id: selectedId }).text)
                : null,
              wlSessions.map((s) => {
                const lbl = sessionRowLabel(s)
                return h('option', { key: s.id, value: s.id, title: lbl.title }, lbl.text)
              }),
            ),
          ),
          hasConfig && sessions.length > 0 && wlSessions.length === 0
            ? h('p', { className: 'pf-cfg__hint is-warn' }, copy.wlPickHint)
            : null,
          pendingSession !== undefined
            ? h('div', { className: 'pf-cfg__switch' },
                h('p', { className: 'pf-cfg__hint' }, copy.switchHint(sessionRowLabel(pendingSession).text)),
                h('div', { className: 'pf-cfg__actions' },
                  h('button', { type: 'button', className: 'pf-cfg__btn is-primary', onClick: confirmSessionSwitch, disabled: busy.sess === true }, copy.switchConfirm),
                  h('button', { type: 'button', className: 'pf-cfg__btn', onClick: cancelSessionSwitch }, copy.switchCancel),
                ),
              )
            : null,
        ),

        /* ② emotions */
        h('div', { className: 'pf-cfg__card' },
          h('div', { className: 'pf-cfg__cardHead' },
            h('span', { className: 'pf-cfg__cardTitle' }, copy.sessionMindTitle),
          ),
          !hasConfig
            ? loadingLine()
            : state === null
            ? h('p', { className: 'pf-cfg__hint' }, copy.noState)
            : [
                h('div', { key: 'primary', className: 'pf-cfg__statusHead' },
                  h('span', { className: 'pf-cfg__mood' }, topEmotionId === '' ? '—' : emotionName(copy, topEmotionId)),
                  h('span', { className: 'pf-cfg__moodLabel' }, topPercent === null ? '' : `${copy.primaryEmotionLabel} · ${topPercent}%`),
                ),
                EMOTION_IDS.map((id) => {
                  const v = Number(emotions[id])
                  return h(Bar, { key: id, name: emotionName(copy, id), value: Math.round(clamp((Number.isFinite(v) ? v : 0), 0, 1) * 100), label: '%' })
                }),
                h(Bar, { key: 'energyBar', name: copy.energyPrefix, value: sleepiness, label: energyLabelOf(copy, sleepiness) }),
                h('p', { key: 'moodUpdate', className: 'pf-cfg__hint' }, moodUpdateText),
                moodHistory.length > 0 ? h('div', { key: 'moodHistory', className: 'pf-cfg__moodHist' },
                  h('span', { className: 'pf-cfg__moodHistTitle' }, copy.moodHistoryTitle),
                  moodHistory.map((row, i) => h('div', { key: `${row.at}-${i}`, className: 'pf-cfg__moodHistRow' }, `${fmtMdHm(row.at)}${typeof row.reason === 'string' && row.reason !== '' ? ` · ${row.reason}` : ''}`)),
                ) : null,
                h('details', { key: 'sleepiness', className: 'pf-cfg__details' },
                  h('summary', null, copy.sleepinessTitle),
                  h('div', { className: 'pf-cfg__detailsBody' },
                    h('div', { key: 'tweak', className: 'pf-cfg__grid' },
                      h(Field, { label: copy.energyAdjust },
                        h('input', { name: 'pf-sess-sleepiness', className: 'pf-cfg__inp', type: 'number', min: 0, max: 100, step: 1, value: sessionForm.sleepiness, onChange: (e) => { setSessionForm({ ...sessionForm, sleepiness: e.target.value }); markDirty('session', true) } }),
                      ),
                      h(Field, { label: copy.fieldDrain },
                        h('input', { name: 'pf-en-drain', className: 'pf-cfg__inp', type: 'number', min: 0, max: 1, step: 0.001, value: energyForm.drainPerReplyChar, onChange: (e) => { setEnergyForm({ ...energyForm, drainPerReplyChar: e.target.value }); markDirty('energy', true) } }),
                      ),
                      h(Field, { label: copy.fieldIdle },
                        h('input', { name: 'pf-en-idle', className: 'pf-cfg__inp', type: 'number', min: 0, max: 20, step: 0.1, value: energyForm.idlePerHour, onChange: (e) => { setEnergyForm({ ...energyForm, idlePerHour: e.target.value }); markDirty('energy', true) } }),
                      ),
                    ),
                    h('p', { className: 'pf-cfg__hint', style: { fontWeight: 500 } }, copy.actRateTitle),
                    h('p', { className: 'pf-cfg__hint' }, copy.actRateHint),
                    h('div', { className: 'pf-cfg__grid' },
                      ACT_RATE_IDS.map((id, i) => h(Field, { key: id, label: copy.actRateNames[i] ?? id },
                        h('input', { name: `pf-act-${id}`, className: 'pf-cfg__inp', type: 'number', min: -20, max: 20, step: 1, value: actRateForm[id], onChange: (e) => { setActRateForm({ ...actRateForm, [id]: e.target.value }); markDirty('energy', true) } }),
                      )),
                    ),
                    h('div', { className: 'pf-cfg__actions' },
                      renderMsg('sleep'),
                      h('button', { type: 'button', className: 'pf-cfg__btn is-primary', onClick: saveSleepiness, disabled: busy.sleep === true || (!dirty.session && !dirty.energy) }, copy.save),
                    ),
                  ),
                ),
                h('details', { key: 'emotions', className: 'pf-cfg__details' },
                  h('summary', null, copy.emotionAdjustTitle),
                  h('div', { className: 'pf-cfg__detailsBody' },
                    h('p', { className: 'pf-cfg__hint' }, copy.calmRemainder(calmRemainder)),
                    EMOTION_IDS.filter((id) => id !== 'calm').map((id) => h('div', { key: id, className: 'pf-emoRow' },
                      h('span', { className: 'pf-emoName' }, emotionName(copy, id)),
                      h('input', { name: `pf-emo-${id}`, className: 'pf-emoRange', type: 'range', min: 0, max: 100, step: 1, value: emotionForm[id], disabled: state === null || busy.sess === true, onChange: (e) => { setEmotionForm({ ...emotionForm, [id]: e.target.value }); markDirty('emotions', true) } }),
                      h('span', { className: 'pf-emoVal' }, `${Math.round(toNum(emotionForm[id], 0, 0, 100))}%`),
                    )),
                    h('div', { className: 'pf-cfg__actions' },
                      renderMsg('emo'),
                      h('button', { type: 'button', className: 'pf-cfg__btn is-primary', onClick: saveEmotions, disabled: busy.sess === true || !dirty.emotions }, copy.saveEmotions),
                      h('button', { type: 'button', className: 'pf-cfg__btn is-sm', onClick: resetEmotions, disabled: busy.sess === true }, copy.resetEmotionsLabel),
                    ),
                    h('p', { className: 'pf-cfg__hint', style: { fontWeight: 500 } }, copy.decayTitle),
                    h('p', { className: 'pf-cfg__hint' }, copy.decayHint),
                    h('div', { className: 'pf-cfg__grid' },
                      EMOTION_IDS.filter((id) => id !== 'calm').map((id) => h(Field, { key: id, label: emotionName(copy, id) },
                        h('input', { name: `pf-decay-${id}`, className: 'pf-cfg__inp', type: 'number', min: 0.1, max: 720, step: 0.1, value: decayForm[id], onChange: (e) => { setDecayForm({ ...decayForm, [id]: e.target.value }); markDirty('decay', true) } }),
                      )),
                    ),
                    h('div', { className: 'pf-cfg__actions' },
                      renderMsg('decay'),
                      h('button', { type: 'button', className: 'pf-cfg__btn is-primary', onClick: saveDecay, disabled: busy.decay === true || !dirty.decay }, copy.saveDecay),
                    ),
                  ),
                ),
              ],
        ),

        /* ③ schedule */
        h('div', { className: 'pf-cfg__card' },
          h('div', { className: 'pf-cfg__cardHead' },
            h('span', { className: 'pf-cfg__cardTitle' }, todayTitle),
          ),
          !hasConfig
            ? loadingLine()
            : todayItems.length === 0
            ? h('div', { className: 'pf-tl__empty' },
                h('p', { className: 'pf-cfg__hint' }, copy.todayEmptyRelax),
                nextLineForEmpty !== '' ? h('p', { className: 'pf-tl__next', style: { margin: 0 } }, nextLineForEmpty) : null,
              )
            : h('div', { className: 'pf-tl' },
                timelineRows.map((row, index) => row.kind === 'marker'
                  ? h(TimelineMarkerRow, { key: 'now-marker', now })
                  : h(TimelineItemRow, { key: row.item.id ?? index, item: row.item, active: row.active === true, typeNames: scheduleTypeNames }),
                ),
              ),
          h('p', { className: 'pf-cfg__hint' }, copy.scheduleHint),
        ),

        /* ④ persona */
        h('div', { className: 'pf-cfg__card' },
          h('div', { className: 'pf-cfg__cardHead' },
            h('span', { className: 'pf-cfg__cardTitle' }, copy.personaTitle),
          ),
          !hasConfig
            ? loadingLine()
            : [
                h('label', { key: 'toggle', className: 'pf-cfg__toggle' },
                  h('input', { name: 'pf-persona-enabled', type: 'checkbox', checked: state?.personaEnabled !== false, disabled: busy.persona === true, onChange: onPersonaEnabled }),
                  copy.personaEnabledLabel,
                ),
                h('textarea', { key: 'area', name: 'pf-persona', className: 'pf-cfg__area', rows: 4, maxLength: 2000, placeholder: typeof config?.persona === 'string' && config.persona !== '' ? config.persona : DEFAULT_PERSONA, 'aria-label': copy.personaTitle, value: personaForm, disabled: busy.persona === true || state?.personaEnabled === false, onChange: (e) => { setPersonaForm(e.target.value); markDirty('persona', true) } }),
                h('div', { key: 'count', className: 'pf-cfg__actions' },
                  h('span', { className: 'pf-cfg__count' }, `${[...personaForm].length} / 2000`),
                  h('span', { style: { flex: 1 } }),
                  renderMsg('persona'),
                  h('button', { type: 'button', className: 'pf-cfg__btn is-sm is-primary', onClick: savePersona, disabled: busy.persona === true || !dirty.persona }, copy.savePersona),
                ),
              ],
          h('p', { className: 'pf-cfg__hint' }, copy.personaHint),
        ),

        /* memory */
        h('div', { className: 'pf-cfg__card' },
          h('div', { className: 'pf-cfg__cardHead' },
            h('span', { className: 'pf-cfg__cardTitle' }, copy.memoryTitle),
            h('span', { style: { flex: 1 } }),
            h('input', { name: 'pf-mem-search', className: 'pf-cfg__inp', style: { maxWidth: '200px' }, placeholder: copy.memorySearch, value: memSearch, onChange: (e) => setMemSearch(e.target.value) }),
            h('button', { type: 'button', className: 'pf-cfg__btn is-sm', onClick: openMemAdd, disabled: busy.mem === true }, copy.memoryAdd),
          ),
          !hasConfig
            ? loadingLine()
            : [
                h('div', { key: 'episodic', className: 'pf-cfg__episodic' },
                  h('label', { className: 'pf-cfg__toggle' },
                    h('input', { name: 'pf-episodic-enabled', type: 'checkbox', checked: state?.episodic?.enabled !== false, disabled: busy.epi === true, onChange: onEpisodicEnabled }),
                    copy.episodicTitle,
                  ),
                  episodes.length === 0
                    ? h('p', { className: 'pf-cfg__hint' }, copy.episodicEmpty)
                    : episodes.slice(0, 50).map((ep) => h('div', { key: ep.id ?? ep.dayISO, className: 'pf-cfg__epiRow' },
                        `${fmtMd(ep.dayISO)} · ${String(ep.text ?? '').slice(0, 60)} · ${copy.episodicVividness(episodicVividnessOf(ep, state?.episodic))}`,
                      )),
                ),
                memFormOpen ? h('div', { key: 'form', className: 'pf-cfg__memForm' },
                    h('textarea', { name: 'pf-mem-text', className: 'pf-cfg__area' + (memRequiredAttempted && String(memForm.text).trim() === '' ? ' is-err' : ''), rows: 3, maxLength: 500, placeholder: copy.memoryText, value: memForm.text, onChange: (e) => setMemForm({ ...memForm, text: e.target.value }) }),
                    h('div', { className: 'pf-cfg__grid' },
                      h(Field, { label: copy.memoryImportanceLabel },
                        h('input', { name: 'pf-mem-imp', className: 'pf-cfg__inp', type: 'number', min: 1, max: 5, step: 1, value: memForm.importance, onChange: (e) => setMemForm({ ...memForm, importance: e.target.value }) }),
                      ),
                      h(Field, { label: copy.memoryKeywords },
                        h('input', { name: 'pf-mem-kw', className: 'pf-cfg__inp', value: memForm.keywords, onChange: (e) => setMemForm({ ...memForm, keywords: e.target.value }) }),
                      ),
                    ),
                    h('div', { className: 'pf-cfg__actions' },
                      renderMsg('mem'),
                      h('button', { type: 'button', className: 'pf-cfg__btn is-primary', onClick: saveMem, disabled: busy.mem === true }, copy.memorySave),
                      h('button', { type: 'button', className: 'pf-cfg__btn', onClick: cancelMemForm }, copy.memoryCancel),
                    ),
                  ) : null,
                memShown.length === 0
                  ? h('p', { key: 'empty', className: 'pf-cfg__hint' }, copy.memoryEmpty)
                  : memShown.map((mem) => {
                      const meta = [
                        copy.memoryImportance(Math.round(toNum(mem.importance, 3, 1, 5))),
                        copy.memoryCreated(fmtMd(mem.createdAt)),
                        copy.memoryRecalledAt(typeof mem.lastRecalledAt === 'number' && mem.lastRecalledAt > 0 ? fmtMd(mem.lastRecalledAt) : '—'),
                      ].join(' · ')
                      return h('div', { key: mem.id, className: 'pf-cfg__memRow' },
                        h('div', { className: 'pf-cfg__memTop' },
                          h('div', { className: 'pf-cfg__memText' }, typeof mem.text === 'string' ? mem.text : ''),
                          h('div', { className: 'pf-cfg__memBtns' },
                            h('button', { type: 'button', className: 'pf-cfg__btn is-sm', onClick: () => openMemEdit(mem), disabled: busy.mem === true }, copy.memoryEdit),
                            h('button', { type: 'button', className: 'pf-cfg__btn is-sm is-danger', onClick: () => removeMem(mem), disabled: busy.mem === true }, memConfirmId === mem.id ? copy.memoryDeleteConfirm : copy.memoryDelete),
                          ),
                        ),
                        h('div', { className: 'pf-cfg__memMeta' },
                          h('span', null, meta),
                          recalledIds.has(mem.id) ? h('span', { className: 'pf-cfg__badge' }, copy.memoryRecalledBadge) : null,
                          Array.isArray(mem.keywords) && mem.keywords.length > 0
                            ? h('span', { className: 'pf-cfg__memKw' }, mem.keywords.map((k, i) => h('span', { key: i, className: 'pf-cfg__tag' }, k)))
                            : null,
                        ),
                      )
                    }),
                memories.length > memShown.length ? h('p', { key: 'tooMany', className: 'pf-cfg__hint' }, copy.memoryTooMany(memShown.length, memories.length)) : null,
              ],
        ),

        /* ⑥ random events */
        h('div', { className: 'pf-cfg__card' },
          h('div', { className: 'pf-cfg__cardHead' },
            h('span', { className: 'pf-cfg__cardTitle' }, copy.eventsTitle),
          ),
          !hasConfig ? loadingLine() : h('label', { className: 'pf-cfg__toggle' },
            h('input', { name: 'pf-ev-enabled', type: 'checkbox', checked: state?.randomEventsEnabled !== false, disabled: busy.ev === true, onChange: onEventsEnabled }),
            copy.eventsEnabled,
          ),
          !hasConfig ? null : h('details', { className: 'pf-cfg__details', ref: eventsDetailsRef },
            h('summary', null, copy.eventsEditor),
            h('div', { className: 'pf-cfg__detailsBody' },
              eventDraft.length === 0
                ? h('p', { className: 'pf-cfg__hint' }, copy.eventsEmpty)
                : eventDraft.map((event, index) => {
                    const open = expandedEventId === event.id
                    const name = event.name !== '' ? event.name : copy.unnamedEvent
                    return h('div', { key: event.id ?? index, className: 'pf-ev' },
                      h('button', { type: 'button', className: 'pf-ev__head', onClick: () => setExpandedEventId(open ? null : event.id), 'aria-expanded': open },
                        h('span', { className: 'pf-ev__chevron' }, open ? '▾' : '▸'),
                        h('span', { className: 'pf-ev__name', title: name }, name),
                        h('span', { className: 'pf-ev__sum', title: evSummary(event, copy) }, evSummary(event, copy)),
                      ),
                      open ? h(EventRow, { event, index, cronErrs: cronFieldErrs[event.id], onChange: changeEvent, onRemove: removeEvent, requiredMissing: evRequiredAttempted && evRequiredMissing.includes(index) }) : null,
                    )
                  }),
              h('div', { className: 'pf-cfg__actions' },
                h('button', { type: 'button', className: 'pf-cfg__btn is-ghost', onClick: addEvent, disabled: busy.ev === true }, copy.addEvent),
                renderMsg('ev'),
                h('button', { type: 'button', className: 'pf-cfg__btn is-primary', onClick: saveEvents, disabled: busy.ev === true || !dirty.events }, copy.saveEvents),
              ),
            ),
          ),
          !hasConfig ? null : h('details', { className: 'pf-cfg__details' },
            h('summary', null, copy.eventPreviewTitle),
            h('div', { className: 'pf-cfg__detailsBody' },
              eventPreview === null || eventPreview.enabled === false
                ? h('p', { className: 'pf-cfg__hint' }, copy.eventPreviewOff)
                : !Array.isArray(eventPreview.rows) || eventPreview.rows.length === 0
                  ? h('p', { className: 'pf-cfg__hint' }, copy.eventPreviewEmpty)
                  : eventPreview.rows.map((row) => h('div', { key: row.id ?? row.name, className: 'pf-cfg__prevRow' },
                      `${fmtTime(row.nextAt)} · ${typeof row.name === 'string' ? row.name : ''} · ${Math.round(toNum(row.probability, 0, 0, 1) * 100)}%`,
                      typeof row.blockedUntil === 'number' && row.blockedUntil > 0 ? ` · ${copy.eventPreviewCooldown(fmtMdHm(row.blockedUntil))}` : '',
                    )),
            ),
          ),
        ),

        /* injection preview */
        h('div', { className: 'pf-cfg__card' },
          h('div', { className: 'pf-cfg__cardHead' },
            h('span', { className: 'pf-cfg__cardTitle' }, copy.injectionPreviewTitle),
            h('span', { style: { flex: 1 } }),
            h('button', { type: 'button', className: 'pf-cfg__btn is-sm', style: { minWidth: '64px' }, onClick: manualRefresh, disabled: refreshCooling }, refreshCooling ? copy.refreshedLabel : copy.refresh),
          ),
          !hasConfig
            ? loadingLine()
            : lastInjection !== null && typeof lastInjection.text === 'string'
              ? [
                  h('p', { key: 'meta', className: 'pf-cfg__hint' }, copy.previewMeta([...lastInjection.text].length, Number.isFinite(Number(lastInjection.budget)) ? Number(lastInjection.budget) : '—', fmtTime(lastInjection.at))),
                  h('pre', { key: 'pre', className: 'pf-cfg__preview' }, lastInjection.text),
                ]
              : h('p', { className: 'pf-cfg__hint' }, copy.previewEmpty),
        ),

        /* data */
        h('div', { className: 'pf-cfg__card' },
          h('div', { className: 'pf-cfg__cardHead' },
            h('span', { className: 'pf-cfg__cardTitle' }, copy.dataTitle),
          ),
          !hasConfig
            ? loadingLine()
            : [
                importData !== null
                  ? h('div', { key: 'confirm', className: 'pf-cfg__switch' },
                      h('p', { className: 'pf-cfg__hint' }, copy.dataImportHint),
                      h('div', { className: 'pf-cfg__actions' },
                        h('button', { type: 'button', className: 'pf-cfg__btn is-danger-solid', onClick: confirmImport, disabled: busy.data === true }, copy.dataImportConfirm),
                        h('button', { type: 'button', className: 'pf-cfg__btn', onClick: cancelImport }, copy.dataCancel),
                      ),
                    )
                  : null,
                h('div', { key: 'actions', className: 'pf-cfg__actions' },
                  renderMsg('data'),
                  h('button', { type: 'button', className: 'pf-cfg__btn', onClick: exportData, disabled: busy.data === true }, copy.dataExport),
                  h('button', { type: 'button', className: 'pf-cfg__btn', onClick: () => { if (fileInputRef.current !== null) fileInputRef.current.click() } }, copy.dataImport),
                  h('input', { ref: fileInputRef, type: 'file', accept: '.json,application/json', style: { display: 'none' }, onChange: onImportFile }),
                ),
              ],
        ),

        /* ⑧ manual — always last */
        h('details', { className: 'pf-cfg__manual' },
          h('summary', null, copy.manualTitle),
          h('div', { className: 'pf-cfg__manualBody' },
            copy.manual.map((section, index) =>
              h('div', { key: index, className: 'pf-cfg__manualSection' },
                h('div', { className: 'pf-cfg__manualHead' }, section.title),
                section.lines.map((line, lineIndex) => h('p', { key: lineIndex, className: 'pf-cfg__manualP' }, line)),
              ),
            ),
          ),
        ),
      )
    }

    /* -------------------------------------------------------------------- */

    return {
      inject: ['slots'],
      apply(ctx) {
        let dispose = null
        try {
          dispose = ctx.slots.inject('settings.section', function* () {
            yield ctx.slots.register(
              {
                name: 'settings.section',
                id: 'dsh-psyche-flow',
                order: 41,
                label: () => t().section,
                inject: () => ({}),
              },
              SettingsPage,
            )
          })
        } catch (error) {
          console.error('[dsh-psyche-flow] settings slot failed', error)
        }
        return () => {
          try {
            if (typeof dispose === 'function') dispose()
            else if (dispose !== null && typeof dispose === 'object' && typeof dispose.dispose === 'function') dispose.dispose()
          } catch {
            // Cleanup must never throw.
          }
        }
      },
    }
  },
})
