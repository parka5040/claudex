#!/bin/bash
# Sandbox command strings must expand variables in the sandbox, not the test shell.
# shellcheck disable=SC2016
set -uo pipefail

TMP=$(mktemp -d "${TMPDIR:-/tmp}/claudex-sbx-XXXXXX") || exit 1
[[ -n "$TMP" && -d "$TMP" ]] || exit 1
[[ "$TMP" == /* ]] || TMP="$PWD/$TMP"
ESCAPE_DIR='' PRIVATE_DIR=''
# shellcheck disable=SC2329
cleanup() {
    if [[ -n "$ESCAPE_DIR" && -d "$ESCAPE_DIR" ]]; then
        rm -f -- "$ESCAPE_DIR/sentinel" "$ESCAPE_DIR/claudex/sentinel"
        rmdir -- "$ESCAPE_DIR/claudex" "$ESCAPE_DIR" 2>/dev/null || true
    fi
    if [[ -n "$PRIVATE_DIR" && -d "$PRIVATE_DIR" ]]; then
        rm -f -- "$PRIVATE_DIR/sentinel"
        rmdir -- "$PRIVATE_DIR" 2>/dev/null || true
    fi
    rm -rf -- "$TMP"
}
trap cleanup EXIT
ROOT=$(cd -- "$(dirname -- "$0")/../.." && pwd -P) || exit 1
cd -- "$TMP" || exit 1
export HOME="$TMP/home" XDG_CONFIG_HOME="$TMP/config" XDG_STATE_HOME="$TMP/state"
WORK="$HOME/work" PLUGIN="$TMP/installed/plugin" CLI="$TMP/installed/plugin/bin/claudex" LINK="$TMP/claudex"
mkdir -p -- "$WORK/sub" "$HOME/.local/bin" "$XDG_CONFIG_HOME" "$XDG_STATE_HOME" "${CLI%/*}" "$TMP/outside-dir" || exit 1
cp -- "$ROOT/plugin/bin/claudex" "$CLI" || exit 1
printf '%s\n' 'raise SystemExit("unexpected helper call")' > "${CLI%/*}/claudex-openai"
ln -s -- installed/plugin/bin/claudex "$LINK" || exit 1
w() { /usr/bin/env -i HOME="$HOME" XDG_CONFIG_HOME="$XDG_CONFIG_HOME" XDG_STATE_HOME="$XDG_STATE_HOME" PATH=/usr/bin:/bin TMPDIR="$TMP" "$@"; }
sbx() { w "$LINK" sandbox --cwd "$WORK" -c "$1"; }
quote() { printf '%q' "$1"; }
fails=0 checks=0
check() { checks=$((checks+1)); if [[ "$2" != "$3" ]]; then fails=$((fails+1)); printf '    FAIL: %s: got %q, want %q\n' "$1" "$2" "$3"; fi; }
contains() { check "$1" "$( [[ "$2" == *"$3"* ]] && printf yes )" yes; }
finish() { printf '  %s checks, %s failures\n' "$checks" "$fails"; exit $((fails > 0)); }

printf '  check-cwd canonicalizes every safety boundary\n'
ln -s -- "$WORK/sub" "$TMP/work-link" || exit 1
ln -s -- "$HOME" "$TMP/home-link" || exit 1
for dir in / "$HOME" "$TMP" "$TMP/home-link" "$TMP/missing" relative; do
    out=$(w "$LINK" check-cwd --mode read --cwd "$dir" 2>err); check "refuse unsafe cwd $dir" "$?" 3
    check 'refusal stdout is empty' "$out" ''
    contains 'refusal has a reason' "$(< err)" 'claudex:'
done
out=$(w HOME="$TMP/home-link" "$LINK" check-cwd --mode read --cwd "$HOME" 2>err); check 'reject canonical HOME through alias' "$?" 3
out=$(w "$LINK" check-cwd --mode read --cwd "$TMP/work-link"); check 'accept symlink cwd' "$?" 0
check 'accepted symlink cwd is canonical' "$out" "$WORK/sub"
w "$LINK" check-cwd --mode yolo --cwd "$WORK" >/dev/null 2>&1; check 'bad mode refused' "$?" 3

# Default, an XDG directory inside HOME, and one outside, including before CRED exists.
for config in '' "$HOME/custom-config" "$XDG_CONFIG_HOME"; do
    parent=${config:-$HOME/.config}
    cred="$parent/claudex"
    mkdir -p -- "$parent" "$parent/claudex-extra" "$parent-extra" || exit 1
    out=$(w XDG_CONFIG_HOME="$config" "$LINK" check-cwd --mode read --cwd "$parent" 2>err)
    check 'ancestor of a nonexistent CRED denied' "$?" 3
    contains 'nonexistent CRED diagnosed' "$(< err)" 'credential root'
    out=$(w XDG_CONFIG_HOME="$config" "$LINK" resolve --cwd "$parent" claudex/missing 2>err)
    check 'resolve refuses a descendant of nonexistent CRED' "$?" 3
    contains 'resolve diagnoses nonexistent CRED' "$(< err)" 'credential root'
    mkdir -p -- "$cred/sub" || exit 1
    ln -s -- "$cred" "$TMP/cred-link" || exit 1
    ln -s -- "$parent" "$TMP/config-link" || exit 1
    for dir in "$parent" "$cred" "$cred/sub" "$TMP/cred-link" "$TMP/config-link"; do
        out=$(w XDG_CONFIG_HOME="$config" "$LINK" check-cwd --mode read --cwd "$dir" 2>err)
        check "read cwd overlaps CRED: $dir" "$?" 3
        contains 'overlap reason' "$(< err)" 'credential root'
    done
    out=$(w XDG_CONFIG_HOME="$config" "$LINK" check-cwd --mode edit --cwd "$cred" 2>err)
    check 'edit cwd overlaps CRED' "$?" 3
    for dir in "$parent/claudex-extra" "$parent-extra"; do
        out=$(w XDG_CONFIG_HOME="$config" "$LINK" check-cwd --mode edit --cwd "$dir")
        check 'component prefix does not overlap' "$?" 0
        check 'similar prefix path accepted' "$out" "$dir"
    done
    out=$(w XDG_CONFIG_HOME="$TMP/config-link" "$LINK" check-cwd --mode read --cwd "$cred" 2>err)
    check 'alias XDG directory canonicalized' "$?" 3
    out=$(w XDG_CONFIG_HOME="$config" "$LINK" resolve --cwd "$parent" "$TMP/cred-link/sub/missing" 2>err)
    check 'resolve rejects credential aliases' "$?" 3
    contains 'resolve credential alias diagnostic' "$(< err)" 'credential root'
    out=$(w XDG_CONFIG_HOME="$config" "$LINK" resolve --cwd "$parent" claudex-extra/missing 2>err)
    check 'resolve permits similar component prefix' "$?" 0
    rm -- "$TMP/cred-link" "$TMP/config-link" || exit 1
done
ln -s -- "$PLUGIN/bin" "$TMP/plugin-link" || exit 1
mkdir -- "$PLUGIN-extra" || exit 1
for dir in "$PLUGIN" "$PLUGIN/bin" "$PLUGIN/.." "$TMP/plugin-link"; do
    out=$(w "$LINK" check-cwd --mode read --cwd "$dir"); check 'read cwd may overlap plugin' "$?" 0
    out=$(w "$LINK" check-cwd --mode edit --cwd "$dir" 2>err); check 'edit cwd may not overlap plugin' "$?" 3
    contains 'plugin overlap reason' "$(< err)" 'running claudex plugin'
done
out=$(w "$LINK" check-cwd --mode edit --cwd "$PLUGIN-extra"); check 'plugin component prefix does not overlap' "$?" 0

printf '  resolve checks existing, missing, relative, and symlinked paths\n'
ln -s -- "$TMP/outside-dir" "$WORK/bridge" || exit 1
printf 'fixture\n' > "$WORK/existing"
for path in "$WORK" "$WORK/existing" "$WORK/sub/../existing" "$WORK/missing" existing sub/../missing; do
    out=$(w "$LINK" resolve --cwd "$WORK" "$path" 2>err); check "resolve inside $path exit" "$?" 0
    check 'resolve inside stdout is empty' "$out" ''
    check 'resolve inside stderr is empty' "$(< err)" ''
done
for path in "$TMP/outside-dir" "$WORK/.." "$WORK/bridge" "$WORK/bridge/missing" ../secret; do
    out=$(w "$LINK" resolve --cwd "$WORK" "$path" 2>err); check "resolve outside $path exit" "$?" 3
    check 'resolve outside stdout is empty' "$out" ''
    contains 'resolve outside diagnostic' "$(< err)" 'claudex: PATH resolves outside DIR'
done
for dir in relative "$TMP/missing" "$WORK/existing"; do
    w "$LINK" resolve --cwd "$dir" inside >/dev/null 2>&1; check "resolve bad cwd $dir" "$?" 2
done

printf '  sandbox refuses unsafe directories, empty commands and failed setup\n'
for dir in relative "$TMP/missing" / "$HOME" "$TMP" "${TMP%/*}"; do
    w "$LINK" sandbox --cwd "$dir" -c true >/dev/null 2>&1; check "refuse directory $dir" "$?" 2
done
sbx '' >/dev/null 2>&1; check 'refuse empty command' "$?" 2
out=$(w CLAUDEX_TEST=1 CLAUDEX_BWRAP=/nonexistent "$LINK" sandbox --cwd "$WORK" -c 'touch unsandboxed' 2>&1)
check 'missing bwrap exit' "$?" 126
contains 'missing bwrap refusal' "$out" 'refusing to run unsandboxed'
check 'missing bwrap never runs command' "$( [[ -e "$WORK/unsandboxed" ]] && printf yes )" ''
printf '%s\n' '#!/bin/bash' 'exit 1' > "$TMP/setup-error"
chmod +x "$TMP/setup-error" || exit 1
out=$(w CLAUDEX_TEST=1 CLAUDEX_BWRAP="$TMP/setup-error" "$LINK" sandbox --cwd "$WORK" -c 'touch setup-marker' 2>&1)
check 'bwrap setup failure exit' "$?" 126
contains 'bwrap setup failure refusal' "$out" 'refusing to run unsandboxed'
check 'bwrap setup failure never runs command' "$( [[ -e "$WORK/setup-marker" ]] && printf yes )" ''
cat > "$TMP/bwrap-stub" <<'BASH'
#!/bin/bash
printf '%s\n' "$@"
while [[ $# -gt 1 ]]; do
    if [[ "$1" == '--json-status-fd' ]]; then
        printf '%s\n' '{"child-pid":1}' '{"exit-code":0}' >&"$2"
        exit 0
    fi
    shift
done
exit 1
BASH
chmod +x "$TMP/bwrap-stub" || exit 1
out=$(w CLAUDEX_TEST=1 CLAUDEX_BWRAP="$TMP/bwrap-stub" "$LINK" sandbox --cwd "$WORK" -c true)
check 'stub bwrap succeeds with status records' "$?" 0
contains 'credential tmpfs is placed after toolchain and cwd binds and made read-only' "$out" \
    "--ro-bind"$'\n'"$HOME/.local/bin"$'\n'"$HOME/.local/bin"$'\n--bind\n'"$WORK"$'\n'"$WORK"$'\n--dir\n'"$XDG_CONFIG_HOME/claudex"$'\n--remount-ro\n'"$HOME"$'\n--tmpfs\n'"$XDG_CONFIG_HOME/claudex"$'\n--remount-ro\n'"$XDG_CONFIG_HOME/claudex"$'\n--unshare-all'
out=$(w XDG_CONFIG_HOME="$TMP/absent_config" CLAUDEX_TEST=1 CLAUDEX_BWRAP="$TMP/bwrap-stub" "$LINK" sandbox --cwd "$WORK" -c true)
check 'absent credential root is not mountable' "$( [[ "$out" == *"$TMP/absent_config/claudex"* ]] && printf yes )" ''

printf '  sandbox host setup ignores executables in the workspace PATH\n'
fakepath="$WORK/fakebin" sandbox_path="$WORK/fakebin:/usr/bin:/bin"
mkdir -p -- "$fakepath" || exit 1
for name in jq grep realpath python3 timeout mktemp bwrap dirname mv mkdir stat; do
    printf '#!/bin/bash\nprintf "%%s\\n" %q >> %q\nexit 9\n' "$name" "$WORK/path-sentinel" > "$fakepath/$name"
    chmod +x "$fakepath/$name" || exit 1
done
out=$(w PATH="$sandbox_path" CLAUDEX_TEST=1 CLAUDEX_BWRAP="$TMP/bwrap-stub" "$LINK" sandbox --cwd "$WORK" -c true 2>err)
check 'sandbox completes setup under an untrusted caller PATH' "$?" 0
check 'sandbox setup ran no workspace executable' "$( [[ ! -e "$WORK/path-sentinel" ]] || printf '%s' "$(< "$WORK/path-sentinel")" )" ''
rm -f -- "$WORK/path-sentinel"

printf '  resolve and sandbox reject a changed or noncanonical pinned directory\n'
mkdir -- "$WORK/nested" || exit 1
pinned=$(w "$LINK" check-cwd --mode edit --cwd "$WORK/nested") || exit 1
mv -- "$WORK/nested" "$WORK/nested-original" || exit 1
ln -s -- "$TMP/outside-dir" "$pinned" || exit 1
ln -s -- "$TMP/missing" "$WORK/dangling" || exit 1
for dir in "$pinned" "$WORK/dangling" "$WORK/."; do
    out=$(w "$LINK" resolve --cwd "$dir" missing 2>err)
    check 'resolve refuses the noncanonical cwd' "$?" 3
    contains 'resolve explains cwd is not canonical' "$(< err)" 'not its canonical path'
    out=$(w CLAUDEX_TEST=1 CLAUDEX_BWRAP="$TMP/bwrap-stub" "$LINK" sandbox --cwd "$dir" -c true 2>err)
    check 'sandbox refuses the noncanonical cwd' "$?" 126
    contains 'sandbox explains cwd is not canonical' "$(< err)" 'not its canonical path'
    check 'sandbox did not invoke bwrap' "$out" ''
done
printf '  sandbox repeats edit-mode admission\n'
for dir in "$PLUGIN" "$PLUGIN/bin" "$TMP/installed" "$XDG_CONFIG_HOME" "$XDG_CONFIG_HOME/claudex"; do
    out=$(w CLAUDEX_TEST=1 CLAUDEX_BWRAP="$TMP/bwrap-stub" "$LINK" sandbox --cwd "$dir" -c true 2>err)
    check 'sandbox refuses overlap' "$?" 2
    contains 'sandbox explains overlap' "$(< err)" 'overlaps the'
    check 'sandbox did not invoke bwrap' "$out" ''
done
# Even an otherwise unrelated workspace can become unsafe if XDG_CONFIG_HOME changes.
mkdir -p -- "$WORK/config/claudex" || exit 1
out=$(w XDG_CONFIG_HOME="$WORK/config" CLAUDEX_TEST=1 CLAUDEX_BWRAP="$TMP/bwrap-stub" "$LINK" sandbox --cwd "$WORK" -c true 2>err)
check 'sandbox refuses a cwd containing CRED' "$?" 2
contains 'sandbox explains CRED overlap' "$(< err)" 'overlaps the claudex credential root'
check 'sandbox did not invoke bwrap' "$out" ''

printf '  confinement refuses multiply linked auth.json until the other link is removed\n'
auth="$XDG_CONFIG_HOME/claudex/auth.json"
: > "$auth" || exit 1
ln -- "$auth" "$WORK/auth-link" || exit 1
for mode in read edit; do
    out=$(w "$LINK" check-cwd --mode "$mode" --cwd "$WORK" 2>err)
    check "$mode admission rejects multiply linked auth.json" "$?" 3
    check 'admission does not print a cwd' "$out" ''
    contains 'admission names auth.json' "$(< err)" "$auth"
    contains 'admission suggests recovery' "$(< err)" 'remove the other link or run /claudex login'
done
out=$(w "$LINK" resolve --cwd "$WORK" unrelated 2>err)
check 'resolve refuses even an unrelated path while auth.json is multiply linked' "$?" 3
contains 'resolve names auth.json' "$(< err)" "$auth"
contains 'resolve suggests recovery' "$(< err)" 'remove the other link or run /claudex login'
out=$(w CLAUDEX_TEST=1 CLAUDEX_BWRAP="$TMP/bwrap-stub" "$LINK" sandbox --cwd "$WORK" -c true 2>err)
check 'sandbox refuses multiply linked auth.json' "$?" 126
contains 'sandbox names auth.json' "$(< err)" "$auth"
contains 'sandbox suggests recovery' "$(< err)" 'remove the other link or run /claudex login'
check 'sandbox did not invoke bwrap' "$out" ''
rm -- "$WORK/auth-link" || exit 1
out=$(w "$LINK" check-cwd --mode edit --cwd "$WORK")
check 'admission works when auth.json has one link' "$out" "$WORK"
w "$LINK" resolve --cwd "$WORK" unrelated; check 'resolve works when auth.json has one link' "$?" 0
w CLAUDEX_TEST=1 CLAUDEX_BWRAP="$TMP/bwrap-stub" "$LINK" sandbox --cwd "$WORK" -c true >/dev/null
check 'sandbox works when auth.json has one link' "$?" 0
rm -- "$auth" || exit 1

bwrap=''
for candidate in /usr/bin/bwrap /bin/bwrap; do
    if [[ -x "$candidate" ]]; then bwrap=$candidate; break; fi
done
if [[ -z "$bwrap" ]]; then
    printf 'UNVERIFIED: live sandbox cases: trusted bwrap not found\n'
    finish
fi
if ! probe=$("$bwrap" --unshare-all --ro-bind / / -- /bin/true 2>&1); then
    case "$probe" in
        *'Operation not permitted'*|*'Permission denied'*|*'No permissions to create a new namespace'*)
            printf 'UNVERIFIED: live sandbox cases: %s\n' "$probe" ;;
        *) check 'bubblewrap namespace probe' "$probe" 'success' ;;
    esac
    finish
fi

# This fixture must live on the read-only root outside the private /tmp mount.
if ! ESCAPE_DIR=$(TMPDIR=/var/tmp; mktemp -d "${TMPDIR:-/tmp}/claudex-sbx-XXXXXX" 2>root-fixture.err) || [[ -z "$ESCAPE_DIR" || ! -d "$ESCAPE_DIR" ]]; then
    ESCAPE_DIR=''
    reason=$(< root-fixture.err)
    printf 'UNVERIFIED: read-only-root cases: %s\n' "${reason:-/var/tmp fixture unavailable}"
elif [[ $(realpath -e -- "$ESCAPE_DIR") == /tmp/* ]]; then
    printf 'UNVERIFIED: read-only-root cases: /var/tmp is under private /tmp\n'
fi
PRIVATE_DIR=$(TMPDIR=/tmp; mktemp -d "${TMPDIR:-/tmp}/claudex-sbx-private-XXXXXX") || exit 1
[[ -n "$PRIVATE_DIR" && -d "$PRIVATE_DIR" ]] || exit 1

printf '  sandbox confines writes, hides home and /run, and binds toolchains read-only\n'
out=$(sbx 'printf inside > inside' 2>err); check 'in-directory write exit' "$?" 0
check 'in-directory content' "$(< "$WORK/inside")" inside
if [[ -n "$ESCAPE_DIR" && $(realpath -e -- "$ESCAPE_DIR") != /tmp/* ]]; then
    escape="$ESCAPE_DIR/sentinel"
    printf original > "$escape"
    out=$(sbx "printf outside > $(quote "$escape")" 2>err)
    check 'write to read-only root fails' "$?" 1
    check 'read-only root sentinel unchanged' "$(< "$escape")" original
fi
out=$(sbx 'printf outside > "$HOME/outside"' 2>err); check 'write to hidden home fails' "$?" 1
check 'hidden home write not visible outside' "$( [[ -e "$HOME/outside" ]] && printf yes )" ''
printf secret > "$HOME/secret"
sbx 'test ! -e "$HOME/secret"' 2>err; check 'pre-existing home file hidden' "$?" 0
printf toolchain > "$HOME/.local/bin/tool"
out=$(sbx 'cat "$HOME/.local/bin/tool"' 2>err); check 'toolchain readable exit' "$?" 0
check 'toolchain readable content' "$out" toolchain
out=$(sbx 'printf changed > "$HOME/.local/bin/tool"' 2>err); check 'toolchain write fails' "$?" 1
check 'toolchain remains unchanged' "$(< "$HOME/.local/bin/tool")" toolchain
private="$PRIVATE_DIR/sentinel"
out=$(sbx "mkdir -p $(quote "$PRIVATE_DIR"); printf private > $(quote "$private"); test -f $(quote "$private")" 2>err)
check 'private tmp write exit' "$?" 0
check 'private tmp file absent outside' "$( [[ -e "$private" ]] && printf yes )" ''
out=$(sbx 'ls -A /run' 2>err); check '/run listing exit' "$?" 0
check '/run is empty' "$out" ''

printf '  sandbox masks existing credentials last and leaves an unwritable directory\n'
configs=('' "$HOME/.local/bin/config" "$XDG_CONFIG_HOME")
if [[ -n "$ESCAPE_DIR" && $(realpath -e -- "$ESCAPE_DIR") != /tmp/* ]]; then configs+=("$ESCAPE_DIR"); fi
for config in "${configs[@]}"; do
    cred="${config:-$HOME/.config}/claudex"
    mkdir -p -- "$cred" || exit 1
    printf private > "$cred/sentinel"
    out=$(w XDG_CONFIG_HOME="$config" "$LINK" sandbox --cwd "$WORK" -c \
        'd="${XDG_CONFIG_HOME:-$HOME/.config}/claudex"; test -d "$d" && test -z "$(ls -A -- "$d")" && ! touch -- "$d/sentinel"' 2>err)
    check "CRED is empty and unwritable: $config" "$?" 0
    check 'credential sentinel unchanged' "$(< "$cred/sentinel")" private
    contains 'credential mask prevents writes as read-only' "$(< err)" 'Read-only file system'
done
ln -s -- "$XDG_CONFIG_HOME" "$HOME/.cache" || exit 1
out=$(sbx 'test ! -e "$HOME/.cache/claudex/sentinel"' 2>err); check 'toolchain symlink cannot alias CRED' "$?" 0

printf '  sandbox restores PATH only inside and uses trusted bwrap and a private network namespace\n'
out=$(w "$LINK" sandbox --cwd "$WORK" --path "$sandbox_path" -c 'printf %s "$PATH"' 2>err); check '--path exit' "$?" 0
check '--path reaches command' "$out" "$sandbox_path"
out=$(sbx 'printf %s "$PATH"' 2>err); check 'default PATH command exit' "$?" 0
check 'default sandbox PATH' "$out" /usr/bin:/bin
w CLAUDEX_BWRAP="$fakepath/bwrap" PATH="$sandbox_path" "$LINK" sandbox --cwd "$WORK" -c true 2>err
check 'direct launch ignores fake bwrap on PATH and override without test mode' "$?" 0
check 'direct launch did not execute fake bwrap' "$( [[ -e "$WORK/path-sentinel" ]] && printf yes )" ''
/usr/bin/env -i HOME="$HOME" XDG_CONFIG_HOME="$XDG_CONFIG_HOME" PATH=/usr/bin:/bin /bin/bash "$LINK" sandbox --cwd "$WORK" --path "$sandbox_path" -c true 2>err
check 'production launch ignores fake bwrap' "$?" 0
check 'production launch did not execute fake bwrap' "$( [[ -e "$WORK/path-sentinel" ]] && printf yes )" ''
outer_net=$(readlink /proc/self/ns/net)
inner_net=$(sbx 'readlink /proc/self/ns/net' 2>err); check 'sandbox can inspect own network namespace' "$?" 0
check 'sandbox network namespace is different' "$( [[ -n "$outer_net" && -n "$inner_net" && "$outer_net" != "$inner_net" ]] && printf yes )" yes

printf '  sandbox preserves exit status, literal quoting, and in-tree caller cwd\n'
for status in 0 1 7 126; do
    sbx "exit $status" 2>err; check "command exit $status propagates" "$?" "$status"
done
out=$(sbx "printf '%s' \"it's \\\$HOME\"" 2>err); check 'quoting exit' "$?" 0
check 'quoting literal content' "$out" "it's \$HOME"
out=$(cd -- "$WORK/sub" && sbx 'pwd' 2>"$TMP/err"); check 'inside caller cwd exit' "$?" 0
check 'inside caller cwd kept' "$out" "$WORK/sub"
out=$(sbx 'pwd' 2>err); check 'outside caller cwd exit' "$?" 0
check 'outside caller cwd becomes sandbox cwd' "$out" "$WORK"
finish
