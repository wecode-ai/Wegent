#!/usr/bin/env bash

set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
temp_dir="$(mktemp -d)"
trap 'rm -rf "$temp_dir"' EXIT

mkdir -p "$temp_dir/bin" "$temp_dir/registry" "$temp_dir/source"
cat >"$temp_dir/bin/oras" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail

registry_path() {
  printf '%s/%s' "$FAKE_ORAS_REGISTRY" "$(printf '%s' "$1" | tr '/:' '__')"
}

case "$1" in
  manifest)
    test "$2" = "fetch"
    if [[ "$3" == *@sha256:* ]]; then
      test "$4" = --registry-config
      test "$(cat "$5")" = '{"auths":{}}'
    fi
    test -d "$(registry_path "$3")"
    ;;
  pull)
    test "$2" = "--output"
    destination="$3"
    source="$(registry_path "$4")"
    cp "$source"/* "$destination/"
    ;;
  push)
    test "$2" = "--artifact-type"
    reference="$4"
    layer="$5"
    source="${layer%%:*}"
    destination="$(registry_path "$reference")"
    mkdir -p "$destination"
    cp "$source" "$destination/"
    ;;
  *)
    echo "unexpected oras command: $*" >&2
    exit 1
    ;;
esac
EOF
chmod 0755 "$temp_dir/bin/oras"

export PATH="$temp_dir/bin:$PATH"
export FAKE_ORAS_REGISTRY="$temp_dir/registry"

restore_runtime() {
  "$BASH" "$script_dir/restore-macos-e2e-runtime-oci.sh" "$@"
}

source_runtime="$temp_dir/source/wegent-executor"
printf '#!/usr/bin/env bash\nexit 0\n' > "$source_runtime"
chmod 0755 "$source_runtime"

source_reference="ghcr.io/wecode-ai/runtime:source"
head_reference="ghcr.io/wecode-ai/runtime:head"
"$script_dir/publish-macos-e2e-runtime-oci.sh" \
  "$source_runtime" \
  "$source_reference" \
  "$head_reference"

destination="$temp_dir/restored/wegent-executor"
restore_runtime \
  "$destination" \
  wegent-executor \
  ghcr.io/wecode-ai/runtime:missing \
  "$head_reference"

test -x "$destination"
cmp "$source_runtime" "$destination"

printf '#!/usr/bin/env bash\nexit 9\n' > "$destination"
chmod 0755 "$destination"
restore_runtime \
  "$destination" \
  wegent-executor \
  "$source_reference"
grep -Fq 'exit 9' "$destination"

# A missing pinned seed cannot silently fall through to a different head artifact.
pinned_reference="ghcr.io/wecode-ai/runtime@sha256:$(printf 'a%.0s' {1..64})"
if restore_runtime \
  "$temp_dir/missing/wegent-executor" wegent-executor \
  "$pinned_reference" "$source_reference"; then
  echo 'Missing pinned runtime must fail' >&2
  exit 1
fi
"$script_dir/publish-macos-e2e-runtime-oci.sh" "$source_runtime" "$pinned_reference"
restore_runtime \
  "$temp_dir/pinned/wegent-executor" wegent-executor "$pinned_reference"
cmp "$source_runtime" "$temp_dir/pinned/wegent-executor"

# Exercise the actual restore step with only PR-scoped artifacts available.
ruby -ryaml - "$script_dir/../actions/build-wework-macos-e2e/action.yml" > "$temp_dir/restore.sh" <<'RUBY'
steps = YAML.load_file(ARGV.fetch(0)).fetch('runs').fetch('steps')
puts steps.find { |step| step['name'] == 'Restore macOS arm64 runtimes from OCI' }.fetch('run')
RUBY
verify_variant() {
  local level="$1" pr="$2" expected="$3"
  local home="$temp_dir/home-$level-$pr-$expected"
  local restored="$home/.cache/wegent/wework-macos-e2e-runtimes/wegent-executor"
  (
    cd "$script_dir/../.."
    HOME="$home" EXECUTOR_SOURCE_REF="$variant" EXECUTOR_HEAD_REF="$variant-head" \
      INCLUDE_BACKEND=false EXECUTOR_OPT_LEVEL="$level" CACHE_PR_NUMBER="$pr" \
      bash -eu -o pipefail "$temp_dir/restore.sh"
  )
  if [[ "$expected" == missing ]]; then
    test ! -e "$restored"
  else
    grep -Fxq "$expected" "$restored"
  fi
}

variant="ghcr.io/wecode-ai/runtime:variant"
printf 'functional\n' > "$source_runtime"
"$script_dir/publish-macos-e2e-runtime-oci.sh" "$source_runtime" "$variant-opt0-pr-42"
verify_variant 0 42 functional
verify_variant 1 42 missing
printf 'optimized\n' > "$source_runtime"
"$script_dir/publish-macos-e2e-runtime-oci.sh" "$source_runtime" "$variant-opt1-pr-42"
verify_variant 1 42 optimized
verify_variant 1 "" missing
verify_variant 3 42 missing
printf 'release\n' > "$source_runtime"
"$script_dir/publish-macos-e2e-runtime-oci.sh" "$source_runtime" "$variant"
verify_variant 1 42 release

# A new Executor in the same PR can reuse the verified backend. Neither
# another PR nor a different backend input digest may consume that binary.
ruby -ryaml - "$script_dir/../workflows/wework-e2e.yml" > "$temp_dir/publish.sh" <<'RUBY'
steps = YAML.load_file(ARGV.fetch(0)).fetch('jobs').fetch('wework-desktop-memory-e2e').fetch('steps')
puts steps.find { |step| step['name'] == 'Publish verified PR macOS runtimes' }.fetch('run')
RUBY
backend="$temp_dir/source/wegent-backend-rs"
printf 'verified backend\n' > "$backend"
chmod 0755 "$backend"
digest="$(printf 'a%.0s' {1..64})"
(
  cd "$script_dir/../.."
  GITHUB_REPOSITORY_OWNER=WECODE-AI CACHE_PR_NUMBER=42 \
    EXECUTOR_BUILT=false BACKEND_RS_BUILT=true BACKEND_RS_SOURCE_DIGEST="$digest" \
    WEWORK_E2E_BACKEND_RS_BIN="$backend" bash -eu -o pipefail "$temp_dir/publish.sh"
)
verify_backend() {
  local pr="$1" source="$2" expected="$3"
  local home="$temp_dir/backend-$pr-$source"
  local restored="$home/.cache/wegent/wework-macos-e2e-runtimes/wegent-backend-rs"
  (
    cd "$script_dir/../.."
    HOME="$home" INCLUDE_BACKEND=true CACHE_PR_NUMBER="$pr" EXECUTOR_OPT_LEVEL=3 \
      EXECUTOR_SOURCE_REF="$variant" EXECUTOR_HEAD_REF="$variant-head" \
      BACKEND_SOURCE_REF="ghcr.io/wecode-ai/wegent-wework-macos-e2e-runtime:backend-rs-v1-$source" \
      BACKEND_HEAD_REF="ghcr.io/wecode-ai/runtime:backend-new-head" \
      bash -eu -o pipefail "$temp_dir/restore.sh"
  )
  if [[ "$expected" == missing ]]; then
    test ! -e "$restored"
  else
    test -x "$restored"
    cmp "$backend" "$restored"
  fi
}
verify_backend 42 "$digest" hit
verify_backend 43 "$digest" missing
verify_backend "" "$digest" missing
verify_backend 42 "$(printf 'b%.0s' {1..64})" missing

echo "macOS E2E OCI runtime tests passed"
