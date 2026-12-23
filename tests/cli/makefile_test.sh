#!/usr/bin/env bash
set -euo pipefail

TMP=$(mktemp -d "${TMPDIR:-/tmp}/claudex-make-test.XXXXXX")
[[ -n "$TMP" && -d "$TMP" ]] || { printf 'cannot create Makefile test root\n' >&2; exit 1; }
TMP=$(cd -- "$TMP" && pwd -P)
[[ -n "$TMP" && -d "$TMP" ]] || exit 1
readonly TMP
trap 'rm -rf -- "$TMP"' EXIT
ROOT=$(cd -- "$(dirname -- "$0")/../.." && pwd -P)
cd -- "$TMP"
mkdir -p home config cache data state runtime cwd repo/.cache/mods-api bin
cp -- "$ROOT/Makefile" repo/Makefile
printf 'declare module "claude-code" {}\n' > types.d.ts
cp -- types.d.ts repo/.cache/mods-api/claude-code.d.ts

cat > bin/claude <<'STUB'
#!/bin/bash
if [[ "$*" == 'plugin test plugin' && "${CLAUDE_REFUSE:-}" == 1 ]]; then
    printf 'hooks modules are turned off in this process\n' >&2
    exit 1
fi
STUB
cat > bin/deno <<'STUB'
#!/bin/bash
[[ "$1" == check ]] || exit 1
while (($# > 1)); do
    if [[ "$1" == --import-map ]]; then
        [[ -f "$2" ]] || exit 2
        printf '%s\n' "$2" > "$DENO_MAP_LOG"
        jq -er '.imports["claude-code"]' "$2" > "$DENO_TYPES_LOG"
        exit
    fi
    shift
done
exit 1
STUB
cat > bin/bash <<'STUB'
#!/bin/bash
[[ "${1:-}" != tests/cli/mod_footprint_test.sh ]] || exit 0
exec /usr/bin/bash "$@"
STUB
cat > bin/mktemp <<'STUB'
#!/bin/bash
printf '%s\n' "$2" > "$MKTEMP_TEMPLATE"
# Record the default, but keep all allocations under the checked suite root.
if [[ "$1" == -d && "$2" == /tmp/claudex-mod-imports.* ]]; then
    exec /usr/bin/mktemp -d "$MKTEMP_FALLBACK_DIR/claudex-mod-imports.XXXXXX"
fi
exec /usr/bin/mktemp "$@"
STUB
chmod +x bin/claude bin/deno bin/bash bin/mktemp
cd -- "$TMP/cwd"

run() {
    env -i PATH="$TMP/bin:/usr/bin:/bin" HOME="$TMP/home" XDG_CONFIG_HOME="$TMP/config" XDG_CACHE_HOME="$TMP/cache" \
        XDG_DATA_HOME="$TMP/data" XDG_STATE_HOME="$TMP/state" XDG_RUNTIME_DIR="$TMP/runtime" \
        DENO_MAP_LOG="$TMP/map" DENO_TYPES_LOG="$TMP/deno-types" MKTEMP_TEMPLATE="$TMP/template" MKTEMP_FALLBACK_DIR="$TMP" \
        "$@" make -s -C "$TMP/repo" plugin-check 2>&1
}

rc=0
checks=0 fails=0
check() {
    checks=$((checks+1))
    if [[ "$2" != "$3" ]]; then
        fails=$((fails+1))
        printf '    FAIL: %s: got %q, want %q\n' "$1" "$2" "$3"
    fi
}
contains() { check "$1" "$( [[ "$2" == *"$3"* ]] && printf yes )" yes; }

printf '  plugin rollout refusal and temporary import maps\n'
out=$(run CLAUDE_REFUSE=1 MOD_TYPES="$TMP/types.d.ts") || rc=$?
check 'rollout refusal exits zero' "$rc" 0
contains 'rollout refusal prints UNVERIFIED' "$out" 'UNVERIFIED: plugin tests skipped (Claude Code hooks modules are switched off for this account/process)'
check 'continues to type check using MOD_TYPES' "$(< "$TMP/deno-types")" "file://$TMP/types.d.ts"
check 'first import map cleaned up' "$( [[ ! -e $(< "$TMP/map") ]] && printf yes )" yes

rc=0
out=$(run) || rc=$?
check 'unset TMPDIR check succeeds' "$rc" 0
contains 'unset TMPDIR requests a directory under /tmp' "$(< "$TMP/template")" '/tmp/claudex-mod-imports.'
check 'cache declarations preferred by default' "$(< "$TMP/deno-types")" "file://$TMP/repo/.cache/mods-api/claude-code.d.ts"

rc=0
out=$(run TMPDIR="$TMP/repo/.cache") || rc=$?
check 'cache TMPDIR check succeeds' "$rc" 0
contains 'map created under TMPDIR' "$(< "$TMP/map")" "$TMP/repo/.cache/claudex-mod-imports."
check 'last import map and temporary directory cleaned up' "$( [[ ! -d $(dirname -- "$(< "$TMP/map")") ]] && printf yes )" yes

rc=0
out=$(run CLAUDE_REFUSE=1 CLAUDEX_RELEASE_CHECK=1 TMPDIR="$TMP") || rc=$?
check 'strict plugin check refuses skip' "$rc" 2
contains 'strict refusal names skipped suite' "$out" 'release-check: plugin-check was not fully verified'

printf '  %s checks, %s failures\n' "$checks" "$fails"
((fails == 0))
