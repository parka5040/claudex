# claudex 1.0: a native mod on Sign in with ChatGPT

Status: approved by the user 2026-12-23 ("Go ahead with the full rework, and then install on this machine").

## Goal

GPT agents run inside unmodified Claude Code through a claudex mod that talks to OpenAI's
documented endpoint with claudex's own ChatGPT login. The C proxy, its service, headless
`claude -p` workers, `relay-*` couriers and the Codex CLI dependency are removed.

## Evidence (live, 2026-12-23, Claude Code 2.1.357)

| Check | Result |
|---|---|
| `GET https://api.openai.com/v1/models` with a Sign in with ChatGPT (SIWC) token | same catalog shape as today (`models[]` with `slug`, `visibility`, `priority`, `supported_reasoning_levels`, `context_window`); serves gpt-6-luna, gpt-6.1-terra, gpt-6.2-sol, gpt-6.3-astra |
| `POST https://api.openai.com/v1/responses`, all four tiers | 200; namespaced tools, parallel calls, `prompt_cache_key`, `include: reasoning.encrypted_content` accepted |
| Encrypted reasoning echoed back / corrupted | accepted / 400 `invalid_encrypted_content` |
| Effort on 6.3 Astra | low..max and `disabled` 200; `ultra` and `persistent` 400 `invalid_value` |
| Token refresh, revocation | refresh token rotates; revoke returns 200 |
| `$.http.stream` | **truncates silently at 4 MiB** and refuses request bodies over 4 MiB |
| Child process via `$.process.spawn` | 6 MiB response and 5 MiB request intact |
| Wire size | about 279 bytes of SSE per output token |
| Workflow `agent({agentType})` served by `turn.step` | works; `$.session.messages({agentId})` answers `{ deny }` for it, so the mod must keep the conversation itself |
| `agent.report` hook on a mod-spawned agent | the rewritten text is what the main session receives; the session treats an agent id it was never told about as foreign |

| A `turn.step` hook that throws, returns nothing, or throws after partial output | its registration `.catch` answers; no request reaches Anthropic. A thrown abort is skipped even with `.catch`, so the hook must return normally when cancelled |
| Order of events | `agent.spawn`'s `next` returns the agent id before that agent's first step, for foreground, background and three parallel Workflow agents. `agent.report` precedes `turn.complete` on completion and follows it when stopped. `turn.complete` fires for Workflow agents |
| TaskStop on a step's child process | SIGTERM; a descendant in its own session survives |
| `$.session.cwd()` inside an agent's own `turn.step` or `tool.call` hook | that agent's real directory: plain, worktree-isolated and Workflow agents, isolated or not |
| Hook budget in this build | 40 s of the hook's own time, 15 s in `.catch` |

Not tested: one model call longer than 10 minutes.

## Requirements

R1. **Login.** `/claudex login`, `/claudex logout` and `claudex login|logout` in a terminal.
The credential root is the canonical path of `${XDG_CONFIG_HOME:-$HOME/.config}/claudex`.
OpenAI's open-source direct flow is used. Registration reuses `siwc-registration.json` there
(`client_id`, `ext_agent_host_id`) when it exists. The ID token's RS256 signature is verified
against OpenAI's JWKS, plus issuer, audience, expiry and nonce. Tokens live in
`auth.json` in the credential root, mode 0600, written atomically. Every change to it is serialized
across processes with a file lock. No usage cap is requested, set or suggested.

R2. **Credential isolation.** Only the Python helper reads tokens. They never appear in argv,
environment, logs, stdout, stderr, mod state or the mod's JavaScript. GPT agents are kept from the
file by layers: an agent is refused when its cwd overlaps the credential root, its file tools are
checked against its cwd after resolving links, and its Bash sandbox hides home and the credential
root. Threat model: a model that misbehaves inside its own tools. Out of scope: a hostile process
already running as the user, and the window between a path check and the engine opening the file
while a second agent rewrites links in the same directory (present since 0.5, documented).

R3. **Transport.** Requests go only to `https://api.openai.com/v1` and
`https://auth.openai.com`, through the helper as a child process, never `$.http`. The helper
never contacts `chatgpt.com/backend-api` and never reads `~/.codex`.

R4. **Request rules.** `store: false`, `stream: true`; tools inside one namespace `claude_code`;
none of the fields OpenAI lists as unsupported; system text as a leading developer message.
`ultra` is sent as `max`; `persistent` as `disabled` when the model offers persistent, else `max`.

R5. **Agents.** The four tier types `claudex:gpt-luna|terra|sol|astra` behave as in 0.6 (confinement, sandbox,
approval, handback, resume, TaskStop) and additionally run as Workflow agents. Teammates stay refused.

R6. **Adversary.** `claudex:gpt-adversary` is a read-only native agent on
`CLAUDEX_ADVERSARY_MODEL`. `mcp__claudex__review` starts one in the background;
`mcp__claudex__verdict` and the findings pane keep their behaviour. Its result names the agent
id, and the delivered report starts with the review id. `wait: true` is removed. It is refused as a
Workflow agent, because Claude Code raises no report event there.

R7. **Policy.** All eight `CLAUDEX*` keys, their precedence and validation are unchanged.
A `CLAUDEX_MAX_PARALLEL` breach denies the spawn with a message naming the limit.

R8. **A step of an agent claudex started never reaches Anthropic.** If its metadata is lost, it ends
with a visible claudex error. The main loop and other plugins' agents pass through even when their
model name starts with `gpt-`: a user may run Claude Code through a gateway of their own.
One case is outside claudex's reach: when a model is forced on every subagent and a stalled Workflow
agent is started again by the host, the retry has a new id and no GPT label, so Claude answers it.

R9. **Non-claudex work is untouched:** main-loop and foreign-agent steps, spawns and tool calls pass through.

R10. **Install** needs only Linux, Claude Code, bash, jq, python3 (3.9+) and bubblewrap. Upgrading from 0.6
stops the old proxy, removes its service and the `claudex-proxy` / `claudex-worker` binaries.

## Known limits, documented in the README

- Agents are refused when started in `/`, the home directory or one of its parents (0.6 already refused
  their Bash there).
- Findings survive `/clear` and reloads but "Another round" after a restart works from the stored
  findings, not the original artifact, which is never written to disk.
- No fallback when Claude Code turns mods off for the account.
- No plan-usage display: OpenAI documents no endpoint; link to ChatGPT Settings > Usage.
- No headless `yolo` mode.
- With a forced subagent model, a stalled Workflow agent that the host restarts is answered by Claude (R8).
- Workflow agents: history is what the mod saw (prompt, its own output, tool results as text).
  Hook-injected reminders, images from tool results and compaction are absent; `schema` is not
  supported because Claude Code does not show the mod the output schema.
