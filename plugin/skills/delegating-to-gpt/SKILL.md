---
name: delegating-to-gpt
description: Use when the user asks for GPT, Astra, Sol, Terra, Luna, claudex, a GPT agent, a second opinion, or an adversarial or architectural review, or when the session-start line says claudex is on and you are deciding whether another model may be used.
---

# Delegating to GPT

GPT agents run inside Claude Code through claudex. They add to, not replace, Claude's own agents. You remain responsible for their work.

## Policy

Read the session-start policy line. What the user says in this conversation overrides the director's policy choices for the session, but not the enforced master switch, tier list or parallel limit.

| `delegation=` | You may |
|---|---|
| `on-request` | Use GPT only when the user asks. Do not offer it, even when it would be faster or cheaper. |
| `suggest` | Offer it in one line, naming the tiers and number of agents, then wait for a yes. |
| `auto` | Dispatch on your own judgement within the enabled tiers and parallel limit. |
| `off` | Do not delegate to GPT. |

| `adversary=` | When to run the adversary |
|---|---|
| `on-request` | Only when the user asks. |
| `plans` | On every plan before presenting it. |
| `plans+diffs` | Also on every diff before calling work done. |
| `off` | Do not run it. |

| Tier | Use for |
|---|---|
| `luna` | Extraction, classification and summaries; not writing code. |
| `terra` | Straightforward, well-specified code: mechanical edits, small fixes, tests from an exact spec. |
| `sol` | Complex multi-file implementation, refactors and debugging; default when unsure. |
| `astra` | Architecture reviews and peer second opinions; not writing code. |

## Dispatch

Use the **Agent tool** with `subagent_type: "claudex:gpt-<tier>"`. Run in the background by default; Claude Code delivers the agent's hand-back. Give it a self-contained brief: goal, exact paths, constraints, done criteria and a verification command. Do not assume it can see this conversation.

In a Workflow, use `agent("<brief>", { agentType: "claudex:gpt-sol" })`, or substitute one of the other three tiers. Don't pass `schema` or use the adversary as a Workflow agent. Keep the number of parallel agents within `CLAUDEX_MAX_PARALLEL`, including agents already running: further spawns are refused, not queued.

`CLAUDEX_WORKER_MODE=read` gives Read, Grep and Glob; `edit` also gives Edit, Write and Bash. The adversary is always read-only. File tools are confined to the working directory including after resolving symlinks. Bash has no network and can write only inside the working directory and private temporary storage; if sandbox setup fails it does not run. Explicit denies and plan-mode denials still apply even though claudex's tool calls can run without prompts. Agents are refused in the home directory, its ancestors, and any directory overlapping the claudex credential root. Edit agents also cannot start in a directory overlapping the running plugin.

If a spawn or review is denied, tell the user why rather than routing around it. If it says sign-in is needed, tell the user to run `/claudex login`. GPT usage counts against the user's ChatGPT plan. Do not retry a plan-limit error; point to https://chatgpt.com/settings/usage.

## Verify the result

An agent's report is a claim, not verification. It can report a blocked or sandboxed action as successful. Read the files and diff yourself, run the relevant tests yourself, and report their actual output. Say what you could not verify. Do not repeat a failing request in a loop.

## Adversarial and architectural review

Start a background review with `mcp__claudex__review`. It uses `CLAUDEX_ADVERSARY_MODEL` (default `gpt-astra@xhigh`) and returns a review id and the agent it started. Wait for that agent's hand-back; the report starts with the review id and round. For a free-form second opinion instead, dispatch `claudex:gpt-astra` with a brief that says not to edit files.

Send the artifact (plan text, diff or design) and neutral context. Leave out your reasoning and how confident you are. Ask for severity, mechanism, evidence as `path:line` or a command, and `UNVERIFIED` where the reviewer could not confirm a claim. For architectural reviews, ask about boundaries, coupling, interfaces, data flow, failure modes and migration risk.

Answer every finding with `mcp__claudex__verdict`, naming its review and round: **accepted** (what changed), **rebutted** (with evidence), or **unresolved**. Tell the user the result for each finding. Use `/claudex findings [REVIEW]` to surface unresolved disagreements for the user to decide; do not settle them yourself. If a further round is needed, start it from the findings pane.
