---
name: agent-harness-antigravity
description: "Resolve explicit-project Agent Harness local source-link commands (h:local ...) in Antigravity, drive the bound Coordinator in background run_command, and service visible subagent requests via invoke_subagent, manage_subagents, and send_message."
---

# Agent Harness Antigravity Local Command Guide

1. **Require Hook-delivered `coordinationIntent`**:
   Before executing any lifecycle action for `h:local ...`, require the current turn's `PreInvocation` Hook-injected `coordinationIntent` (`ref.` value) and `coordinatorEntrypoint`. If missing or blocked, stop immediately and report the exact diagnostic. Never fabricate intents or run business scripts directly.
2. **All operator dialogue in Chinese**:
   向用户汇报启动、进度、审批点、阻断与最终结果时必须使用中文；不得翻译、改写或缩写 Harness 生成的子 Agent Prompt 与协议 JSON。
3. **Launch Coordinator in background with a recurring watchdog cron**:
   In the same turn, start `node <coordinatorEntrypoint> --intent <coordinationIntent>` via `run_command` (`WaitMsBeforeAsync: 1000`) **and** launch ONE recurring watchdog cron via `schedule(CronExpression: "*/5 * * * *", MaxIterations: 180, Prompt: "Check Coordinator task status and host-bridge/antigravity-pending/*.json; service any pending host request immediately, or kill this watchdog if Coordinator has exited.")`. This guarantees the parent never misses a pending host request even across long Host checks or multi-minute subagent runs without relying on per-turn one-shot timers or noisy polling. When Coordinator exits, immediately cancel the watchdog cron via `manage_task(Action: "kill", TaskId: <watchdogId>)`.
4. **Service each `antigravity-visible-host-request` promptly**:
   - On every watchdog wakeup or event, inspect `host-bridge/antigravity-pending/*.json` (and Coordinator status via `manage_task(Action: "status", TaskId: ...)` only when needed).
   - `invoke_subagent`: read exact `TypeName`, `Role`, and `Prompt` from the active `host-bridge/antigravity-pending/<requestId>.json` file (parse JSON directly rather than copying escaped log text so `argumentsDigest` matches verbatim), call `invoke_subagent`, **and in the same turn call `schedule(DurationSeconds: 5, TimerCondition: "any")`** so the immediate post-spawn `manage_subagents(Action: "list")` Lease binding runs within seconds.
   - `manage_subagents`: call `manage_subagents` with the exact emitted `Action` (`list` or `kill`) and `ConversationIds`, then end the turn so `transcript.jsonl` flushes cleanly (pair with `schedule(DurationSeconds: 10, TimerCondition: "any")` only when an immediate follow-up host request is expected, e.g. right after `kill` or between dispatches; during healthy long subagent runs, rely on reactive wakeup and the `*/5 * * * *` watchdog instead of repeated short timers).
   - `send_message`: call `send_message` with the exact emitted `Recipient` and `Message`, pair with `schedule(DurationSeconds: 10, TimerCondition: "any")`, and end the turn.
   - Active subagents keep their transcript alive (`subagentActive: true`) so Coordinator does not spam `manage_subagents(Action: "list")` during healthy long runs; keep the recurring watchdog cron alive until Coordinator completes.
5. **Plan approval & release gates**:
   When `plan-review-ready` is emitted, show the referenced Markdown plan to the user and wait for explicit approval before recording any approval Decision.
6. **In-flow Harness defect repair (avoid unnecessary interruptions)**:
   - While executing a user-initiated `h:local ...` lifecycle command, if Coordinator exits abnormally or deadlocks due to a confirmed defect inside `e:\agent-harness` itself (not a business-repo scope/plan decision or user approval gate), **do NOT pause to ask permission before fixing**. Immediately diagnose root cause, apply a minimal test-backed fix in `e:\agent-harness`, verify unit tests and `npm run check:context-budget`, and run `dev sync` (plus `dev recover` for H2/H3 patches).
   - **Hard safety boundaries (never violate during in-flow repair)**: never fabricate `coordinationIntent`; never edit Authority, Evidence, or Receipt files directly; never edit business-repo source files directly outside Coordinator; never weaken Gates, acceptance criteria, or neutrality rules; never touch frozen legacy paths; never run `git commit`/`tag`/`push` or delete files without explicit approval; and never autonomously start a brand-new lifecycle command.
   - **Resuming after repair**: if the current turn's Hook-delivered `coordinationIntent` can still continue cleanly, resume in-flow; if an H3 patch requires `dev recover` and a replacement Run (`replacement-lifecycle-command-ready`), complete `dev sync` + `dev recover` and verify carryover/workspace preservation first, then ask the user for the single `h:local ...` resume command.
