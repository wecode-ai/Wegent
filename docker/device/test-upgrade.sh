#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0
# Run inside a disposable device image, with no backend or network required.
set -euo pipefail
home=$WEGENT_EXECUTOR_HOME
mkdir -p "$home/bin" "$home/logs" "$home/sessions"
echo preserved >"$home/sessions/probe"
export PATH="$home/bin:$PATH"
upgrade=/usr/local/bin/wegent-device-upgrade
work=$(mktemp -d)
trap 'if [[ -n ${manager:-} ]]; then kill "$manager" || :; fi; rm -rf "$work"' EXIT
cd "$work"
mkdir -p connection-runtime/node
printf '{}\n' >connection-runtime/connection-runtime.json
printf '#!/bin/bash\nexec /usr/local/bin/node "$@"\n' >connection-runtime/node/node
printf '#!/bin/bash\necho "{}"\n' >dws
chmod +x dws connection-runtime/node/node

make_bundle() {
    printf '{"version":"%s","platform":"linux/%s"}\n' "$1" "$(dpkg --print-architecture)" >release.json
    cat >wegent-executor <<'SH'
#!/bin/bash
set -eu
[[ -z ${WEGENT_EXECUTOR_VERSION:-} ]] || exit 3
version=$(node -p "require('$(dirname "$0")/release.json').version")
if [[ ${1:-} == --version ]]; then echo "$version"; exit; fi
[[ $version != 99.0.2 && -x $DWS_BINARY_PATH ]] || exit 4
echo "$version" >>"$WEGENT_EXECUTOR_HOME/starts"
exec sleep 300
SH
    chmod +x wegent-executor
    tar -czf test.tgz wegent-executor release.json connection-runtime dws
    sha256sum test.tgz >test.tgz.sha256
}

wait_for_start() {
    # shellcheck disable=SC2016
    timeout 15 bash -c 'until [[ -f $1 && $(wc -l <"$1") -eq "$2" ]]; do sleep 0.05; done' _ "$home/starts" "$1" ||
        { echo "Expected $1 successful Executor starts" >&2; cat "$home/logs/wegent-executor.log" >&2; exit 1; }
}

make_bundle 99.0.1
echo corrupted >>test.tgz
if "$upgrade" --bundle test.tgz --no-restart; then exit 1; fi
test ! -f "$home/upgrade/selection"
make_bundle 99.0.1
"$upgrade" --bundle test.tgz --no-restart
"$upgrade" --init
test "$("$home/bin/wegent-executor" --version)" = 99.0.1
"$upgrade" --launch >"$home/logs/wegent-executor.log" 2>&1 &
manager=$!
wait_for_start 1
"$upgrade" --version 99.0.1 --bundle test.tgz --restart
make_bundle 99.0.2
"$upgrade" --bundle test.tgz --restart
wait_for_start 2
"$upgrade" --status | grep -F 'State: rolled_back'
test "$("$home/bin/wegent-executor" --version)" = 99.0.1
make_bundle 99.0.3
"$upgrade" --bundle test.tgz --restart
wait_for_start 3
"$upgrade" --rollback --restart
wait_for_start 4
test "$(cat "$home/starts")" = $'99.0.1\n99.0.1\n99.0.3\n99.0.1'
test "$(cat "$home/sessions/probe")" = preserved
echo 'Device upgrade and rollback passed'
