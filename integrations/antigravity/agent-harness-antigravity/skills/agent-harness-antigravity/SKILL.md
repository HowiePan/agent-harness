---
name: agent-harness-antigravity
description: "Resolve explicit-project Agent Harness local source-link commands (h:local ...) in Antigravity, drive the bound Coordinator in background run_command, and service visible subagent requests via invoke_subagent, manage_subagents, and send_message."
---

# Agent Harness Antigravity Local Command Guide

1. **Require Hook-delivered `coordinationIntent`**:
   Before executing any lifecycle action for `h:local ...`, require the current turn's `PreInvocation` Hook-injected `coordinationIntent` (`ref.` value) and `coordinatorEntrypoint`. If missing or blocked, stop immediately and report the exact diagnostic. Never fabricate intents or run business scripts directly.
2. **All operator dialogue in Chinese**:
   向用户汇报启动、进度、审批点、阻断与最终结果时必须使用中文；不得翻译、改写或缩写 Harness 生成的子 Agent Prompt 与协议 JSON。
3. **Launch Coordinator in background**:
   Run `node <coordinatorEntrypoint> --intent <coordinationIntent>` via `run_command` with `WaitMsBeforeAsync: 1000` so it runs as a background task. Poll its stdout/log via `manage_task(Action: "status", TaskId: ...)` and `read_file` on its `.log` file.
4. **Service each `antigravity-visible-host-request` promptly**:
   - `invoke_subagent`: read exact `TypeName`, `Role`, and `Prompt` from the active `host-bridge/antigravity-pending/<requestId>.json` file (parse JSON directly rather than copying escaped log text so `argumentsDigest` matches verbatim), call `invoke_subagent`, **and in the same turn call `schedule(DurationSeconds: 5, TimerCondition: "any")` before ending the turn**. Coordinator does not push background task wakeups on intermediate stdout requests and immediately emits `manage_subagents(Action: "list")` right after spawn to bind the subagent's active Lease; ending a turn after `invoke_subagent` without a timer stalls Lease binding while the subagent runs (`PLAN_AMENDMENT_ACTIVE_DISPATCH_REQUIRED`).
   - `manage_subagents`: call `manage_subagents` with the exact emitted `Action` (`list` or `kill`) and `ConversationIds`, pair with `schedule(DurationSeconds: 10, TimerCondition: "any")` (or 15-20s during idle wait-polling once the Lease is already bound) and end the turn so `transcript.jsonl` flushes cleanly.
   - `send_message`: call `send_message` with the exact emitted `Recipient` and `Message`, pair with `schedule(DurationSeconds: 10, TimerCondition: "any")`, and end the turn.
   - Only stay asleep waiting for a subagent's `<SYSTEM_MESSAGE>` after Coordinator's post-spawn `manage_subagents(Action: "list")` inspect has already been serviced and no pending `host_request` remains.
5. **Plan approval & release gates**:
   When `plan-review-ready` is emitted, show the referenced Markdown plan to the user and wait for explicit approval before recording any approval Decision.
6. **In-flow Harness defect repair (avoid unnecessary interruptions)**:
   - While executing a user-initiated `h:local ...` lifecycle command, if Coordinator exits abnormally or deadlocks due to a confirmed defect inside `e:\agent-harness` itself (not a business-repo scope/plan decision or user approval gate), **do NOT pause to ask permission before fixing**. Immediately diagnose root cause, apply a minimal test-backed fix in `e:\agent-harness`, verify unit tests and `npm run check:context-budget`, and run `dev sync` (plus `dev recover` for H2/H3 patches).
   - **Hard safety boundaries (never violate during in-flow repair)**: never fabricate `coordinationIntent`; never edit Authority, Evidence, or Receipt files directly; never edit business-repo source files directly outside Coordinator; never weaken Gates, acceptance criteria, or neutrality rules; never touch frozen legacy paths; never run `git commit`/`tag`/`push` or delete files without explicit approval; and never autonomously start a brand-new lifecycle command.
   - **Resuming after repair**: if the current turn's Hook-delivered `coordinationIntent` can still continue cleanly, resume in-flow; if an H3 patch requires `dev recover` and a replacement Run (`replacement-lifecycle-command-ready`), complete `dev sync` + `dev recover` and verify carryover/workspace preservation first, then ask the user for the single `h:local ...` resume command.
