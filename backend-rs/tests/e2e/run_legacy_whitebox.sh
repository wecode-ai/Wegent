#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0
set -euo pipefail

# These checks exercise private DingTalk handlers without a public HTTP entry
# point. Reuse the job's pinned Legacy container and its database, credentials
# and loopback network. Only the test code comes from the checkout.
container=wegent-e2e-legacy
root=$(cd "$(dirname "$0")/.." && pwd)
script=${1:?expected test filename}
shift
files=(e2e/__init__.py)
case "$script" in
  dingtalk_ai_card_conversation.py|subscription_stream_binding.py) ;;
  dingtalk_notification_card_context.py|issue_participation_im.py)
    files+=(e2e/_dingtalk_card_server.py e2e/_legacy_collaboration.py)
    if [[ $script == issue_participation_im.py ]]; then
      files+=(e2e/dingtalk_notification_card_context.py)
    fi
    ;;
  *) echo "Unsupported Legacy check: $script" >&2; exit 2 ;;
esac

# Use a fresh package per invocation. Never overwrite the installed Legacy code.
tmp=$(docker exec "$container" mktemp -d /tmp/wegent-whitebox.XXXXXXXX)
trap 'docker exec "$container" rm -rf -- "$tmp"' EXIT
tar -C "$root" -cf - "${files[@]}" "e2e/$script" | docker cp - "$container:$tmp"
docker exec -i -w "$tmp" -e PYTHONPATH=/app -e E2E_API_URL \
  "$container" python3 -m "e2e.${script%.py}" "$@"
