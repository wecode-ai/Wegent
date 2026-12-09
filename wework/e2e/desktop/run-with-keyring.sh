#!/bin/sh
set -eu

# Each checkpoint owns a private D-Bus session and real Secret Service. Never use
# the developer's keyring or Electron's public fixed-key Linux fallback.
keyring_root=$(mktemp -d -t wework-e2e-keyring.XXXXXX)
keyring_pid=''
cleanup() {
  keyring_status=$?
  if [ -n "$keyring_pid" ]; then
    kill "$keyring_pid" 2>/dev/null || :
    wait "$keyring_pid" 2>/dev/null || :
  fi
  rm -rf "$keyring_root"
  exit "$keyring_status"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

export XDG_DATA_HOME="$keyring_root/data"
export XDG_CONFIG_HOME="$keyring_root/config"
export XDG_CACHE_HOME="$keyring_root/cache"
export XDG_RUNTIME_DIR="$keyring_root/runtime"
# Electron selects libsecret only for a declared compatible desktop session.
export XDG_CURRENT_DESKTOP=GNOME
mkdir -p "$XDG_DATA_HOME" "$XDG_CONFIG_HOME" "$XDG_CACHE_HOME" "$XDG_RUNTIME_DIR"
chmod 700 "$XDG_RUNTIME_DIR"

# The password protects synthetic checkpoint data only and is never persisted.
gnome-keyring-daemon --foreground --components=secrets --unlock <<'EOF' >&2 &
wework-isolated-e2e-keyring
EOF
keyring_pid=$!
keyring_failure() {
  keyring_stage=$1
  keyring_exit_status=$2
  keyring_daemon_alive=false
  if kill -0 "$keyring_pid" 2>/dev/null; then
    keyring_daemon_alive=true
  fi
  printf '[desktop-e2e-keyring] failure stage=%s exit_status=%s daemon_alive=%s lookup_match=%s\n' \
    "$keyring_stage" "$keyring_exit_status" "$keyring_daemon_alive" "${3:-not_checked}" >&2
  exit 1
}
if gdbus wait --session --timeout 10 org.freedesktop.secrets; then
  :
else
  keyring_failure name-wait "$?"
fi
# Probe through libsecret, as Electron does. A short-lived raw D-Bus
# property call can crash gnome-keyring while it initializes its client session.
if printf '%s' 'checkpoint-ready' | timeout 10 secret-tool store \
  --label='Wework E2E readiness' wework-e2e probe; then
  :
else
  keyring_failure store "$?"
fi
keyring_lookup_status=0
keyring_lookup_value=$(timeout 10 secret-tool lookup wework-e2e probe) || keyring_lookup_status=$?
keyring_lookup_match=false
if [ "$keyring_lookup_value" = 'checkpoint-ready' ]; then
  keyring_lookup_match=true
fi
unset keyring_lookup_value
if [ "$keyring_lookup_match" != true ]; then
  keyring_failure lookup "$keyring_lookup_status" "$keyring_lookup_match"
fi
if timeout 10 secret-tool clear wework-e2e probe; then
  :
else
  keyring_failure clear "$?"
fi
echo '[desktop-e2e-keyring] isolated Secret Service ready' >&2
"$@"
