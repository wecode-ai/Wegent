#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0
# Standalone by design: the same file must work in already deployed images.
set +x
set -euo pipefail

fail() { echo "Device upgrade: $*" >&2; exit 1; }

usage() {
    cat <<'HELP'
wegent-device-upgrade [--check | --status | --rollback | --pack FILE]
                      [--version X.Y.Z] [--bundle FILE] [--force]
                      [--no-restart | --restart | --restart-container]
By default, stage the latest stable release. Interactive sessions ask before
activation. --restart restarts only a supervised Executor. On the first
upgrade of a legacy container use docker restart, or --restart-container
ONLY if automatic container restart is configured. Finish active tasks first.
--bundle reads a local archive and its .sha256 sidecar. --pack prepares
one standalone installer for offline devices. Set WEGENT_DEVICE_ARCH to
amd64 or arm64 when packing for a different architecture.
HELP
}

mode=install
activation=ask
requested=''
bundle=''
force=false
pack=''
while (( $# )); do
    case "$1" in
        --launch|--init) mode=${1#--}; shift; break ;;
        --help|-h) usage; exit 0 ;;
        --check|--status|--rollback|--pack)
            [[ $mode == install ]] || fail 'Choose one operation'
            mode=${1#--}
            if [[ $mode == pack ]]; then pack=${2:?Missing output path}; shift; fi ;;
        --version) requested=${2:?Missing release version}; shift ;;
        --bundle) bundle=${2:?Missing local archive}; shift ;;
        --force) force=true ;;
        --no-restart|--restart|--restart-container)
            [[ $activation == ask ]] || fail 'Choose one restart policy'
            activation=${1#--} ;;
        *) fail "Unknown option: $1" ;;
    esac
    shift
done

stable='^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'
[[ -z $requested || $requested =~ $stable ]] || fail 'Expected version X.Y.Z'
if [[ $mode == status || $mode == rollback ]]; then
    [[ -z $requested$bundle && $force == false ]] || fail 'Unexpected release options'
fi

# GitHub's releases/latest can refer to a desktop release. Match the stable
# platform tags used by the local Executor installer.
case "${WEGENT_DEVICE_ARCH:-$(uname -m)}" in
    x86_64|amd64) architecture=amd64 ;;
    aarch64|arm64) architecture=arm64 ;;
    *) fail 'Expected a Linux amd64 or arm64 device' ;;
esac
archive="wegent-executor-runtime-linux-$architecture.tar.gz"
repo=wecode-ai/Wegent

resolve_release() {
    local page=1 result deadline=$((SECONDS + 60)) remaining
    if [[ -n $requested ]]; then
        target=$requested
        return
    fi
    while true; do
        remaining=$((deadline - SECONDS))
        (( remaining > 0 )) || fail 'Release lookup timed out. Specify --version X.Y.Z.'
        result=$(curl -fsS --connect-timeout 10 --max-time "$remaining" \
            "https://api.github.com/repos/$repo/releases?per_page=10&page=$page" |
            node -e '
                const releases = JSON.parse(require("fs").readFileSync(0, "utf8"))
                const latest = releases.find(item => !item.draft && !item.prerelease &&
                    /^v\d+\.\d+\.\d+$/.test(item.tag_name))
                if (latest) {
                    const archive = process.argv[1]
                    const assets = new Set(latest.assets.map(asset => asset.name))
                    if (!assets.has(archive) || !assets.has(archive + ".sha256")) {
                        console.error("Incomplete release: " + latest.tag_name + " (" + archive + ")")
                        process.exit(1)
                    }
                    console.log(latest.tag_name.slice(1))
                } else if (releases.length === 10) console.log("next")
            ' "$archive") || fail 'Failed to resolve the latest stable Wegent release'
        if [[ $result != next ]]; then break; fi
        ((page+=1))
    done
    [[ $result =~ $stable ]] || fail 'No stable Wegent release found'
    target=$result
}

fetch_asset() {
    curl -fsSL --proto '=https' --proto-redir '=https' --connect-timeout 10 --max-time 300 \
        "https://github.com/$repo/releases/download/v$target/$1" -o "$2"
}


# Keep the executable text separate from the payload: only the small script
# is installed in the volume and copied by old entrypoints on subsequent boots.
pack_installer() {
    [[ ! -e $pack && ! -L $pack ]] || fail 'Output already exists'
    local size
    size=$(wc -c <"$0")
    {
        printf '#!/usr/bin/env bash\nset -euo pipefail\n'
        printf 'size=%d\ndigest=%s\nversion=%s\n' "$size" "$digest" "$target"
        cat <<'HEADER'
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
offset=$(LC_ALL=C awk '/^__PAYLOAD__$/ {print n+length($0)+2; exit} {n+=length($0)+1}' "$0")
dd if="$0" of="$work/upgrade" iflag=skip_bytes,count_bytes skip="$((offset-1))" count="$size" status=none
tail -c +"$((offset+size))" "$0" >"$work/bundle"
printf '%s  bundle\n' "$digest" >"$work/bundle.sha256"
bash "$work/upgrade" --version "$version" --bundle "$work/bundle" "$@"
exit 0
__PAYLOAD__
HEADER
        cat "$0" "$payload"
    } >"$stage/installer"
    chmod 0755 "$stage/installer"
    mv "$stage/installer" "$pack"
    echo "Prepared $pack ($target)"
}

read_version() {
    env -u WEGENT_EXECUTOR_VERSION "$1" --version
}

verify_archive() {
    local checksum filename extra actual
    if [[ -n $bundle ]]; then
        payload=$bundle
        checksum=$bundle.sha256
    else
        payload=$stage/$archive
        checksum=$payload.sha256
        fetch_asset "$archive.sha256" "$checksum" || fail 'Cannot download the release checksum'
        fetch_asset "$archive" "$payload" || fail 'Cannot download Executor runtime'
    fi
    read -r digest filename extra <"$checksum" || fail 'Missing SHA-256 record'
    [[ $digest =~ ^[0-9a-f]{64}$ && -z $extra && ${filename#\*} == "${payload##*/}" ]] ||
        fail 'Invalid SHA-256 record'
    if command -v sha256sum >/dev/null; then
        actual=$(sha256sum <"$payload")
    else
        actual=$(shasum -a 256 <"$payload")
    fi
    [[ ${actual%% *} == "$digest" ]] || fail 'SHA-256 mismatch'
}

stage_release() {
    local dir="$stage/release" available bytes version
    verify_archive
    available=$(df -Pk "$stage" | awk 'END {print $4}')
    bytes=$(gzip -l "$payload" | awk 'END {print $2}')
    [[ $bytes =~ ^[0-9]+$ && $available -gt $((bytes / 1024)) ]] || fail 'Insufficient free space'
    mkdir "$dir"
    # The device ships npm with Node. Its tar reader also works on emulated
    # Linux hosts where GNU tar cannot open nested paths (ENOSYS).
    /usr/local/bin/node -e '
        const {createRequire} = require("node:module")
        const npm = createRequire("/usr/local/lib/node_modules/npm/package.json")
        npm("tar").x({file: process.argv[1], cwd: process.argv[2], strict: true,
            preserveOwner: false, filter: (name, entry) => {
                if (name.startsWith("/") || name.split("/").includes("..") ||
                    !["File", "Directory", "SymbolicLink", "Link"].includes(entry.type)) {
                    throw Error("Invalid archive entry")
                }
                return true
            }
        }).catch(error => { console.error(error.message); process.exitCode = 1 })
    ' "$payload" "$dir"
    [[ -x $dir/wegent-executor && -x $dir/dws && -s $dir/connection-runtime/connection-runtime.json ]] ||
        fail 'Incomplete runtime bundle'
    version=$("$dir/connection-runtime/node/node" -e '
        const fs = require("fs")
        const {version, platform} = JSON.parse(fs.readFileSync(process.argv[1] + "/release.json"))
        JSON.parse(fs.readFileSync(process.argv[1] + "/connection-runtime/connection-runtime.json"))
        if (platform !== process.argv[2]) process.exit(1)
        process.stdout.write(version)
    ' "$dir" "linux/$architecture") || fail 'Invalid runtime or platform'
    [[ $version =~ $stable && $version == "${target:-$version}" &&
       $(read_version "$dir/wegent-executor") == "$version" ]] || fail 'Executor version mismatch'
    "$dir/dws" version --format json >/dev/null || fail 'Bundled DWS failed to start'
    target=$version
    candidate="$version-$digest-${stage##*.}"
}

# A single rename commits the selection and its rollback target together.
valid_release() {
    [[ $1 == image || $1 =~ ^[0-9]+\.[0-9]+\.[0-9]+-[a-f0-9]{64}-[[:alnum:]]{6}$ ]]
}

load_selection() {
    active=image
    previous=none
    phase=ready
    policy=auto
    if [[ -f $state/selection ]]; then
        read -r active previous phase policy <"$state/selection"
        valid_release "$active" || fail 'Invalid release selection'
        [[ $previous == none ]] || valid_release "$previous" || fail 'Invalid rollback target'
    fi
}

select_release() {
    printf '%s %s %s %s\n' "$1" "$2" "$3" "$4" >"$state/selection.$$"
    mv -Tf "$state/selection.$$" "$state/selection"
    printf '%(%FT%T%z)T %s %s\n' -1 "$3" "$1" >>"$state/upgrade.log"
    load_selection
}

executable() {
    if [[ $1 == image ]]; then printf '%s' "$stock"; else printf '%s/%s/wegent-executor' "$releases" "$1"; fi
}

version_of() {
    if [[ $1 == image ]]; then read_version "$stock"; else printf '%s\n' "${1%%-*}"; fi
}

newer() {
    [[ $1 =~ ^[0-9] && $2 =~ ^[0-9] ]] && dpkg --compare-versions "$1" gt "$2"
}

resolve_home() {
    local unified=/home/wegent/.wegent/workbench/executor legacy=/home/wegent/.wecode/wegent-executor
    local entry=/usr/local/bin/wegent-device-entrypoint id_file
    home=${WEGENT_EXECUTOR_HOME:?Run inside the remote device}
    [[ $home == "$unified" || $home == "$legacy" ]] || fail "Unexpected Executor Home: $home"
    # shellcheck disable=SC2016
    # docker exec inherits image ENV, not the entrypoint's mounted-home override.
    if [[ $home == "$unified" ]] && mountpoint -q "$legacy" &&
        grep -Fq 'WEGENT_EXECUTOR_HOME="$LEGACY_EXECUTOR_HOME"' "$entry"; then
        [[ ! -e $unified || $unified -ef $legacy ]] || fail 'Ambiguous Executor Homes'
        home=$legacy
    fi
    home=$(realpath -e "$home")
    [[ $home == "$unified" || $home == "$legacy" ]] || fail 'Unexpected Home link'
    [[ -d $home/bin && ! -L $home/bin && -x /app/executor && -f $entry ]] || fail 'Not a Wegent device image'
    for id_file in "$home/.executor-home-id" /home/wegent/.wegent/.executor-home-id; do
        if [[ -f $id_file && -n ${WEGENT_EXECUTOR_HOME_ID:-} ]]; then
            [[ $(<"$id_file") == "$WEGENT_EXECUTOR_HOME_ID" ]] || fail 'Device identity mismatch'
        fi
    done
    export WEGENT_EXECUTOR_HOME="$home"
    state=$home/upgrade
    releases=$home/executor-releases
    stock=/app/executor
    if [[ -f /app/.wegent-image-executor ]]; then stock=/app/.wegent-image-executor; fi
}

write_launcher() {
    local path=$1 command=$2 tmp
    tmp=$(mktemp "${path%/*}/.device-launcher.XXXXXX")
    printf '#!/usr/bin/env bash\nexec "%s" --launch "$@"\n' "$command" >"$tmp"
    chmod 0755 "$tmp"
    mv -Tf "$tmp" "$path"
}

install_legacy_launcher() {
    local entry=/usr/local/bin/wegent-device-entrypoint command="$home/bin/wegent-device-upgrade" tmp
    if grep -Fq '/usr/local/bin/wegent-device-upgrade --init' "$entry"; then
        write_launcher "$home/bin/wegent-executor" /usr/local/bin/wegent-device-upgrade
        return
    fi
    # shellcheck disable=SC2016
    grep -Fq 'install -m 0755 /app/executor "$WEGENT_EXECUTOR_HOME/bin/wegent-executor"' "$entry" ||
        fail 'Unrecognized device startup script'
    [[ -w /app && ! -L /app/executor && -f $0 ]] || fail 'Save this script to a file and run as wegent with writable /app'
    tmp=$(mktemp "$home/bin/.device-upgrade.XXXXXX")
    install -m 0755 "$0" "$tmp"
    mv -Tf "$tmp" "$command"
    if [[ ! -e /app/.wegent-image-executor ]]; then
        ln /app/executor /app/.wegent-image-executor
    fi
    # The old entrypoint copies /app/executor to bin on every container start.
    # docker exec gets the original image ENV, so embed the resolved mount.
    write_launcher /app/executor "$command"
}

run_selected() {
    unset WEGENT_EXECUTOR_VERSION
    if [[ $active != image ]]; then
        export DWS_BINARY_PATH="$releases/$active/dws"
        export PATH="$releases/$active:$PATH"
    fi
    exec "$(executable "$active")" "$@"
}

# Never signal a stale PID from a volume restored in another container.
is_entrypoint() {
    [[ $1 =~ ^[1-9][0-9]*$ && -r /proc/$1/cmdline ]] &&
        grep -zqxE '(/usr/local/bin/)?wegent-device-entrypoint' "/proc/$1/cmdline"
}

running_supervisor() {
    [[ -f $state/running ]] || return 1
    read -r supervisor child running offset <"$state/running" || return 1
    [[ $supervisor =~ ^[1-9][0-9]*$ && $child =~ ^[1-9][0-9]*$ && $offset =~ ^[0-9]+$ ]] &&
        valid_release "$running" && [[ -r /proc/$supervisor/cmdline && -d /proc/$child ]] &&
        grep -zqx -- '--launch' "/proc/$supervisor/cmdline" &&
        grep -qE "^PPid:[[:space:]]+$supervisor$" "/proc/$child/status"
}

registered() {
    local log="$home/logs/wegent-executor.log"
    [[ -r $log ]] && dd if="$log" iflag=skip_bytes skip="$offset" bs=65536 count=16 status=none |
        grep -F ' local backend registered ' >/dev/null
}

# Staging never holds this lock. Recovery must not wait for a download.
finish_trial() (
    flock -x 6
    load_selection
    if [[ $active == "$1" && $phase == pending ]]; then
        if [[ $2 == failed && $previous != none ]]; then
            select_release "$previous" "$active" rolled_back pinned
        else
            select_release "$active" "$previous" started "$policy"
        fi
    fi
) 6>"$state/selection.lock"

stop_child() {
    trap '' USR1
    kill -TERM "$child" 2>/dev/null || :
    if ! timeout 15 tail --pid="$child" -f /dev/null; then
        fail 'Executor did not stop in 15 seconds. Refusing to launch a second writer.'
    fi
    wait "$child" 2>/dev/null || :
}

wait_for_executor() {
    local timer finished result=0
    if [[ $phase == pending ]]; then
        sleep 60 &
        timer=$!
        wait -n -p finished "$child" "$timer" || result=$?
        if [[ ${finished:-} == "$timer" ]]; then
            finish_trial "$active" started
        else
            kill "$timer" 2>/dev/null || :
            wait "$timer" 2>/dev/null || :
            if ! $restart; then
                if registered; then
                    finish_trial "$active" started
                    exit "$result"
                fi
                finish_trial "$active" failed
                return
            fi
        fi
    fi
    if ! $restart; then wait "$child" || result=$?; fi
    if ! $restart; then exit "$result"; fi
    stop_child
}

supervise() {
    local restart child offset
    while true; do
        load_selection
        restart=false
        offset=$(stat -c %s "$home/logs/wegent-executor.log")
        run_selected &
        child=$!
        trap 'stop_child; exit 0' TERM INT
        trap 'restart=true' USR1
        printf '%s %s %s %s\n' "$$" "$child" "$active" "$offset" >"$state/running.$$"
        mv -Tf "$state/running.$$" "$state/running"
        wait_for_executor
    done
}

prune_release() {
    local obsolete=$1
    if [[ $obsolete != none && $obsolete != image && $obsolete != "$active" && $obsolete != "$previous" ]]; then
        rm -rf -- "${releases:?}/$obsolete"
    fi
}

launch() {
    load_selection
    if (( $# )) || ! is_entrypoint "$PPID"; then run_selected "$@"; fi
    mkdir -p "$state"
    if [[ $active != image && $policy == auto && $stock == /app/executor ]]; then
        (
            flock -x 6
            load_selection
            if [[ $active != image && $policy == auto ]] && newer "$(read_version "$stock")" "$(version_of "$active")"; then
                local obsolete=$previous
                select_release image "$active" pending auto
                exec 6>&-
                # Release directory deletion must not delay startup or inherit
                # the device writer locks from the entrypoint.
                prune_release "$obsolete" </dev/null >/dev/null 2>&1 8>&- 9>&- &
            fi
        ) 6>"$state/selection.lock"
    fi
    supervise
}

show_status() {
    local status=$phase
    printf 'Home: %s\nSelected: %s\n' "$home" "$(version_of "$active")"
    if [[ $previous != none ]]; then echo "Previous: $(version_of "$previous")"; fi
    if running_supervisor; then
        echo "Running: $(version_of "$running") (PID $child)"
        if [[ $running == "$active" ]] && registered; then status=registered; fi
    else
        echo 'Running: unsupervised or stopped'
    fi
    echo "State: $status"
}

request_container_restart() {
    is_entrypoint 1 || fail 'Unknown PID 1. Use docker restart <container>.'
    echo 'Stopping the container for Docker auto-restart. Reconnect and check --status.'
    # With neither a token nor code-server, old entrypoints wait on foreground
    # tail. Bash defers the TERM trap until that exact command exits.
    local pid
    local -a args
    # This procfs record is a single space-separated PID list.
    # shellcheck disable=SC2013
    for pid in $(cat /proc/1/task/1/children); do
        [[ -r /proc/$pid/cmdline ]] || continue
        mapfile -d '' -t args <"/proc/$pid/cmdline" || continue
        if [[ ${#args[@]} == 3 && ${args[*]} == 'tail -f /dev/null' ]]; then
            kill -TERM "$pid"
            return
        fi
    done
    kill -TERM 1
}

activate() {
    local answer
    if [[ $activation == ask && -t 0 ]]; then
        if running_supervisor; then
            echo 'Restart Executor now? Finish active tasks first. Terminals may disconnect. [y/N]'
            activation=restart
        else
            echo 'Restart container now? Confirm idle and automatic Docker restart enabled. All terminals disconnect. [y/N]'
            activation='restart-container'
        fi
        read -r answer || answer=''
        [[ $answer == [yY] ]] || activation=no-restart
    fi
    case $activation in
        restart)
            running_supervisor || fail 'No managed Executor. Run docker restart <container> once.'
            echo 'Restart requested. Reconnect and run wegent-device-upgrade --status.'
            kill -USR1 "$supervisor" ;;
        restart-container) request_container_restart ;;
        *) echo 'Staged. Run docker restart <container> when idle. No recreation needed.' ;;
    esac
}

select_candidate() {
    local old obsolete
    exec 6>"$state/selection.lock"
    flock -x 6
    load_selection
    old=$active
    obsolete=$previous
    if [[ $mode == rollback ]]; then
        [[ $previous != none && -x $(executable "$previous") ]] || fail 'No rollback version'
        select_release "$previous" "$active" rolled_back pinned
        return
    fi
    if running_supervisor; then
        if [[ $running != "$active" ]]; then old=$running; obsolete=$active; fi
    elif [[ $phase == pending && $previous != none ]]; then
        old=$previous
        obsolete=$active
    fi
    install_legacy_launcher
    mv -T "$stage/release" "$releases/$candidate"
    local preference=auto
    if [[ -n $requested ]] && newer "$(version_of image)" "$target"; then preference=pinned; fi
    select_release "$candidate" "$old" pending "$preference"
    exec 6>&-
    prune_release "$obsolete"
    echo "Selected Executor $target"
}

install_release() {
    local installed
    if [[ $mode == rollback ]]; then select_candidate; return; fi
    if [[ -z $bundle ]]; then resolve_release; fi
    if [[ $mode == check ]]; then
        show_status
        echo "Available: $target"
        return
    fi
    installed=$(version_of "$active")
    if [[ -z $target ]]; then stage_release; fi
    if [[ $force == false && $target == "$installed" ]]; then
        show_status
        echo 'Already selected.'
        if running_supervisor && [[ $running == "$active" ]]; then exit 0; fi
        return
    fi
    if [[ -z $requested ]] && newer "$installed" "$target"; then
        fail 'Refusing automatic downgrade'
    fi
    if [[ -z $candidate ]]; then stage_release; fi
    select_candidate
}

target=$requested
candidate=''
if [[ $mode == pack ]]; then
    stage=$(mktemp -d)
    trap 'rm -rf -- "$stage"' EXIT
    if [[ -z $bundle ]]; then resolve_release; fi
    [[ -n $target ]] || fail 'Provide --version with --bundle when packing'
    verify_archive
    pack_installer
    exit 0
fi

resolve_home
if [[ $mode == init ]]; then
    mkdir -p "$state"
    ln -sfnT /usr/local/bin/wegent-device-upgrade "$home/bin/wegent-device-upgrade"
    write_launcher "$home/bin/wegent-executor" /usr/local/bin/wegent-device-upgrade
    exit 0
fi
if [[ $mode == launch ]]; then launch "$@"; exit 0; fi
load_selection
if [[ $mode == status ]]; then show_status; exit 0; fi
[[ $(uname -s) == Linux && $(dpkg --print-architecture) == "$architecture" ]] || fail "Expected linux/$architecture"
[[ $(id -un) == wegent ]] || fail 'Run as the device user wegent'
if [[ $mode == check ]]; then
    [[ -z $bundle ]] || fail 'Use --check without --bundle'
    install_release
    exit 0
fi
mkdir -p "$state" "$releases"
exec 7>"$state/lock"
flock -n 7 || fail 'Another upgrade is in progress'
load_selection
stage=$(mktemp -d "$releases/.staging.XXXXXX")
trap 'rm -rf -- "$stage"' EXIT
install_release
rm -rf -- "$stage"
trap - EXIT
exec 7>&- 6>&-
if [[ $phase == pending || $phase == rolled_back ]]; then activate; fi
