#!/usr/bin/env bash
set -euo pipefail

# Keep the same Cargo feature graph for all filters in one job.
packages=(-p wegent-native-home -p wegent-plugin-packages -p wegent-subprocess -p wegent-workspace)
files=(
  local::capabilities::runtime_recovery::marketplace_sources::tests
  services::workbench::recovery::tests
  local::capabilities::plugin_sync_protocol::tests::package_recovery_tests
  local::capabilities::runtime_recovery::journal::tests
  local::plugin_import::hash_tests
  claude_execution_home_publishes_runtime_selection_beyond_windows_max_path
  line_reader::tests
  workspace_files::tests
)
worktrees=(pipe_lifetime_tests)

run_platform_tests() {
  cargo test --locked --all-features --lib --no-fail-fast "${packages[@]}" -- "$@"
}

if [[ "$RUNNER_OS" == macOS ]]; then
  files+=(turn_file_changes::git_capture::capture_tests)
fi

# Linux runs the whole Executor suite. Repeat its main crate on Windows for
# native paths, named pipes and PowerShell, and on macOS for native auth
# changes and full regressions.
if [[ "$RUNNER_OS" != macOS || "$MACOS_EXECUTOR" == true || "${ANTIGRAVITY_APP:-false}" == true ]]; then
  packages+=(-p wegent-executor)
fi
if [[ "$RUNNER_OS" == macOS && "${ANTIGRAVITY_APP:-false}" == true ]]; then
  archive="$RUNNER_TEMP/antigravity-mac-arm64.tar.gz"
  if [[ ! -f "$archive" ]]; then
    curl --fail --silent --show-error --location --max-time 90 --output "$archive" \
      https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.1-5833254750781440/darwin-arm/cli_mac_arm64.tar.gz
  fi
  echo "9308bbf606a651a87bce3aa554c29aad4f4e3f7cec3af0c1b1099a7446dfccaf  $archive" | shasum -a 256 --check
  agy_dir="$(mktemp -d "$RUNNER_TEMP/antigravity.XXXXXXXX")"
  tar -xzf "$archive" -C "$agy_dir"
  export WEWORK_E2E_ANTIGRAVITY_BINARY="$agy_dir/antigravity"
  test "$("$WEWORK_E2E_ANTIGRAVITY_BINARY" --version)" = "1.6.1"
  run_platform_tests acp_providers::app_key::tests --include-ignored --test-threads=1 \
    | tee "$agy_dir/results"
  grep -Fq '::app_key_native_acp_protocol ... ok' "$agy_dir/results"
fi

if [[ "$RUNNER_OS" != macOS || "$MACOS_EXECUTOR" == true ]]; then
  if [[ "$RUNNER_OS" == Windows ]]; then
    run_platform_tests app::windows_plugin_recovery_tests::named_pipe_health_responds_while_plugin_recovery_is_pending --exact
  fi
  run_platform_tests \
    runtime_work::local_connector_auth::tests \
    runtime_work::git_connections::tests::hosting_cli_uses_path_shims_without_shell_interpolation \
    runtime_work::store::tests::atomic_write \
    effective_instructions_tests \
    side_source \
    clones_and_reuses_repositories_beyond_windows_max_path \
    local::backend::connection_controller::local_sync::recovery::tests::dropping_an_owner \
    runtime_rpc_dispatch_fits_a_bounded_worker_stack \
    agents::codex::tests::stopping_ \
    codex_app_server_starts_beyond_windows_max_path \
    agents::codex::home::auth_tests \
    agents::codex::auth_mode::tests \
    closed_notification_stream \
    stopped_active_goal_does_not_emit_a_terminal_result_or_discard_its_status
  worktrees+=(
    worktree_metadata_can_exceed_the_windows_max_path_limit
    deferred_worktree_rebases_project_roots_using_path_identity
    cleanup_waits_for_owned_git_on_exit_timeout_and_cancellation
  )
fi

run_platform_tests "${files[@]}"
run_platform_tests "${worktrees[@]}" --nocapture
