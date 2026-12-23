#!/bin/bash
set -uo pipefail

TMP=$(mktemp -d "${TMPDIR:-/tmp}/claudex-policy-XXXXXX") || exit 1
[[ -n "$TMP" && -d "$TMP" ]] || exit 1
[[ "$TMP" == /* ]] || TMP="$PWD/$TMP"
trap 'rm -rf -- "$TMP"' EXIT
ROOT=$(cd -- "$(dirname -- "$0")/../.." && pwd -P) || exit 1
cd -- "$TMP" || exit 1
export HOME="$TMP/home" XDG_CONFIG_HOME="$TMP/xdg config" XDG_STATE_HOME="$TMP/state"
CONFIG_FILE="$XDG_CONFIG_HOME/claudex/config"
CLI="$TMP/bin/claudex"
mkdir -p -- "$HOME" "${CONFIG_FILE%/*}" "$XDG_STATE_HOME" "${CLI%/*}" || exit 1
cp -- "$ROOT/plugin/bin/claudex" "$CLI" || exit 1
cat > "$TMP/bin/claudex-openai" <<'PY'
import sys
if sys.argv[1:] == ['models', '--cached']:
    print('{"models":{"luna":{"slug":"gpt-6-luna"},"terra":{"slug":"gpt-6.1-terra"},"sol":{"slug":"gpt-6.2-sol"},"astra":{"slug":"gpt-6.3-astra"}},"source":"cache","age_s":0}')
elif sys.argv[1:] == ['auth-status']:
    print('{"state":"none","days_left":null}')
else:
    sys.exit(1)
PY
w() { /usr/bin/env -i HOME="$HOME" XDG_CONFIG_HOME="$XDG_CONFIG_HOME" XDG_STATE_HOME="$XDG_STATE_HOME" PATH=/usr/bin:/bin "$@"; }
fails=0 checks=0
check() { checks=$((checks+1)); if [[ "$2" != "$3" ]]; then fails=$((fails+1)); printf '    FAIL: %s: got %q, want %q\n' "$1" "$2" "$3"; fi; }
contains() { check "$1" "$( [[ "$2" == *"$3"* ]] && printf yes )" yes; }
absent() { check "$1" "$( [[ "$2" == *"$3"* ]] && printf yes )" ''; }

printf '  defaults\n'
out=$(w "$CLI" config); check 'config exits successfully' "$?" 0
check 'all eight defaults' "$out" 'CLAUDEX=on
CLAUDEX_DELEGATION=on-request
CLAUDEX_ADVERSARY=on-request
CLAUDEX_TIERS=luna,terra,sol,astra
CLAUDEX_DEFAULT_WORKER=sol
CLAUDEX_ADVERSARY_MODEL=gpt-astra@xhigh
CLAUDEX_MAX_PARALLEL=4
CLAUDEX_WORKER_MODE=edit'

printf '  precedence: env > file > default\n'
printf 'CLAUDEX_DELEGATION=suggest\nCLAUDEX_MAX_PARALLEL=2\n# comment\n\n' > "$CONFIG_FILE"
out=$(w "$CLI" config)
contains 'file overrides default' "$out" 'CLAUDEX_DELEGATION=suggest'
contains 'file sets parallel' "$out" 'CLAUDEX_MAX_PARALLEL=2'
out=$(w CLAUDEX_DELEGATION=auto "$CLI" config)
contains 'env overrides file' "$out" 'CLAUDEX_DELEGATION=auto'
printf 'CLAUDEX=off\n' > "$TMP/override"
out=$(w CLAUDEX_CONFIG_FILE="$TMP/override" "$CLI" config)
contains 'override ignored normally' "$out" 'CLAUDEX=on'
out=$(w CLAUDEX_TEST=1 CLAUDEX_CONFIG_FILE="$TMP/override" "$CLI" config)
contains 'override honored in test mode' "$out" 'CLAUDEX=off'

printf '  config is data and errors report locations, not content\n'
# shellcheck disable=SC2016
printf '# comment\n\nCLAUDEX_DELEGATION=auto; touch pwned\nCLAUDEX_TIERS=$(touch pwned2)\nnever-echo-this' > "$CONFIG_FILE"
out=$(w "$CLI" config 2>&1); check 'rejects bad config' "$?" 2
for line in 3 4 5; do contains "diagnostic reports line $line" "$out" "$CONFIG_FILE:$line"; done
absent 'no invalid value printed' "$out" pwned
absent 'no unparseable line printed' "$out" never-echo-this
check 'no command ran (1)' "$( [[ -e pwned ]] && printf yes )" ''
check 'no command ran (2)' "$( [[ -e pwned2 ]] && printf yes )" ''
rm -f -- "$CONFIG_FILE"

printf '  invalid policy values are rejected\n'
for setting in CLAUDEX= CLAUDEX_DELEGATION=always CLAUDEX_ADVERSARY=auto CLAUDEX_TIERS=luna,pluto \
    CLAUDEX_DEFAULT_WORKER=adversary CLAUDEX_MAX_PARALLEL=0 CLAUDEX_MAX_PARALLEL=17 CLAUDEX_WORKER_MODE=yolo \
    'CLAUDEX_ADVERSARY_MODEL=gpt-6-astra@ultra; touch pwned'; do
    w "$setting" "$CLI" config >/dev/null 2>&1
    check "invalid $setting" "$?" 2
done
w CLAUDEX_DEFAULT_WORKER=terra "$CLI" config >/dev/null; check 'terra default worker accepted' "$?" 0
for model in gpt-luna gpt-terra gpt-sol gpt-astra gpt-7.2-sol@xhigh gpt-6.1-terra gpt-5.6-terra gpt-astra@persistent gpt-6.3-astra@ultra; do
    w CLAUDEX_ADVERSARY_MODEL="$model" "$CLI" config >/dev/null 2>&1
    check "valid adversary $model" "$?" 0
done
for model in gpt-solar gpt-7.1.2-sol gpt--sol gpt-7-pluto@high gpt-sol@turbo gpt-astra@Persistent gpt-astra@disabled; do
    w CLAUDEX_ADVERSARY_MODEL="$model" "$CLI" config >/dev/null 2>&1
    check "invalid adversary $model" "$?" 2
done

printf '  set validates and persists independent of the master switch\n'
out=$(w CLAUDEX=off "$CLI" set CLAUDEX_DELEGATION auto); check 'set ok' "$?" 0
check 'set prints setting' "$out" 'CLAUDEX_DELEGATION=auto'
contains 'persisted' "$(< "$CONFIG_FILE")" 'CLAUDEX_DELEGATION=auto'
w "$CLI" set CLAUDEX_DELEGATION suggest >/dev/null
check 'replaced, not duplicated' "$(< "$CONFIG_FILE")" 'CLAUDEX_DELEGATION=suggest'
w "$CLI" set CLAUDEX_DELEGATION nonsense >/dev/null 2>&1; check 'invalid value refused' "$?" 2
w "$CLI" set NOT_A_KEY x >/dev/null 2>&1; check 'unknown key refused' "$?" 2
check 'bad set left file intact' "$(< "$CONFIG_FILE")" 'CLAUDEX_DELEGATION=suggest'
rm -f -- "$CONFIG_FILE"

printf '  policy line\n'
out=$(w "$CLI" policy-line); check 'policy-line exits successfully' "$?" 0
contains 'mentions policy' "$out" 'delegation=on-request'
contains 'mentions adversary' "$out" 'adversary=on-request'
contains 'uses cached model slugs' "$out" 'terra=gpt-6.1-terra'
contains 'appends sign-in guidance' "$out" ' ChatGPT sign-in needed: /claudex login.'
absent 'one line' "$out" $'\n'
out=$(w CLAUDEX=off "$CLI" policy-line); check 'silent when off' "$out" ''
out=$(w CLAUDEX_TIERS=luna,terra CLAUDEX_DEFAULT_WORKER=terra CLAUDEX_ADVERSARY_MODEL=gpt-terra "$CLI" policy-line)
contains 'policy line lists terra' "$out" 'tiers=luna,terra default_worker=terra'
absent 'no terra deprecation' "$out" deprecated

printf '  %s checks, %s failures\n' "$checks" "$fails"
exit $((fails > 0))
