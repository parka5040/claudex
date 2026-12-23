# claudex 1.0 architecture

claudex adds GPT agents to Claude Code without changing the main session or foreign agents. The [native mod and Sign in with ChatGPT spec](docs/superpowers/specs/2026-12-23-native-mod-siwc-design.md) records the design requirements, live evidence and known limits. The [implementation plan](docs/superpowers/plans/2026-12-23-native-mod-siwc.md) records the contracts between layers.

| Layer | Responsibility |
|---|---|
| `plugin/bin/claudex-openai` | Python standard-library helper. Owns sign-in, token refresh and revocation, the model catalog, and streaming HTTP. Only this process reads tokens. Talks to `auth.openai.com` and `api.openai.com/v1`. |
| `plugin/bin/claudex` | Bash front end. Reads and validates policy, resolves paths, verifies the agent's working directory, runs Bash in bubblewrap, and launches the helper with an allowlisted environment. |
| `plugin/hooks/` | TypeScript mod. Offers and tracks four tier agents and a read-only adversary, enforces admission and tool confinement, adapts model steps to Responses, and exposes status, sign-in commands and review panes. It calls the front end as a child process. |

On spawn or resume, the mod checks policy and the canonical working directory, reserves a parallel slot and records the exact agent id. Each owned step translates the conversation and allowed tools, passes the request to the front end, streams text and thinking, and releases tool calls only after a complete successful response. Main-session and foreign-agent steps pass through. Cancellation ends the step; refresh is independently serialized. Workflow agents keep their own text history because Claude Code does not expose their transcripts to the mod.

The adversary is a native background agent. A review is linked to the agent id and settles from its hand-back. Findings and verdicts persist per session; the original artifact stays in memory. Review disputes go to the user.

The credential root is canonical `${XDG_CONFIG_HOME:-$HOME/.config}/claudex`. Path checks and the Bash sandbox keep the credentials away from the agent's tools. That boundary is not protection from another hostile process running as the user or from concurrent symlink changes between a path check and the engine's file open.

`install.sh` stages and validates a local marketplace copy, registers it with Claude Code, and keeps a single-file uninstall kit. `make check` runs isolated helper, CLI and installer tests plus plugin validation, tests and type checking. `make release-check` also rejects skipped checks. Live checks are separate under `tests/live/`.
