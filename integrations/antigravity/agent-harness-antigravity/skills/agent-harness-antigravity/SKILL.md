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
   Run `node <coordinatorEntrypoint> --intent <coordinationIntent>` via `run_command` with `WaitMsBeforeAsync: 1000` so it runs as a background task. Poll its stdout via `manage_task(Action: "status", TaskId: ...)`.
4. **Service each `antigravity-visible-host-request` serially**:
   - `invoke_subagent`: call `invoke_subagent` with the exact emitted `TypeName`, `Role`, and `Prompt` (verbatim).
   - `manage_subagents`: call `manage_subagents` with the exact emitted `Action` (`list` or `kill`) and `ConversationIds`.
   - `send_message`: call `send_message` with the exact emitted `Recipient` and `Message`.
   After calling `invoke_subagent`, stop calling tools and end your turn to wait for the subagent's `<SYSTEM_MESSAGE>` completion wakeup or background Coordinator notification.
5. **Plan approval & release gates**:
   When `plan-review-ready` is emitted, show the referenced Markdown plan to the user and wait for explicit approval before recording any approval Decision.
