---
name: adversary
description: Ask the read-only GPT adversary to review a plan, diff or design
argument-hint: "[plan|diff|<path>|<question>]"
disable-model-invocation: true
---

This is an explicit request for an adversarial review. Target: `$ARGUMENTS` (`plan` means the current plan, `diff` the working tree diff, a path that file, and anything else the question itself; if empty, use the most recent plan or diff).

Follow the review procedure in `claudex:delegating-to-gpt`. Send the artifact and neutral context to `mcp__claudex__review`, then wait for the hand-back of the agent it names. Record every finding with `mcp__claudex__verdict` and report each as accepted, rebutted or unresolved. If claudex refuses the request, report the reason.
