# Both Linux hosts must be scheduled, even when only one side of the protocol changes.
for renewal_path in executor/src/plugin_python.rs backend-rs/identity/src/task_token.rs \
  executor/src/runtime_work/store/identity_conversations.rs \
    executor/src/runtime_work/store.rs \
    executor/src/local/backend/client.rs \
    backend-rs/device-lifecycle/src/device_lifecycle.rs \
    backend-rs/device-lifecycle/src/device_heartbeat.rs \
    executor/src/runtime_work/util.rs \
  executor/src/agents/codex.rs \
  executor/src/agents/claude_code.rs \
  executor/src/local/backend/connection_controller.rs \
  executor/src/local/backend/config.rs \
  wework/src/features/cloud-connection/localExecutorCloudConnection.ts \
  wework/src/features/cloud-connection/localExecutorCloudService.ts \
  wework/src/desktop/localExecutor.ts \
  executor/src/runtime_work/handler.rs \
  executor/src/runtime_work/local_connector_auth/commands.rs \
  executor/src/process_environment.rs executor/src/agents/codex/mcp_reload.rs \
  executor/src/runtime_work/handler/collaboration_manager.rs \
  backend-rs/be-server/src/background_jobs/project_runtime_rpc.rs \
  wework/e2e/desktop/runtime-renewal/knowledge.py; do
  renewal_output="$(GITHUB_OUTPUT=/dev/stdout "$desktop_classifier" --pull-request "$renewal_path")"
  grep -qx 'runtime_renewal=true' <<<"$renewal_output"
  for renewal_host in collaboration-remote-agent-dispatch collaboration-remote-group-coordinate; do
    grep -q "^wework_desktop_core_e2e_matrix=.*$renewal_host" <<<"$renewal_output"
  done
done
