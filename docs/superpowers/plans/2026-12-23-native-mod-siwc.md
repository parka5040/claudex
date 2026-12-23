# claudex 1.0 native mod Implementation Plan

> **For agentic workers:** implement only the task you are given. The director commits; do not run git write commands.

**Goal:** GPT agents served by a Claude Code mod through OpenAI's Sign in with ChatGPT endpoint, with no proxy, no headless workers and no Codex CLI.

**Architecture:** Three layers. `plugin/bin/claudex-openai` (Python, stdlib only) owns credentials and all network access. `plugin/bin/claudex` (bash) owns policy, path resolution and the Bash sandbox, and fronts the Python helper. The TypeScript mod owns translation, agents, reviews and UI, and only runs `claudex` as a child process.

**Tech Stack:** Python 3.9+ stdlib, bash, jq, bubblewrap, Claude Code mods API (2.1.357), deno for type checks.

**Spec:** `docs/superpowers/specs/2026-12-23-native-mod-siwc-design.md`

## Global Constraints

- Requirements R1-R10 of the spec bind every task.
- No third-party packages. No token, account id or email in argv, env, stdout, stderr, logs, tests or fixtures.
- Test scripts: every temp dir is `mktemp -d "${TMPDIR:-/tmp}/..."` (or Python `tempfile.TemporaryDirectory`) checked non-empty and a directory before use; never `rm -rf` an unchecked variable. Tests never touch the real `~/.config/claudex`, `~/.local` or the network.
- Test-only overrides are honoured only when `CLAUDEX_TEST=1`.
- Style: match the surrounding code; comments only for non-obvious constraints.

## Interfaces (the contract between tasks)

### `claudex-openai` (Python)

Config dir: `${XDG_CONFIG_HOME:-$HOME/.config}/claudex`. State dir: `${CLAUDEX_STATE_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/claudex}`.

| Command | stdin | stdout | Exit |
|---|---|---|---|
| `login [--no-browser]` | - | line 1: `URL <authorize url>` (flushed before waiting); last line `OK signed in` | 0; 1 failed; 6 declined |
| `logout` | - | `OK signed out` or `OK signed out locally; remote revocation not confirmed` | 0 |
| `auth-status` | - | `{"state":"ok"\|"none"\|"expired","days_left":29\|null}` (local files only; `ok` = the refresh token is usable, whatever the access token's age; `days_left` counts to the refresh token's expiry) | 0 |
| `models [--cached]` | - | `{"models":{"luna":{"slug":"gpt-6-luna","persistent":false,"context":272000},"terra":{...},"sol":{...},"astra":{...}},"source":"backend"\|"cache"\|"fallback","age_s":0}` | 0 always |
| `request` | Responses body, max 32 MiB | one line of compact JSON per SSE event, flushed per event; `[DONE]` dropped | below |
| `instructions --cwd DIR` | - | text of `DIR/CLAUDE.md`, at most 64 KiB, or nothing | 0 |

`request` exits: 0 stream ended after a terminal event; 3 sign-in needed; 4 plan limit; 5 temporary (503/502/connection, after retries); 7 anything else. Non-zero exits print exactly one human-readable line on stderr, which includes the server's error code and message but never a header or token.

Test overrides with `CLAUDEX_TEST=1`: `CLAUDEX_TEST_API` (replaces `https://api.openai.com/v1`), `CLAUDEX_TEST_AUTH` (replaces `https://auth.openai.com`), `CLAUDEX_TEST_BACKOFF` (comma-separated seconds replacing `1,3`).

### `claudex` (bash)

`config`, `set KEY VALUE`, `policy-line`, `resolve --cwd DIR PATH`, `sandbox --cwd DIR [--path P] -c CMD` keep their 0.6 behaviour and exit codes except as C1 says. `login`, `logout`, `models`, `instructions` exec the helper. `check-cwd --mode read|edit --cwd DIR` prints the canonical directory (exit 0) or refuses (exit 3, reason on stderr). `request --tier luna|terra|sol|astra|adversary` re-reads policy, then execs the helper's `request`; it exits 10 when `CLAUDEX=off` and 11 when the tier (for `adversary`, the family of `CLAUDEX_ADVERSARY_MODEL`) is not enabled. `status` prints text; `status --json` prints
`{"policy":{...},"policy_sources":{...},"login":{"state":...,"days_left":...},"models":<models --cached output or null>,"deprecations":[]}`.
With `CLAUDEX=off`, `models` behaves as `models --cached`; `login`, `logout`, `status`, `config`, `set` still work.

### `plugin/hooks/openai.ts` (pure, no `$`)

```ts
export type Block = { type: string; [k: string]: unknown }
export type Message = { role: string; content: string | Block[] }
export type ToolSchema = { name: string; description?: string; input_schema: unknown }   // accepts the generated TOOL_SCHEMAS as they are
export type Item = { type: string; [k: string]: unknown }          // a Responses item
export type Model = { slug: string; persistent: boolean; context: number }
export const NAMESPACE = 'claude_code'
export function wireEffort(effort: string, model: Model): string
export function sanitizeSchema(schema: unknown): Record<string, unknown>
export function buildBody(input: { model: Model; effort: string; system: string; messages: Message[]; tools: ToolSchema[]; retained: Record<string, Item[]>; cacheKey: string }): Record<string, unknown>
export type Chunk = { kind: 'text' | 'thinking'; index: number; text: string } | { kind: 'tool'; index: number; id: string; name: string } | { kind: 'input'; index: number; json: string }
export type Reducer = { answer: string; toolUses: { id: string; name: string; input: unknown }[]; items: Item[]; stopReason: 'end_turn' | 'tool_use' | 'max_tokens' | 'refusal' | null; usage: { input_tokens: number; output_tokens: number; cache_creation_input_tokens: number; cache_read_input_tokens: number }; done: boolean }
export function createReducer(): Reducer                          // implementations may add private fields
export function reduce(line: string, r: Reducer): Chunk[]         // throws Error with a readable message on failure events
export function retainedKey(r: Reducer): string | null            // first call_id, or null when the step made no call
```

---

## Contracts (added after the Astra plan review; they override task text that disagrees)

**C1 Credential root (F1, F3).** `CRED` = `realpath -m "${XDG_CONFIG_HOME:-$HOME/.config}/claudex"`. `check-cwd` canonicalizes and refuses: `/`; `$HOME` or an ancestor of it; any overlap (equal, inside, containing) with `CRED`; in edit mode also any overlap with the running plugin root. The mod calls it at every spawn, and again on the agent's real directory (`$.session.cwd()` in its first `turn.step`), which it pins for the run. `resolve` and `sandbox` refuse a directory that is no longer its own canonical path, and `sandbox` repeats the edit-mode admission. All three refuse while `auth.json` has more than one hard link. `resolve` refuses anything inside `CRED`. The sandbox mounts an empty tmpfs over `CRED` after every other mount, when it exists. The Bash wrapper built in `cli.ts` passes `XDG_CONFIG_HOME` through `env -i`.

**C2 Helper process (F4, F5, F6).** `claudex` starts it as `env -i <allowlist> PYTHON -I <helper>`; Every host-side command, PYTHON included, comes from a fixed list of system directories; the inherited `PATH` is only the value given to `sandbox --path`. Allowlist: HOME, XDG_CONFIG_HOME, XDG_STATE_HOME, CLAUDEX_STATE_DIR, LANG, PATH=/usr/bin:/bin, the `CLAUDEX_TEST*` names, and for `login` only DISPLAY, WAYLAND_DISPLAY, XAUTHORITY, DBUS_SESSION_BUS_ADDRESS, XDG_RUNTIME_DIR, BROWSER. The helper sets `RLIMIT_CORE=0` and `PR_SET_DUMPABLE=0`. It uses `http.client` with the default TLS context: no redirects, no proxies. Production endpoints are constants: `https://api.openai.com/v1/{models,responses}`, `https://auth.openai.com/api/accounts/{authorize,oauth/token,oauth/revoke}`, `https://auth.openai.com/.well-known/jwks.json`; no discovery. Test endpoints must be `http://127.0.0.1:<port>`, and test mode refuses to run when `CRED` is the real one derived from the passwd home. Errors are one line, at most 300 characters, control characters removed, and anything shaped like a JWT or equal to a loaded token replaced by `[redacted]`; for OAuth failures only the `error` code is shown. No tracebacks.

**C3 Credential file (F6, F7, F8, F10).** `auth.json` fields, exactly: `v`, `login_id` (random per login), `generation`, `client_id`, `access_token`, `refresh_token`, `scope`, `expires_at`, `refresh_expires_at`, `saved_at`, `needs_login`. Written through an exclusive random 0600 temp file in `CRED`, fsync, rename; symlinks at the target are refused. Every mutation of it, of the registration and of `login.pending` holds `flock(auth.lock)`.
- *Refresh* runs as a separate `_refresh --login-id X --generation N` process in its own session with stdio on /dev/null, ignoring TERM/INT/HUP, bounded to 40 s. Under the lock it re-reads: other `login_id` -> exit 3; `generation` > N -> exit 0 without a network call; else one grant, then persist generation+1. A terminal code sets `needs_login`. A lost response is not retried by the same request. The parent waits for it and re-reads. Killing the parent never interrupts it.
- *401* passes the generation it used, so concurrent 401s cause one refresh; the request is retried once and only when `login_id` is unchanged.
- *Login* writes its random attempt id to `login.pending`; it commits only while that id still stands, else fails with `superseded`. *Logout* removes `login.pending` and `auth.json` under the lock, then revokes.

**C4 Login UX (F9).** At most 10 minutes; a callback connection may take 10 s. A missing or failing `xdg-open` is not an error. The mod keeps one background reader for the child: it assembles split lines, resolves the URL promise without leaving the loop, drains stderr, and clears ownership on every exit. The command's answer sets `isTextDisplayOnly: true`. `logout` ends a pending login.

**C5 Routing (F11, F12).**

| Step | Action |
|---|---|
| agent in the registry | serve it, whatever model the event names |
| no `agentId` | `yield* next(e)` before any other work |
| unknown agent, model not `gpt-*` | pass through, transcript not read |
| unknown agent, `gpt-*` | wait up to 3 s for spawns in flight, look again; if `$.agent.list()` shows a non-claudex type, or the model is not a label claudex assigned in this session, pass through; else a local error |

The hook has a registration `.catch` generator that repeats the first two rows and otherwise yields a valid local error with a complete result, never calling `next`. When `next.signal` is aborted the hook returns a complete result instead of throwing. `turn.step` results always carry all four usage counts and `model`.

**C6 Ownership and admission (F13, F14).** The registry is keyed by the exact agent id that `next(agent.spawn)` returned; pending spawns are never matched by tier. It is published to `$.state` and restored on reload; a Workflow agent whose history was lost ends with a local error. GPT tool calls are emitted only for registered agents, so an unregistered id in `tool.call` is foreign. Capacity is a ledger in module memory: after reading fresh policy, a slot is reserved synchronously before `next`, released once on deny, throw or `turn.complete`, and taken again on resume. Idle agents keep metadata but no slot. Non-Workflow entries are reconciled with `$.agent.list()` on each tick; Workflow entries with no step or tool activity for 30 minutes and no running child are released. Breaches say `claudex: N GPT agents already running (CLAUDEX_MAX_PARALLEL=N)`.

**C7 Approvals (F15).** A map from call id to `{agentId, tool}`, recorded only for advertised tools of the agent's mode, matched on both fields, removed when the call settles or the agent ends. A duplicate call id or a foreign or null namespace fails the step; a missing one is accepted, since only advertised tool names run. The record holds the arguments as confined and forwarded; `tool.check` denies a claudex call whose final arguments differ.

**C8 Step contract (F19, F20, F21).** Keep, with their regression tests: capture of the spawn prompt and its repair when the transcript lacks it, filtering tools by `$.tool.list()`, the handback schema always offered to non-Workflow agents, the synthesized `SubagentHandback` on the next step after a text-only answer or an error, and restoring that state on resume. Workflow agents get prompts and tools without handback. `step.ts` owns the adapter from `Reducer` to the engine's chunk and result shapes. The helper joins multi-line `data:` fields, writes one JSON line per event and refuses an event over 16 MiB. A step succeeds only with exactly one terminal event, the reducer done, no partial line and exit 0; tool calls are published only then. `max_tokens` and `refusal` publish text and no tools. Text and thinking stream live with indexes as opened; tool indexes follow the highest one used.

**C9 Models (F18).** Resolution happens once per run, at spawn: `claudex models` (10 s bound); slug, `persistent` and label are stored in the registry and used for body, usage and UI. `gpt-5.6-terra` is never selected. No usable sol means the fallback sol. A 400 or 404 naming the model as unknown or unsupported records the slug as rejected in `models.json` for 6 h and makes the next `models` call fetch. Default efforts: luna low, terra medium, sol high, astra xhigh; the adversary's comes from `CLAUDEX_ADVERSARY_MODEL`, versioned names resolving to their family.

**C10 Workflow history (F2, F16).** CLAUDE.md is read by the helper: `O_NOFOLLOW|O_NONBLOCK`, regular file, not the inode of `auth.json`, cut at a UTF-8 boundary. The mod uses no `$.fs`. Tool results are recorded inside the existing six confinement handlers, not a catch-all hook, keyed by call id, denials and errors included, and emitted in the order of the assistant's calls.

**C11 Reviews (F22-F25).** One `launchReview()` serves the tool and "Another round": it checks `$.tool.check` (ask and deny both refuse) and policy, reserves review id and round, then calls `$.agent.spawn` with description `review R1a2b3c round N`. The `agent.spawn` hook binds the reservation when the origin is claudex and the description matches; any other dispatch of the type creates a review. A failed launch removes its reservation. A round settles once, from the first `agent.report` of that agent run; `turn.complete` never deletes review data. A stopped or failed report without text says so. "Another round" also appends a user row through `$.session.append` naming review, round and agent id. Store: key `claudex:v2:<session>` holding at most 5 newest reviews, findings and verdicts only, 256 KiB per session, sessions older than 7 days pruned, `claudex:v1:*` keys deleted; a failed write toasts once. Artifacts stay in module memory, never in `$.state` or `$.store`.

**C12 Packaging (F26, F30).** `plugin/hooks/hooks.json` runs `claudex policy-line` (Task 4). `plugin.json` declares `"engines": {"claude-code": ">=2.1.357"}`. A test resolves every command in `hooks.json` and runs it with an isolated config. `make check` may print UNVERIFIED for skipped plugin checks; `make release-check` fails on any skip and is what the director runs before installing. `tests/cli/e2e_test.sh` runs `claudex request --tier luna` through the real helper against the fake server.

**C13 Installer (F27, F28).** Order: preflight (dependencies; refuse a `~/.local/bin/claudex` that is not ours, recognized by its second line `# claudex front end`; refuse while 0.6 jobs run, naming them) -> stage the new marketplace copy beside the old -> validate it -> stop 0.6 -> swap -> register -> retire 0.6 files. Stopping 0.6: for each manager whose claudex unit file exists, disable and stop it and verify; then find a process whose `/proc/PID/exe` or cmdline is our `claudex-proxy`, TERM it, wait 5 s for exit, else abort with instructions. It never relies on the old kit. If registration fails, the previous marketplace copy is put back. `--uninstall` works offline from the kit (`install.sh` alone), local and piped; it revokes and removes the login only with `--purge`, and says what it left. PREFIX, XDG_DATA_HOME and XDG_CONFIG_HOME are honoured.

**C14 Tests (F29).** One disposable root per suite, checked before use, cleanup installed only after success, destructive cases run from a disposable cwd. A suite that cannot allocate exits non-zero before touching anything. Service managers, `claude` and process lookups are stubbed in installer tests. The Makefile temp-map regressions in `tests/worker/jobs_test.sh:671-706` move to `tests/cli/makefile_test.sh`.

---

### Task 1: Python helper (`sol`)

**Files:** Create `plugin/bin/claudex-openai` (mode 755), `tests/openai/fake_openai.py`, `tests/openai/helper_test.py`.

The working throwaway for this flow is `docs/superpowers/plans/2026-12-23-siwc-spike.py.txt`; it passed live. Reuse its endpoints, parameters and callback handling. It lacks what follows.

Contracts: C2, C3, C4 (helper side), C8 (framing), C9 (catalog side), C10 (`instructions`), C14.

- [ ] Write `fake_openai.py`: a `ThreadingHTTPServer` on `127.0.0.1:0` serving `/api/accounts/oauth/token` (code and refresh grants, rotating refresh tokens, optional failure modes), `/api/accounts/oauth/revoke`, `/.well-known/jwks.json`, `/models`, `/responses`. The test plays the browser: it parses the printed URL, checks the authorize parameters and calls the loopback callback. The RSA test key is generated in the test with stdlib integer arithmetic (deterministic seeded primes are fine; it is a test key).
- [ ] Write failing tests, then implement, for each of:
  1. login happy path: new registration sends `client_id=dynamic_agent_client` and `agent_name_hint=claudex`; a saved registration sends the issued `client_id` and no `agent_name_hint`. The registration is written to `siwc-registration.json` before the code exchange.
  2. callback: wrong `state` gets 400 and does not end the attempt; a different `client_id` on reauthorization is rejected; `error=access_denied` exits 6; scopes without `chatgpt.tokens.use.direct` fail with a message saying plan use was not allowed.
  3. ID token: accepts a valid RS256 token; rejects bad signature, `alg: none`, HS256, wrong `aud`, wrong `iss`, expired, wrong nonce, unknown `kid`. PKCS#1 v1.5 verification compares the whole encoded message, not a prefix.
  4. `auth.json`: 0600, directory 0700 if created, atomic replace; contains tokens, `scope`, `client_id`, `saved_at`, `expires_in`; not the email and not the ID token.
  5. refresh: happens when under 5 minutes remain; `fcntl.flock` on `auth.lock`; after taking the lock the file is re-read, so of 8 concurrent `request` processes with an expired token exactly one refresh reaches the server and all 8 succeed. A terminal refresh code (`invalid_grant`, `invalid_refresh_token`, `token_expired`, `refresh_token_expired`, `refresh_token_invalidated`, `refresh_token_reused`) exits 3 with `ChatGPT sign-in expired; run /claudex login`; a 5xx or network failure keeps the tokens and exits 5.
  6. `request`: streams events as they arrive (the test server holds the stream open between two events and the first is readable meanwhile); passes a 6 MiB response and a 5 MiB request; a 401 forces one refresh and one retry; 502/503/connection errors before any output retry twice (1 s, 3 s), never after output began; 429 exits 4 with a link to https://chatgpt.com/settings/usage; a stream without `response.completed|incomplete|failed` exits 7; SIGTERM ends it within a second; a closed stdout ends it quietly. No total time limit; 600 s without a byte is an error.
  7. `models`: picks visible, `supported_in_api !== false` slugs `gpt-<major>[.<minor>]-<family>`; the highest version per family; a family absent from the newest major uses sol; caches for 6 h in `<state>/models.json`; `--cached` never uses the network; any failure answers cache, else fallback `gpt-6-luna`, `gpt-6.1-terra`, `gpt-6.2-sol`, `gpt-6.3-astra` (astra persistent true).
  8. `logout`: revokes, deletes `auth.json`, keeps the registration; still deletes on network failure.
  9. C3 races: 8 concurrent 401s on one token cause one refresh; TERM to a `request` before the grant, while it is pending and after the server rotated leaves a usable `auth.json`; logout during a refresh stays logged out; a login superseded by logout or by a second login does not commit; a 401 retry never crosses a `login_id` change.
  10. C2: a redirect answer is an error; `https_proxy` is ignored; a non-loopback test endpoint and a test run on the real `CRED` are refused; a reflected token in an error body is redacted; a pre-existing symlink at `auth.json` is refused.
  11. leak check: across every test, captured argv, stdout and stderr contain none of the fake tokens. `id_token_hint` and `login_hint` are never sent.
- [ ] Verify: `python3 tests/openai/helper_test.py` passes in under 60 s.

### Task 2: Translation module (`sol`)

**Files:** Create `plugin/hooks/openai.ts`, `plugin/tests/openai.test.ts`. Contracts: C7 (validation in the reducer), C8. Port rules from `src/translate_req.c`, `src/schema.c`, `src/reducer.c`; they are the reference and are deleted later.

- [ ] Write failing tests, then implement:
  1. messages: rules of `push_user_message`, `push_assistant_message`, `push_tool_result`, `pair_calls` (tool outputs before other user parts, error prefix, base64 and url images, `aborted` for lonely calls, orphan outputs dropped).
  2. retained items: when an assistant message's `tool_use` ids equal the `call_id`s in `retained[firstId]`, those items are emitted verbatim in place of the translation; otherwise the message is translated and nothing retained is emitted.
  3. body: exactly the keys `model,input,tools,tool_choice,parallel_tool_calls,reasoning,store,stream,include,prompt_cache_key,text`; tools in one namespace; every translated `function_call` item carries `namespace: 'claude_code'`; `system` is the first developer message.
  4. schema sanitizer: the cases in `tests/unit/schema_test.c`.
  5. reducer: text, reasoning summaries as thinking, parallel calls with interleaved argument deltas, a call whose deltas are missing but whose `output_item.done` has the arguments, cached-token split, `incomplete` reasons (`max_output_tokens` -> `max_tokens`, `content_filter` -> `refusal`, else throws), `response.failed` and `error` throw with code and message, unknown events ignored, malformed JSON throws, invalid tool JSON throws. Chunk indexes are contiguous from 0 in the order blocks open. Tool chunks are returned only once the call is complete.
- [ ] Verify: `claude plugin test plugin` (new file passes) and the deno check in `make plugin-check`.

### Task 3: bash front end (`sol`)

**Files:** Create `plugin/bin/claudex` from `plugin/bin/claudex-worker` (leave the old file for Task 5), `tests/cli/policy_test.sh`, `tests/cli/sandbox_test.sh` (ports of `tests/worker/policy_test.sh`, `sandbox_test.sh`), `tests/cli/front_test.sh`.

Contracts: C1, C2 (launch), C9 (off state), C14. An invalid config line is reported by line number, not content.

- [ ] Keep: policy, `config`, `set`, `policy-line`, `resolve`, `sandbox`. Remove everything about proxies, Codex tokens, jobs, slots, headless runs, steps. The helper is found next to the script after resolving symlinks.
- [ ] `policy-line` names models from `models --cached` and appends ` ChatGPT sign-in needed: /claudex login.` when `auth-status` definitely answers `none` or `expired`; a slow or broken helper adds nothing. It finishes in under 1 s with no network.
- [ ] Test C1 with the default and an alternate `XDG_CONFIG_HOME` (one outside home), cwd `/`, home, its parent, the root itself, inside and around it, links into it, and the plugin root in both modes.
- [ ] Verify: the three scripts pass; `shellcheck` clean if available.

### Task 4: Mod rewire (`sol`, after 1-3)

**Files:** Modify `plugin/hooks/{register,agents,step,approve,confine,commands,panes,prompts,adversary}.ts*`, `plugin/types/index.d.ts`, `plugin/tests/*`. Create `plugin/hooks/{session.ts,cli.ts,history.ts}`. Delete `plugin/hooks/{jobs,delivery,worker}.ts` and tests that only cover them.

Also modify `plugin/hooks/hooks.json`. Contracts: C1 (callers), C4-C12.

- [ ] `cli.ts` replaces `worker.ts`: argv builders for `claudex` only.
- [ ] `session.ts` replaces `jobs.ts`: activation, session change, policy refresh (30 s while agents run, 60 s otherwise), state publication, status line. No jobs, owned, leases, delivery, plan or proxy state. Status line: `idle|N running`, plus `sign-in needed` when login is not ok, plus `login Nd` under 5 days.
- [ ] `step.ts`: builds the body with `openai.ts`, streams `claudex request` through `$.process.spawn`, yields text and thinking live, tools after success; retains `items` under `retainedKey`. Exit 3 and 4 messages are shown to the agent's parent unchanged. Adopts R8 through C5.
- [ ] `history.ts`: for agents spawned with `e.workflow`, keeps `Message[]`: a first user message (`Working directory: <cwd>`, the output of `claudex instructions`, the prompt), each step's assistant blocks, and each tool result (C10). Entries are dropped at that agent's `turn.complete`. Workflow agents finish with plain `end_turn` text, no handback.
- [ ] `agents.ts`: admission is decided in the mod from `claudex status --json`; counts all live claudex agents including Workflow ones, which `$.agent.list()` omits, so the pruning tick must not drop them. Labels come from `models`.
- [ ] `adversary.tsx`: `review` spawns `claudex:gpt-adversary` with `$.agent.spawn`; a review is keyed by a short id (`R` + 6 hex) and stores its agent ids. Its result: `Started review R1a2b3c as agent <agentId> (<model>). Its report will arrive as that agent's hand-back.` An `agent.report` hook for `claudex:gpt-adversary` parses the last ```` ```claudex-findings ```` block with the limits in the old `extract_findings`, stores the round, and returns the summary text, which starts `claudex review R1a2b3c round 1 (agent <agentId>)`. A direct Agent-tool dispatch of the type creates a review the same way. A failed or stopped agent produces a round with no findings and the error text. "Another round" spawns a new agent whose prompt holds the original artifact, the prior findings and the disputes. Reviews persist in `$.store` per session; verdict and pane behaviour is unchanged.
- [ ] `commands.ts`: adds `login` and `logout`. `login` spawns `claudex login`, returns the URL from its first line at once, and toasts the outcome; a second `login` while one runs returns the same URL. `workers` becomes a list of live claudex agents.
- [ ] Replace `tests/worker/mod_footprint_test.sh` with `tests/cli/mod_footprint_test.sh` holding the new exact hook list; neither `$.http.*` nor `$.fs.*` may appear.
- [ ] Verify: `claude plugin validate plugin`, `claude plugin test plugin`, deno check.

### Task 5: Removal, installer, docs (`sol`, after 4)

**Files:** Delete `src/`, `service/`, `tests/{unit,fuzz,integration,worker,service,fake_upstream}`, `tests/fixtures`, `plugin/bin/claudex-worker`, `plugin/agents/relay-*.md`, `spikes/spike0.sh`, `spikes/spike1.sh`. Rewrite `Makefile`, `install.sh`, `README.md`, `PLAN.md` (short current architecture), skills. Update `plugin.json` and marketplace to 1.0.0; move `PROTOCOL.md` to `docs/history/`; append the spec's evidence table to `SPIKES.md`.

- [ ] `make check` runs helper, cli, install and plugin suites, with independent suites safe under `make -j`.
- [ ] `install.sh`: prerequisites of R10; copies `claudex` and `claudex-openai` to `~/.local/bin`; registers the plugin; performs the 0.6 upgrade in R10 as C13 says; keeps config and state; prints `Next: start Claude Code and run /claudex login`. Bootstrap mode (curl | bash) stays.
- [ ] Skills: no relay, Mods-off, proxy, `codex` or `claudex-worker` references; the delegating skill documents Workflow use of `claudex:gpt-*` and the parallel limit.
- [ ] Verify: `make check`; `tests/install/bootstrap_test.sh` covers a fresh install and an upgrade over a fake 0.6 in a temp HOME.

### Task 6: Director

- [ ] Astra adversarial review of the full diff; fix findings; run `make release-check` in the main session.
- [ ] Install; user signs in; live checks: each tier, an edit agent, a denied write outside cwd, a Workflow agent, a review with findings and verdict, TaskStop, SendMessage resume, a long xhigh review, main session env unchanged.
