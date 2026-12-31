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
  "$repo/.github/actions/build-wework-macos-e2e" \
  "$repo/.github/scripts" \
  "$repo/packages/chat-core" \
  "$repo/packages/collaboration" \
  "$repo/wework/e2e" \
  "$repo/wework/src"
cp "$script_dir/../actions/build-wework-macos-e2e/sccache.sh" "$repo/.github/actions/build-wework-macos-e2e/"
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

for language in en zh; do
  manual="docs/$language/wework"
  mkdir -p "$repo/$manual"
  before="$(resolve_reference)"
  printf 'packaged help\n' >"$repo/$manual/guide.md"
  (cd "$repo" && git add "$manual")
  test "$before" != "$(resolve_reference)"
done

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
build = steps.find { |step| step['name'] == 'Build Wework Electron E2E application' }.fetch('run')
prepare = steps.find { |step| step['name'] == 'Build native runtimes and install dependencies' }.fetch('run')
puts "(set -e\n#{prepare}\n) || exit $?".sub('$HOME/.cache/wegent/wework-macos-e2e-runtimes', '$TEST_RUNTIME_ROOT')
puts build.sub('$HOME/.cache/wegent/wework-macos-e2e-runtimes', '$TEST_RUNTIME_ROOT')
RUBY

mkdir -p "$repo/bin"
# Ubuntu's coreutils dispatcher rejects /bin/echo when invoked as sccache.
cat >"$repo/bin/sccache" <<'EOF'
#!/bin/sh
printf '%s\n' "$*"
EOF
cat >"$repo/bin/cargo" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
if [[ "$*" == *"--bin wegent-backend-rs"* ]]; then
  test "$INCLUDE_BACKEND" = true
  test "$CARGO_INCREMENTAL" = 0
  test -z "$CC$CXX"
  output="$CARGO_TARGET_DIR/debug/wegent-backend-rs"
else
  echo executor >> "$BUILD_EVENTS"
  [[ "$*" == *"--features antigravity-desktop-e2e"* ]]
  [[ "$*" != *'profile.release.lto='* ]]
  [[ "$*" == *"--config profile.release.package.wegent-executor.opt-level=$EXPECTED_LEVEL"* ]]
  test "$CARGO_INCREMENTAL" = 0
  test -z "$CC$CXX"
  test "${RUSTC_WRAPPER##*/}" = sccache.sh
  # The parent wrapper echoes the arguments it would pass to rustc.
  export CARGO_PRIMARY_PACKAGE=1
  test "$(CARGO_PKG_NAME=wegent-executor "$RUSTC_WRAPPER" cc -c source.c)" = "cc -c source.c"
  test "$(CARGO_PKG_NAME=wegent-executor "$RUSTC_WRAPPER" c++ -c source.cc)" = "c++ -c source.cc"
  primary="$(CARGO_PKG_NAME=wegent-executor "$RUSTC_WRAPPER" rustc)"
  if [[ "$EXPECTED_LEVEL" == 3 ]]; then
    test "$primary" = "rustc -C lto=off -C incremental=$CARGO_TARGET_DIR/aarch64-apple-darwin/release/incremental"
  else
    test "$primary" = "rustc -C lto=off"
  fi
  test "$(CARGO_PKG_NAME=dependency "$RUSTC_WRAPPER" rustc)" = rustc
  unset CARGO_PRIMARY_PACKAGE
  test "$(CARGO_PKG_NAME=wegent-executor "$RUSTC_WRAPPER" rustc)" = rustc
  if [[ "$WARM_EXECUTOR_TARGET" == true || "$EXPECTED_LEVEL" != 0 ]]; then
    test -z "${CARGO_PROFILE_RELEASE_OPT_LEVEL:-}"
  else
    test "$CARGO_PROFILE_RELEASE_OPT_LEVEL" = 0
  fi
  output="$CARGO_TARGET_DIR/aarch64-apple-darwin/release/wegent-executor"
fi
if ((FAIL_RUNTIME_BUILD)); then exit "$FAIL_RUNTIME_BUILD"; fi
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
chmod +x "$repo/.github/scripts/build-macos-e2e-runtimes.sh" "$repo/bin/pnpm" "$repo/bin/cargo" "$repo/bin/sccache"

verify_build() {
  local include_backend="$1" fail_runtime="$2" fail_install="$3" expected="$4" opt_level="${5:-3}"
  local cache="${6:-cold}" restored="${7:-false}" expected_level="${8:-$opt_level}"
  local case_id="$include_backend-$fail_runtime-$fail_install-$opt_level-$cache-$restored"
  local warm=false incremental=false
  if [[ "$cache" != cold ]]; then warm=true; fi
  if [[ "$cache" == incremental ]]; then incremental=true; fi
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
      EXECUTOR_OPT_LEVEL="$opt_level" WARM_EXECUTOR_TARGET="$warm" WARM_EXECUTOR_INCREMENTAL="$incremental" \
      CI=true CARGO_INCREMENTAL=0 RUSTC_WRAPPER=sccache CC= CXX= EXPECTED_LEVEL="$expected_level" \
      WEWORK_BACKEND_RS_TARGET_DIR="$temp_dir/backend-$case_id" \
      WEWORK_EXECUTOR_TARGET_DIR="$temp_dir/target-$case_id" \
      FAIL_RUNTIME_BUILD="$fail_runtime" FAIL_DEPENDENCIES="$fail_install" \
      bash -e -o pipefail "$temp_dir/build.sh"
  ) || status=$?
  test "$status" -eq "$((fail_install || fail_runtime))"
  test "$(cat "$events")" = "$expected"
  if [[ "$restored" == true ]]; then
    test ! -s "$temp_dir/output-$case_id"
  elif [[ "$status" == 0 ]]; then
    grep -Fxq "executor-opt-level=$expected_level" "$temp_dir/output-$case_id"
  fi
}

verify_build true 0 0 $'executor\npackage'
verify_build true 1 0 executor
verify_build true 0 0 package 3 cold true
verify_build false 0 0 $'executor\npackage' 0
verify_build false 0 0 $'executor\npackage' 0 dependencies
verify_build false 0 0 $'executor\npackage' 1
verify_build false 0 0 $'executor\npackage' 1 dependencies
verify_build false 0 0 $'executor\npackage' 1 incremental false 3
verify_build false 0 0 package 0 cold true
verify_build false 1 0 executor 1
verify_build false 1 0 executor 1 incremental false 3
verify_build false 0 1 executor 0

echo "Wework macOS E2E build tests passed"
