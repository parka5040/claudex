#!/usr/bin/env bash
# Every installer process gets a disposable cwd, home, registry, service state and process view.
set -euo pipefail

TMP=$(mktemp -d "${TMPDIR:-/tmp}/claudex-install-test.XXXXXX")
[[ -n "$TMP" && -d "$TMP" ]] || { printf 'cannot create installer test root\n' >&2; exit 1; }
TMP=$(cd -- "$TMP" && pwd -P)
[[ -n "$TMP" && -d "$TMP" ]] || exit 1
readonly TMP
export HOME="$TMP/home"
[[ "$HOME" == "$TMP/"* && "$HOME" != / && ! -L "$HOME" ]] || { printf 'test HOME is not isolated\n' >&2; exit 1; }
cleanup() {
    local pid
    while IFS= read -r pid; do kill -KILL -- "$pid" 2>/dev/null || true; done < <(jobs -pr)
    wait 2>/dev/null || true
    rm -rf -- "$TMP"
}
trap cleanup EXIT
ROOT=$(cd -- "$(dirname -- "$0")/../.." && pwd -P)
version=$(jq -er .version "$ROOT/plugin/.claude-plugin/plugin.json")
fixture="$TMP/fixture/claudex-$version"
PREFIX="$TMP/local prefix"
CONFIG="$TMP/xdg-config" DATA="$TMP/xdg-data" STATE="$TMP/xdg-state"
PROC="$TMP/proc" RUN="$TMP/runtime" LOG="$TMP/calls"
MARKET="$DATA/claudex/marketplace" KIT="$DATA/claudex/kit/install.sh" CRED="$CONFIG/claudex"
SYSTEMD="$CONFIG/systemd/user/claudex-proxy.service" OPENRC="$CONFIG/rc/init.d/claudex-proxy"
BIN="$PREFIX/bin"
mkdir -p -- "$HOME/.claude" "$HOME/.local/bin" "$PREFIX" "$CRED" "$DATA" "$STATE" "$RUN" \
    "$TMP/cache" "$TMP/cwd" "$TMP/scratch" "$TMP/bin" "$TMP/managers" "$fixture" "$PROC/sys/kernel/random"
cd -- "$TMP/cwd"
readlink -f -- "$HOME" | { IFS= read -r path; [[ "$path" == "$TMP/"* ]]; }
printf 'fixture-boot\n' > "$PROC/sys/kernel/random/boot_id"
cp -R -- "$ROOT/install.sh" "$ROOT/.claude-plugin" "$ROOT/plugin" "$fixture/"
# The helper suite tests revocation itself. Here record that the installer invokes logout
# before removing either executable, without making any network request at all.
cat > "$fixture/plugin/bin/claudex-openai" <<'PY'
#!/usr/bin/env python3
"""Own the sign-in, credential files, and direct OpenAI transport."""
import os
from pathlib import Path
import sys
assert sys.flags.isolated and sys.argv[1:] == ['logout']
config = Path(os.environ['XDG_CONFIG_HOME'])
with (config / 'logout.log').open('a') as log:
    print('logout', file=log)
(config / 'claudex/auth.json').unlink(missing_ok=True)
(config / 'claudex/login.pending').unlink(missing_ok=True)
print('OK signed out')
PY
chmod +x -- "$fixture/plugin/bin/claudex-openai"
tar -czf "$TMP/release.tar.gz" -C "$TMP/fixture" "claudex-$version"

# Link only tools the installer needs, so the no-manager case cannot use a real manager.
for tool in bash jq python3 uname dirname cp mkdir mktemp install mv rm rmdir realpath grep sleep readlink tar gzip timeout; do
    ln -s -- "$(command -v "$tool")" "$TMP/bin/$tool"
done
printf '#!/bin/bash\nexit 8\n' > "$TMP/bin/bwrap"
chmod +x -- "$TMP/bin/bwrap"
cat > "$TMP/bin/curl" <<'STUB'
#!/bin/bash
set -euo pipefail
[[ /dev/stdin -ef /dev/null ]]
while [[ "$1" == -* ]]; do
    case "$1" in --proto) shift ;; -fsSL|--tlsv1.2) ;; *) exit 8 ;; esac
    shift
done
printf 'curl %s\n' "$1" >> "$LOG"
case "$1" in
    http://release.invalid/api/releases/latest)
        [[ ! -f "$RUN/no-release" ]]
        printf '{"tag_name":"v%s"}\n' "$VERSION" ;;
    http://release.invalid/source/archive/*.tar.gz)
        [[ "$2" == -o ]]
        cp -- "$TEST_ROOT/release.tar.gz" "$3" ;;
    https://github.com/fixture/repo/archive/*.tar.gz)
        [[ "$2" == -o ]]
        cp -- "$TEST_ROOT/release.tar.gz" "$3" ;;
    *) exit 8 ;;
esac
STUB
cat > "$TMP/bin/claude" <<'STUB'
#!/bin/bash
set -euo pipefail
[[ /dev/stdin -ef /dev/null ]]
printf 'claude %s\n' "$*" >> "$LOG"
case "$*" in
    'plugin validate '*)
        [[ "$3" == "$MARKET/../"* || "$3" == "${MARKET%/*}/.claudex-marketplace."* ]]
        if [[ "$3" == */next ]]; then
            [[ -f "$3/.claude-plugin/marketplace.json" && -x "$3/plugin/bin/claudex" ]]
        else
            [[ -f "$3/.claude-plugin/plugin.json" ]]
        fi
        [[ ! -f "$RUN/bad-validation" ]] ;;
    'plugin marketplace list --json')
        if [[ -f "$RUN/market" ]]; then jq -nc --rawfile path "$RUN/market" '[{name:"claudex-local",source:"directory",path:$path}]';
        else printf '[]\n'; fi ;;
    'plugin list --json')
        if [[ -f "$RUN/installed" ]]; then printf '[{"id":"claudex@claudex-local","scope":"user"}]\n';
        else printf '[]\n'; fi ;;
    'plugin marketplace add '*)
        [[ -d "$4" ]]
        printf '%s' "$4" > "$RUN/market" ;;
    'plugin install claudex@claudex-local --scope user'|'plugin update claudex@claudex-local --scope user')
        [[ -f "$MARKET/plugin/.claude-plugin/plugin.json" ]]
        jq -e --arg v "$VERSION" '.version==$v' "$MARKET/plugin/.claude-plugin/plugin.json" >/dev/null
        [[ ! -f "$RUN/bad-registration" ]]
        : > "$RUN/installed" ;;
    'plugin uninstall claudex@claudex-local --scope user') rm -f -- "$RUN/installed" ;;
    'plugin marketplace remove claudex-local') rm -f -- "$RUN/market" ;;
    *) exit 8 ;;
esac
STUB
cat > "$TMP/managers/systemctl" <<'STUB'
#!/bin/bash
set -euo pipefail
printf 'systemctl %s\n' "$*" >> "$LOG"
case "$*" in
    '--user disable claudex-proxy.service') [[ -f "$SYSTEMD" ]]; rm -f -- "$RUN/sd-enabled" ;;
    '--user stop claudex-proxy.service') [[ -f "$SYSTEMD" && ! -f "$RUN/sd-enabled" ]];
        if [[ ! -f "$RUN/keep-systemd-active" ]]; then rm -f -- "$RUN/sd-active"; fi ;;
    '--user show --property=ActiveState --value claudex-proxy.service')
        if [[ -f "$RUN/sd-active" ]]; then printf 'active\n'; else printf 'inactive\n'; fi ;;
    '--user daemon-reload') [[ ! -f "$SYSTEMD" ]] ;;
    *) exit 8 ;;
esac
STUB
cat > "$TMP/managers/rc-update" <<'STUB'
#!/bin/bash
set -euo pipefail
printf 'rc-update %s\n' "$*" >> "$LOG"
case "$*" in
    '--user del claudex-proxy default') [[ -f "$OPENRC" && -f "$RUN/rc-enabled" ]]; rm -- "$RUN/rc-enabled" ;;
    '--user --nocolor show') if [[ -f "$RUN/rc-enabled" ]]; then printf ' claudex-proxy | default\n'; fi ;;
    *) exit 8 ;;
esac
STUB
cat > "$TMP/managers/rc-service" <<'STUB'
#!/bin/bash
set -euo pipefail
printf 'rc-service %s\n' "$*" >> "$LOG"
case "$*" in
    '--user claudex-proxy stop') [[ -f "$OPENRC" && ! -f "$RUN/rc-enabled" ]]; rm -f -- "$RUN/rc-active" ;;
    '--user claudex-proxy status') [[ -f "$OPENRC" ]]; if [[ -f "$RUN/rc-active" ]]; then exit 0; else exit 3; fi ;;
    *) exit 8 ;;
esac
STUB
chmod +x -- "$TMP/bin/curl" "$TMP/bin/claude" "$TMP/managers/systemctl" "$TMP/managers/rc-update" "$TMP/managers/rc-service"

w() {
    env -i HOME="$HOME" PREFIX="$PREFIX" TMPDIR="$TMP/scratch" PATH="$TMP/managers:$TMP/bin" \
        XDG_CONFIG_HOME="$CONFIG" XDG_DATA_HOME="$DATA" XDG_STATE_HOME="$STATE" XDG_CACHE_HOME="$TMP/cache" \
        XDG_RUNTIME_DIR="$RUN" XDG_CONFIG_DIRS="$TMP/config-dirs" XDG_DATA_DIRS="$TMP/data-dirs" CLAUDE_CONFIG_DIR="$HOME/.claude" \
        CLAUDEX_TEST=1 CLAUDEX_TEST_PROC="$PROC" \
        CLAUDEX_GITHUB=http://release.invalid/source CLAUDEX_GITHUB_API=http://release.invalid/api \
        TEST_ROOT="$TMP" VERSION="$version" LOG="$LOG" RUN="$RUN" MARKET="$MARKET" SYSTEMD="$SYSTEMD" OPENRC="$OPENRC" "$@"
}
piped() { w bash -s -- "$@" < "$ROOT/install.sh"; }
local_install() { w bash "$fixture/install.sh" "$@"; }

checks=0 fails=0
check() {
    checks=$((checks+1))
    if [[ "$2" != "$3" ]]; then
        fails=$((fails+1))
        printf '    FAIL: %s: got %q, want %q\n' "$1" "$2" "$3"
    fi
}
contains() { check "$1" "$( [[ "$2" == *"$3"* ]] && printf yes )" yes; }
run() {
    local expected=$1 rc=0; shift
    out=$("$@" 2>&1) || rc=$?
    if [[ "$rc" != "$expected" ]]; then printf '    installer output: %s\n' "$out"; fi
    check "$* exits $expected" "$rc" "$expected"
}
exists() { check "exists: $1" "$( [[ -e "$1" ]] && printf yes )" yes; }
absent() { check "absent: $1" "$( [[ ! -e "$1" ]] && printf yes )" yes; }
active() { check "process $1 still alive" "$(kill -0 "$1" 2>/dev/null && printf yes)" yes; }
market_version() { jq -r .version "$MARKET/plugin/.claude-plugin/plugin.json"; }

printf '  preflight rejects missing dependencies; failed first registration leaves no install\n'
: > "$LOG"
mv -- "$TMP/bin/bwrap" "$TMP/bwrap"
run 1 local_install
contains 'preflight names missing dependency' "$out" 'missing: bwrap'
check 'preflight did not call Claude Code or a manager' "$(< "$LOG")" ''
mv -- "$TMP/bwrap" "$TMP/bin/bwrap"
: > "$RUN/bad-registration"
run 1 local_install
absent "$MARKET"; absent "$RUN/market"; absent "$BIN/claudex"; absent "$KIT"
rm -- "$RUN/bad-registration"

printf '  piped bootstrap, latest release, ref selection and disposable extraction\n'
: > "$LOG"
run 0 piped --service
contains 'download asks for latest release' "$(< "$LOG")" 'curl http://release.invalid/api/releases/latest'
contains 'download selects returned tag' "$(< "$LOG")" "curl http://release.invalid/source/archive/v$version.tar.gz"
contains 'deprecated --service continues with notice' "$out" 'claudex 1.0 has no service'
contains 'next steps name sign-in command' "$out" 'Next: start Claude Code and run /claudex login'
check 'bootstrap extraction cleaned up' "$(printf '%s\n' "$TMP/scratch/"*)" "$TMP/scratch/*"
check 'installed manifest version' "$(market_version)" "$version"
check 'copied front end byte-for-byte' "$(cmp -s "$fixture/plugin/bin/claudex" "$BIN/claudex" && printf yes)" yes
check 'copied helper byte-for-byte' "$(cmp -s "$fixture/plugin/bin/claudex-openai" "$BIN/claudex-openai" && printf yes)" yes
check 'kit contains just its installer' "$(printf '%s\n' "${KIT%/*}/"*)" "$KIT"
contains 'registered new user-scope plugin' "$(< "$LOG")" 'claude plugin install claudex@claudex-local --scope user'
: > "$LOG"
run 0 piped --ref main
check 'explicit ref skipped releases API' "$( [[ $(< "$LOG") != *releases/latest* ]] && printf yes )" yes
contains 'explicit ref downloads main' "$(< "$LOG")" 'curl http://release.invalid/source/archive/main.tar.gz'
contains 'registered install updates on repeat' "$(< "$LOG")" 'claude plugin update claudex@claudex-local --scope user'
: > "$LOG"
run 0 w CLAUDEX_REF=v9.9.9 CLAUDEX_REPO=fixture/repo CLAUDEX_GITHUB= CLAUDEX_GITHUB_API= bash -s -- < "$ROOT/install.sh"
contains 'environment ref and repo are honored' "$(< "$LOG")" 'curl https://github.com/fixture/repo/archive/v9.9.9.tar.gz'
contains 'different release tag warns' "$out" "release tag v9.9.9 differs from plugin version $version"
: > "$RUN/no-release"
: > "$LOG"
run 1 piped
contains 'no published release points to explicit ref' "$out" 'pass --ref main'
check 'no release did not validate or install' "$(< "$LOG")" 'curl http://release.invalid/api/releases/latest'
: > "$LOG"
run 2 piped --ref
contains 'missing ref explained' "$out" '--ref requires a value'
run 2 piped --purge
run 0 w bash "$ROOT/install.sh" --help
check 'usage checks never downloaded' "$(< "$LOG")" ''
(head -c "$(( $(wc -c < "$ROOT/install.sh") / 2 ))" "$ROOT/install.sh" | w bash -s --) > "$TMP/truncated" 2>&1 || true
check 'truncated script performs no installer actions' "$(< "$LOG")" ''
rm -- "$RUN/no-release"

printf '  fresh and repeated checkout install with service managers absent\n'
run 0 w PATH="$TMP/bin" PREFIX="$TMP/alternate-prefix" XDG_DATA_HOME="$TMP/alternate-data" MARKET="$TMP/alternate-data/claudex/marketplace" bash "$fixture/install.sh"
exists "$TMP/alternate-prefix/bin/claudex"
# Remove the previous registration via the public uninstaller before inspecting the main path again.
run 0 w PATH="$TMP/bin" PREFIX="$TMP/alternate-prefix" XDG_DATA_HOME="$TMP/alternate-data" MARKET="$TMP/alternate-data/claudex/marketplace" bash "$fixture/install.sh" --uninstall
run 0 w PATH="$TMP/bin" bash "$fixture/install.sh"
run 0 local_install
: > "$LOG"
printf 'unrelated application\n' > "$HOME/.local/bin/claudex"
run 1 w PREFIX="$HOME/.local" bash "$fixture/install.sh"
contains 'unrelated default claudex refused before staging' "$out" "$HOME/.local/bin/claudex is not a claudex front end"
check 'unrelated executable not changed' "$(< "$HOME/.local/bin/claudex")" 'unrelated application'
check 'collision did not call Claude Code or a manager' "$(< "$LOG")" ''
rm -- "$HOME/.local/bin/claudex"

start_process() {
    local name=$1 dumpable=$2 mode=$3 exe=${4:-} i
    python3 -I - "$name" "$dumpable" "$mode" "$TMP/ready" <<'PY' &
import ctypes
import os
import signal
import sys
os.setsid()
libc = ctypes.CDLL(None)
assert libc.prctl(15, sys.argv[1].encode(), 0, 0, 0) == 0
assert libc.prctl(4, int(sys.argv[2]), 0, 0, 0) == 0
if sys.argv[3] == 'ignore':
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
with open(sys.argv[4], 'w') as f:
    print(os.getpid(), file=f)
while True:
    signal.pause()
PY
    process=$!
    for ((i=0; i<100; i++)); do
        [[ -f "$TMP/ready" && $(< "$TMP/ready") == "$process" ]] && break
        sleep .02
    done
    [[ -s "$TMP/ready" && $(< "$TMP/ready") == "$process" ]]
    mkdir -- "$PROC/$process"
    ln -s -- "/proc/$process/stat" "/proc/$process/status" "/proc/$process/comm" "$PROC/$process/"
    if [[ -n "$exe" ]]; then ln -s -- "$exe" "$PROC/$process/exe"; fi
}
identity() {
    local pid=$1 line fields
    line=$(< "/proc/$pid/stat")
    read -r -a fields <<< "${line##*) }"
    jq -nc --argjson pid "$pid" --argjson pgid "${fields[2]}" --arg start "${fields[19]}" \
        '{pid:$pid,pgid:$pgid,starttime:$start,boot_id:"fixture-boot"}'
}

printf '  upgrade: live child and supervisor refused; recycled identities treated as stale\n'
rm -- "$BIN/claudex" "$BIN/claudex-openai"
old_manifest="$MARKET/plugin/.claude-plugin/plugin.json"
jq '.version="0.6.0"' "$old_manifest" > "$TMP/old-manifest"
mv -- "$TMP/old-manifest" "$old_manifest"
: > "${KIT%/*}/Makefile"
mkdir -p -- "${SYSTEMD%/*}" "${OPENRC%/*}" "$STATE/claudex/jobs/live-child" "$STATE/claudex/jobs/live-supervisor" \
    "$HOME/.local/state/claudex/jobs/reused-pid" "$STATE/claudex/claude-config"
: > "$SYSTEMD"; : > "$OPENRC"
: > "$RUN/sd-enabled"; : > "$RUN/sd-active"; : > "$RUN/rc-enabled"; : > "$RUN/rc-active"
cat > "$BIN/claudex-proxy" <<'STUB'
#!/bin/bash
[[ "$1" == --version ]] && printf 'claudex-proxy 0.6.0\n'
STUB
printf '#!/bin/bash\n# claudex-worker fixture\n' > "$BIN/claudex-worker"
chmod +x -- "$BIN/claudex-proxy" "$BIN/claudex-worker"
printf '{"permissions":{"allow":["Bash(claudex-worker *)","mcp__claudex__run"]}}\n' > "$HOME/.claude/settings.json"
cp -- "$HOME/.claude/settings.json" "$TMP/settings.original"
printf 'CLAUDEX_DELEGATION=suggest\n' > "$CRED/config"
printf 'old log\n' > "$STATE/claudex/proxy.log"
start_process job-fixture 1 normal; job=$process
identity "$job" > "$STATE/claudex/jobs/live-child/child.json"
identity "$job" | jq '{supervisor:.}' > "$STATE/claudex/jobs/live-supervisor/meta.json"
identity "$job" | jq '.starttime="0"' > "$HOME/.local/state/claudex/jobs/reused-pid/child.json"
start_process claudex-proxy 0 normal; proxy=$process
start_process exe-fixture 1 normal "$BIN/claudex-proxy"; exe_proxy=$process
start_process claudex-proxy-x 1 normal; similar=$process
start_process claudex-proxy 1 normal; other_user=$process
rm -- "$PROC/$other_user/status"
printf 'Uid:\t0\t0\t0\t0\n' > "$PROC/$other_user/status"
: > "$LOG"
run 1 local_install
contains 'names live child' "$out" 'live-child'
contains 'names live supervisor' "$out" 'live-supervisor'
contains 'refusal tells how to stop the jobs' "$out" 'claudex-worker cancel JOB'
check 'job refusal names only live jobs' "$( [[ "$out" != *reused-pid* ]] && printf yes )" yes
check 'job refusal made no Claude Code or service calls' "$(< "$LOG")" ''
active "$proxy"; active "$exe_proxy"
check 'job refusal left running service enabled' "$( [[ -f "$RUN/sd-enabled" && -f "$RUN/rc-enabled" ]] && printf yes )" yes
# The PIDs still exist, but neither record is from this boot/process instance.
jq '.boot_id="different-boot"' "$STATE/claudex/jobs/live-child/child.json" > "$TMP/identity"
mv -- "$TMP/identity" "$STATE/claudex/jobs/live-child/child.json"
jq '.supervisor.starttime="0"' "$STATE/claudex/jobs/live-supervisor/meta.json" > "$TMP/identity"
mv -- "$TMP/identity" "$STATE/claudex/jobs/live-supervisor/meta.json"

printf '  validation and failed service verification leave marketplace and old files alone\n'
: > "$RUN/bad-validation"
: > "$LOG"
run 1 local_install
contains 'failed validation diagnosed' "$out" 'staged marketplace did not validate'
check 'failed validation never touched a manager' "$( [[ $(< "$LOG") != *systemctl* && $(< "$LOG") != *rc-service* ]] && printf yes )" yes
check 'failed validation keeps 0.6 marketplace' "$(market_version)" '0.6.0'
exists "$BIN/claudex-proxy"; exists "$BIN/claudex-worker"; exists "$SYSTEMD"; exists "$OPENRC"
active "$proxy"; active "$exe_proxy"
rm -- "$RUN/bad-validation"
: > "$RUN/keep-systemd-active"
: > "$LOG"
run 1 local_install
contains 'unverified service aborts' "$out" 'is not confirmed stopped'
check 'could not reach registration after service failure' "$( [[ $(< "$LOG") != *'marketplace add '* ]] && printf yes )" yes
check 'failed stop keeps 0.6 marketplace' "$(market_version)" '0.6.0'
exists "$SYSTEMD"; exists "$OPENRC"
active "$proxy"; active "$exe_proxy"
rm -- "$RUN/keep-systemd-active"

printf '  a proxy ignoring TERM aborts without removing files or registering\n'
start_process claudex-proxy 0 ignore; stubborn=$process
: > "$LOG"
run 1 local_install
contains 'timeout names the proxy and tells how to proceed' "$out" "PID(s) $stubborn did not exit after TERM. Stop those processes manually"
active "$stubborn"; active "$similar"; active "$other_user"
check 'registration not attempted after TERM timeout' "$( [[ $(< "$LOG") != *'marketplace add '* ]] && printf yes )" yes
check 'timeout leaves old marketplace' "$(market_version)" '0.6.0'
exists "$SYSTEMD"; exists "$OPENRC"; exists "$BIN/claudex-proxy"; exists "$BIN/claudex-worker"
kill -KILL -- "$stubborn"
wait "$stubborn" 2>/dev/null || true
# The first two proxies should already have taken TERM, by exact comm and by exe.
check 'non-dumpable exact-name proxy exited' "$(kill -0 "$proxy" 2>/dev/null && printf yes)" ''
check 'proxy identified by executable exited' "$(kill -0 "$exe_proxy" 2>/dev/null && printf yes)" ''

printf '  failed registration restores old marketplace; successful upgrade retires 0.6 files\n'
: > "$RUN/bad-registration"
: > "$LOG"
run 1 local_install
contains 'rollback is announced' "$out" 'registration failed; restoring the previous marketplace copy'
check 'old manifest back after registration failure' "$(market_version)" '0.6.0'
exists "$SYSTEMD"; exists "$OPENRC"; exists "$BIN/claudex-proxy"; exists "$BIN/claudex-worker"
absent "$BIN/claudex"
check 'failed registration removes stage after rollback' "$(printf '%s\n' "$DATA/claudex/".claudex-marketplace.*)" "$DATA/claudex/.claudex-marketplace.*"
rm -- "$RUN/bad-registration"
: > "$LOG"
run 0 local_install
calls=$(< "$LOG")
check 'order: validate, disable, stop, verify, register, retire' \
    "$( [[ "$calls" == *'plugin validate '*'/next'*'plugin validate '*'/next/plugin'*'systemctl --user disable'*'systemctl --user stop'*'ActiveState'*'rc-update --user del'*'rc-update --user --nocolor show'*'rc-service --user claudex-proxy stop'*'rc-service --user claudex-proxy status'*'plugin marketplace add '*'plugin update claudex@claudex-local'*'systemctl --user daemon-reload'* ]] && printf yes )" yes
check 'upgrade installed new version' "$(market_version)" "$version"
absent "$SYSTEMD"; absent "$OPENRC"; absent "$BIN/claudex-proxy"; absent "$BIN/claudex-worker"
check 'upgrade replaces old kit with only installer' "$(printf '%s\n' "${KIT%/*}/"*)" "$KIT"
check 'old state and Claude config are left intact' "$(< "$STATE/claudex/proxy.log")" 'old log'
exists "$STATE/claudex/claude-config"
exists "$HOME/.local/state/claudex/jobs/reused-pid/child.json"
contains 'both old state paths named' "$out" "$HOME/.local/state/claudex"
contains 'XDG state path named' "$out" "$STATE/claudex"
contains 'stale settings rules are reported' "$out" 'mcp__claudex__run are no longer used'
check 'Claude settings untouched' "$(cmp -s "$TMP/settings.original" "$HOME/.claude/settings.json" && printf yes)" yes
check 'policy left intact' "$(< "$CRED/config")" 'CLAUDEX_DELEGATION=suggest'
active "$job"; active "$similar"; active "$other_user"
printf '#!/bin/bash\nprintf "something else\\n"\n' > "$BIN/claudex-proxy"
printf '#!/bin/bash\n# not the claudex script\n' > "$BIN/claudex-worker"
chmod +x -- "$BIN/claudex-proxy" "$BIN/claudex-worker"
run 0 local_install
exists "$BIN/claudex-proxy"; exists "$BIN/claudex-worker"

printf '  offline kit uninstall keeps sign-in; piped --purge invokes sign-out\n'
mv -- "$fixture" "$TMP/checkout-removed"
absent "$fixture/install.sh"
printf '%s\n' 'synthetic sign-in file' > "$CRED/auth.json"
: > "$CRED/siwc-registration.json"
: > "$LOG"
run 0 w bash "$KIT" --uninstall
contains 'uninstall says how to remove remaining sign-in' "$out" 'claudex logout'
contains 'uninstall tells where sign-in remains' "$out" "$CRED"
exists "$CRED/auth.json"; exists "$CRED/config"; absent "$CONFIG/logout.log"
absent "$BIN/claudex"; absent "$BIN/claudex-openai"; absent "$KIT"; absent "$MARKET"
exists "$BIN/claudex-proxy"; exists "$BIN/claudex-worker"
check 'offline uninstall neither downloaded nor touched services' "$( [[ $(< "$LOG") == $'claude plugin uninstall claudex@claudex-local --scope user\nclaude plugin marketplace remove claudex-local' ]] && printf yes )" yes
run 0 piped
: > "$CRED/login.pending"
: > "$LOG"
run 0 piped --uninstall --purge
contains 'purge reports sign-out' "$out" 'OK signed out'
check 'purge invokes installed front end and helper once' "$(< "$CONFIG/logout.log")" logout
absent "$CRED/auth.json"; absent "$CRED/login.pending"; absent "$MARKET"; absent "$KIT"; absent "$BIN/claudex"; absent "$BIN/claudex-openai"
exists "$CRED/siwc-registration.json"; exists "$CRED/config"; exists "$STATE/claudex/proxy.log"
check 'piped purge did not download' "$( [[ $(< "$LOG") != *curl* ]] && printf yes )" yes

printf '  %s checks, %s failures\n' "$checks" "$fails"
((fails == 0))
