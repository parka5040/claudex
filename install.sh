#!/usr/bin/env bash
# Install from a checkout, an unpacked release, or a pipe. No root needed.

note() { printf '==> %s\n' "$*"; }
warn() { printf 'install.sh: warning: %s\n' "$*" >&2; }
die()  { printf 'install.sh: %s\n' "$*" >&2; exit 1; }

usage() {
    printf '%s\n' \
        'Install claudex for the current user.' \
        '  ./install.sh                       install or upgrade' \
        '  ./install.sh --uninstall [--purge]  uninstall; --purge also signs out' \
        '  bash -s -- --ref REF               select a release or branch when piping this script' \
        '  --service                          accepted for compatibility; 1.0 has no service' \
        '' \
        'PREFIX defaults to ~/.local. Data and configuration follow XDG_DATA_HOME and XDG_CONFIG_HOME.'
    exit "${1:-0}"
}

present() { [[ -e "$1" || -L "$1" ]]; }
marked() {
    local second
    [[ -f "$1" ]] && { IFS= read -r _ && IFS= read -r second; } < "$1" && [[ "$second" == "$2"* ]]
}

prereqs() {
    note 'checking prerequisites'
    [[ $(uname -s) == Linux ]] || die 'claudex needs Linux'
    local tool missing=()
    for tool in bash claude jq python3 bwrap; do
        command -v "$tool" >/dev/null 2>&1 || missing+=("$tool")
    done
    if ((${#missing[@]})); then die "missing: ${missing[*]} (bwrap is provided by bubblewrap)"; fi
    python3 -I -c 'import sys; sys.exit(sys.version_info < (3, 9))' || die 'Python 3.9 or later is required'
}

# Split after the final ') ': comm may contain spaces or parentheses.
proc_identity() {
    local pid=$1 line fields
    [[ "$pid" =~ ^[1-9][0-9]*$ && "$pid" != 1 ]] || return 1
    { line=$(< "$PROC/$pid/stat"); } 2>/dev/null || return 1
    read -r -a fields <<< "${line##*) }"
    [[ ${#fields[@]} -ge 20 && ${fields[0]} != Z && ${fields[0]} != X ]] || return 1
    printf '%s %s\n' "${fields[2]}" "${fields[19]}"
}

job_process_alive() {
    local file=$1 filter=$2 saved pid pgid start boot current
    [[ -f "$file" ]] || return 1
    saved=$(jq -er "$filter | select(type==\"object\") |
        select((.pid|type)==\"number\" and (.pgid|type)==\"number\" and .pid>1) |
        select((.starttime|type)==\"string\" or (.starttime|type)==\"number\") |
        select((.boot_id|type)==\"string\") | [.pid,.pgid,.starttime,.boot_id] | @tsv" "$file" 2>/dev/null) || return 1
    IFS=$'\t' read -r pid pgid start boot <<< "$saved"
    [[ -n "$BOOT_ID" && "$boot" == "$BOOT_ID" ]] || return 1
    current=$(proc_identity "$pid") && [[ "$current" == "$pgid $start" ]]
}

check_jobs() {
    local state dir owners=()
    for state in "${STATE_DIRS[@]}"; do
        for dir in "$state"/jobs/*; do
            [[ -d "$dir" && ! -f "$dir/rc" ]] || continue
            if job_process_alive "$dir/child.json" 'select(.pid==.pgid)' ||
               job_process_alive "$dir/meta.json" '.supervisor'; then
                owners+=("${dir##*/}")
            fi
        done
    done
    if ((${#owners[@]})); then
        die "claudex 0.6 jobs are still running: ${owners[*]}. Wait for them to finish, or cancel them with 'claudex-worker cancel JOB', then rerun this installer."
    fi
}

stop_services() {
    local active rc listed
    if present "$SYSTEMD_UNIT"; then
        command -v systemctl >/dev/null || die "stop and disable $SYSTEMD_UNIT manually, remove it, then retry (systemctl not found)"
        if ! systemctl --user disable claudex-proxy.service </dev/null ||
           ! systemctl --user stop claudex-proxy.service </dev/null; then
            die "could not disable and stop $SYSTEMD_UNIT; do so manually and retry"
        fi
        if ! active=$(systemctl --user show --property=ActiveState --value claudex-proxy.service </dev/null) ||
           [[ "$active" != inactive && "$active" != failed ]]; then
            die "$SYSTEMD_UNIT is not confirmed stopped; stop it manually and retry"
        fi
        systemd_stopped=true
    fi
    if present "$OPENRC_UNIT"; then
        if ! command -v rc-service >/dev/null || ! command -v rc-update >/dev/null; then
            die "stop and disable $OPENRC_UNIT manually, remove it, then retry (OpenRC tools not found)"
        fi
        # 'del' can fail when it is already disabled; verify the runlevels instead.
        rc-update --user del claudex-proxy default </dev/null || true
        if ! listed=$(rc-update --user --nocolor show </dev/null) ||
           grep -qE '^[[:space:]]*claudex-proxy[[:space:]]*\|' <<< "$listed"; then
            die "$OPENRC_UNIT is not confirmed disabled; remove it from all runlevels and retry"
        fi
        rc-service --user claudex-proxy stop </dev/null ||
            die "could not stop $OPENRC_UNIT; stop it manually and retry"
        rc=0
        rc-service --user claudex-proxy status </dev/null || rc=$?
        [[ "$rc" == 3 ]] || die "$OPENRC_UNIT is not confirmed stopped; stop it manually and retry"
        openrc_stopped=true
    fi
}

proxy_owned() {
    local pid=$1 real effective exe comm key
    # For a non-dumpable process, /proc/PID entries need not be owned by its UID.
    while read -r key real effective _; do
        if [[ "$key" == Uid: ]]; then
            [[ "$real" == "$EUID" && "$effective" == "$EUID" ]] || return 1
            break
        fi
    done 2>/dev/null < "$PROC/$pid/status" || return 1
    [[ ${key:-} == Uid: ]] || return 1
    if exe=$(readlink -- "$PROC/$pid/exe" 2>/dev/null); then
        exe=${exe% (deleted)}
        if [[ "${exe##*/}" == claudex-proxy ]]; then return 0; fi
    fi
    { IFS= read -r comm < "$PROC/$pid/comm"; } 2>/dev/null && [[ "$comm" == claudex-proxy ]]
}

stop_proxies() {
    local dir pid identity i index pids=() identities=() remaining=()
    for dir in "$PROC"/[0-9]*; do
        pid=${dir##*/}
        identity=$(proc_identity "$pid") && proxy_owned "$pid" &&
            [[ $(proc_identity "$pid") == "$identity" ]] || continue
        kill -TERM -- "$pid" 2>/dev/null || true
        pids+=("$pid") identities+=("$identity")
    done
    for ((i=0; i<=50; i++)); do
        remaining=()
        for index in "${!pids[@]}"; do
            pid=${pids[index]}
            [[ $(proc_identity "$pid") != "${identities[index]}" ]] || remaining+=("$pid")
        done
        ((${#remaining[@]})) || return 0
        if ((i < 50)); then sleep 0.1; fi
    done
    die "claudex-proxy PID(s) ${remaining[*]} did not exit after TERM. Stop those processes manually and rerun this installer."
}

retire_legacy() {
    local version
    if [[ "$systemd_stopped" == true ]]; then
        rm -f -- "$SYSTEMD_UNIT"
        systemctl --user daemon-reload </dev/null || warn 'run systemctl --user daemon-reload to refresh the removed unit'
    fi
    if [[ "$openrc_stopped" == true ]]; then rm -f -- "$OPENRC_UNIT"; fi
    if present "$BIN/claudex-proxy"; then
        if [[ -f "$BIN/claudex-proxy" && -x "$BIN/claudex-proxy" ]] &&
           version=$(timeout 2 "$BIN/claudex-proxy" --version 2>/dev/null) && [[ "$version" == claudex-proxy* ]]; then
            rm -f -- "$BIN/claudex-proxy"
        else
            warn "leaving unrecognized $BIN/claudex-proxy in place"
        fi
    fi
    if present "$BIN/claudex-worker"; then
        if marked "$BIN/claudex-worker" '# claudex-worker'; then rm -f -- "$BIN/claudex-worker"
        else warn "leaving unrecognized $BIN/claudex-worker in place"; fi
    fi
}

left_state() {
    local state
    for state in "${STATE_DIRS[@]}"; do
        [[ ! -d "$state" ]] || note "left state in $state (including any old jobs, logs and claude-config); you can delete it"
    done
}

settings_notice() {
    local settings="$HOME/.claude/settings.json"
    if [[ -f "$settings" ]] && grep -qE 'claudex-worker|mcp__claudex__run' -- "$settings"; then
        note "rules in $settings for claudex-worker or mcp__claudex__run are no longer used; you can remove them by hand"
    fi
}

cleanup_install() {
    [[ -n "$stage" && -d "$stage" ]] || return 0
    if [[ "$swapping" == true ]]; then
        if [[ ! -d "$stage/next" ]]; then
            mv -T -- "$MARKETPLACE" "$stage/next" || { warn "rollback needs manual attention; kept $stage"; return; }
        fi
        if present "$stage/previous"; then
            mv -T -- "$stage/previous" "$MARKETPLACE" || { warn "could not restore marketplace; backup kept in $stage/previous"; return; }
        fi
        if [[ "$registry_touched" == true ]]; then
            if [[ -z "$old_source" ]]; then
                claude plugin marketplace remove claudex-local </dev/null >/dev/null 2>&1 || true
            elif [[ "$old_source" != "$MARKETPLACE" && -d "$old_source" ]]; then
                claude plugin marketplace add "$old_source" </dev/null >/dev/null 2>&1 || warn "could not restore previous marketplace registration ($old_source)"
            fi
        fi
    fi
    rm -rf -- "${stage:?}"
}

register_plugin() {
    local installed
    old_source=$(claude plugin marketplace list --json </dev/null |
        jq -er 'if type=="array" then ([.[]|select(.name=="claudex-local")][0].path // "") else error("invalid marketplace list") end') || return 1
    installed=$(claude plugin list --json </dev/null | jq -er '
        if type=="array" then any(.[]; .id=="claudex@claudex-local" and .scope=="user")|tostring else error("invalid plugin list") end') || return 1
    registry_touched=true
    claude plugin marketplace add "$MARKETPLACE" </dev/null || return 1
    if [[ "$installed" == true ]]; then
        claude plugin update claudex@claudex-local --scope user </dev/null
    else
        claude plugin install claudex@claudex-local --scope user </dev/null
    fi
}

install_local() {
    local systemd_stopped=false openrc_stopped=false
    prereqs
    if present "$BIN/claudex" && ! marked "$BIN/claudex" '# claudex front end'; then
        die "$BIN/claudex is not a claudex front end; move it aside before installing"
    fi
    if present "$BIN/claudex-openai" && ! marked "$BIN/claudex-openai" "$HELPER_MARKER"; then
        die "$BIN/claudex-openai is not the claudex helper; move it aside before installing"
    fi
    check_jobs

    note "staging a marketplace copy beside $MARKETPLACE"
    mkdir -p -- "$DATA_DIR"
    local TMPDIR="$DATA_DIR" # A rename must stay on the marketplace filesystem.
    stage=$(mktemp -d "${TMPDIR:-/tmp}/.claudex-marketplace.XXXXXXXX") || die 'cannot create staging directory'
    [[ -n "$stage" && -d "$stage" ]] || die 'cannot create staging directory'
    trap cleanup_install EXIT
    trap 'exit 130' INT
    trap 'exit 143' TERM
    mkdir -- "$stage/next" "$stage/kit"
    cp -R -- "$HERE/.claude-plugin" "$HERE/plugin" "$stage/next/"
    install -m 755 -- "$HERE/install.sh" "$stage/kit/install.sh"
    [[ -x "$stage/next/plugin/bin/claudex" && -x "$stage/next/plugin/bin/claudex-openai" ]] ||
        die 'staged marketplace is missing an executable claudex or claudex-openai'
    claude plugin validate "$stage/next" </dev/null || die 'staged marketplace did not validate; no 0.6 files have been changed'
    claude plugin validate "$stage/next/plugin" </dev/null || die 'staged plugin did not validate; no 0.6 files have been changed'

    stop_services
    stop_proxies
    swapping=true
    if present "$MARKETPLACE"; then mv -T -- "$MARKETPLACE" "$stage/previous"; fi
    mv -T -- "$stage/next" "$MARKETPLACE"
    note 'registering claudex with Claude Code'
    register_plugin || die 'plugin registration failed; restoring the previous marketplace copy'
    swapping=false

    mkdir -p -- "$BIN" "$DATA_DIR/kit"
    install -m 755 -T -- "$MARKETPLACE/plugin/bin/claudex-openai" "$BIN/claudex-openai"
    install -m 755 -T -- "$MARKETPLACE/plugin/bin/claudex" "$BIN/claudex"
    # Replace an old kit wholesale so it contains only the self-contained installer.
    mv -T -- "$DATA_DIR/kit" "$stage/previous-kit"
    mv -T -- "$stage/kit" "$DATA_DIR/kit"
    retire_legacy
    left_state
    settings_notice
    case ":${PATH:-}:" in
        *":$BIN:"*) ;;
        *) warn "$BIN is not on your PATH; add it to run claudex from a terminal" ;;
    esac
    note "Uninstall with: $DATA_DIR/kit/install.sh --uninstall"
    note 'Next: start Claude Code and run /claudex login'
}

uninstall_local() {
    local binary path marker
    if [[ "$purge" == true ]]; then
        path="$BIN/claudex"
        if ! marked "$path" '# claudex front end' || ! marked "$BIN/claudex-openai" "$HELPER_MARKER"; then
            path="$MARKETPLACE/plugin/bin/claudex"
        fi
        if marked "$path" '# claudex front end' && marked "${path%/*}/claudex-openai" "$HELPER_MARKER"; then
            "$path" logout </dev/null || die 'sign-out failed; fix the error before rerunning --uninstall --purge'
        elif present "$CONFIG_DIR/auth.json" || present "$CONFIG_DIR/login.pending"; then
            die 'the sign-in helper is missing; reinstall claudex or run claudex logout before retrying --purge'
        fi
    else
        note "ChatGPT sign-in remains in $CONFIG_DIR. Run 'claudex logout' before uninstalling, or reinstall and use --uninstall --purge to revoke and remove it."
    fi
    if command -v claude >/dev/null 2>&1; then
        claude plugin uninstall claudex@claudex-local --scope user </dev/null || warn 'Claude Code could not uninstall claudex (it may already be absent)'
        claude plugin marketplace remove claudex-local </dev/null || warn 'Claude Code could not remove claudex-local (it may already be absent)'
    else
        warn 'claude not found; remove claudex@claudex-local and marketplace claudex-local from Claude Code when available'
    fi
    for binary in claudex claudex-openai; do
        if [[ "$binary" == claudex ]]; then marker='# claudex front end'; else marker="$HELPER_MARKER"; fi
        path="$BIN/$binary"
        if marked "$path" "$marker"; then rm -f -- "$path"
        elif present "$path"; then warn "leaving unrecognized $path in place"; fi
    done
    rm -rf -- "${MARKETPLACE:?}" "${DATA_DIR:?}/kit"
    rmdir -- "$DATA_DIR" 2>/dev/null || true
    note "left policy and any saved client registration in $CONFIG_DIR"
    left_state
    settings_notice
}

cleanup_bootstrap() {
    if [[ -n "$bootstrap_tmp" && -d "$bootstrap_tmp" ]]; then rm -rf -- "${bootstrap_tmp:?}"; fi
}

bootstrap() {
    [[ $(uname -s) == Linux ]] || die 'claudex needs Linux'
    local tool
    for tool in curl tar gzip; do
        command -v "$tool" >/dev/null 2>&1 || die "missing: $tool"
    done
    local repo="${CLAUDEX_REPO:-parka5040/claudex}"
    local github="${CLAUDEX_GITHUB:-https://github.com/$repo}"
    local api="${CLAUDEX_GITHUB_API:-https://api.github.com/repos/$repo}"
    local proto='=https' release manifest
    if [[ -n ${CLAUDEX_GITHUB:-} || -n ${CLAUDEX_GITHUB_API:-} ]]; then proto='=https,http'; fi
    if [[ -z "$ref" ]]; then
        if release=$(curl -fsSL --proto "$proto" --tlsv1.2 "$api/releases/latest" </dev/null) &&
           [[ $release =~ \"tag_name\"[[:space:]]*:[[:space:]]*\"([^\"]+)\" ]]; then
            ref="${BASH_REMATCH[1]}"
        else
            die 'no claudex release is published yet; pass --ref main to install the development branch'
        fi
    fi

    bootstrap_tmp=$(mktemp -d "${TMPDIR:-/tmp}/claudex-install.XXXXXXXX") || die 'cannot create bootstrap directory'
    [[ -n "$bootstrap_tmp" && -d "$bootstrap_tmp" ]] || die 'cannot create bootstrap directory'
    trap cleanup_bootstrap EXIT
    trap 'exit 130' INT
    trap 'exit 143' TERM
    local archive="$bootstrap_tmp/source.tar.gz" unpack="$bootstrap_tmp/unpack" entries tree
    curl -fsSL --proto "$proto" --tlsv1.2 "$github/archive/$ref.tar.gz" -o "$archive" </dev/null
    mkdir -- "$unpack"
    tar -xzf "$archive" -C "$unpack" </dev/null
    shopt -s dotglob nullglob
    entries=("$unpack"/*)
    shopt -u dotglob nullglob
    [[ ${#entries[@]} -eq 1 && -d ${entries[0]} && ! -L ${entries[0]} ]] || die 'archive must contain exactly one top-level directory'
    tree=${entries[0]}
    [[ -f $tree/install.sh && ! -L $tree/install.sh && -f $tree/.claude-plugin/marketplace.json && -f $tree/plugin/.claude-plugin/plugin.json ]] ||
        die 'archive is missing install.sh or a plugin or marketplace manifest'
    if [[ $ref =~ ^v[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.+-]+)?$ ]]; then
        manifest=$(< "$tree/plugin/.claude-plugin/plugin.json")
        if [[ $manifest =~ \"version\"[[:space:]]*:[[:space:]]*\"([^\"]+)\" && ${BASH_REMATCH[1]} != "${ref#v}" ]]; then
            warn "release tag $ref differs from plugin version ${BASH_REMATCH[1]}"
        fi
    fi
    (cd -- "$tree" && bash ./install.sh </dev/null)
}

main() {
    set -euo pipefail
    local mode=install purge=false service=false ref="${CLAUDEX_REF:-}" select_ref=false source="${BASH_SOURCE[0]:-}"
    while (($#)); do
        case "$1" in
            --service) service=true ;;
            --uninstall) mode=uninstall ;;
            --purge) purge=true ;;
            --ref)
                if [[ $# -lt 2 || -z ${2:-} || $2 == -* ]]; then
                    printf 'install.sh: --ref requires a value\n' >&2; usage 2
                fi
                select_ref=true ref=$2; shift ;;
            -h|--help) usage 0 ;;
            *) printf 'install.sh: unknown option: %s\n' "$1" >&2; usage 2 ;;
        esac
        shift
    done
    if [[ "$purge" == true && "$mode" != uninstall ]]; then
        printf 'install.sh: --purge requires --uninstall\n' >&2; usage 2
    fi
    [[ $EUID -ne 0 ]] || die 'run this as your own user, not root'
    [[ ${HOME:-} == /* && "$HOME" != / ]] || die 'HOME must be an absolute home directory'
    local PREFIX="${PREFIX:-$HOME/.local}" data_home="${XDG_DATA_HOME:-$HOME/.local/share}"
    local config_home="${XDG_CONFIG_HOME:-$HOME/.config}" default_state="$HOME/.local/state/claudex"
    local state="${CLAUDEX_STATE_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/claudex}"
    [[ "$PREFIX" == /* && "$data_home" == /* && "$config_home" == /* ]] || die 'PREFIX and XDG directories must be absolute'
    DATA_DIR="${data_home%/}/claudex"
    CONFIG_DIR="${config_home%/}/claudex"
    MARKETPLACE="$DATA_DIR/marketplace"
    BIN="${PREFIX%/}/bin"
    SYSTEMD_UNIT="${config_home%/}/systemd/user/claudex-proxy.service"
    OPENRC_UNIT="${config_home%/}/rc/init.d/claudex-proxy"
    STATE_DIRS=("$state")
    [[ "$state" == "$default_state" ]] || STATE_DIRS+=("$default_state")
    HELPER_MARKER='"""Own the sign-in, credential files, and direct OpenAI transport.'
    if [[ "$service" == true ]]; then note 'claudex 1.0 has no service; ignoring --service'; fi

    # Bootstrap and the installed kit both uninstall directly, without a checkout or download.
    if [[ "$mode" == uninstall ]]; then uninstall_local; return; fi
    if [[ -n "$source" && -f "$source" ]]; then
        HERE=$(cd -- "$(dirname -- "$source")" && pwd -P)
        [[ "$select_ref" == false ]] || { printf 'install.sh: --ref is only for a piped install\n' >&2; usage 2; }
        [[ -f "$HERE/.claude-plugin/marketplace.json" && -f "$HERE/plugin/.claude-plugin/plugin.json" ]] ||
            die 'install from a checkout or unpacked release; the installed kit is for --uninstall'
        PROC=/proc
        if [[ ${CLAUDEX_TEST:-} == 1 && -n ${CLAUDEX_TEST_PROC:-} ]]; then PROC=$CLAUDEX_TEST_PROC; fi
        [[ -d "$PROC" ]] || die 'cannot inspect processes; /proc must be mounted'
        BOOT_ID=''
        { IFS= read -r BOOT_ID < "$PROC/sys/kernel/random/boot_id"; } 2>/dev/null || die 'cannot read the kernel boot ID'
        stage='' swapping=false registry_touched=false old_source=''
        install_local
    else
        bootstrap_tmp=''
        bootstrap
    fi
}

main "$@" </dev/null
