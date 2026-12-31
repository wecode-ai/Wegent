#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0
set -euo pipefail

# Share loopback with the test's database, gateway and dynamically bound mocks.
# Only pass application settings, never CI credentials.
image_file="$(dirname "$0")/legacy-image.txt"
image=$(<"$image_file")
prepare_image() {
    # Parallel checkpoints share one Docker daemon. Only the cold pull needs
    # serialization, so release the lock before starting individual backends.
    if ! docker image inspect "$image" >/dev/null 2>&1; then
        # Bound both the lock wait and download below the runner's six-minute silence limit.
        timeout 5m flock -x "$image_file" bash -s -- "$image" <<'PULL'
docker image inspect "$1" >/dev/null 2>&1 || docker pull "$1"
PULL
    fi
}

if [[ ${1:-} == --prepare-image ]]; then
    prepare_image
    exit 0
fi

name=${1:?container name required}
port=${2:?port required}
network=host
args=()
if [[ -f /.dockerenv ]]; then
    network="container:$(hostname)"
    prepare_image
    args+=(--pull=never)
fi
for key in DATABASE_URL REDIS_URL SECRET_KEY ALGORITHM ENVIRONMENT INTERNAL_SERVICE_TOKEN \
    BACKEND_INTERNAL_URL WEGENT_BACKEND_PUBLIC_URL CONNECTOR_OAUTH_REDIRECT_URI \
    GIT_TOKEN_AES_KEY GIT_TOKEN_AES_IV FRONTEND_URL CHAT_SHELL_URL CHAT_SHELL_TOKEN \
    CHAT_SHELL_MODE EXECUTOR_MANAGER_URL WEGENT_SOCKET_URL ATTACHMENT_S3_ENDPOINT \
    ATTACHMENT_S3_ACCESS_KEY ATTACHMENT_S3_SECRET_KEY ATTACHMENT_S3_USE_SSL \
    WEWORK_PLUGIN_CREDENTIAL_ACTIVE_KEY_ID WEWORK_PLUGIN_CREDENTIAL_KEYS \
    WEWORK_FEEDBACK_PROJECT_ID PLUGIN_LOCAL_SYNC_ENABLED PLUGIN_LEGACY_UPLOAD_ENABLED NEVIS_BASE_URL NEVIS_MANAGER_ID NEVIS_IMAGE_ID \
    CLOUD_DEVICE_RESTART_BASE_URL CLOUD_DEVICE_RESTART_TOKEN KNOWLEDGE_RUNTIME_URL; do
    if [[ -v "$key" ]]; then args+=(-e "$key"); fi
done
entrypoint=$(cat "$(dirname "$0")/../../docker/backend-python-legacy/serve.py")
if [[ ${E2E_MCP_CATALOG:-0} == 1 ]]; then
    catalog=$(cat "$(dirname "$0")/../../backend-rs/tests/e2e/mcp_marketplace_extension.py")
    entrypoint="$catalog"$'\n'"$entrypoint"
fi
docker run -d --name "$name" --network "$network" "${args[@]}" \
    -e PORT="$port" -e LEGACY_API_ONLY=true -e SCHEDULED_TASKS_ENABLED=false \
    -e EMBEDDED_CELERY_ENABLED=false -e DB_AUTO_MIGRATE=false "$image" \
    python3 -c "$entrypoint"
for ((i=0; i<90; i++)); do
    # Desktop creates the first user after startup. /api/ready requires a nonempty users table.
    if curl -fs "http://127.0.0.1:$port/api/health" | grep -Eq '"status"[[:space:]]*:[[:space:]]*"healthy"'; then exit 0; fi
    [[ $(docker inspect -f '{{.State.Running}}' "$name") == true ]] || break
    sleep 1
done
docker logs --tail 60 "$name" >&2
docker rm -f "$name"
exit 1
