# dsh-psyche-flow

**English** | [中文](README.zh-CN.md)

A living inner world for whitelisted DeepSeek Harness chat sessions: **persona, eight-emotion distribution, sleepiness, classified schedules, cron random events, and fading memories**. State is injected as a system-reminder snapshot (no cost when unchanged, replaced in place when it changes, hard token cap), alongside seven model-callable tools (schedule, events, config, chat search) and the `/psyche` session command. Design inspired by dsh-fish-soul and dsh-fish-memory. Zero runtime dependencies; all data stays local.

## Features

- **Per-session settings**: everything below the session picker (sleepiness parameters, random event list and switch, emotion duration, persona switch and text) is computed **per session** — different sessions can have different temperaments, routines, and random events. Global only: whitelist, timezone, injection budget and refresh granularity, global default persona, memory config, emotion-update cost switch, and the master schedule. Same-named config keys act as **templates for new sessions** and never affect existing ones.
- **Persona**: each session can set its own character text (leave blank for the global default) with an independent injection switch (so it never fights other persona plugins). The persona block sits at the very beginning of the injected state, only for whitelisted sessions.
- **Emotion distribution (model-maintained)**: eight emotions (joy / sadness / anger / calm / fear / disgust / surprise / contempt) as percentages that always sum to 100% — mathematically unable to overflow or hit zero. Each emotion returns to calm with its own half-life (defaults: surprise 0.5 h, anger 1.5 h, fear 2 h, disgust 3 h, contempt 4 h, joy 4 h, sadness 6 h); **durations are per-emotion adjustable in the panel to match a persona's temperament** (larger = it lasts longer). After each turn the current session's model reviews the conversation and outputs a new distribution (with a confidence score; below the threshold it is skipped), blended 6:4 with the current one (debounce, timeout protection, silent skip on failure, can be disabled).
- **Sleepiness (single variable, accumulates)** : 0–100, 0 = wide awake, 100 = exhausted; new sessions start at 0. Reply length adds sleepiness (rate adjustable), idle time adds it slowly (default +2 per hour, adjustable), work/sport/social/leisure add more; **only sleep/rest schedules reduce it**. Ten tone tiers (one per 10 points, from "energetic and upbeat" to "barely keeping your eyes open") are injected as **soft guidance** — prompt-level shaping only, never output truncation.
- **Classified schedule (master + sub)**: seven types (sleep / rest / work / sport / social / leisure / other), each defining hourly sleepiness change and emotion bias; the ongoing activity slowly drifts the emotion distribution toward its bias. **The master schedule is shared globally; each session additionally has its own sub-schedule** (written by the model via `psyche_schedule_set`, visible and effective only in that session, marked "Exclusive" in the panel). By default the model only edits the current session's sub-schedule; the global master schedule is changed **only on your explicit request** (tool `scope` parameter). The panel shows a read-only today view with a "now" marker; any date within the next year and weekly recurrence are supported.
- **cron random events (timed dice rolls)**: a `cron` expression (minute hour weekday date month, supporting `*`, lists, ranges, and steps; fields combine with AND; **weekday and date/month are mutually exclusive — set only one side**) decides when to roll, `probability` decides whether it happens. Events in the same exclusive group must share an identical cron and their probabilities must sum to ≤ 1 (hard validation on save). The model configures **the current session's** events via `psyche_event_set` / `psyche_event_query`.
- **Fading memory (per session, two tiers)**: ① fragment memories: freshness decays over time (the older, the fainter); recalled hits inject top N; the panel can browse/search/add/edit/delete them; ② **episodic memory**: when a day's conversation exceeds a threshold (default 800 chars) it is compressed into an "episode" (summary + detail + keywords); the older the episode, the shorter its budget (forgetting curve f(n), floored at 10%), the summary stays in context, and a keyword hit injects the **fuller detail**; days without conversation generate nothing; batch re-compression happens at most once per day. Both persist locally, unaffected by context compression or overflow. Optional model auto-extraction (off by default).
- **Model-configurable settings**: `psyche_config_set` / `psyche_config_query` let the model change persona, switches, emotion updates, sleepiness parameters, random-event switches, memory parameters, and more; the session whitelist can only be managed in the panel.
- **Chat history search**: `psyche_chat_search` lets the model full-text search this session's chat history by keyword (returns time, speaker, and excerpt) — current session only.
- **Transparency & predictability**: the panel shows the complete injection preview (full text + budget usage), mood history (last 10 update times), and a 24-hour roll preview (trigger times, probabilities, cooldowns).
- **Memory panel**: browse/search/add/edit/delete memories per session (importance, keywords, "recalled" badge); Chinese dictionary-based word segmentation for recall (1555 words, longest-match).
- **Emotion-update confidence gate**: the model scores its own judgment; below the threshold (default 50) the update is skipped and logged — a wrong guess never speaks through the AI.
- **Session control**: send `/psyche off` in a chat to pause injection and updates for that session, `/psyche on` to resume; subagent sessions are never injected.
- **Portable data**: the panel's "Data" card exports all state (config, master schedule, all sessions) as JSON in one click, or imports a backup (existing data is backed up automatically).
- **Strict whitelist gating**: only checked sessions (max 10) get injection, visible tools, and recorded state; archived sessions are filtered out; switching sessions requires confirmation. Unchecking stops updates; history is kept.

## Settings panel

Settings → Psyche flow (说明文档位于面板底部 / manual at the bottom):

1. Session whitelist (multi-select dropdown, draft-confirm flow)
2. Session picker (the selected session drives all cards below)
3. Emotions (primary emotion, sliders, per-emotion duration, sleepiness display & settings, reset)
4. Schedule (today view of master + this session's exclusive entries, badge-marked)
5. Persona (per-session persona text and injection switch; blank = global default)
6. Memory (fragment memory browse/add/edit/delete + episodic memory switch and list)
7. Random events (accordion list editor, five-field cron input, roll preview)
8. Injection preview (full injected block + budget usage)
9. Data (export / import backup)
10. Manual

## Data storage

`$DSH_HOME/dsh-psyche-flow/`: `config.json`, `schedule.json` (global) and `sessions/<session-id>.json` (per-session emotions, sleepiness, and memories). All files are readable JSON written atomically; corrupted files are backed up automatically and fall back to defaults.

## Installation

Option 1: DSH → Settings → Plugins → Add plugin (local directory) → pick this directory.
Option 2: paste `dsh-psyche-flow` in the DSH plugin manager (npm install).
Option 3: CLI — `dsh plugin --profile desktop add dsh-psyche-flow`.
Restart DSH, then whitelist sessions under Settings → Psyche flow.

## Privacy

All data stays on your machine as plain JSON files. Emotion auto-updates and memory auto-extraction use DSH's current session model (may incur call costs); both can be disabled. The plugin collects or uploads nothing.

## Development

- Tests: `npm test` (node --test, 226 tests covering all modules and host wiring).
- Interface contracts and design records: `CONTRACT.md`, `MOOD-V2.md`, `SCHEDULE-TYPES.md`, `CRON-EVENTS.md`, `PERSONA-HARDEN.md`, `SESSION-SCOPED.md`, `UNIFIED-SLEEPINESS.md`, `EPISODIC-MEMORY.md`.

## License

MIT. The icon is original vector artwork.

## Acknowledgments & design references

This plugin is an independent implementation and contains no code from the projects below; the design ideas are referenced with thanks:

- [dsh-fish-soul](https://github.com/Britneycode/dsh-fish-soul) (Britneycode) — routine-driven character life design.
- [dsh-feiyu-mood](https://github.com/Yuuyuko-uu/dsh-feiyu-mood) (Yuuyuko-uu, Yuuyuko-uu Plugin License 1.2) — per-turn model mood judgment, confidence gating, and "say a change only once".
- [dsh-fish-memory](https://github.com/Yuuyuko-uu/dsh-fish-memory) (Yuuyuko-uu, Yuuyuko-uu Plugin License 1.2) — freshness-based forgetting and evidence-based recall.
- [dsh-daily-schedule](https://github.com/aa1355721445-lgtm/dsh-daily-schedule) (aa1355721445-lgtm, MIT) — "speaking style" for schedule injection and persona integration.

The "Yuuyuko-uu Plugin License 1.2" allows installation, modification, and commercial use, and requires attribution and original-repo disclosure upon redistribution; this plugin redistributes none of their code and credits them here in that spirit.
