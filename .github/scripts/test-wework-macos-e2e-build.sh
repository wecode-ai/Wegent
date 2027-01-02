#!/usr/bin/env bash

set -euo pipefail
trap 'printf "macOS E2E build contract failed at line %s\n" "$LINENO" >&2' ERR

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

ruby -ryaml - "$script_dir/../workflows" <<'RUBY'
workflow_dir = ARGV.fetch(0)
{
  'wework-e2e.yml' => 'wework-desktop-memory-e2e',
  'ci-cache-warmup.yml' => 'warm-wework-macos-electron'
}.each do |workflow, job|
  resolver_id = 'macos-source'
  caller = YAML.load_file(File.join(workflow_dir, workflow)).fetch('jobs').fetch(job)
  abort "#{workflow}: macOS runner baselines differ" unless caller.fetch('runs-on') == 'macos-15'
  abort "#{workflow}: missing shared build action" unless caller.fetch('steps').any? { |step| step['uses'] == './.github/actions/build-wework-macos-e2e' }
  steps = YAML.load_file(File.join(workflow_dir, '../actions/build-wework-macos-e2e/action.yml')).fetch('runs').fetch('steps')
  resolver_index = steps.index { |step| step['id'] == resolver_id }
  abort "#{workflow}: missing early source digest resolver" unless resolver_index
  resolver = steps.fetch(resolver_index)
  {'executor' => 'executor_digest', 'backend-rs' => 'backend_digest'}.each do |component, variable|
    command = "$(node .github/scripts/macos-e2e-source-digest.mjs #{component})"
    abort "#{workflow}: source hashing must use the tracked-input helper" unless resolver.fetch('run').include?(%Q{#{variable}="#{command}"})
    abort "#{workflow}: source digest is not exported" unless resolver.fetch('run').include?(%Q{echo "#{component}=$#{variable}" >> "$GITHUB_OUTPUT"})
  end
  steps.each_with_index do |step, index|
    if index < resolver_index && (step['uses'] || '').include?('cache')
      abort "#{workflow}: source hashing must precede dependency restoration"
    end
    abort "#{workflow}: workspace source globbing can time out" if step.to_s.match?(/hashFiles\([^)]*src\/\*\*/)
  end
  {
    'executor' => 'executor',
    'Rust backend' => 'backend-rs'
  }.each do |runtime, output|
    step = steps.find { |item| item['name'] == "Restore macOS arm64 #{runtime} runtime" }
    reference = "${{ steps.#{resolver_id}.outputs.#{output} }}"
    abort "#{workflow}: runtime cache must reuse the source digest" unless step.fetch('with').fetch('key').end_with?(reference)
    oci_steps = steps.select { |item| item['name'].match?(/macOS arm64 runtimes (from|to) OCI/) }
    variable = runtime == 'executor' ? 'EXECUTOR_SOURCE_REF' : 'BACKEND_SOURCE_REF'
    abort "#{workflow}: OCI runtimes must reuse the cache source digest" unless oci_steps.all? { |item| item.fetch('env').fetch(variable).end_with?(reference) }
  end
  build = steps.find { |item| item['name'].match?(/(Resolve|Publish) shared macOS Wework E2E build/) }
  {'EXECUTOR_SOURCE_DIGEST' => 'executor', 'BACKEND_RS_SOURCE_DIGEST' => 'backend-rs'}.each do |variable, output|
    reference = "${{ steps.#{resolver_id}.outputs.#{output} }}"
    abort "#{workflow}: shared build must reuse the runtime source digest" unless build.fetch('env').fetch(variable) == reference
  end
end
RUBY

temp_dir="$(mktemp -d)"
trap 'rm -rf "$temp_dir"' EXIT

artifact_dir="$temp_dir/artifacts"
app_bundle="$temp_dir/WeWork.app"
backend_rs="$temp_dir/wegent-backend-rs"
mkdir -p \
  "$app_bundle/Contents/MacOS" \
  "$app_bundle/Contents/Resources/bin" \
  "$app_bundle/Contents/Resources/codex/vendor/aarch64-apple-darwin/bin"
printf 'app\n' >"$app_bundle/Contents/MacOS/WeWork"
printf 'executor\n' >"$app_bundle/Contents/Resources/bin/wegent-executor"
printf 'codex\n' \
  >"$app_bundle/Contents/Resources/codex/vendor/aarch64-apple-darwin/bin/codex"
printf 'backend\n' >"$backend_rs"
chmod 0755 \
  "$app_bundle/Contents/MacOS/WeWork" \
  "$app_bundle/Contents/Resources/bin/wegent-executor" \
  "$app_bundle/Contents/Resources/codex/vendor/aarch64-apple-darwin/bin/codex" \
  "$backend_rs"

WEWORK_E2E_ELECTRON_PACKAGE_DIR="$app_bundle" \
WEWORK_E2E_BACKEND_RS_BUILD_BIN="$backend_rs" \
  "$script_dir/archive-wework-macos-e2e-build.sh" "$artifact_dir"
test -s "$artifact_dir/wework-macos-e2e-build.tar.zst"
"$script_dir/restore-wework-macos-e2e-build.sh" "$artifact_dir"
cmp \
  "$app_bundle/Contents/MacOS/WeWork" \
  "$artifact_dir/wework-macos-e2e-build/WeWork.app/Contents/MacOS/WeWork"
cmp "$backend_rs" "$artifact_dir/wework-macos-e2e-build/wegent-backend-rs"

repo="$temp_dir/repo"
mkdir -p \
  "$repo/.github/scripts" \
  "$repo/packages/chat-core" \
  "$repo/packages/collaboration" \
  "$repo/wework/e2e" \
  "$repo/wework/src"
cp \
  "$script_dir/archive-wework-macos-e2e-build.sh" \
  "$script_dir/build-macos-e2e-runtimes.sh" \
  "$script_dir/run-with-resource-logging.mjs" \
  "$script_dir/runner-process-disk.mjs" \
  "$script_dir/resolve-wework-macos-e2e-build-ref.sh" \
  "$repo/.github/scripts/"
printf 'source\n' >"$repo/wework/src/app.ts"
printf 'scenario\n' >"$repo/wework/e2e/scenario.mjs"
printf '{}\n' >"$repo/package.json"
printf 'lock\n' >"$repo/pnpm-lock.yaml"
printf 'packages:\n' >"$repo/pnpm-workspace.yaml"
(
  cd "$repo"
  git init -q
  git add .
)

resolve_reference() {
  (
    cd "$repo"
    GITHUB_OUTPUT="$temp_dir/output" \
      .github/scripts/resolve-wework-macos-e2e-build-ref.sh \
      wecode-ai \
      executor-source \
      backend-source
  )
  sed -n 's/^reference=//p' "$temp_dir/output" | tail -1
}

reference_before="$(resolve_reference)"
printf 'changed scenario\n' >"$repo/wework/e2e/scenario.mjs"
(cd "$repo" && git add wework/e2e/scenario.mjs)
reference_after_e2e="$(resolve_reference)"
test "$reference_before" = "$reference_after_e2e"

printf 'changed source\n' >"$repo/wework/src/app.ts"
(cd "$repo" && git add wework/src/app.ts)
reference_after_source="$(resolve_reference)"
test "$reference_before" != "$reference_after_source"

printf 'shared issue UI\n' >"$repo/packages/collaboration/issue.ts"
(cd "$repo" && git add packages/collaboration/issue.ts)
reference_after_collaboration="$(resolve_reference)"
test "$reference_after_source" != "$reference_after_collaboration"

printf 'changed shared issue UI\n' >"$repo/packages/collaboration/issue.ts"
(cd "$repo" && git add packages/collaboration/issue.ts)
test "$reference_after_collaboration" != "$(resolve_reference)"

mkdir -p "$repo/packages/process-explorer" "$repo/patches"
printf 'process explorer\n' >"$repo/packages/process-explorer/index.ts"
(cd "$repo" && git add packages/process-explorer/index.ts)
reference_after_explorer="$(resolve_reference)"
test "$reference_after_collaboration" != "$reference_after_explorer"
printf 'dependency patch\n' >"$repo/patches/runtime.patch"
(cd "$repo" && git add patches/runtime.patch)
test "$reference_after_explorer" != "$(resolve_reference)"

reference_before_template_data="$(resolve_reference)"
mkdir -p "$repo/shared/data"
printf '{"name":"template"}\n' >"$repo/shared/data/collaboration-templates.json"
(cd "$repo" && git add shared/data/collaboration-templates.json)
reference_after_template_data="$(resolve_reference)"
if [[ "$reference_before_template_data" == "$reference_after_template_data" ]]; then
  echo 'Shared template data must invalidate the complete macOS App key' >&2
  exit 1
fi
printf '{"name":"changed template"}\n' >"$repo/shared/data/collaboration-templates.json"
(cd "$repo" && git add shared/data/collaboration-templates.json)
test "$reference_after_template_data" != "$(resolve_reference)"

(
  cd "$repo"
  GITHUB_OUTPUT=/dev/stdout \
    /bin/bash .github/scripts/resolve-wework-macos-e2e-build-ref.sh \
    WECODE-AI \
    executor-source \
    backend-source
) | grep -Fq 'ghcr.io/wecode-ai/wegent-wework-macos-e2e-runtime:app-v1-'

ruby -ryaml - "$script_dir/../actions/build-wework-macos-e2e/action.yml" >"$temp_dir/build.sh" <<'RUBY'
steps = YAML.load_file(ARGV.fetch(0)).fetch('runs').fetch('steps')
# Run the actual build steps in order. Snapshot the runtime locally at the cache
# upload boundary so a subsequent Cargo failure cannot hide an ordering bug.
steps.each do |step|
  if %w[native native-backend package].include?(step['id'])
    puts %q{if grep -Fxq 'build-backend=true' "$GITHUB_OUTPUT"; then} if step['id'] == 'native-backend'
    puts '('
    puts step.fetch('run').sub('$HOME/.cache/wegent/wework-macos-e2e-runtimes', '$TEST_RUNTIME_ROOT')
    puts ')'
    puts 'fi' if step['id'] == 'native-backend'
  end
  if step['id'] == 'native'
    puts 'if [[ "$TRUNCATE_EXECUTOR" == true ]]; then : > "$TEST_RUNTIME_ROOT/wegent-executor"; fi'
  end
  if step['id'] == 'verify-executor-runtime'
    puts 'if [[ "$DEFER_BACKEND" == true ]]; then'
    puts step.fetch('run').sub('$HOME/.cache/wegent/wework-macos-e2e-runtimes', '$TEST_RUNTIME_ROOT')
    puts 'fi'
  end
  if step['name'] == 'Save macOS arm64 executor runtime'
    puts <<~'SH'
      if [[ "$DEFER_BACKEND" == true ]]; then
        cp "$TEST_RUNTIME_ROOT/wegent-executor" "$TEST_RUNTIME_ROOT/saved-executor"
        echo save >> "$BUILD_EVENTS"
        test -s "$TEST_RUNTIME_ROOT/saved-executor"
        test -x "$TEST_RUNTIME_ROOT/saved-executor"
      fi
    SH
  end
end
RUBY

mkdir -p "$repo/bin"
cat >"$repo/bin/cargo" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
if [[ "$*" == *"backend-rs/Cargo.toml"* ]]; then
  echo backend >> "$BUILD_EVENTS"
  if [[ "$DEFER_BACKEND" == true ]]; then
    test -x "$TEST_RUNTIME_ROOT/saved-executor"
    cmp "$TEST_RUNTIME_ROOT/wegent-executor" "$TEST_RUNTIME_ROOT/saved-executor"
  fi
  if ((FAIL_BACKEND)); then exit 1; fi
  output="$CARGO_TARGET_DIR/debug/wegent-backend-rs"
  mkdir -p "$(dirname "$output")"
  printf '#!/bin/sh\nexit 0\n' > "$output"
  chmod +x "$output"
  exit 0
fi
echo executor >> "$BUILD_EVENTS"
if [[ "$INCLUDE_BACKEND" == true ]]; then
  [[ "$*" == *"--features antigravity-desktop-e2e"* ]]
else
  [[ "$*" == *"--config profile.release.package.wegent-executor.opt-level=$EXECUTOR_OPT_LEVEL" ]]
fi
if [[ "$EXPECT_WARM" == true || "$EXECUTOR_OPT_LEVEL" != 0 ]]; then
  test -z "${CARGO_PROFILE_RELEASE_OPT_LEVEL:-}"
else
  test "$CARGO_PROFILE_RELEASE_OPT_LEVEL" = "$EXECUTOR_OPT_LEVEL"
fi
if ((FAIL_RUNTIME_BUILD)); then exit "$FAIL_RUNTIME_BUILD"; fi
output="$CARGO_TARGET_DIR/aarch64-apple-darwin/release/wegent-executor"
mkdir -p "$(dirname "$output")"
printf '#!/bin/sh\nexit 0\n' > "$output"
chmod +x "$output"
EOF
cat >"$repo/bin/pnpm" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
if [[ "$*" == *install* ]]; then exit "${FAIL_DEPENDENCIES:-0}"; fi
echo package >> "$BUILD_EVENTS"
test -x "$WEWORK_E2E_PREBUILT_EXECUTOR_PATH"
if [[ "$INCLUDE_BACKEND" == true ]]; then
  test -x "$TEST_RUNTIME_ROOT/wegent-backend-rs"
else
  test ! -e "$TEST_RUNTIME_ROOT/wegent-backend-rs"
fi
app="wework/electron/release/WeWork-darwin-arm64/WeWork.app/Contents"
mkdir -p "$app/MacOS" "$app/Resources/bin"
for binary in "$app/MacOS/WeWork" "$app/Resources/bin/wegent-executor"; do
  printf '#!/bin/sh\nexit 0\n' > "$binary"
  chmod +x "$binary"
done
EOF
chmod +x "$repo/.github/scripts/build-macos-e2e-runtimes.sh" "$repo/bin/pnpm" "$repo/bin/cargo"

verify_build() {
  local include_backend="$1" fail_runtime="$2" fail_install="$3" expected="$4" opt_level="${5:-3}"
  local warm="${6:-false}" restored="${7:-false}" matched="${8:-}" fail_backend="${9:-0}"
  local primary=target-current defer_backend="$include_backend"
  if [[ "$restored" == true ]]; then primary=""; defer_backend=false; fi
  local truncate="${TRUNCATE_EXECUTOR:-false}"
  local case_id="$truncate-$include_backend-$fail_runtime-$fail_install-$opt_level-$warm-$restored-$matched-$fail_backend"
  local events="$temp_dir/build-$case_id.events" status=0
  touch "$events" "$temp_dir/output-$case_id"
  if [[ "$restored" == true ]]; then
    mkdir -p "$temp_dir/runtime-$case_id"
    cp "$repo/bin/cargo" "$temp_dir/runtime-$case_id/wegent-executor"
  fi
  (
    cd "$repo"
    PATH="$repo/bin:$PATH" TEST_RUNTIME_ROOT="$temp_dir/runtime-$case_id" \
      BUILD_EVENTS="$events" INCLUDE_BACKEND="$include_backend" GITHUB_OUTPUT="$temp_dir/output-$case_id" \
      EXECUTOR_OPT_LEVEL="$opt_level" EXPECT_WARM="$warm" \
      EXECUTOR_PRIMARY="$primary" EXECUTOR_MATCH="$matched" BACKEND_PRIMARY="" BACKEND_MATCH="" \
      WEWORK_EXECUTOR_TARGET_DIR="$temp_dir/target-$case_id" \
      WEWORK_BACKEND_RS_TARGET_DIR="$temp_dir/backend-$case_id" \
      TRUNCATE_EXECUTOR="$truncate" DEFER_BACKEND="$defer_backend" FAIL_BACKEND="$fail_backend" \
      FAIL_RUNTIME_BUILD="$fail_runtime" FAIL_DEPENDENCIES="$fail_install" \
      bash -e -o pipefail "$temp_dir/build.sh"
  ) || status=$?
  if [[ "$truncate" == true ]]; then
    test "$status" -ne 0
    test ! -e "$temp_dir/runtime-$case_id/saved-executor"
  else
    test "$status" -eq "$((fail_install || fail_runtime || fail_backend))"
  fi
  test "$(cat "$events")" = "$expected"
  if [[ "$restored" == true ]]; then
    test ! -s "$temp_dir/output-$case_id"
  elif [[ "$status" == 0 ]]; then
    grep -Fxq "executor-opt-level=$opt_level" "$temp_dir/output-$case_id"
    if [[ "$warm" == true ]]; then
      ! grep -Fxq 'save-executor-target=true' "$temp_dir/output-$case_id" || exit 1
    else
      grep -Fxq 'save-executor-target=true' "$temp_dir/output-$case_id"
    fi
  fi
}

TRUNCATE_EXECUTOR=true verify_build true 0 0 executor
verify_build true 0 0 $'executor\nsave\nbackend' 3 false false "" 1
verify_build true 0 0 $'executor\nsave\nbackend\npackage'
verify_build true 0 0 $'backend\npackage' 3 false true
verify_build true 1 0 executor
verify_build false 0 0 $'executor\npackage' 0
verify_build false 0 0 $'executor\npackage' 1
verify_build false 0 0 $'executor\npackage' 1 true false target-current
verify_build false 0 0 $'executor\npackage' 0 true false target-current-run-42-1
verify_build false 0 0 $'executor\npackage' 0 false false target-other-run-42-1
verify_build false 0 0 package 0 false true
verify_build false 1 0 executor 1
verify_build false 0 1 executor 0

echo "Wework macOS E2E build tests passed"
