# claudex

claudex adds opt-in GPT subagents and a read-only adversarial reviewer to Claude Code. It uses your ChatGPT sign-in for GPT requests. Your main Claude Code session and other agents keep using their own models and settings.

## How it works

```text
Claude Code → claudex mod → claudex → claudex-openai → OpenAI
             agent steps   policy    sign-in and       /v1/responses
             and tools     and CLI   streaming HTTP
```

The mod handles only its own agents. It translates their model requests and streams their responses back into Claude Code. Only the Python helper reads sign-in credentials or makes OpenAI requests. There is no local service or compiler step.

## Install

You need Linux, Claude Code 2.1.357 or newer with mods available, Bash, jq, Python 3.9 or newer, and bubblewrap (`bwrap`). Run as your own user, not as root.

From a checkout or unpacked archive:

```sh
./install.sh
```

Or install the latest published GitHub release (also needs `curl`, `tar` and `gzip`):

```sh
curl -fsSL https://raw.githubusercontent.com/parka5040/claudex/main/install.sh | bash
```

Use `bash -s -- --ref REF` in the pipe to select a tag or branch. If no release is published, the installer stops rather than falling back to a branch. Re-run the installer to update. `--service` is accepted for compatibility but does not install a service.

The installer places `claudex` and `claudex-openai` under `${PREFIX:-$HOME/.local}/bin`, and registers a marketplace copy at `${XDG_DATA_HOME:-$HOME/.local/share}/claudex/marketplace`. Add the bin directory to your `PATH` for terminal commands. You can delete the checkout or unpacked archive after installation.

## Sign in

Start a new Claude Code session and run `/claudex login`. Open the URL it prints and finish signing in with ChatGPT in your browser. `/claudex status` shows the sign-in state, the effective policy and cached model resolutions. `/claudex logout` signs out. The same actions are available in a terminal as `claudex login`, `claudex status` and `claudex logout`; `claudex login --no-browser` prints the URL without trying to open a browser.

If an agent reports that sign-in is needed, run `/claudex login` before trying again. If it reports a ChatGPT plan limit, don't retry. Check [ChatGPT Settings → Usage](https://chatgpt.com/settings/usage).

## Control

By default the director does not delegate or request a review unless you ask. Your instructions in the conversation govern what the director chooses to dispatch, within the enforced master switch, tiers and parallel limit. Values come from the environment, then `${XDG_CONFIG_HOME:-$HOME/.config}/claudex/config`, then defaults. `/claudex config` shows effective values and their sources. `/claudex config KEY VALUE` and `claudex set KEY VALUE` write the file; they do not override an environment setting.

| Key | Default | Values and meaning |
|---|---|---|
| `CLAUDEX` | `on` | `on` or `off` — master switch |
| `CLAUDEX_DELEGATION` | `on-request` | `on-request`, `suggest` (ask before dispatch), `auto`, `off` |
| `CLAUDEX_ADVERSARY` | `on-request` | `on-request`, `plans`, `plans+diffs`, `off` |
| `CLAUDEX_TIERS` | `luna,terra,sol,astra` | Comma-separated list of allowed tiers |
| `CLAUDEX_DEFAULT_WORKER` | `sol` | Tier to use when none is named |
| `CLAUDEX_ADVERSARY_MODEL` | `gpt-astra@xhigh` | GPT family alias or versioned slug, optionally with `@low`, `@medium`, `@high`, `@xhigh`, `@max`, `@ultra` or `@persistent` |
| `CLAUDEX_MAX_PARALLEL` | `4` | `1`–`16`; extra spawns are refused, not queued |
| `CLAUDEX_WORKER_MODE` | `edit` | `edit` or `read` for the four tiers; the adversary is always read-only |

For a one-session opt-out, run `CLAUDEX=off claude`.

## Agents and Workflows

Ask Claude to use a tier, or use `/claudex:delegate <tier> <task>`. The director uses the Agent tool with `subagent_type: "claudex:gpt-<tier>"`:

| Tier | Use for | Default effort |
|---|---|---|
| `luna` | Extraction, classification and summaries | `low` |
| `terra` | Mechanical edits, small fixes and tests from a precise brief | `medium` |
| `sol` | Larger implementations, refactors and debugging | `high` |
| `astra` | Architecture reviews and peer second opinions, not code changes | `xhigh` |

Agent tool calls and hand-backs appear in Claude Code. Use `/claudex workers` for the claudex agent pane, `TaskStop` to cancel an agent, and `SendMessage` to resume a normal agent when its working-directory metadata is still available. Teammates are not supported. The helper resolves families through OpenAI's model catalog, with a local cache and fallback. `ultra` is sent as `max`; `persistent` is sent as `disabled` on models that offer persistent, otherwise as `max`.

In a Workflow, pass a tier's agent name as `agentType`:

```js
export const meta = { name: "summarize", description: "Summarize the repo" };
return await agent("Summarize the main modules without editing files.", {
  agentType: "claudex:gpt-luna"
});
```

Use only the four tier agents in Workflows, not the adversary. Do not pass `schema`. Split parallel work into batches that fit within `CLAUDEX_MAX_PARALLEL`, which also counts other running claudex agents.

## The adversary

Ask for an adversarial review, or use `/claudex:adversary [plan|diff|path|question]`. `mcp__claudex__review` starts `claudex:gpt-adversary` in the background, using `CLAUDEX_ADVERSARY_MODEL`. It returns a review id and the agent id. The report arrives as that agent's hand-back and starts with the review id and round. Give it the artifact and neutral context, not the director's justification.

The director records accepted, rebutted or unresolved findings with `mcp__claudex__verdict`. Use `/claudex findings [REVIEW]` to inspect them, decide unresolved findings, or start another round when there is a dispute. The reviewer never edits files. To run reviews unattended, allow `mcp__claudex__review` and `mcp__claudex__verdict` in Claude Code's permission settings; the installer doesn't add permission rules.

## Permissions and confinement

Read-mode agents have Read, Grep and Glob. Edit mode also has Edit, Write and Bash. For claudex agents, the mod approves only its own advertised tool calls that pass the session's denial checks and its confinement rules. Explicit denies and plan-mode denials still apply. Claude Code reports that its auto-mode classifier did not review GPT agents' work. Verify agent reports and changes yourself.

File tools are limited to the agent's working directory, including after resolving symlinks. Edit agents cannot start in a directory that overlaps the running plugin. Agents cannot start in a directory overlapping the credential root. Bash runs under bubblewrap: no network, writable only in the working directory and private temporary storage, and home hidden except for the working directory and read-only toolchain/cache directories. The credential root is masked even if it would otherwise be mounted. Background Bash is unavailable. If sandbox setup fails, claudex refuses to run the command rather than running it unsandboxed.

The threat model is a misbehaving model using its tools. It does not cover a hostile process already running as your user, or the race between a path check and Claude Code opening a file if a second agent rewrites symlinks in that directory. The Python helper keeps tokens in `auth.json` (mode 0600) in the canonical `${XDG_CONFIG_HOME:-$HOME/.config}/claudex` directory. Tokens do not go into mod state, command arguments, environment variables or logs.

## Known limits

- Agents are refused in `/`, your home directory or an ancestor of it. Start Claude Code in the project directory instead.
- Workflows record the prompt, the agent's own output and tool results as text. Hook-injected reminders, images from tool results and compaction aren't captured. Structured output via `schema` isn't supported. If you force a model on every subagent and Claude Code restarts a stalled Workflow agent, Claude may answer that retry: the new id and model label no longer identify it to claudex.
- Findings survive `/clear` and reloads. After a restart, **Another round** uses stored findings, not the original artifact; claudex does not persist the artifact.
- There is no fallback if Claude Code turns mods off for your account, and no headless `yolo` mode.
- There is no plan-usage display: OpenAI doesn't document an endpoint for it. Use [ChatGPT Settings → Usage](https://chatgpt.com/settings/usage).

## Upgrade from 0.6

Wait for old jobs to finish or cancel them before installing. The installer validates the staged 1.0 copy before disabling and stopping any old systemd user or OpenRC service or terminating the old proxy. After successful registration, it removes the old service units and the recognized `claudex-proxy` and `claudex-worker` files in `PREFIX/bin`. If registration fails, it restores the previous marketplace copy; it does not restart old services or processes.

Your policy remains. Sign in again using `/claudex login`. The installer leaves old jobs, logs and `claude-config` under `~/.local/state/claudex` (or your configured state directory). You can delete that state if you no longer need it; claudex can regenerate its model cache. Remove unused `claudex-worker` Bash permissions and `mcp__claudex__run` permissions from `~/.claude/settings.json` by hand. The old sign-in and any separate checkouts are not changed.

## Uninstall

```sh
~/.local/share/claudex/kit/install.sh --uninstall
~/.local/share/claudex/kit/install.sh --uninstall --purge  # also sign out
```

Use the same `PREFIX` and XDG settings as at install time. Uninstall works from the kit after deleting the checkout; it removes the plugin registration, marketplace, terminal commands and kit without downloading an archive. Without `--purge` the ChatGPT sign-in stays on disk. To remove it later, reinstall and run `claudex logout` or uninstall with `--purge`. Purge attempts remote revocation and reports if it could only sign out locally. Policy, saved client registration and state are kept; delete them by hand if you no longer need them.

## Development

- `make -j4 check` runs the helper, CLI, installer and plugin suites. A check that can't run prints `UNVERIFIED`.
- `make release-check` runs the same suites and fails on any skipped check. Plugin checks need Claude Code with mods and Deno. Type checks use `.cache/mods-api/claude-code.d.ts` when present; use `MOD_TYPES=/path/to/claude-code.d.ts` to override it.
- `tests/live/integration.sh [edit|workflow|worktree|stop|resume|limit|search|review ...]` uses real Claude Code against a loopback fixture. It needs a signed-in Claude Code and uses a little Haiku usage; it does not need ChatGPT sign-in or use the ChatGPT plan. See [SPIKES.md](SPIKES.md) for recorded live evidence.
- `make dist` makes a source archive. `make clean` removes generated archives.

See [PLAN.md](PLAN.md) for the architecture.

## Caveats

claudex is not affiliated with OpenAI or Anthropic. It uses OpenAI's open-source Sign in with ChatGPT flow. GPT usage counts against your ChatGPT plan; see [ChatGPT Settings → Usage](https://chatgpt.com/settings/usage).
