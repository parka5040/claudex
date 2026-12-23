#!/bin/bash
# Real Claude Code + this checkout's mod + the real helper, against a fake OpenAI on loopback.
# Manual, not part of `make check`: it needs a signed-in Claude Code and spends a little Haiku usage.
# It uses no ChatGPT login or plan usage.
#   tests/live/integration.sh [edit|workflow|worktree|stop|resume|limit|search|review ...]     (default: all)
set -uo pipefail
ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd) || exit 1
TMP=$(mktemp -d "${TMPDIR:-/tmp}/claudex-live-XXXXXX") || exit 1
[[ -n "$TMP" && -d "$TMP" ]] || exit 1
SRV=''
trap '[[ -z "$SRV" ]] || kill "$SRV" 2>/dev/null; rm -rf -- "$TMP"' EXIT
mkdir -p "$TMP"/{config/claudex,state,work,plugin} && cp -R -- "$ROOT/plugin/." "$TMP/plugin/" || exit 1
printf 'The number is 17.\n' > "$TMP/work/a.txt"
ln -s /etc/hostname "$TMP/work/link"
git -C "$TMP/work" init -q && git -C "$TMP/work" add a.txt && \
    git -C "$TMP/work" -c user.name=test -c user.email=test@example.invalid commit -qm base || exit 1
python3 -I - "$TMP/config/claudex/auth.json" <<'PY' || exit 1
import json, os, sys, time
now = int(time.time())
fd = os.open(sys.argv[1], os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
with os.fdopen(fd, "w") as f:
    json.dump(dict(v=1, login_id="fixture", generation=0, client_id="fake", access_token="fake-access", refresh_token="fake-refresh",
                   scope="chatgpt.tokens.use.direct", expires_at=now + 3600, refresh_expires_at=now + 86400 * 30, saved_at=now, needs_login=False), f)
PY
python3 -I "$ROOT/tests/live/fake_responses.py" "$TMP/work" "$TMP/requests.jsonl" > "$TMP/port" & SRV=$!
for _ in {1..50}; do [[ -s "$TMP/port" ]] && break; sleep 0.1; done
[[ -s "$TMP/port" ]] || { printf 'fake server did not start\n' >&2; exit 1; }
export XDG_CONFIG_HOME=$TMP/config XDG_STATE_HOME=$TMP/state CLAUDEX_TEST=1
port=$(< "$TMP/port")
export CLAUDEX_TEST_API="http://127.0.0.1:$port" CLAUDEX_TEST_AUTH="http://127.0.0.1:$port"
unset CLAUDEX CLAUDEX_TIERS CLAUDEX_WORKER_MODE CLAUDEX_MAX_PARALLEL CLAUDEX_ADVERSARY_MODEL

agent() { printf 'Make one Agent tool call with subagent_type "claudex:gpt-%s", run_in_background %s, prompt exactly "%s".' "$1" "$2" "$3"; }
declare -A PROMPT=(
    [edit]="$(agent sol false SCENARIO-EDIT) Print its report verbatim and nothing else."
    [search]="$(agent luna false SCENARIO-SEARCH) Print its report verbatim and nothing else."
    [workflow]='Call the Workflow tool once with this exact script, wait for it, and print the result verbatim: export const meta = { name: "live", description: "live" }; const r = await parallel([() => agent("SCENARIO-READ one", { agentType: "claudex:gpt-luna" }), () => agent("SCENARIO-READ two", { agentType: "claudex:gpt-terra" })]); return JSON.stringify(r);'
    [worktree]='Call the Workflow tool once with this exact script, wait for it, and print the result verbatim: export const meta = { name: "live", description: "live" }; return await agent("SCENARIO-WORKTREE", { agentType: "claudex:gpt-sol", isolation: "worktree" });'
    [stop]="$(agent sol true SCENARIO-SLOW) Then run Bash \"sleep 3\". Then call TaskStop on that agent id. Then reply done."
    [resume]="$(agent luna false 'SAY HELLO') When it reports, use SendMessage to that agent id with message exactly \"FOLLOWUP\". Wait for its reply and print it verbatim."
    [limit]="$(agent luna false SCENARIO-LIMIT) Print its report verbatim."
    [review]='Call the tool mcp__claudex__review once with artifact exactly "SCENARIO-REVIEW the plan". Wait for the review report. Then call mcp__claudex__verdict accepting F1 with note "fixed" and rebutting F2 with note "not a bug". Finally print the first line of the review report you received and the verdict tool result, verbatim.'
)
names=("$@"); [[ ${#names[@]} -gt 0 ]] || names=(edit workflow worktree stop resume limit search review)
cd "$TMP/work" || exit 1
pids=()
for name in "${names[@]}"; do
    [[ -n ${PROMPT[$name]+x} ]] || { printf 'unknown scenario: %s\n' "$name" >&2; exit 2; }
    # Resuming an agent reads its saved transcript; the other scenarios leave no session behind.
    save=(--no-session-persistence); [[ $name != resume ]] || save=()
    ( [[ $name != search ]] || export CLAUDEX_WORKER_MODE=read
      exec timeout 90 claude -p "${PROMPT[$name]}" --model haiku --plugin-dir "$TMP/plugin" \
        --settings '{"enabledPlugins":{"claudex@claudex-local":false}}' "${save[@]}" \
        --allowedTools "mcp__claudex__review,mcp__claudex__verdict,Agent,Workflow,TaskStop,SendMessage,Bash(sleep:*)" \
        --max-turns 14 --output-format json --debug-file "$TMP/$name.log" < /dev/null > "$TMP/$name.json" 2> "$TMP/$name.err" ) & pids+=($!)
done
wait "${pids[@]}"

fails=0
expect() { # NAME DESCRIPTION PATTERN TEXT
    if grep -qE -- "$3" <<< "$4"; then printf 'ok    %-9s %s\n' "$1" "$2"
    else fails=$((fails+1)); printf 'FAIL  %-9s %s\n      wanted /%s/ in: %s\n' "$1" "$2" "$3" "${4:0:600}"; fi
}
refuse() { if grep -qE -- "$3" <<< "$4"; then fails=$((fails+1)); printf 'FAIL  %-9s %s\n' "$1" "$2"; else printf 'ok    %-9s %s\n' "$1" "$2"; fi; }
for name in "${names[@]}"; do
    out=$(jq -r '.result // .subtype // "no result"' "$TMP/$name.json" 2>/dev/null) || out='no JSON result'
    seen=$(jq -r --arg s "SCENARIO-${name^^}" 'select(.scenario? == [$s]) | .results[]' "$TMP/requests.jsonl" | tr '\n' ' ')
    refuse "$name" 'no step reached Anthropic' 'model_not_found' "$(< "$TMP/$name.log")"
    case $name in
        edit)
            expect edit 'file written, then edited' '^edited by gpt$' "$(cat "$TMP/work/out.txt" 2>&1)"
            expect edit 'Bash writes inside the directory' '^from-bash$' "$(cat "$TMP/work/bash.txt" 2>&1)"
            expect edit 'Bash has no network' 'NET=6' "$seen"
            expect edit 'home is hidden from Bash' "cannot access '[^']*\.config'" "$seen"
            expect edit 'read outside is refused' 'Read outside [^ ]+ refused' "$seen"
            expect edit 'read through a link is refused' 'Read target resolves outside' "$seen" ;;
        search)   expect search 'read-only agent can search' 'Found [0-9]+ files?.*a\.txt' "$seen" ;;
        workflow)
            expect workflow 'two agents of different tiers read the file' '^gpt-6-luna gpt-6.1-terra $' \
                "$(jq -r 'select(.scenario? == ["SCENARIO-READ"] and (.results | tostring | contains("17"))) | .model' "$TMP/requests.jsonl" | LC_ALL=C sort -u | tr '\n' ' ')"
            expect workflow 'both reports reached the script' 'READ-REPORT.*READ-REPORT' "$(tr '\n' ' ' <<< "$out")" ;;
        worktree)
            expect worktree 'the agent runs in its own worktree' '^[^ ]*/\.claude/worktrees/' "$seen"
            expect worktree 'Write to the main checkout is refused' 'Write outside [^ ]+ refused' "$seen"
            # The agent's private /tmp may accept the Bash write; what counts is that it never lands here.
            refuse worktree 'Bash leaked nothing into the main checkout' 'leak' "$(ls "$TMP/work")" ;;
        stop)     expect stop 'the request ended with the agent' 'client_gone' "$(< "$TMP/requests.jsonl")" ;;
        resume)   expect resume 'the agent kept its conversation' 'true' "$(jq -r 'select(.followup?) | .followup' "$TMP/requests.jsonl")" ;;
        limit)    expect limit 'plan limit names the usage page' 'chatgpt\.com/settings/usage' "$out" ;;
        review)
            expect review 'report carries review and agent ids' 'claudex review R[0-9a-f]{6} round 1 \(agent ' "$out"
            expect review 'verdicts recorded' 'All findings answered' "$out" ;;
    esac
done
refuse all 'no helper process left behind' "$TMP/plugin/bin/claudex-openai" "$(ps -eo args)"
printf '%d failures\n' "$fails"
[[ $fails -eq 0 ]]
