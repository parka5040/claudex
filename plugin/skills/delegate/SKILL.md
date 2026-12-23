---
name: delegate
description: Delegate a task to a native GPT agent
argument-hint: "<luna|terra|sol|astra> <task>"
disable-model-invocation: true
---

Arguments: `$ARGUMENTS` (first word is the tier, the rest is the task).

This is an explicit request to use GPT. Follow the `claudex:delegating-to-gpt` skill for policy and verification. Write a self-contained brief and dispatch the named tier using the Agent tool with `subagent_type: "claudex:gpt-<tier>"`. Verify the outcome yourself before reporting what happened. If claudex refuses the request, report the reason.
