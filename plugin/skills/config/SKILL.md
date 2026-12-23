---
name: config
description: Show or change claudex policy
argument-hint: "[KEY VALUE]"
disable-model-invocation: true
---

Arguments: `$ARGUMENTS`.

- With no arguments, show the effective policy from `claudex config` and explain each key in one line.
- With `KEY VALUE`, run `claudex set KEY VALUE`, passing the key and value as separate arguments, and show the result or diagnostic. The change is written to the policy file. Environment settings still win.

`/claudex config [KEY VALUE]` is the command version with no model turn; it also shows where each value came from. Respect any instructions the user gave in this conversation when deciding whether to use GPT.
