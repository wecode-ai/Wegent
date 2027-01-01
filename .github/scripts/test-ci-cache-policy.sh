#!/usr/bin/env bash

set -euo pipefail
trap 'printf "CI cache policy tests failed at line %s\n" "$LINENO" >&2' ERR

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
workflow_dir="$script_dir/../workflows"
action_dir="$script_dir/../actions"

fail() {
  printf 'CI cache policy check failed: %s\n' "$1" >&2
  exit 1
}

validate_yaml_steps() {
  local mode="$1"
  local file="$2"

  ruby "$script_dir/lib/validate-ci-cache-policy.rb" "$mode" "$file"
}

assert_step_policy_rejects() {
  local mode="$1"
  local name="$2"
  local fixture="$3"

  if validate_yaml_steps "$mode" <(printf '%s\n' "$fixture"); then
    fail "$name must reject guards inherited from another YAML step"
  fi
}

assert_step_policy_rejects workflow-cache "Workflow cache policy" \
  $'steps: # inline comments are valid YAML\n  - if: github.ref == \'refs/heads/main\'\n    run: true\n  - uses: actions/cache/save@0123456789012345678901234567890123456789'
assert_step_policy_rejects action-cache "Composite action cache policy" \
  $'steps:\n  - if: inputs.save-cache == \'true\'\n    run: true\n  - uses: actions/cache@0123456789012345678901234567890123456789'
assert_step_policy_rejects workflow-cache "Negated workflow cache guard" \
  $'steps:\n  - uses: actions/cache/save@0123456789012345678901234567890123456789\n    if: github.ref != \'refs/heads/main\''
assert_step_policy_rejects action-cache "Disjunctive action cache guard" \
  $'steps:\n  - uses: actions/cache@0123456789012345678901234567890123456789\n    if: inputs.save-cache == \'true\' || github.ref != \'refs/heads/main\''
assert_step_policy_rejects checkout "Checkout credential policy" \
  $'steps:\n  - uses: actions/checkout@0123456789012345678901234567890123456789\n  - run: true\n    with:\n      persist-credentials: false'
assert_step_policy_rejects docker-sha "Docker action SHA policy" \
  $'steps:\n  - uses: "docker/login-action@main"'

assert_warmup_case() {
  local name="$1"
  local expected="$2"
  shift 2

  local actual
  actual="$(GITHUB_OUTPUT=/dev/stdout \
    "$script_dir/classify-ci-cache-warmup.sh" "$@")"
  if [[ "$actual" != "$expected" ]]; then
    printf 'Warmup classifier case failed: %s\nExpected:\n%s\nActual:\n%s\n' \
      "$name" "$expected" "$actual" >&2
    exit 1
  fi
}

warmup_all_false=$(
  cat <<'EOF'
docker=false
executor_rust=false
backend_rs_rust=false
node=false
python=false
wework_target=false
wework_client=false
EOF
)
warmup_all_true="${warmup_all_false//false/true}"
assert_warmup_case "workflow change" "$warmup_all_true" \
  ".github/workflows/ci-cache-warmup.yml"

node_only="${warmup_all_false/node=false/node=true}"
node_and_wework_target="${node_only/wework_target=false/wework_target=true}"
assert_warmup_case "pnpm lock" "$node_and_wework_target" "pnpm-lock.yaml"
for frontend_input in .github/scripts/frontend-e2e-build.mjs \
  .github/scripts/frontend-e2e-build-oci.mjs .github/scripts/restore-frontend-ci-build.mjs \
  .github/scripts/archive-frontend-e2e-build.sh .github/scripts/restore-frontend-e2e-build.sh \
  .github/actions/build-frontend-e2e/action.yml; do
  assert_warmup_case "Frontend complete build: $frontend_input" "$node_only" "$frontend_input"
done
for frontend_input in frontend/next.config.js frontend/public/icon.svg \
  frontend/scripts/prepare-file-viewer-assets.mjs frontend/src/locales/zh.json .npmrc patches/package.patch; do
  assert_warmup_case "Frontend input: $frontend_input" "$node_and_wework_target" "$frontend_input"
done
assert_warmup_case "workspace manifest" "$node_and_wework_target" \
  "pnpm-workspace.yaml"
assert_warmup_case "Wework manifest" "$node_and_wework_target" \
  "wework/package.json"
assert_warmup_case "Wework Electron manifest" "$node_and_wework_target" \
  "wework/electron/package.json"
assert_warmup_case "Wework Electron lock" "$node_and_wework_target" \
  "wework/electron/pnpm-lock.yaml"
assert_warmup_case "Wework source" \
  "${warmup_all_false/wework_target=false/wework_target=true}" \
  "wework/src/main.ts"
for build_input in wework/electron/src/main.ts wework/vite.config.ts \
  docs/en/wework/guide.md docs/zh/wework/guide.md \
  shared/data/builtin-connector-apps.json shared/data/collaboration-team.sql \
  wework/public/icon.svg wework/resources/plugins/skills/SKILL.md \
  wework/harness-runtime/core.ts .github/scripts/wework-windows-e2e-build-key.mjs \
  .github/scripts/wework-core-e2e-transport.mjs \
  .github/scripts/restore-wework-core-e2e-build.sh; do
  assert_warmup_case "Windows build input: $build_input" \
    "${warmup_all_false/wework_target=false/wework_target=true}" "$build_input"
done
assert_warmup_case "Desktop E2E selection does not rebuild packages" \
  "$warmup_all_false" "wework/e2e/desktop/checkpoints.mjs"
client_only="${warmup_all_false/wework_client=false/wework_client=true}"
for mobile_input in wework-mobile/src/domain/chatReducer.ts wework-mobile/src/services/projectWorkPreferences.ts \
  wework-mobile/src/domain/messageActivity wework-mobile/src/domain/messageActivity.mjs \
  wework/e2e/desktop/modules/mobile-local-payload-builders.mjs; do
  assert_warmup_case "Desktop client only: $mobile_input" "$client_only" "$mobile_input"
done
assert_warmup_case "Mobile and desktop changes retain all consumers" \
  "${client_only/wework_target=false/wework_target=true}" \
  wework-mobile/src/domain/chatReducer.ts wework/src/main.ts
assert_warmup_case "Unbundled mobile changes do not rebuild desktop packages" "$warmup_all_false" \
  wework-mobile/src/services/mobileTranscriptTransfer.ts \
  wework-mobile/src/components/ChatComposer.test.tsx wework-mobile/src/domain/chatReducer.test.ts \
  wework-mobile/src/hooks/mobileRuntimeTestFixtures.ts wework-mobile/src/testing/worktreeFixtures.ts
assert_warmup_case "Wework runtime artifact downloader" \
  "${warmup_all_false/wework_target=false/wework_target=true}" \
  ".github/scripts/download-actions-artifact.sh"
assert_warmup_case "Chat Core source" "$node_and_wework_target" \
  "packages/chat-core/src/index.ts"
assert_warmup_case "Collaboration source" "$node_and_wework_target" \
  "packages/collaboration/src/issue-detail/issueTimestamp.ts"
if ! grep -Fq '"packages/**"' \
  "$workflow_dir/ci-cache-warmup.yml"; then
  fail "Collaboration changes must trigger cache warmup"
fi
assert_warmup_case "Claude CLI lock" "$node_and_wework_target" \
  ".github/claude-code-cli/package-lock.json"

python_only="${warmup_all_false/python=false/python=true}"
assert_warmup_case "uv lock" "$python_only" "backend/uv.lock"
assert_warmup_case "knowledge doc converter uv lock" "$python_only" "knowledge_doc_converter/uv.lock"
assert_warmup_case "knowledge runtime uv lock" "$python_only" "knowledge_runtime/uv.lock"

executor_lock="${warmup_all_false/docker=false/docker=true}"
executor_lock="${executor_lock/executor_rust=false/executor_rust=true}"
executor_lock="${executor_lock/wework_target=false/wework_target=true}"
assert_warmup_case "executor lock" "$executor_lock" "executor/Cargo.lock"
backend_rs_lock="${warmup_all_false/wework_target=false/wework_target=true}"
backend_rs_lock="${backend_rs_lock/backend_rs_rust=false/backend_rs_rust=true}"
assert_warmup_case "Backend Rust lock" "$backend_rs_lock" "backend-rs/Cargo.lock"
assert_warmup_case "Backend Rust OCI resolver" "${warmup_all_false/wework_target=false/wework_target=true}" \
  ".github/scripts/resolve-backend-rs-e2e-runtime.sh"
assert_warmup_case "Backend Rust OCI recipe" "${warmup_all_false/wework_target=false/wework_target=true}" \
  ".github/runtime-images/backend-rs-e2e.Dockerfile"
assert_warmup_case "Backend Rust source" "$backend_rs_lock" \
  "backend-rs/be-server/src/hybrid.rs"
assert_warmup_case "Executor source warms desktop sidecar" "$executor_lock" \
  "executor/src/main.rs"
assert_warmup_case "Executor dependency source warms desktop sidecar" "$executor_lock" \
  "executor/vendor/tf-rust-socketio/src/ack_id.rs"
shared_protocol="${warmup_all_false/docker=false/docker=true}"
shared_protocol="${shared_protocol/wework_target=false/wework_target=true}"
assert_warmup_case "Shared protocol warms runtime images and desktop sidecar" "$shared_protocol" \
  "shared/protocol/runtime_task_create_request_v2.schema.json"
for template in shared/data/collaboration-templates.json shared/data/collaboration-templates.en.json; do
  assert_warmup_case "Embedded collaboration templates warm desktop, Executor and Web: $template" \
    "${shared_protocol/node=false/node=true}" "$template"
done

shared_rust="${executor_lock/backend_rs_rust=false/backend_rs_rust=true}"
assert_warmup_case "Shared Rust warms both runtimes" "$shared_rust" \
  "shared/rust/crypto/src/lib.rs"
if ! grep -q '"shared/rust/\*\*"' "$workflow_dir/ci-cache-warmup.yml"; then
  fail "Shared Rust changes must trigger cache warmup"
fi

if ! ruby - "$workflow_dir" "$script_dir/../.." <<'RUBY'
workflow_dir, root = ARGV
templates = %w[shared/data/collaboration-templates.json shared/data/collaboration-templates.en.json]
['ci-cache-warmup.yml', 'wework-e2e.yml', 'e2e-tests.yml'].each do |name|
  File.read(File.join(workflow_dir, name)).scan(/hashFiles\([^)]*\)/).each do |expression|
    next unless expression.include?("'executor/src/")
    abort "#{name} omits vendored Executor dependencies from its source digest" unless expression.include?("'executor/vendor/**'")
    abort "#{name} omits shared Executor protocols from its source digest" unless expression.include?("'shared/protocol/**'")
    templates.each do |path|
      abort "#{name} omits #{path} from its Executor source digest" unless expression.include?("'#{path}'")
    end
  end
end
[
  'docker/executor/Dockerfile',
  'docker/device/Dockerfile',
  'docker/standalone/Dockerfile',
  'frontend/e2e/fixtures/claudecode-executor/Dockerfile'
].each do |name|
  lines = File.readlines(File.join(root, name))
  copy = lines.index { |line| line.start_with?('COPY executor/vendor ') }
  build = lines.index { |line| line.include?('cargo build') }
  abort "#{name} must copy Executor dependencies before compiling" unless copy && build && copy < build
  source = lines.index { |line| line.start_with?('COPY executor/src ') }
  source_build = lines.each_index.find { |index| index > source && lines[index].include?('cargo build') }
  abort "#{name} has no Executor source build" unless source_build
  # The standalone image also copies shared inputs into earlier Web stages.
  stage = lines[0...source].rindex { |line| line.start_with?('FROM ') }
  inputs = lines[stage...source_build]
  ['shared/protocol', *templates].each do |path|
    abort "#{name} must copy #{path} before compiling Executor source" unless inputs.any? { |line| line.start_with?("COPY #{path} ") }
  end
end
RUBY
then
  fail "Executor dependency sources must participate in runtime builds and cache keys"
fi

docker_only="${warmup_all_false/docker=false/docker=true}"
assert_warmup_case "Executor E2E resolver" "$docker_only" \
  ".github/scripts/resolve-executor-e2e-runtime.sh"

assert_executor_runtime_resolution() {
  local name="$1"
  local manifest_fixture="$2"
  local expected_base_digest="$3"
  local temp_dir
  local output_file
  local pinned_base_image
  local expected_runtime_digest

  temp_dir="$(mktemp -d)"
  output_file="$temp_dir/output"
  cat > "$temp_dir/docker" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail

if [[ "$#" -ne 6 ||
  "$1" != "buildx" ||
  "$2" != "imagetools" ||
  "$3" != "inspect" ||
  "$5" != "--format" ||
  "$6" != "{{json .Manifest}}" ]]; then
  printf 'Unexpected docker invocation: %q ' "$@" >&2
  printf '\n' >&2
  exit 1
fi

printf '%s\n' "${DOCKER_MANIFEST_FIXTURE:?}"
EOF
  chmod +x "$temp_dir/docker"

  PATH="$temp_dir:$PATH" \
    BASE_IMAGE="ghcr.io/wecode-ai/base:test" \
    SOURCE_DIGEST="source-digest" \
    GITHUB_REPOSITORY_OWNER="WECODE-AI" \
    GITHUB_OUTPUT="$output_file" \
    DOCKER_MANIFEST_FIXTURE="$manifest_fixture" \
    "$script_dir/resolve-executor-e2e-runtime.sh"

  pinned_base_image="ghcr.io/wecode-ai/base:test@$expected_base_digest"
  expected_runtime_digest="$(
    printf '%s\n%s\n' "source-digest" "$pinned_base_image" |
      sha256sum |
      cut -d ' ' -f 1
  )"
  if ! grep -Fxq "base-image=$pinned_base_image" "$output_file" ||
    ! grep -Fxq \
      "image=ghcr.io/wecode-ai/wegent-e2e-claudecode-executor:$expected_runtime_digest" \
      "$output_file"; then
    printf 'Executor runtime resolution failed: %s\n' "$name" >&2
    cat "$output_file" >&2
    rm -rf "$temp_dir"
    exit 1
  fi
  rm -rf "$temp_dir"
}

assert_executor_runtime_resolution "multi-platform image" \
  '{"digest":"sha256:index","manifests":[{"digest":"sha256:arm64","platform":{"os":"linux","architecture":"arm64"}},{"digest":"sha256:amd64","platform":{"os":"linux","architecture":"amd64"}}]}' \
  "sha256:amd64"
assert_executor_runtime_resolution "single-platform image" \
  '{"digest":"sha256:single","mediaType":"application/vnd.oci.image.manifest.v1+json"}' \
  "sha256:single"

desktop_image="${warmup_all_false/docker=false/docker=true}"
desktop_image="${desktop_image/wework_target=false/wework_target=true}"
assert_warmup_case "Wework desktop image" "$desktop_image" \
  "docker/wework-e2e/desktop.Dockerfile"

pr_workflows=(
  lint.yml
  test.yml
  e2e-tests.yml
  wework-e2e.yml
)

for workflow in "${pr_workflows[@]}"; do
  workflow_path="$workflow_dir/$workflow"

  if grep -q 'uses: actions/cache@' "$workflow_path"; then
    fail "$workflow must not automatically save branch-scoped caches"
  fi

  if grep -A4 'uses: actions/setup-node@' "$workflow_path" |
    grep -Eq '^[[:space:]]+cache:'; then
    fail "$workflow must not use setup-node automatic cache writes"
  fi

  if grep -q 'uses: astral-sh/setup-uv@' "$workflow_path"; then
    fail "$workflow must use the shared read-only Python cache action"
  fi

  if ! validate_yaml_steps workflow-cache "$workflow_path"; then
    fail "$workflow may save explicit caches only from main"
  fi
done

for action_file in "$action_dir"/*/action.yml; do
  if ! validate_yaml_steps action-cache "$action_file"; then
    fail "$action_file must gate cache writes on the save-cache input"
  fi
done

platform_e2e_workflow="$workflow_dir/e2e-tests.yml"
if ! ruby -ryaml - "$platform_e2e_workflow" <<'RUBY'
workflow = YAML.safe_load(File.read(ARGV.fetch(0)), aliases: false)
job = workflow.fetch("jobs").fetch("e2e-tests")
raise "Platform shards must retain their browser container" unless job["container"]

environment = job.fetch("env")
raise "Container Python must be selected explicitly" unless environment["UV_PYTHON"] == "3.11"
raise "Container Python must not use the host tool cache" unless environment["UV_MANAGED_PYTHON"] == "true"

steps = job.fetch("steps")
setup = steps.find { |step| step["uses"] == "./.github/actions/setup-python-uv-cache" }
raise "Container must retain the shared uv cache" unless setup
inputs = setup.fetch("with")
raise "Host Python setup must stay disabled inside the container" unless inputs["setup-python"] == "false"
raise "Container must use the image's uv" unless inputs["setup-uv"] == "false"

prepare = steps.index { |step| step["run"].to_s.match?(/^\s*uv python install\b/) }
dependencies = steps.index { |step| step["run"].to_s.match?(/\buv (?:venv|sync)\b/) }
raise "Container Python must be prepared before dependency environments" unless prepare && dependencies && prepare < dependencies
command = steps.fetch(prepare).fetch("run")
raise "Container Python must verify SSL before network use" unless command.include?("import ssl")
raise "Container Python must install its unversioned commands" unless command.match?(/uv python install\s+--default\b/)
raise "Container Python must be exported for later steps" unless command.include?("GITHUB_PATH") && command.include?("uv python dir --bin")
raise "Container Python must verify command discovery" unless command.include?("command -v python")
RUBY
then
  fail "Platform E2E Python must be owned and verified by the container"
fi

# GitHub expressions are matched literally in workflow source.
# shellcheck disable=SC2016
if ! grep -Fq -- '--shard=${{ matrix.browserShardIndex }}/${{ matrix.shardTotal }}' \
  "$platform_e2e_workflow" ||
  grep -A3 -F 'name: Run Provider-native E2E tests' "$platform_e2e_workflow" |
    grep -Fq 'if: matrix.shardIndex == 4'; then
  fail "Browser and Provider-native E2E coverage must be distributed across the existing platform shards"
fi

if [[ "$(grep -Fc 'name: Prepare Chat Shell tokenizers' \
  "$platform_e2e_workflow")" -ne 2 ]] ||
  [[ "$(grep -Fc '../.github/scripts/prepare-chat-shell-tokenizers.sh' \
    "$platform_e2e_workflow")" -ne 2 ]]; then
  fail "Platform and Executor E2E must provision Chat Shell tokenizers before starting services"
fi

wework_e2e_workflow="$workflow_dir/wework-e2e.yml"
if [[ "$(grep -Fc 'WEWORK_E2E_PARALLEL_CHECKPOINTS: "1"' \
  "$wework_e2e_workflow")" -ne 1 ]] ||
  [[ "$(grep -Fc 'WEWORK_E2E_PARALLEL_CHECKPOINTS: "3"' \
    "$wework_e2e_workflow")" -ne 1 ]] ||
  [[ "$(grep -Fc 'WEWORK_E2E_PARALLEL_CHECKPOINTS: "4"' \
    "$wework_e2e_workflow")" -ne 2 ]] ||
  ! grep -Fq 'name: Restore Rust runtimes and build shared Wework desktop E2E runtime' \
    "$action_dir/build-wework-core-e2e/action.yml"; then
  fail "Linux Wework desktop E2E must use bounded checkpoint parallelism"
fi

warmup_workflow="$workflow_dir/ci-cache-warmup.yml"
if ! grep -q '^  push:$' "$warmup_workflow" ||
  ! grep -A3 '^  push:$' "$warmup_workflow" | grep -q 'main'; then
  fail "CI cache warmup must run after matching changes enter main"
fi

if ! grep -A3 '^  changes:$' "$warmup_workflow" |
  grep -Fq "if: github.ref == 'refs/heads/main'"; then
  fail "CI cache warmup jobs must refuse non-main workflow dispatches"
fi

node_manifests=(
  "frontend/**"
  package.json
  "packages/**"
  pnpm-lock.yaml
  pnpm-workspace.yaml
  "wework/**"
)
for manifest in "${node_manifests[@]}"; do
  if ! grep -Fq -- "- \"$manifest\"" "$warmup_workflow"; then
    fail "CI cache warmup must watch Node workspace manifest $manifest"
  fi
done

python_action="$action_dir/setup-python-uv-cache/action.yml"
# GitHub expressions are matched literally in action source.
# shellcheck disable=SC2016
if ! grep -Fq 'default: "false"' "$python_action" ||
  ! grep -Fq "if: inputs.setup-python == 'true'" "$python_action" ||
  ! grep -Fq "if: inputs.setup-uv == 'true'" "$python_action" ||
  ! grep -Fq "if: inputs.save-cache == 'true'" "$python_action" ||
  ! grep -Fq 'uv-v1-python-${{ inputs.python-version }}' \
    "$python_action"; then
  fail "Python caches must be shared by version and read-only by default"
fi

sccache_action="$action_dir/setup-sccache/action.yml"
# Environment variables are matched literally in action source.
# shellcheck disable=SC2016
if ! grep -Fq 'SCCACHE_BASEDIRS="$GITHUB_WORKSPACE"' "$sccache_action" ||
  ! grep -Fq 'continue-on-error: true' "$sccache_action" ||
  [[ "$(grep -Fc "if: steps.install.outcome == 'success'" \
    "$sccache_action")" -ne 2 ]] ||
  ! grep -Fq "if: steps.install.outcome != 'success'" "$sccache_action" ||
  ! grep -Fq 'continuing without Rust compiler caching' "$sccache_action" ||
  ! grep -Fq 'GitHub Actions cache credentials are unavailable for sccache' \
    "$sccache_action" ||
  ! grep -Fq 'SCCACHE_GHA_VERSION="wegent-sccache-v1-' "$sccache_action" ||
  ! grep -Fq 'SCCACHE_GHA_RW_MODE=READ_ONLY' "$sccache_action" ||
  ! grep -Fq 'refs/heads/main' "$sccache_action"; then
  fail "sccache must degrade safely and allow cache writes only from main"
fi

macos_build_action="$action_dir/build-wework-macos-e2e/action.yml"
macos_build_source="$(cat "$macos_build_action")"
macos_warmup_section="$(
  sed -n \
    '/^  warm-wework-macos-electron:/,/^  prepare-wework-desktop-image:/p' \
    "$warmup_workflow"
)"
if [[ "$macos_warmup_section" != *'name: Warm Wework macOS Electron Build Cache'* ]] ||
  [[ "$macos_warmup_section" != *'runs-on: macos-15'* ]] ||
  [[ "$macos_warmup_section" != *"needs.changes.outputs.wework_target == 'true'"* ]] ||
  [[ "$macos_build_source" != *'uses: ./.github/actions/setup-rust-cache'* ]] ||
  [[ "$macos_build_source" != *'wework-executor-release-target-v1-'* ]] ||
  [[ "$macos_build_source" != *'wework-backend-dev-target-v1-'* ]] ||
  [[ "$macos_build_source" != *'pnpm-store-v2-'* ]] ||
  [[ "$macos_build_source" != *"'wework/electron/pnpm-lock.yaml'"* ]] ||
  [[ "$macos_build_source" != *'executor/target'* ]] ||
  [[ "$macos_build_source" != *'backend-rs/target'* ]] ||
  [[ "$macos_build_source" != *'WEWORK_EXECUTOR_PROFILE: release'* ]] ||
  [[ "$macos_build_source" != *'wework-macos-executor-runtime-v1-'* ]] ||
  [[ "$macos_build_source" != *'wework-macos-backend-rs-runtime-v1-'* ]] ||
  [[ "$macos_build_source" != *'build-macos-e2e-runtimes.sh'* ]] ||
  [[ "$macos_build_source" != *'~/Library/Caches/electron'* ]] ||
  [[ "$macos_build_source" != *'pnpm --filter wework ai:verify:electron:build'* ]]; then
  fail "Wework macOS Electron builds must be prewarmed with the shared build cache"
fi

if grep -R -q 'type=gha' \
  "$workflow_dir/e2e-tests.yml" \
  "$workflow_dir/publish-image.yml" \
  "$workflow_dir/snapshot-image.yml"; then
  fail "Docker BuildKit caches must use GHCR instead of Actions cache storage"
fi

docker_cache_ref='wegent-executor:buildcache-e2e'
if ! grep -Fq "$docker_cache_ref" "$workflow_dir/e2e-tests.yml" ||
  ! grep -Fq "$docker_cache_ref" "$warmup_workflow"; then
  fail "Executor E2E jobs and warmup must use the same Docker cache"
fi

node_action="$action_dir/setup-node-workspace/action.yml"
if ! grep -Fq "if: runner.os != 'Windows'" "$node_action" ||
  ! grep -Fq "if: runner.os == 'Windows' || steps.workspace-cache.outputs.cache-hit != 'true'" "$node_action" ||
  ! grep -Fq 'node-24-pnpm-store-v1-' "$node_action"; then
  fail "Windows must rebuild dependency links from the pnpm store instead of archiving node_modules"
fi
workspace_manifests="hashFiles('pnpm-lock.yaml', 'package.json', 'pnpm-workspace.yaml', 'frontend/package.json', 'wework/package.json', 'packages/*/package.json')"
# GitHub expressions are matched literally in action source.
# shellcheck disable=SC2016
if ! grep -Fq 'node-24-workspace-v2-${{ hashFiles(' "$node_action" ||
  ! grep -Fq "$workspace_manifests" "$node_action" ||
  ! grep -Fq 'frontend/public/fonts' "$node_action" ||
  ! grep -Fq 'default: "false"' "$node_action" ||
  ! grep -Fq "if: inputs.setup-toolchain == 'true'" "$node_action" ||
  grep -Fq 'restore-keys:' "$node_action"; then
  fail "Node dependencies must use an exact, read-only-by-default workspace cache"
fi

# Shell source is matched literally in workflow source.
# shellcheck disable=SC2016
if ! validate_yaml_steps checkout "$warmup_workflow" ||
  ! grep -Fq 'git cat-file -e "$BEFORE_SHA^{commit}"' "$warmup_workflow"; then
  fail "Warmup checkouts must drop credentials and safely handle missing history"
fi

if ! ruby "$script_dir/lib/validate-ci-cache-policy.rb" docker-sha \
  "$warmup_workflow" \
  "$workflow_dir/e2e-tests.yml" \
  "$workflow_dir/wework-e2e.yml"; then
  fail "Docker actions introduced by cache workflows must be pinned by SHA"
fi

claude_cli_manifest=".github/claude-code-cli/package.json"
claude_cli_lock=".github/claude-code-cli/package-lock.json"
claude_cli_key="node-24-local-harness-clis-v2-\${{ hashFiles('$claude_cli_manifest', '$claude_cli_lock') }}"
claude_cli_verify=".github/scripts/verify-local-harness-clis.sh"
if [[ ! -f "$script_dir/../claude-code-cli/package.json" ]] ||
  [[ ! -f "$script_dir/../claude-code-cli/package-lock.json" ]] ||
  [[ ! -x "$script_dir/verify-local-harness-clis.sh" ]] ||
  ! grep -Fq "$claude_cli_key" "$warmup_workflow" ||
  ! grep -Fq "$claude_cli_key" "$workflow_dir/e2e-tests.yml" ||
  ! grep -Fq "$claude_cli_key" "$workflow_dir/wework-e2e.yml" ||
  ! grep -Fq "$claude_cli_verify" "$warmup_workflow" ||
  ! grep -Fq "$claude_cli_verify" "$workflow_dir/e2e-tests.yml" ||
  ! grep -Fq "$claude_cli_verify" "$workflow_dir/wework-e2e.yml" ||
  [[ "$(grep -Fl 'npm ci --prefix .github/claude-code-cli --strict-allow-scripts' \
    "$warmup_workflow" "$workflow_dir/e2e-tests.yml" \
    "$workflow_dir/wework-e2e.yml" | wc -l)" -ne 3 ]] ||
  grep -Eq 'npm install -g .*claude-code' \
    "$warmup_workflow" "$workflow_dir/e2e-tests.yml" \
    "$workflow_dir/wework-e2e.yml"; then
  fail "Local harness CLI caches must use the shared integrity-locked npm graph"
fi

for workflow in "${pr_workflows[@]}" ci-cache-warmup.yml; do
  if ! grep -Fq 'uses: ./.github/actions/setup-node-workspace' \
    "$workflow_dir/$workflow"; then
    fail "$workflow must consume the shared Node workspace cache"
  fi
done

# GitHub expressions are matched literally in workflow source.
# shellcheck disable=SC2016
if ! sed -n '/^  e2e-tests:/,/^  executor-e2e-tests:/p' \
  "$workflow_dir/e2e-tests.yml" |
  grep -F 'image: ${{ needs.prepare-platform-e2e-image.outputs.image }}' \
    >/dev/null ||
  ! sed -n '/^  e2e-tests:/,/^  executor-e2e-tests:/p' \
  "$workflow_dir/e2e-tests.yml" |
    grep -F 'setup-toolchain: "false"' >/dev/null ||
  ! sed -n '/^  e2e-tests:/,/^  executor-e2e-tests:/p' \
  "$workflow_dir/e2e-tests.yml" |
    grep -F 'setup-uv: "false"' >/dev/null ||
  sed -n '/^  e2e-tests:/,/^  executor-e2e-tests:/p' \
    "$workflow_dir/e2e-tests.yml" |
    grep -E 'install-playwright-(browser|system-deps)' >/dev/null; then
  fail "Platform E2E shards must consume the immutable toolchain image without runtime installs"
fi

local_executor_start="$script_dir/start-local-e2e-executor.sh"
# GitHub expressions are matched literally in workflow source.
# shellcheck disable=SC2016
if ! sed -n '/^  executor-e2e-tests:/,/^  platform-e2e-summary:/p' \
  "$workflow_dir/e2e-tests.yml" |
  grep -F 'prepare-platform-e2e-image' >/dev/null ||
  ! sed -n '/^  executor-e2e-tests:/,/^  platform-e2e-summary:/p' \
    "$workflow_dir/e2e-tests.yml" |
    grep -F 'node scripts/prepare-codex-binary.mjs --materialize' >/dev/null ||
  ! sed -n '/^  executor-e2e-tests:/,/^  platform-e2e-summary:/p' \
    "$workflow_dir/e2e-tests.yml" |
    grep -F 'CODEX_BINARY_PATH: ${{ github.workspace }}/wework/resources/binaries/codex/x86_64-unknown-linux-gnu/vendor/x86_64-unknown-linux-musl/bin/codex' \
      >/dev/null ||
  ! grep -F 'test -x "$CODEX_BINARY_PATH"' "$local_executor_start" >/dev/null ||
  ! sed -n '/^  executor-e2e-tests:/,/^  platform-e2e-summary:/p' \
    "$workflow_dir/e2e-tests.yml" |
    grep -F '.github/scripts/start-local-e2e-executor.sh' >/dev/null ||
  ! sed -n '/^  executor-e2e-tests:/,/^  platform-e2e-summary:/p' \
    "$workflow_dir/e2e-tests.yml" |
    grep -F \
    'PLATFORM_E2E_IMAGE: ${{ needs.prepare-platform-e2e-image.outputs.image }}' \
      >/dev/null ||
  ! sed -n '/^  executor-e2e-tests:/,/^  platform-e2e-summary:/p' \
    "$workflow_dir/e2e-tests.yml" |
    grep -F 'docker run --rm' >/dev/null ||
  ! sed -n '/^  executor-e2e-tests:/,/^  platform-e2e-summary:/p' \
    "$workflow_dir/e2e-tests.yml" |
    grep -F -- '--network bridge' >/dev/null ||
  ! sed -n '/^  executor-e2e-tests:/,/^  platform-e2e-summary:/p' \
    "$workflow_dir/e2e-tests.yml" |
    grep -F -- '--add-host wegent-e2e-runner:host-gateway' >/dev/null ||
  ! sed -n '/^  executor-e2e-tests:/,/^  platform-e2e-summary:/p' \
    "$workflow_dir/e2e-tests.yml" |
    grep -F -- \
      '--entrypoint "$container_workspace/.github/scripts/run-isolated-e2e-browser.sh"' \
      >/dev/null ||
  sed -n '/^  executor-e2e-tests:/,/^  platform-e2e-summary:/p' \
    "$workflow_dir/e2e-tests.yml" |
    grep -F -- '--network host' >/dev/null ||
  ! sed -n '/^  executor-e2e-tests:/,/^  platform-e2e-summary:/p' \
    "$workflow_dir/e2e-tests.yml" |
    grep -F -- \
      '--volume "$GITHUB_WORKSPACE:$GITHUB_WORKSPACE"' >/dev/null ||
  ! sed -n '/^  executor-e2e-tests:/,/^  platform-e2e-summary:/p' \
    "$workflow_dir/e2e-tests.yml" |
    grep -F -- \
      '--volume "$GITHUB_WORKSPACE:$container_workspace"' >/dev/null ||
  ! sed -n '/^  executor-e2e-tests:/,/^  platform-e2e-summary:/p' \
    "$workflow_dir/e2e-tests.yml" |
    grep -F 'container_workspace="/__w/$repository_name/$repository_name"' \
      >/dev/null ||
  ! sed -n '/^  executor-e2e-tests:/,/^  platform-e2e-summary:/p' \
    "$workflow_dir/e2e-tests.yml" |
    grep -F -- '--env E2E_BOOTSTRAP_ADMIN_PASSWORD' >/dev/null ||
  ! sed -n '/^  executor-e2e-tests:/,/^  platform-e2e-summary:/p' \
    "$workflow_dir/e2e-tests.yml" |
    grep -F -- '--env E2E_CLAUDE_MODEL_SERVER_URL' >/dev/null ||
  ! sed -n '/^  executor-e2e-tests:/,/^  platform-e2e-summary:/p' \
    "$workflow_dir/e2e-tests.yml" |
    grep -F \
      'E2E_CLAUDE_EXECUTOR_IMAGE: ${{ needs.build-executor-e2e-runtime.outputs.artifact == '\''true'\'' && '\''wegent/e2e-claudecode-executor:latest'\'' || needs.build-executor-e2e-runtime.outputs.image }}' \
      >/dev/null ||
  ! sed -n '/^  executor-e2e-tests:/,/^  platform-e2e-summary:/p' \
    "$workflow_dir/e2e-tests.yml" |
    grep -F -- '--env E2E_CLAUDE_EXECUTOR_IMAGE' >/dev/null ||
  sed -n '/^  executor-e2e-tests:/,/^  platform-e2e-summary:/p' \
    "$workflow_dir/e2e-tests.yml" |
    grep -E 'install-playwright-(browser|system-deps)' >/dev/null ||
  sed -n '/^  executor-e2e-tests:/,/^  platform-e2e-summary:/p' \
    "$workflow_dir/e2e-tests.yml" |
    grep -F 'playwright-chromium-v2-' >/dev/null; then
  fail "Executor E2E must run Playwright from the immutable dependency image"
fi

executor_runtime_download="$(sed -n '/^  executor-e2e-tests:/,/^  platform-e2e-summary:/p' "$workflow_dir/e2e-tests.yml" |
  sed -n '/name: Download Backend Rust E2E runtime/,/name: Restore fork Executor E2E runtime/p')"
# GitHub expressions are matched literally in workflow source.
# shellcheck disable=SC2016
if ! grep -Fq '.github/scripts/download-actions-artifact.sh' <<<"$executor_runtime_download" ||
  ! grep -Fq 'GITHUB_TOKEN: ${{ github.token }}' <<<"$executor_runtime_download" ||
  ! grep -Fq 'executor-e2e-runtime' <<<"$executor_runtime_download" ||
  ! grep -Fq '.ci-artifacts' <<<"$executor_runtime_download" ||
  grep -Fq 'uses: actions/download-artifact@' <<<"$executor_runtime_download" ||
  ! sed -n '/^  executor-e2e-tests:/,/^    needs:/p' "$workflow_dir/e2e-tests.yml" |
    grep -Fq 'actions: read'; then
  fail "Fork Executor E2E must download the complete runtime archive with Actions read permission"
fi

if grep -R -E \
  'install-playwright-(browser|system-deps)|playwright-chromium-v2-' \
  "$workflow_dir/e2e-tests.yml" "$warmup_workflow" >/dev/null; then
  fail "CI workflows must not install or cache Playwright outside dependency images"
fi

if ! grep -Fq 'docker/wework-e2e/browser.Dockerfile' \
  "$workflow_dir/e2e-tests.yml" ||
  ! grep -Fq 'does not match workspace version' \
    "$workflow_dir/e2e-tests.yml"; then
  fail "Platform E2E image preparation must pin and verify the Playwright version"
fi

wework_workflow="$workflow_dir/wework-e2e.yml"
wework_browser_image="$script_dir/../../docker/wework-e2e/browser.Dockerfile"
wework_desktop_image="$script_dir/../../docker/wework-e2e/desktop.Dockerfile"
if ! ruby -ryaml - "$wework_workflow" "$wework_desktop_image" \
  "$action_dir/setup-wework-native-test-dependencies/action.yml" <<'RUBY'
jobs = YAML.load_file(ARGV[0]).fetch('jobs')
core = jobs.fetch('wework-desktop-core-e2e')
commands = core.fetch('steps').map { |step| step.fetch('run', '') }.join("\n")
abort 'Core shards must keep baseline dependencies in the image and use shared native setup' if commands.match?(/install-e2e-apt-packages|apt-get/)
image = File.read(ARGV[1])
%w[file xdg-utils pcmanfm openjdk-21-jre-headless gdb].each do |package|
  abort "Desktop image must install #{package}" unless image.lines.any? { |line| line.strip == "#{package} \\" }
end
%w[gdb pcmanfm].each do |binary|
  abort "Core setup must verify #{binary}" unless commands.include?(binary)
end

cloud_steps = jobs.fetch('wework-desktop-cloud-e2e').fetch('steps')
mailbox = cloud_steps.find { |step| step.fetch('if', '').include?("'stand-in-email'") && step.fetch('run', '').include?('java -version') }
abort 'Cloud mailbox checkpoint must verify Java and keytool from the desktop image' unless mailbox && mailbox.fetch('run').include?('keytool -help')

%w[gnome-keyring libsecret-tools xdotool].each do |package|
  abort "Desktop image must install #{package}" unless image.match?(/apt-get install[^\n]+\b#{Regexp.escape(package)}\b/)
end
abort 'Desktop image must preserve APT repository verification' if image.match?(/trusted=yes|allow-unauthenticated|AllowInsecureRepositories|Verify-Peer=false/)
action = YAML.load_file(ARGV[2]).fetch('runs')
abort 'Native test preparation must be a shared composite action' unless action.fetch('using') == 'composite'
setup_commands = action.fetch('steps').map { |step| step.fetch('run', '') }.join("\n")
abort 'Native setup must use image tools and propagate failures' if setup_commands.match?(/apt-get|install_missing_apt_packages|\|\|\s*true/)
%w[dbus-run-session gnome-keyring-daemon gdbus secret-tool xdotool].each do |binary|
  abort "Native setup must verify #{binary}" unless setup_commands.include?(binary)
end
abort 'Native setup must check command availability' unless setup_commands.include?('command -v "$binary"')
consumers = %w[build-wework-desktop-core-e2e wework-desktop-core-e2e wework-desktop-cloud-e2e wework-desktop-e2e]
consumers.each do |name|
  steps = jobs.fetch(name).fetch('steps')
  checkout = steps.index { |step| step.fetch('uses', '').start_with?('actions/checkout@') }
  preparations = steps.each_index.select { |index| steps[index]['uses'] == './.github/actions/setup-wework-native-test-dependencies' }
  abort "#{name} must prepare native tools immediately after checkout" unless checkout && preparations == [checkout + 1]
  preparation = steps.fetch(preparations.first)
  abort "#{name} must not skip or tolerate failed native preparation" if preparation.key?('if') || preparation.key?('continue-on-error')
end

image_steps = jobs.fetch('changes').fetch('steps')
prerequisite = image_steps.index { |step| step['name'] == 'Require existing E2E images for Fork pull requests' }
buildx = image_steps.index { |step| step['name'] == 'Set up Docker Buildx' }
abort 'Fork image prerequisites must fail before any build setup' unless prerequisite && buildx && prerequisite < buildx
failure = image_steps.fetch(prerequisite)
expected_guard = "github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name != github.repository && (steps.browser-image-check.outputs.exists == 'false' || steps.desktop-image-check.outputs.exists == 'false')"
abort 'Fork image prerequisites must cover both missing images' unless failure['if'] == expected_guard
abort 'Missing Fork images must fail rather than skip tests' unless failure.fetch('run').include?('exit 1') && !failure.key?('continue-on-error')
%w[browser desktop].each do |kind|
  publisher = image_steps.find { |step| step['name'] == "Build and publish Wework #{kind} E2E image" }
  expected = "steps.#{kind}-image-check.outputs.exists == 'false' && (github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository)"
  abort "#{kind} image publication must reject Fork pull requests" unless publisher && publisher['if'] == expected
end
RUBY
then
  fail "Desktop native preparation must preserve the image baseline, real tools and Fork publication boundary"
fi
if ! grep -Fq 'ARG UV_VERSION=0.11.17' "$wework_browser_image" ||
  ! grep -Fq '"https://astral.sh/uv/${UV_VERSION}/install.sh"' \
    "$wework_browser_image" ||
  ! grep -Fq 'uv --version' "$wework_browser_image"; then
  fail "The platform E2E image must provide the pinned uv toolchain"
fi

if ! grep -Fq 'file: docker/wework-e2e/browser.Dockerfile' "$wework_workflow" ||
  ! grep -Fq 'file: docker/wework-e2e/desktop.Dockerfile' "$wework_workflow" ||
  [[ "$(grep -c 'push: true' "$wework_workflow")" -ne 2 ]] ||
  grep -Eq 'playwright (install|install-deps)' \
    "$wework_workflow"; then
  fail "Wework E2E must reuse its image producers and preinstalled Playwright runtime"
fi

if ! ruby -ryaml - "$wework_workflow" "$workflow_dir/plugin-auth-sdk.yml" <<'RUBY'
desktop = YAML.load_file(ARGV[0])['jobs']['wework-desktop-cloud-e2e']['steps']
prepare = desktop.index { |step| step['name'] == 'Prepare real GitHub CLI for account authentication E2E' }
run = desktop.index { |step| step['name'] == 'Run Wework desktop Cloud E2E checkpoints' }
abort 'Account auth E2E must prepare the real gh binary before checkpoints' unless prepare && run && prepare < run
step = desktop[prepare]
abort 'GitHub CLI preparation must be scoped to account auth checkpoints' unless step['if'] == "contains(matrix.segments, 'plugin-account-auth')"
abort 'GitHub CLI preparation must install and verify the real binary' unless step['run'].include?('find_missing_apt_packages gh') && step['run'].include?('gh --version')

native = YAML.load_file(ARGV[1])['jobs']['native']['steps']
prepare = native.index { |item| item['name'] == 'Resolve the native adapter Python interpreter' }
run = native.index { |item| item['name'] == 'Test native transport, OAuth lifecycle, and process cleanup' }
abort 'Native auth tests must pin the uv interpreter before invoking adapters' unless prepare && run && prepare < run && native[prepare]['run'].include?('uv python find') && native[prepare]['run'].include?('WEGENT_TEST_PYTHON=')
RUBY
then
  fail "Plugin auth CI must prepare real executables before its integration tests"
fi

if ! ruby -ryaml - "$wework_workflow" <<'RUBY'
jobs = YAML.load_file(ARGV[0])['jobs']
['wework-desktop-core-e2e', 'wework-desktop-windows-core-e2e'].each do |name|
  steps = jobs.fetch(name).fetch('steps')
  prepare = steps.index { |step| step['name'] == 'Install Electron for native startup and schema verification' }
  run = steps.index { |step| step['name'].match?(/Run (Windows )?Wework desktop Core shard E2E/) }
  abort "#{name} must prepare Electron before native verification" unless prepare && run && prepare < run
  step = steps[prepare]
  ['workbench-mode', 'startup-fault-isolation'].each do |segment|
    abort "#{name} must install Electron for #{segment}" unless step['if'].include?("contains(matrix.segments, '#{segment}')")
  end
  expected_commands = if name == 'wework-desktop-core-e2e'
    [
      'node wework/scripts/prepare-electron.mjs',
      %q{electron_bin="$(node -p "require('./wework/electron/node_modules/electron')")"},
      %q{test -f "$electron_bin" && test -x "$electron_bin"}
    ]
  else
    [
      'pnpm --dir wework prepare:electron',
      %q{pnpm --dir wework/electron exec node -e "require('node:fs').statSync(require('electron'))"}
    ]
  end
  commands = step['run'].lines.map(&:strip).reject(&:empty?)
  abort "#{name} must install and verify the locked Electron toolchain" unless commands == expected_commands
end
RUBY
then
  fail "Native startup and schema E2E must prepare their real Electron toolchain"
fi

if ! grep -Fq 'libmagic1' "$wework_browser_image" ||
  ! grep -Fq 'zstd' \
  "$wework_browser_image" ||
  ! grep -Fq "ldconfig -p | grep -q 'libmagic\\.so\\.1'" \
    "$wework_browser_image" ||
  ! grep -Fq 'zstd --version' "$wework_browser_image"; then
  fail "Browser E2E images must include backend and artifact runtime libraries"
fi

if ! grep -Eq '^ENV IS_SANDBOX=1$' "$wework_desktop_image"; then
  fail "Wework desktop E2E must identify its root container as a Claude Code sandbox"
fi

if ! grep -Fq 'mysql-server' "$wework_desktop_image" ||
  ! grep -Fq 'mysqld --version' "$wework_desktop_image" ||
  ! grep -Fq 'skopeo' "$wework_desktop_image" ||
  ! grep -Fq 'umoci' "$wework_desktop_image"; then
  fail "Wework desktop E2E image must provide MySQL and OCI runtime restoration"
fi

desktop_build_section="$(
  sed -n \
    '/^  build-wework-desktop-core-e2e:/,/^  wework-desktop-core-e2e:/p' \
    "$workflow_dir/wework-e2e.yml"
)"
desktop_build_action="$action_dir/build-wework-core-e2e/action.yml"
memory_build_section="$(
  sed -n \
    '/^  wework-desktop-memory-e2e:/,$p' \
    "$workflow_dir/wework-e2e.yml"
)"
if grep -Fq 'warm-wework-desktop-target:' "$warmup_workflow" ||
  [[ "$desktop_build_section" != *'restore-wework-core-e2e-build-oci.sh'* ]] ||
  [[ "$desktop_build_section" != *'uses: ./.github/actions/build-wework-core-e2e'* ]] ||
  [[ "$desktop_build_section" != *'uses: actions/upload-artifact@v4'* ]] ||
  ! grep -Fq 'RUNTIME_ARTIFACTS:' "$desktop_build_action" ||
  ! grep -Fq 'restore-oci-runtime-binary.sh' "$desktop_build_action" ||
  ! grep -Fq 'ACTIONS_ARTIFACT_WORKFLOW=e2e-tests.yml' "$desktop_build_action" ||
  ! grep -Fq 'ACTIONS_ARTIFACT_HEAD_SHA="$RUNTIME_HEAD_SHA"' "$desktop_build_action" ||
  ! grep -Fq 'executor=(executor executor-e2e-binary' "$desktop_build_action" ||
  ! grep -Fq 'executor-e2e-binary wegent-executor' "$desktop_build_action" ||
  ! grep -Fq 'backend-rs-e2e-runtime wegent-backend-rs' "$desktop_build_action" ||
  ! grep -Fq 'WEWORK_E2E_PREBUILT_EXECUTOR_PATH' "$desktop_build_action" ||
  ! grep -Fq 'pnpm --filter wework ai:verify:electron:build' \
    "$desktop_build_action" ||
  ! grep -Fq 'warm-wework-desktop-core-e2e-build:' "$warmup_workflow" ||
  ! grep -Fq 'uses: ./.github/actions/build-wework-core-e2e' \
    "$warmup_workflow" ||
  ! grep -Fq 'publish-wework-core-e2e-build-oci.sh' "$warmup_workflow" ||
  [[ "$macos_build_source" != *'WEWORK_EXECUTOR_PROFILE: release'* ]] ||
  [[ "$macos_build_source" != *'wework-macos-executor-runtime-v1-'* ]] ||
  [[ "$macos_build_source" != *'wework-macos-backend-rs-runtime-v1-'* ]] ||
  [[ "$macos_build_source" != *'build-macos-e2e-runtimes.sh'* ]] ||
  [[ "$macos_build_source" != *'node .github/scripts/macos-e2e-build.mjs restore'* ]] ||
  [[ "$macos_build_source" != *'restore-wework-macos-e2e-build.sh'* ]] ||
  [[ "$macos_build_source" != *'archive-wework-macos-e2e-build.sh'* ]] ||
  [[ "$memory_build_section" != *'node wework/e2e/desktop/run-checkpoints.mjs'* ]] ||
  ! grep -Fq 'Archive and publish shared macOS Wework E2E build' "$macos_build_action" ||
  ! grep -Fq 'strip --strip-debug' \
    "$script_dir/archive-wework-core-e2e-build.sh"; then
  fail "Wework desktop builds must reuse content-addressed artifacts and shared Rust runtimes"
fi

node --test "$script_dir/runtime-artifact.test.mjs"
node --test "$script_dir/builtin-plugin-staging.test.mjs"
node --test "$script_dir/wework-core-e2e-transport.test.mjs"
node --test "$script_dir/frontend-e2e-build.test.mjs"
node --test "$script_dir/macos-e2e-build.test.mjs"
node --test "$script_dir/ci-prebuilt-images.test.mjs"
node --test "$script_dir/resolve-ci-image.test.mjs"
ruby "$script_dir/test-backend-rs-e2e-runtime.rb"
bash "$script_dir/test-wework-core-e2e-runtimes.sh"

bash "$script_dir/test-build-macos-e2e-runtimes.sh"
bash "$script_dir/test-macos-e2e-runtime-oci.sh"
node --test "$script_dir/macos-e2e-source-digest.test.mjs"
bash "$script_dir/test-wework-macos-e2e-build.sh"
bash "$script_dir/test-wework-core-e2e-build-oci.sh"
bash "$script_dir/test-restore-executor-e2e-runtime.sh"
bash "$script_dir/test-restore-oci-runtime-binary.sh"
bash "$script_dir/test-configure-sccache.sh"
bash "$script_dir/test-rust-cache.sh"
bash "$script_dir/test-download-actions-artifact.sh"

printf 'CI cache policy tests passed\n'
