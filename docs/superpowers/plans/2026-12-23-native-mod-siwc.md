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
| `auth-status` | - | `{"state":"ok"\|"none"\|"expired","days_left":29\|null}` (local files only, no network) | 0 |
| `models [--cached]` | - | `{"models":{"luna":{"slug":"gpt-6-luna","persistent":false,"context":272000},"terra":{...},"sol":{...},"astra":{...}},"source":"backend"\|"cache"\|"fallback","age_s":0}` | 0 always |
| `request` | Responses body, max 32 MiB | one line per SSE `data:` payload (JSON), flushed per event; `[DONE]` dropped | below |

`request` exits: 0 stream ended after a terminal event; 3 sign-in needed; 4 plan limit; 5 temporary (503/502/connection, after retries); 7 anything else. Non-zero exits print exactly one human-readable line on stderr, which includes the server's error code and message but never a header or token.

Test overrides with `CLAUDEX_TEST=1`: `CLAUDEX_TEST_API` (replaces `https://api.openai.com/v1`), `CLAUDEX_TEST_AUTH` (replaces `https://auth.openai.com`), `CLAUDEX_TEST_BACKOFF` (comma-separated seconds replacing `1,3`).

### `claudex` (bash)

`config`, `set KEY VALUE`, `policy-line`, `resolve --cwd DIR PATH`, `sandbox --cwd DIR [--path P] -c CMD` keep their 0.6 behaviour and exit codes. `login`, `logout`, `models`, `request` exec the helper. `status` prints text; `status --json` prints
`{"policy":{...},"policy_sources":{...},"login":{"state":...,"days_left":...},"models":<models --cached output or null>,"deprecations":[]}`.
With `CLAUDEX=off`, `request` exits 3 with `claudex is disabled (CLAUDEX=off)`; `login`, `logout`, `status`, `config`, `set` still work.

### `plugin/hooks/openai.ts` (pure, no `$`)

```ts
export type Block = { type: string; [k: string]: unknown }
export type Message = { role: string; content: string | Block[] }
export type ToolSchema = { name: string; description?: string; input_schema: Record<string, unknown> }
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

### Task 1: Python helper (`sol`)

**Files:** Create `plugin/bin/claudex-openai` (mode 755), `tests/openai/fake_openai.py`, `tests/openai/helper_test.py`.

The working throwaway for this flow is `docs/superpowers/plans/2026-12-23-siwc-spike.py.txt`; it passed live. Reuse its endpoints, parameters and callback handling. It lacks what follows.

- [ ] Write `fake_openai.py`: a `ThreadingHTTPServer` on `127.0.0.1:0` serving `/api/accounts/oauth/token` (code and refresh grants, rotating refresh tokens, optional failure modes), `/api/accounts/oauth/revoke`, `/.well-known/openid-configuration`, a JWKS, `/models`, `/responses`. The test plays the browser: it parses the printed URL, checks the authorize parameters and calls the loopback callback. The RSA test key is generated in the test with stdlib integer arithmetic (deterministic seeded primes are fine; it is a test key).
- [ ] Write failing tests, then implement, for each of:
  1. login happy path: new registration sends `client_id=dynamic_agent_client` and `agent_name_hint=claudex`; a saved registration sends the issued `client_id` and no `agent_name_hint`. The registration is written to `siwc-registration.json` before the code exchange.
  2. callback: wrong `state` gets 400 and does not end the attempt; a different `client_id` on reauthorization is rejected; `error=access_denied` exits 6; scopes without `chatgpt.tokens.use.direct` fail with a message saying plan use was not allowed.
  3. ID token: accepts a valid RS256 token; rejects bad signature, `alg: none`, HS256, wrong `aud`, wrong `iss`, expired, wrong nonce, unknown `kid`. PKCS#1 v1.5 verification compares the whole encoded message, not a prefix.
  4. `auth.json`: 0600, directory 0700 if created, atomic replace; contains tokens, `scope`, `client_id`, `saved_at`, `expires_in`; not the email and not the ID token.
  5. refresh: happens when under 5 minutes remain; `fcntl.flock` on `auth.lock`; after taking the lock the file is re-read, so of 8 concurrent `request` processes with an expired token exactly one refresh reaches the server and all 8 succeed. A terminal refresh code (`invalid_grant`, `invalid_refresh_token`, `token_expired`, `refresh_token_expired`, `refresh_token_invalidated`, `refresh_token_reused`) exits 3 with `ChatGPT sign-in expired; run /claudex login`; a 5xx or network failure keeps the tokens and exits 5.
  6. `request`: streams events as they arrive (the test server holds the stream open between two events and the first is readable meanwhile); passes a 6 MiB response and a 5 MiB request; a 401 forces one refresh and one retry; 502/503/connection errors before any output retry twice (1 s, 3 s), never after output began; 429 exits 4 with a link to https://chatgpt.com/settings/usage; a stream without `response.completed|incomplete|failed` exits 7; SIGTERM ends it within a second; a closed stdout ends it quietly. No total time limit; 600 s without a byte is an error.
  7. `models`: picks visible, `supported_in_api !== false` slugs `gpt-<major>[.<minor>]-<family>`; the highest version per family; a family absent from the newest major uses sol; caches for 6 h in `<state>/models.json`; `--cached` never uses the network; any failure answers cache, else fallback `gpt-6-luna`, `gpt-6.1-terra`, `gpt-6.2-sol`, `gpt-6.3-astra` (astra persistent true).
  8. `logout`: revokes, deletes `auth.json`, keeps the registration; still deletes on network failure.
  9. leak check: across every test, captured argv, stdout and stderr contain none of the fake tokens. `id_token_hint` and `login_hint` are never sent.
- [ ] Verify: `python3 tests/openai/helper_test.py` passes in under 60 s.

### Task 2: Translation module (`sol`)

**Files:** Create `plugin/hooks/openai.ts`, `plugin/tests/openai.test.ts`. Port rules from `src/translate_req.c`, `src/schema.c`, `src/reducer.c`; they are the reference and are deleted later.

- [ ] Write failing tests, then implement:
  1. messages: rules of `push_user_message`, `push_assistant_message`, `push_tool_result`, `pair_calls` (tool outputs before other user parts, error prefix, base64 and url images, `aborted` for lonely calls, orphan outputs dropped).
  2. retained items: when an assistant message's `tool_use` ids equal the `call_id`s in `retained[firstId]`, those items are emitted verbatim in place of the translation; otherwise the message is translated and nothing retained is emitted.
  3. body: exactly the keys `model,input,tools,tool_choice,parallel_tool_calls,reasoning,store,stream,include,prompt_cache_key,text`; tools in one namespace; every translated `function_call` item carries `namespace: 'claude_code'`; `system` is the first developer message.
  4. schema sanitizer: the cases in `tests/unit/schema_test.c`.
  5. reducer: text, reasoning summaries as thinking, parallel calls with interleaved argument deltas, a call whose deltas are missing but whose `output_item.done` has the arguments, cached-token split, `incomplete` reasons (`max_output_tokens` -> `max_tokens`, `content_filter` -> `refusal`, else throws), `response.failed` and `error` throw with code and message, unknown events ignored, malformed JSON throws, invalid tool JSON throws. Chunk indexes are contiguous from 0 in the order blocks open. Tool chunks are returned only once the call is complete.
- [ ] Verify: `claude plugin test plugin` (new file passes) and the deno check in `make plugin-check`.

### Task 3: bash front end (`sol`)

**Files:** Create `plugin/bin/claudex` from `plugin/bin/claudex-worker` (leave the old file for Task 5), `tests/cli/policy_test.sh`, `tests/cli/sandbox_test.sh` (ports of `tests/worker/policy_test.sh`, `sandbox_test.sh`), `tests/cli/front_test.sh`.

- [ ] Keep: policy, `config`, `set`, `policy-line`, `resolve`, `sandbox`. Remove everything about proxies, Codex tokens, jobs, slots, headless runs, steps. The helper is found next to the script after resolving symlinks.
- [ ] `policy-line` names models from `models --cached` and appends ` ChatGPT sign-in needed: /claudex login.` when `auth-status` is not `ok`. It finishes in under 1 s with no network.
- [ ] The sandbox additionally binds `/dev/null` over `~/.config/claudex/auth.json` when that file would be visible inside the bound cwd, and refuses a cwd equal to or inside the claudex config dir.
- [ ] Verify: the three scripts pass; `shellcheck` clean if available.

### Task 4: Mod rewire (`sol`, after 1-3)

**Files:** Modify `plugin/hooks/{register,agents,step,approve,confine,commands,panes,prompts,adversary}.ts*`, `plugin/types/index.d.ts`, `plugin/tests/*`. Create `plugin/hooks/{session.ts,cli.ts,history.ts}`. Delete `plugin/hooks/{jobs,delivery,worker}.ts` and tests that only cover them.

- [ ] `cli.ts` replaces `worker.ts`: argv builders for `claudex` only.
- [ ] `session.ts` replaces `jobs.ts`: activation, session change, policy refresh (30 s while agents run, 60 s otherwise), state publication, status line. No jobs, owned, leases, delivery, plan or proxy state. Status line: `idle|N running`, plus `sign-in needed` when login is not ok, plus `login Nd` under 5 days.
- [ ] `step.ts`: builds the body with `openai.ts`, streams `claudex request` through `$.process.spawn`, yields text and thinking live, tools after success; retains `items` under `retainedKey`. Exit 3 and 4 messages are shown to the agent's parent unchanged. Adopts R8.
- [ ] `history.ts`: for agents spawned with `e.workflow`, keeps `Message[]`: a first user message (`Working directory: <cwd>`, the contents of `<cwd>/CLAUDE.md` when present up to 64 KiB, the prompt), each step's assistant blocks, and each tool result (the outermost `tool.call` hook, so confinement denials are recorded too). Entries are dropped at that agent's `turn.complete`. Workflow agents finish with plain `end_turn` text, no handback.
- [ ] `agents.ts`: admission is decided in the mod from `claudex status --json`; counts all live claudex agents including Workflow ones, which `$.agent.list()` omits, so the pruning tick must not drop them. Labels come from `models`.
- [ ] `adversary.tsx`: `review` spawns `claudex:gpt-adversary` with `$.agent.spawn`; a review is keyed by a short id (`R` + 6 hex) and stores its agent ids. Its result: `Started review R1a2b3c as agent <agentId> (<model>). Its report will arrive as that agent's hand-back.` An `agent.report` hook for `claudex:gpt-adversary` parses the last ```` ```claudex-findings ```` block with the limits in the old `extract_findings`, stores the round, and returns the summary text, which starts `claudex review R1a2b3c round 1 (agent <agentId>)`. A direct Agent-tool dispatch of the type creates a review the same way. A failed or stopped agent produces a round with no findings and the error text. "Another round" spawns a new agent whose prompt holds the original artifact, the prior findings and the disputes. Reviews persist in `$.store` per session; verdict and pane behaviour is unchanged.
- [ ] `commands.ts`: adds `login` and `logout`. `login` spawns `claudex login`, returns the URL from its first line at once, and toasts the outcome; a second `login` while one runs returns the same URL. `workers` becomes a list of live claudex agents.
- [ ] Replace `tests/worker/mod_footprint_test.sh` with `tests/cli/mod_footprint_test.sh` holding the new exact hook list; `$.http.*` must not appear, and `$.fs.read` is allowed for CLAUDE.md only.
- [ ] Verify: `claude plugin validate plugin`, `claude plugin test plugin`, deno check.

### Task 5: Removal, installer, docs (`sol`, after 4)

**Files:** Delete `src/`, `service/`, `tests/{unit,fuzz,integration,worker,service,fake_upstream}`, `tests/fixtures`, `plugin/bin/claudex-worker`, `plugin/agents/relay-*.md`, `spikes/spike0.sh`, `spikes/spike1.sh`. Rewrite `Makefile`, `install.sh`, `README.md`, `PLAN.md` (short current architecture), skills. Update `plugin.json` and marketplace to 1.0.0; move `PROTOCOL.md` to `docs/history/`; append the spec's evidence table to `SPIKES.md`.

- [ ] `make check` runs helper, cli, install and plugin suites, with independent suites safe under `make -j`.
- [ ] `install.sh`: prerequisites of R10; copies `claudex` and `claudex-openai` to `~/.local/bin`; registers the plugin; performs the 0.6 upgrade in R10 (service uninstall through the old kit when present, `claudex-worker stop-proxy`, then remove the two binaries); keeps config and state; prints `Next: start Claude Code and run /claudex login`. Bootstrap mode (curl | bash) stays.
- [ ] Skills: no relay, Mods-off, proxy, `codex` or `claudex-worker` references; the delegating skill documents Workflow use of `claudex:gpt-*` and the parallel limit.
- [ ] Verify: `make check`; `tests/install/bootstrap_test.sh` covers a fresh install and an upgrade over a fake 0.6 in a temp HOME.

### Task 6: Director

- [ ] Astra adversarial review of the full diff; fix findings; run `make check` in the main session.
- [ ] Install; user signs in; live checks: each tier, an edit agent, a denied write outside cwd, a Workflow agent, a review with findings and verdict, TaskStop, SendMessage resume, a long xhigh review, main session env unchanged.
