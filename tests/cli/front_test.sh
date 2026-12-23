#!/bin/bash
set -uo pipefail

TMP=$(mktemp -d "${TMPDIR:-/tmp}/claudex-front-XXXXXX") || exit 1
[[ -n "$TMP" && -d "$TMP" ]] || exit 1
[[ "$TMP" == /* ]] || TMP="$PWD/$TMP"
trap 'rm -rf -- "$TMP"' EXIT
ROOT=$(cd -- "$(dirname -- "$0")/../.." && pwd -P) || exit 1
cd -- "$TMP" || exit 1
export HOME="$TMP/home" XDG_CONFIG_HOME="$TMP/config" XDG_STATE_HOME="$TMP/state"
CLI="$TMP/plugin/bin/claudex" LINK="$TMP/wrappers/claudex" HELPER="$TMP/plugin/bin/claudex-openai"
WORK="$HOME/work" FAKEBIN="$HOME/work/fakebin"
mkdir -p -- "$HOME" "$XDG_CONFIG_HOME/claudex" "$XDG_STATE_HOME" "${CLI%/*}" "${LINK%/*}" "$FAKEBIN" || exit 1
cp -- "$ROOT/plugin/bin/claudex" "$CLI" || exit 1
ln -s -- ../plugin/bin/claudex "$LINK" || exit 1
for name in jq grep realpath python3 timeout mktemp bwrap dirname mv mkdir stat; do
    printf '#!/bin/bash\nprintf "%%s\\n" %q >> %q\nexit 9\n' "$name" "$WORK/path-sentinel" > "$FAKEBIN/$name"
    chmod +x "$FAKEBIN/$name" || exit 1
done
cat > "$HELPER" <<'PY'
import json
import os
from pathlib import Path
import signal
import sys
import time

command, *args = sys.argv[1:]
if not sys.flags.isolated:
    raise SystemExit('missing -I')
raw_env = dict(s.decode().split('=', 1) for s in Path('/proc/self/environ').read_bytes().split(b'\0') if s)
with open('helper.log', 'a') as log:
    print(json.dumps({'argv': [command, *args], 'env': raw_env}), file=log)
mode = Path('helper-mode').read_text().strip() if Path('helper-mode').is_file() else 'ok'
if mode == 'slow' and command in ('models', 'auth-status'):
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    time.sleep(5)
if mode == 'fail':
    print('stub failure', file=sys.stderr)
    sys.exit(7)
if mode == 'malformed':
    print('null\n{}')
    sys.exit(0)
if command == 'models':
    print(json.dumps({'models': {tier: {'slug': 'gpt-' + version + '-' + tier,
          'persistent': tier == 'astra', 'context': 272000} for tier, version in
          [('luna', '6'), ('terra', '6.1'), ('sol', '6.2'), ('astra', '6.3')]},
          'source': 'cache' if args == ['--cached'] else 'backend', 'age_s': 10}))
elif command == 'auth-status':
    print(json.dumps({'state': mode, 'days_left': 3 if mode == 'ok' else None}))
elif command == 'login':
    print('URL http://127.0.0.1/example')
    print('OK signed in')
elif command == 'logout':
    print('OK signed out')
elif command == 'instructions':
    print(Path(args[1], 'CLAUDE.md').read_text(), end='')
elif command == 'request' and not args:
    if mode == 'signal':
        signal.signal(signal.SIGTERM, lambda *_: sys.exit(29))
        signal.signal(signal.SIGALRM, lambda *_: sys.exit(30))
        signal.alarm(5)
        print(os.getpid(), flush=True)
        signal.pause()
    else:
        print('ready', flush=True)
        sys.stdout.buffer.write(sys.stdin.buffer.read())
        print('stub diagnostic', file=sys.stderr)
        sys.exit(5)
else:
    raise SystemExit('unexpected helper command')
PY
w() { /usr/bin/env -i HOME="$HOME" XDG_CONFIG_HOME="$XDG_CONFIG_HOME" XDG_STATE_HOME="$XDG_STATE_HOME" PATH="$FAKEBIN:/usr/bin:/bin" "$@"; }
fails=0 checks=0
check() { checks=$((checks+1)); if [[ "$2" != "$3" ]]; then fails=$((fails+1)); printf '    FAIL: %s: got %q, want %q\n' "$1" "$2" "$3"; fi; }
contains() { check "$1" "$( [[ "$2" == *"$3"* ]] && printf yes )" yes; }
absent() { check "$1" "$( [[ "$2" == *"$3"* ]] && printf yes )" ''; }

printf '  helper location, argv, isolated Python and environment\n'
out=$(w CLAUDEX=off CLAUDEX_TEST=1 CLAUDEX_TEST_API=http://127.0.0.1:1234 CLAUDEX_TEST_AUTH=http://127.0.0.1:1235 \
    CLAUDEX_TEST_BACKOFF='' CLAUDEX_STATE_DIR="$TMP/custom-state" LANG=C.UTF-8 DISPLAY=:9 WAYLAND_DISPLAY='' \
    XAUTHORITY="$TMP/display-authority" DBUS_SESSION_BUS_ADDRESS=example XDG_RUNTIME_DIR="$TMP/runtime" BROWSER=example-browser \
    PYTHONPATH="$FAKEBIN" NOT_ALLOWED=example "$LINK" login --no-browser)
check 'login through symlink exit' "$?" 0
check 'login output is untouched' "$out" $'URL http://127.0.0.1/example\nOK signed in'
check 'login argv and exact allowlisted environment' "$(jq -r --arg home "$HOME" --arg config "$XDG_CONFIG_HOME" --arg state "$XDG_STATE_HOME" --arg tmp "$TMP" '
    .argv == ["login", "--no-browser"] and .env == {
        HOME:$home,XDG_CONFIG_HOME:$config,XDG_STATE_HOME:$state,PATH:"/usr/bin:/bin",
        CLAUDEX_TEST:"1",CLAUDEX_TEST_API:"http://127.0.0.1:1234",CLAUDEX_TEST_AUTH:"http://127.0.0.1:1235",
        CLAUDEX_TEST_BACKOFF:"",CLAUDEX_STATE_DIR:($tmp+"/custom-state"),LANG:"C.UTF-8",DISPLAY:":9",WAYLAND_DISPLAY:"",
        XAUTHORITY:($tmp+"/display-authority"),DBUS_SESSION_BUS_ADDRESS:"example",XDG_RUNTIME_DIR:($tmp+"/runtime"),BROWSER:"example-browser"}' helper.log)" true
: > helper.log
out=$(w CLAUDEX=off DISPLAY=:9 WAYLAND_DISPLAY='' XAUTHORITY=example DBUS_SESSION_BUS_ADDRESS=example \
    XDG_RUNTIME_DIR="$TMP/runtime" BROWSER=example CLAUDEX_TEST=0 CLAUDEX_TEST_API=http://127.0.0.1:1234 "$LINK" logout)
check 'logout works when off' "$out" 'OK signed out'
check 'non-login strips display group and inactive overrides' "$(jq -r '
    .argv==["logout"] and (.env|keys)==["CLAUDEX_TEST","HOME","PATH","XDG_CONFIG_HOME","XDG_STATE_HOME"]' helper.log)" true
: > helper.log
out=$(/usr/bin/env -i "$LINK" login)
check 'no environment still starts helper' "$?" 0
contains 'login still reports completion' "$out" 'OK signed in'
check 'unset allowlisted names not passed' "$(jq -c '.env' helper.log)" '{"PATH":"/usr/bin:/bin"}'
printf 'workspace instructions\n' > CLAUDE.md
out=$(w CLAUDEX=off "$LINK" instructions --cwd "$TMP")
check 'instructions delegates with original cwd flag' "$out" 'workspace instructions'

printf '  forced cached models and local status\n'
: > helper.log
out=$(w "$LINK" models); check 'models reaches live mode' "$(jq -r .source <<< "$out")" backend
out=$(w "$LINK" models --cached); check 'models respects --cached' "$(jq -r .source <<< "$out")" cache
out=$(w CLAUDEX=off "$LINK" models); check 'models forces --cached when off' "$(jq -r .source <<< "$out")" cache
out=$(w CLAUDEX=off "$LINK" models --cached); check 'models does not duplicate --cached' "$(jq -r .source <<< "$out")" cache
check 'models argv' "$(jq -cs 'map(.argv)' helper.log)" '[["models"],["models","--cached"],["models","--cached"],["models","--cached"]]'
: > helper.log
printf 'CLAUDEX_WORKER_MODE=read\n' > "$XDG_CONFIG_HOME/claudex/config"
out=$(w CLAUDEX=off CLAUDEX_MAX_PARALLEL=2 "$LINK" status --json); check 'status JSON exit' "$?" 0
check 'one object with the complete status schema' "$(jq -rs 'length==1 and (.[0] |
    (keys==["deprecations","login","models","policy","policy_sources"]) and .deprecations==[] and
    .login=={"state":"ok","days_left":3} and .models.source=="cache" and .models.age_s==10 and
    (.models.models|keys)==["astra","luna","sol","terra"] and (.policy|keys)==(.policy_sources|keys) and
    (.policy|length)==8 and .policy.CLAUDEX=="off" and .policy.CLAUDEX_MAX_PARALLEL=="2" and
    .policy.CLAUDEX_WORKER_MODE=="read" and .policy_sources.CLAUDEX_MAX_PARALLEL=="env" and
    .policy_sources.CLAUDEX_WORKER_MODE=="file" and .policy_sources.CLAUDEX_DELEGATION=="default")' <<< "$out")" true
check 'status only probes local helper commands' "$(jq -cs 'map(.argv)' helper.log)" '[["models","--cached"],["auth-status"]]'
out=$(w CLAUDEX=off "$LINK" status)
for key in CLAUDEX CLAUDEX_DELEGATION CLAUDEX_ADVERSARY CLAUDEX_TIERS CLAUDEX_DEFAULT_WORKER CLAUDEX_ADVERSARY_MODEL CLAUDEX_MAX_PARALLEL CLAUDEX_WORKER_MODE; do
    contains "status shows $key" "$out" "$key="
done
contains 'status describes sign-in in words' "$out" 'signed in (3 days left)'
for model in gpt-6-luna gpt-6.1-terra gpt-6.2-sol gpt-6.3-astra; do contains "status names $model" "$out" "$model"; done
contains 'status usage link' "$out" $'\nUsage: https://chatgpt.com/settings/usage'
rm -f -- "$XDG_CONFIG_HOME/claudex/config"
for state in none expired; do
    printf '%s\n' "$state" > helper-mode
    out=$(w "$LINK" status --json)
    check "status reports $state and null days" "$(jq -c '.login' <<< "$out")" "{\"state\":\"$state\",\"days_left\":null}"
done
out=$(w "$LINK" status); contains 'status explains an expired sign-in' "$out" 'expired; run /claudex login'
rm -f -- helper-mode
: > helper.log
out=$(w "$LINK" policy-line)
absent 'policy-line omits sign-in warning when signed in' "$out" 'sign-in needed'
check 'policy-line only probes local helper commands' "$(jq -cs 'map(.argv) | sort' helper.log)" '[["auth-status"],["models","--cached"]]'
for state in none expired; do
    printf '%s\n' "$state" > helper-mode
    out=$(w "$LINK" policy-line)
    contains "policy-line asks for a sign-in: $state" "$out" ' ChatGPT sign-in needed: /claudex login.'
done
rm -f -- helper-mode
: > helper.log
out=$(w CLAUDEX=off "$LINK" policy-line)
check 'off policy-line emits no output' "$out" ''
check 'off policy-line never calls helper' "$(< helper.log)" ''

printf '  degraded helper states and policy-line deadline\n'
for mode in fail malformed missing; do
    if [[ "$mode" == missing ]]; then mv -- "$HELPER" "$HELPER.saved" || exit 1; else printf '%s\n' "$mode" > helper-mode; fi
    out=$(w "$LINK" status --json 2>status.err); check "status succeeds without usable helper: $mode" "$?" 0
    check "status has null-safe defaults: $mode" "$(jq -rs 'length==1 and (.[0] | .login=={"state":"none","days_left":null} and .models==null)' <<< "$out")" true
    check "status hides helper diagnostics: $mode" "$(< status.err)" ''
    out=$(w "$LINK" policy-line 2>policy.err)
    contains "policy-line survives: $mode" "$out" 'claudex (GPT layer) is ON:'
    absent "policy-line does not guess the sign-in state: $mode" "$out" 'sign-in needed'
    check "policy-line hides helper diagnostics: $mode" "$(< policy.err)" ''
done
out=$(w "$LINK" status)
contains 'text status names unavailable models' "$out" 'luna=unavailable terra=unavailable sol=unavailable astra=unavailable'
mv -- "$HELPER.saved" "$HELPER" || exit 1
printf 'slow\n' > helper-mode
start=$(date +%s%N)
out=$(w "$LINK" policy-line 2>policy.err); check 'policy-line succeeds with two hanging helper probes' "$?" 0
elapsed_ms=$(( ($(date +%s%N) - start) / 1000000 ))
check 'policy-line finishes under one second' "$((elapsed_ms < 1000))" 1
contains 'policy-line survives a timeout' "$out" 'claudex (GPT layer) is ON:'
absent 'policy-line does not guess the sign-in state on timeout' "$out" 'sign-in needed'
check 'policy-line hides helper timeout diagnostics' "$(< policy.err)" ''
rm -f -- helper-mode
printf 'bad file contents\n' > "$XDG_CONFIG_HOME/claudex/config"
out=$(w "$LINK" status --json 2>status.err); check 'invalid policy exit' "$?" 2
check 'status is still one complete JSON object' "$(jq -rs 'length==1 and (.[0].policy|length)==8' <<< "$out")" true
contains 'invalid policy location is on stderr' "$(< status.err)" "$XDG_CONFIG_HOME/claudex/config:1"
absent 'invalid policy contents not on stderr' "$(< status.err)" 'bad file contents'

printf '  request re-reads policy and enforces master and tier gates\n'
: > helper.log
printf 'CLAUDEX=off\n' > "$XDG_CONFIG_HOME/claudex/config"
out=$(w "$LINK" request --tier luna 2>&1); check 'on-disk off exits 10' "$?" 10
contains 'off diagnostic' "$out" 'CLAUDEX=off'
printf 'CLAUDEX_TIERS=luna,terra\n' > "$XDG_CONFIG_HOME/claudex/config"
for tier in sol astra adversary; do
    out=$(w "$LINK" request --tier "$tier" 2>&1); check "tier disabled: $tier" "$?" 11
done
out=$(w CLAUDEX_TIERS=luna,sol CLAUDEX_ADVERSARY_MODEL=gpt-7.2-terra@xhigh "$LINK" request --tier adversary 2>&1)
check 'versioned adversary gates on family' "$?" 11
contains 'diagnostic shows versioned adversary family' "$out" "tier 'terra' is not enabled"
w "$LINK" request --tier pluto >/dev/null 2>&1; check 'unknown tier exits 2' "$?" 2
check 'rejected requests never start helper' "$(< helper.log)" ''
out=$(w CLAUDEX_ADVERSARY_MODEL=gpt-7.2-terra@persistent "$LINK" request --tier adversary <<< 'data' 2>request.err)
check 'configured adversary family admitted; helper exit preserved' "$?" 5
check 'request never forwards tier to helper' "$(jq -c '.argv' helper.log)" '["request"]'
check 'request preserves stdin and stdout' "$out" $'ready\ndata'
check 'request preserves stderr' "$(< request.err)" 'stub diagnostic'
: > helper.log
out=$(w CLAUDEX_ADVERSARY_MODEL=gpt-astra "$LINK" request --tier terra <<< 'data' 2>request.err)
check 'stored family still admitted after adversary model changes' "$?" 5
check 'stored family request reaches helper' "$(jq -c '.argv' helper.log)" '["request"]'
out=$(w CLAUDEX_TIERS=luna CLAUDEX_ADVERSARY_MODEL=gpt-luna "$LINK" request --tier terra 2>&1)
check 'stored family still subject to current tier policy' "$?" 11

printf '  request execs helper for live stdout, binary stdin and direct signals\n'
python3 -I - "$LINK" <<'PY'
import os
from pathlib import Path
import select
import signal
import subprocess
import sys

env = {name: os.environ[name] for name in ('HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME')}
env['PATH'] = '/usr/bin:/bin'
argv = [sys.argv[1], 'request', '--tier', 'luna']
payload = b'input with a NUL: \0\n'
with subprocess.Popen(argv, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as proc:
    try:
        assert select.select([proc.stdout], [], [], 2)[0], 'stdout not ready while stdin open'
        assert proc.stdout.readline() == b'ready\n'
        stdout, stderr = proc.communicate(payload, timeout=2)
        assert (proc.returncode, stdout, stderr) == (5, payload, b'stub diagnostic\n')
    finally:
        if proc.poll() is None:
            proc.kill()
Path('helper-mode').write_text('signal')
with subprocess.Popen(argv, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as proc:
    try:
        assert select.select([proc.stdout], [], [], 2)[0], 'signal helper not ready'
        assert int(proc.stdout.readline()) == proc.pid, 'front end did not exec the helper'
        proc.send_signal(signal.SIGTERM)
        assert proc.wait(timeout=2) == 29, 'signal did not reach helper'
    finally:
        if proc.poll() is None:
            proc.kill()
PY
check 'streaming and signals' "$?" 0
rm -f -- helper-mode

printf '  host commands ignore executables in the workspace PATH\n'
out=$(w "$LINK" set CLAUDEX_MAX_PARALLEL 3); check 'set ignores workspace PATH' "$?" 0
out=$(w "$LINK" config); contains 'config preserves the pre-existing policy' "$out" 'CLAUDEX_TIERS=luna,terra'
contains 'config prints the setting' "$out" 'CLAUDEX_MAX_PARALLEL=3'
out=$(w "$LINK" status); contains 'text status uses system jq and Python' "$out" 'signed in (3 days left)'
out=$(w "$LINK" status --json); check 'JSON status uses system jq and Python' "$(jq -r .login.state <<< "$out")" ok
out=$(w "$LINK" policy-line); contains 'policy-line uses system jq and timeout' "$out" 'terra=gpt-6.1-terra'
w "$LINK" resolve --cwd "$WORK" missing; check 'resolve uses system realpath' "$?" 0
out=$(w "$LINK" check-cwd --mode edit --cwd "$WORK"); check 'check-cwd uses system realpath' "$out" "$WORK"
out=$(w "$LINK" request --tier terra <<< 'data' 2>request.err); check 'request uses system Python' "$?" 5
check 'no workspace executable ran' "$( [[ ! -e "$WORK/path-sentinel" ]] || printf '%s' "$(< "$WORK/path-sentinel")" )" ''

printf '  %s checks, %s failures\n' "$checks" "$fails"
exit $((fails > 0))
