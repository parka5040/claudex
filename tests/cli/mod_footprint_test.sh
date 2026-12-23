#!/usr/bin/env bash
set -euo pipefail

if ! command -v claude >/dev/null 2>&1; then
    printf 'UNVERIFIED: claude not found\n'
    exit 0
fi

cd "$(dirname "$0")/../.."
if output=$(claude plugin validate plugin 2>&1); then
    :
else
    printf '%s\n' "$output"
    exit 1
fi

check_footprint() {
    local output=$1 line rest entry char depth hooks=0 calls=0
    local -a entries=()
    local -A expected=() seen=()
    for entry in \
        'session.start' \
        'tool.call{tool=Read}' \
        'tool.call{tool=Write}' \
        'tool.call{tool=Edit}' \
        'tool.call{tool=/"^Grep$"/}' \
        'tool.call{tool=/"^Glob$"/}' \
        'tool.call{tool=Bash}' \
        'tool.check' \
        'command.run{command=claudex}' \
        'ui.render{component=Pane,requestId=claudex-workers}' \
        'ui.render{component=Pane,requestId=claudex-findings}' \
        'ui.press{plugin=claudex,component=Pane,requestId=claudex-findings,element=/"^round:R[0-9a-f]{6}:[1-9][0-9]*$"/}' \
        'tool.call{tool=mcp__claudex__review}' \
        'tool.call{tool=mcp__claudex__verdict}' \
        'turn.complete' \
        'agent.report{subagentType=/"^claudex:gpt-"/}' \
        'agent.report{subagentType=claudex:gpt-adversary}' \
        'turn.step' \
        'agent.spawn{subagentType=/"^claudex:gpt-"/}' \
        'agent.offer{agent=/"^claudex:gpt-"/}'; do
        expected["$entry"]=1
    done
    while IFS= read -r line; do
        [[ $line == *'❯ '* ]] || continue
        case "$line" in
            *' ./register.ts hooks: '*)
                ((hooks += 1))
                rest=${line#*' hooks: '}
                rest=${rest// (default matcher key: plugin)/}
                entries=()
                entry='' depth=0
                for ((i=0; i<${#rest}; i++)); do
                    char=${rest:i:1}
                    case $char in
                        '{') ((depth += 1)); entry+=$char ;;
                        '}') ((depth -= 1)); entry+=$char ;;
                        ',') if ((depth == 0)); then entries+=("$entry"); entry=''; else entry+=$char; fi ;;
                        *) entry+=$char ;;
                    esac
                    if ((depth < 0)); then printf 'malformed mod hook: %s\n' "$rest" >&2; return 1; fi
                done
                entries+=("$entry")
                if ((depth != 0)); then printf 'malformed mod hook: %s\n' "$rest" >&2; return 1; fi
                for entry in "${entries[@]}"; do
                    entry=${entry//[[:space:]]/}
                    if [[ ! ${expected[$entry]+yes} ]]; then printf 'unexpected mod hook: %s\n' "$entry" >&2; return 1; fi
                    if [[ ${seen[$entry]+yes} ]]; then printf 'duplicate mod hook: %s\n' "$entry" >&2; return 1; fi
                    seen["$entry"]=1
                done
                ;;
            *' ./register.ts calls: '*)
                ((calls += 1))
                rest=${line#*' calls: '}
                while [[ $rest == *' (via '* ]]; do
                    before=${rest%%' (via '*}
                    after=${rest#*' (via '}
                    rest=${before}${after#*)}
                done
                IFS=',' read -ra entries <<< "$rest"
                for entry in "${entries[@]}"; do
                    entry=${entry//[[:space:]]/}
                    case "$entry" in
                        '$.agent.list'|'$.agent.register'|'$.agent.spawn'|'$.clock.after'|'$.clock.every'|'$.clock.now'|\
                        '$.command.register'|'$.process.run'|'$.process.spawn'|'$.prompt.submit'|\
                        '$.session.append'|'$.session.id'|'$.session.messages'|'$.state.get'|'$.state.set'|\
                        '$.store.delete'|'$.store.get'|'$.store.keys'|'$.store.set'|'$.tool.check'|'$.tool.list'|\
                        '$.tool.register'|'$.ui.close'|'$.ui.open'|'$.ui.resolve'|'$.ui.status'|'$.ui.toast') ;;
                        *) printf 'unexpected mod call: %s\n' "$entry" >&2; return 1 ;;
                    esac
                done
                ;;
        esac
    done <<< "$output"
    if ((${#seen[@]} != ${#expected[@]} || hooks == 0 || calls == 0)); then
        printf 'missing hook or validation line: %d/%d hooks (%d lines), %d call lines\n' "${#seen[@]}" "${#expected[@]}" "$hooks" "$calls" >&2
        return 1
    fi
    return 0
}

if [[ ${1:-} == --self-test ]]; then
    check_footprint "$output" || exit 1
    for broken in \
        "${output/tool.call\{tool=Read\}, /}" \
        "${output/tool.call\{tool=Read\}/tool.call\{tool=Read\}, tool.call\{tool=Read\}}" \
        "${output/tool.call\{tool=Read\}/tool.call\{tool=outside\}}"; do
        if check_footprint "$broken" >/dev/null 2>&1; then
            printf 'invalid hook fixture was accepted\n' >&2
            exit 1
        fi
    done
    printf 'mod footprint negative fixtures: missing, duplicate, unexpected rejected\n'
    exit 0
fi

check_footprint "$output" || { printf '%s\n' "$output" >&2; exit 1; }
printf 'mod footprint: exact 20 hooks; capability allow-list satisfied\n'

scratch=$(mktemp -d "${TMPDIR:-/tmp}/claudex-footprint.XXXXXXXX")
[[ -n "$scratch" && -d "$scratch" ]] || { printf 'could not allocate isolated config\n' >&2; exit 1; }
trap 'rm -rf -- "$scratch"' EXIT
mkdir -p "$scratch/home" "$scratch/config" "$scratch/state" "$scratch/work"
root=$(realpath -- plugin)
jq -e '.engines["claude-code"] == ">=2.1.357"' "$root/.claude-plugin/plugin.json" >/dev/null
commands=$(jq -er '.hooks[][]?.hooks[] | select(.type == "command") | .command' "$root/hooks/hooks.json")
count=0
while IFS= read -r command; do
    # Resolve the declared command without evaluating manifest text as shell.
    [[ "$command" == '"${CLAUDE_PLUGIN_ROOT}/bin/claudex" policy-line' ]]
    executable="$root/bin/claudex"
    [[ -x "$executable" ]]
    policy=$(cd "$scratch/work" && env -i PATH=/usr/bin:/bin HOME="$scratch/home" \
        XDG_CONFIG_HOME="$scratch/config" XDG_STATE_HOME="$scratch/state" CLAUDEX=on "$executable" policy-line)
    [[ "$policy" == *'ChatGPT sign-in needed: /claudex login.'* ]]
    ((count += 1))
done <<< "$commands"
[[ $count -eq 1 ]]
printf 'packaging: resolved and ran every command hook with isolated config\n'
