#!/usr/bin/env ruby

require "yaml"
require "tmpdir"
require "fileutils"
require "open3"
require "json"
require "digest"

root = File.expand_path("../..", __dir__)
workflows = File.join(root, ".github/workflows")
jobs = YAML.safe_load(File.read(File.join(workflows, "e2e-tests.yml"))).fetch("jobs")
producer = jobs.fetch("build-backend-rs-e2e-runtime")
delivery_job = jobs.fetch("verify-backend-delivery-image")
summary = jobs.fetch("platform-e2e-summary").fetch("steps").first.fetch("env")
%w[pull_request merge_group schedule workflow_dispatch].each do |event|
  [false, true].repeated_permutation(4) do |platform, desktop, delivery, draft|
    values = {
      "github.event_name" => event,
      "github.event.pull_request.draft" => draft,
      "needs.changes.outputs.platform_e2e" => platform.to_s,
      "needs.changes.outputs.wework_desktop_e2e" => desktop.to_s,
      "needs.changes.outputs.backend_delivery_image" => delivery.to_s
    }
    evaluate = lambda do |expression|
      expression = expression.delete_prefix("${{ ").delete_suffix(" }}")
      values.each { |key, value| expression = expression.gsub(key, value.inspect) }
      eval(expression)
    end
    runtime_required = (platform || desktop) && (event != "pull_request" || !draft)
    delivery_required = delivery && (event != "pull_request" || !draft)
    [
      [producer.fetch("if"), runtime_required],
      [summary.fetch("RUN_BACKEND_RUNTIME"), runtime_required],
      [delivery_job.fetch("if"), delivery_required],
      [summary.fetch("RUN_DELIVERY"), delivery_required]
    ].each do |expression, expected|
      unless evaluate.call(expression) == expected
        raise "Backend job selection differs for event=#{event}, platform=#{platform}, desktop=#{desktop}, delivery=#{delivery}, draft=#{draft}: #{expression}"
      end
    end
  end
end
steps = producer.fetch("steps")
step = ->(name) { steps.find { |candidate| candidate["name"] == name }.fetch("run") }
digest = steps.find { |candidate| candidate["id"] == "runtime" }
  .fetch("env").fetch("SOURCE_DIGEST")

recipe = ".github/runtime-images/backend-rs-e2e.Dockerfile"
%W[backend-rs/*/Cargo.toml backend-rs/*/build.rs backend-rs/*/src/** backend-rs/src/task_export_docx/templates/thumbnail.jpeg shared/rust/** shared/assets/codex-models/** shared/assets/calendars/** shared/protocol/wework_space_tools_v2.json shared/data/collaboration-team.sql packages/smart-app-sdk/wegent.js wework/resources/bundled-plugins/wework-personal/.agents/plugins/marketplace.json backend-rs/be-server/examples/** backend-rs/migrations/** #{recipe} .github/runtime-images/backend-rs-builder.Dockerfile].each do |input|
  raise "Backend Rust runtime digest omits #{input}" unless digest.include?("'#{input}'")
end

# Compile-time migration assets must exist at the same relative paths inside the
# builder. Check the actual include paths against its COPY instructions.
builder = File.read(File.join(root, ".github/runtime-images/backend-rs-builder.Dockerfile"))
unless builder.include?("COPY shared/assets/codex-models /source/shared/assets/codex-models") &&
  builder.include?("rsync -rlp --checksum --delete /source/shared/ /workspace/shared/")
  raise "Backend Rust builder omits the embedded Codex model catalogs"
end
{
  ".github/runtime-images/backend-rs-builder.Dockerfile" => "/workspace",
  "docker/backend/Dockerfile" => "/app"
}.each do |path, workspace|
  content = File.read(File.join(root, path))
  signals = "shared/rust"
  signal_root = workspace == "/workspace" ? "/source" : workspace
  signal_copy = "COPY #{signals} #{signal_root}/#{signals}"
  unless content.include?(signal_copy) && content.index(signal_copy) < content.rindex("cargo build")
    raise "#{path} must copy the shared Rust protocol before compiling the server"
  end
  %w[shared/assets/calendars shared/assets/codex-models shared/data/builtin-connector-apps.json shared/protocol/wework_space_tools_v2.json shared/data/collaboration-team.sql packages/smart-app-sdk/wegent.js].each do |asset|
    copy = "COPY #{asset} #{workspace}/#{asset}"
    unless content.include?(copy) && content.index(copy) < content.index("cargo build")
      raise "#{path} must copy #{asset} before compiling shared crates"
    end
  end
end
source_copy = builder.lines
  .drop_while { |line| !line.start_with?("FROM ${DEPS_IMAGE} AS build") }
  .join.gsub(/\\\n\s+/, " ").lines
  .find { |line| line.end_with?("backend-rs/ /source/backend-rs/\n") }
raise "Missing backend workspace source copy" unless source_copy
exclusions = source_copy.scan(/--exclude=(\S+)/).flatten
Dir[File.join(root, "backend-rs/be-server/src/migrations/**/*.rs")].each do |source|
  File.read(source).scan(/include_(?:str|bytes)!\(\s*"([^"]+)"/).flatten.each do |path|
    asset = File.expand_path(path, File.dirname(source))
    relative = asset.delete_prefix("#{root}/backend-rs/")
    copied = asset.start_with?("#{root}/backend-rs/") && File.file?(asset) &&
      exclusions.none? { |path| relative == path || relative.start_with?("#{path}/") }
    raise "Backend Rust builder omits embedded asset #{relative}" unless copied
  end
end
%w[wework-e2e.yml ci-cache-warmup.yml].each do |name|
  definition = YAML.safe_load(File.read(File.join(workflows, name)))
  consumers = definition.fetch("jobs").values.flat_map { |job| job.fetch("steps", []) }
    .select { |candidate| candidate["name"] == "Resolve shared Rust E2E runtimes" }
  raise "#{name} must resolve the shared runtime" if consumers.empty?
  consumers.each do |consumer|
    unless consumer.fetch("env").fetch("BACKEND_RS_SOURCE_DIGEST") == digest
      raise "#{name} uses a different Backend Rust image cache key from the producer"
    end
  end
end

# Execute the actual workflow steps with process-boundary fixtures. These are
# workflow unit tests, not substitutes for the CI's real storage/desktop E2E.
Dir.mktmpdir("backend-rs-runtime-contract") do |directory|
  FileUtils.mkdir_p(File.join(directory, File.dirname(recipe)))
  FileUtils.cp(File.join(root, recipe), File.join(directory, recipe))
  %w[.github/runtime-images/backend-rs-builder.Dockerfile .github/ci/rust-toolchain
    .github/scripts/ci-prebuilt-images.mjs .github/scripts/resolve-ci-image.mjs backend-rs/Cargo.toml backend-rs/Cargo.lock
    .github/scripts/resolve-backend-rs-e2e-dependencies.sh .github/scripts/runtime-artifact.mjs
    shared/data/builtin-connector-apps.json shared/protocol/wework_space_tools_v2.json shared/data/collaboration-team.sql packages/smart-app-sdk/wegent.js
    wework/resources/bundled-plugins/wework-personal/.agents/plugins/marketplace.json
    backend-rs/be-server/Cargo.toml backend-rs/src/task_export_docx/templates/thumbnail.jpeg].each do |input|
    FileUtils.mkdir_p(File.dirname(File.join(directory, input)))
    FileUtils.cp(File.join(root, input), File.join(directory, input))
  end
  %w[backend-rs/backend-config shared/rust shared/assets/calendars shared/assets/codex-models].each do |input|
    FileUtils.mkdir_p(File.dirname(File.join(directory, input)))
    FileUtils.cp_r(File.join(root, input), File.join(directory, input))
  end
  bin = File.join(directory, "bin")
  FileUtils.mkdir_p(bin)
  File.write(File.join(bin, "cargo"), <<~'SH')
    #!/usr/bin/env bash
    set -euo pipefail
    while (($#)); do
      case "$1" in
        --bin) artifact="$CARGO_TARGET_DIR/release/$2"; shift ;;
        --example) artifact="$CARGO_TARGET_DIR/release/examples/$2"; shift ;;
        *) shift; continue ;;
      esac
      mkdir -p "$(dirname "$artifact")"
      printf '#!/bin/sh\nexit 0\n' > "$artifact"
      chmod 0755 "$artifact"
      shift
    done
  SH
  File.write(File.join(bin, "docker"), <<~'SH')
    #!/usr/bin/env bash
    set -euo pipefail
    if [[ "$1" == buildx ]]; then
      shift
      test "$1" = build
    fi
    case "$1" in
      build)
        context="${@: -1}"
        shift
        while (($# > 1)); do
          case "$1" in
            --file) recipe="$2"; shift 2 ;;
            --output) output="${2#type=local,dest=}"; shift 2 ;;
            --tag|--platform|--target|--build-arg|--cache-from|--cache-to) shift 2 ;;
            *) exit 1 ;;
          esac
        done
        test -f "${recipe:?Docker build must use its checked-in recipe}"
        if [[ "$recipe" == .github/runtime-images/backend-rs-builder.Dockerfile ]]; then
          mkdir -p "${output:?The builder must export its runtime}/app"
          for binary in wegent-backend-rs attachment-s3-e2e attachment-hosting-e2e; do
            [[ "$binary" != "${TEST_MISSING_EXPORT:-}" ]] || continue
            printf '#!/bin/sh\n# %s\nexit 0\n' "$binary" > "$output/app/$binary"
            chmod 0755 "$output/app/$binary"
          done
          exit 0
        fi
        mkdir -p "$TEST_IMAGE/app"
        while read -r instruction source destination; do
          [[ "$instruction" == COPY ]] || continue
          cp "$context/$source" "$TEST_IMAGE$destination"
        done < "$recipe"
        ;;
      manifest) [[ "${3-}" == "${TEST_SEED:-missing}" ]] ;;
      push|pull) ;;
      create) echo contract-container ;;
      cp) cp "$TEST_IMAGE/${2#*:/}" "$3" ;;
      rm) touch "$TEST_CLEANUP" ;;
      *) exit 1 ;;
    esac
  SH
  FileUtils.chmod(0755, Dir[File.join(bin, "*")])
  environment = {
    "PATH" => "#{bin}:#{ENV.fetch('PATH')}",
    "GITHUB_REPOSITORY_OWNER" => "example",
    "GITHUB_REF" => "refs/pull/42/merge",
    "CARGO_TARGET_DIR" => File.join(directory, "target"),
    "IMAGE" => "contract-image",
    "TEST_IMAGE" => File.join(directory, "image"),
    "TEST_CLEANUP" => File.join(directory, "cleanup")
  }
  git = lambda do |*arguments|
    output, status = Open3.capture2e("git", *arguments, chdir: directory)
    raise output unless status.success?
    output.strip
  end
  git.call("init", "-q")
  git.call("add", ".")
  git.call("-c", "user.name=CI", "-c", "user.email=ci@example.com", "commit", "-qm", "seed")
  metadata, status = Open3.capture2e(
    "node", ".github/scripts/ci-prebuilt-images.mjs", "backend-rs-deps", "example", chdir: directory
  )
  raise metadata unless status.success?
  seed = YAML.safe_load(metadata).fetch("image")
  environment["BASE_SHA"] = git.call("rev-parse", "HEAD")
  environment["TEST_SEED"] = seed
  seed_selection = lambda do
    output, status = Open3.capture2e(environment, "bash",
      ".github/scripts/resolve-backend-rs-e2e-dependencies.sh", chdir: directory)
    raise output unless status.success?
    output.strip
  end
  raise "Exact seed was not selected" unless seed_selection.call == seed
  # Exercise the real selection path with only an immutable, reviewed seed available.
  inputs = %w[.github/runtime-images/backend-rs-builder.Dockerfile .github/ci/rust-toolchain backend-rs/Cargo.lock]
  key = Digest::SHA256.hexdigest(inputs.map do |path|
    "#{Digest::SHA256.file(File.join(directory, path)).hexdigest}  #{path}\n"
  end.join)
  repository = seed.split(":").first
  pinned = "#{repository}@sha256:#{'a' * 64}"
  reference = "#{repository}:cargo-#{key}"
  environment["TEST_SEED"] = reference
  raise "Unpinned dependency tag was accepted" unless seed_selection.call.empty?
  File.write(File.join(directory, ".github/ci/prebuilt-images.json"), JSON.generate({
    version: 1, images: {reference => {
      image: pinned, platform: "linux/amd64", source_commit: environment.fetch("BASE_SHA"),
      provenance: "https://github.com/example/project/actions/runs/1/job/2"
    }}
  }))
  environment["TEST_SEED"] = pinned
  raise "Reviewed dependency image was not reused" unless seed_selection.call == pinned
  inputs.each do |input|
    path = File.join(directory, input)
    original = File.read(path)
    File.write(path, original + "\n")
    raise "Reused pinned seed after changing #{input}" unless seed_selection.call.empty?
    File.write(path, original)
  end
  environment["TEST_SEED"] = seed
  File.write(File.join(directory, "backend-rs/backend-config/src/cache-test.rs"), "// changed source")
  File.open(File.join(directory, ".github/runtime-images/backend-rs-builder.Dockerfile"), "a") do |file|
    file.puts "# Updated final build stage"
  end
  raise "Compatible base seed was not reused" unless seed_selection.call == seed
  lockfile = File.join(directory, "backend-rs/Cargo.lock")
  original_lock = File.read(lockfile)
  File.write(lockfile, original_lock + "\n# new lock")
  git.call("add", ".")
  git.call("-c", "user.name=CI", "-c", "user.email=ci@example.com", "commit", "-qm", "unpushed prewarm")
  environment["BASE_SHA"] = git.call("rev-parse", "HEAD")
  raise "Older seed with compatible recipe was not reused" unless seed_selection.call == seed
  toolchain = File.join(directory, ".github/ci/rust-toolchain")
  original_toolchain = File.read(toolchain)
  File.write(toolchain, "1.0.0\n")
  raise "Incompatible toolchain seed was selected" unless seed_selection.call.empty?
  File.write(toolchain, original_toolchain)

  run = lambda do |name, success|
    output, status = Open3.capture2e(environment, "bash", "-e", "-o", "pipefail", "-c",
      step.call(name), chdir: directory)
    raise "#{name} exited #{status.exitstatus}:\n#{output}" unless status.success? == success
  end
  environment["TEST_MISSING_EXPORT"] = "attachment-hosting-e2e"
  run.call("Build Backend Rust E2E runtime", false)
  environment.delete("TEST_MISSING_EXPORT")
  run.call("Build Backend Rust E2E runtime", true)
  raise "Local runtime export unexpectedly created an image" if File.exist?(environment.fetch("TEST_IMAGE"))
  run.call("Publish content-addressed Backend Rust E2E image", true)
  FileUtils.rm_rf(File.join(directory, ".ci-artifacts"))
  run.call("Restore content-addressed Backend Rust E2E binary", true)
  artifacts = %w[wegent-backend-rs attachment-s3-e2e attachment-hosting-e2e]
  artifacts.each do |artifact|
    path = File.join(directory, ".ci-artifacts", artifact)
    raise "Runtime restoration lost #{artifact}" unless File.executable?(path) &&
      File.read(path) == "#!/bin/sh\n# #{artifact}\nexit 0\n"
  end
  raise "Cached container was not released" unless File.exist?(environment.fetch("TEST_CLEANUP"))
  artifacts.each do |artifact|
    FileUtils.rm(environment.fetch("TEST_CLEANUP"))
    path = File.join(directory, "image/app", artifact)
    content = File.binread(path)
    FileUtils.rm(path)
    run.call("Restore content-addressed Backend Rust E2E binary", false)
    raise "Failed #{artifact} restore leaked its container" unless File.exist?(
      environment.fetch("TEST_CLEANUP"))
    File.binwrite(path, content)
  end
  run.call("Restore content-addressed Backend Rust E2E binary", true)
  environment["RUNTIME_HEAD_SHA"] = git.call("rev-parse", "HEAD")
  environment["PLATFORM_E2E"] = "false"
  run.call("Describe Backend Rust E2E artifact", true)
  raise "Desktop-only run staged attachments" if File.exist?(File.join(directory, ".ci-artifacts/backend-rs-attachments"))
  environment["PLATFORM_E2E"] = "true"
  run.call("Describe Backend Rust E2E artifact", true)
  {
    ".ci-artifacts" => ["wegent-backend-rs"],
    ".ci-artifacts/backend-rs-attachments" => artifacts.drop(1)
  }.each do |path, binaries|
    manifest = JSON.parse(File.read(File.join(directory, path, "backend-rs-runtime-manifest.json")))
    raise "Wrong runtime artifact inventory" unless manifest.fetch("files").map { |file| file.fetch("name") }.sort == binaries.sort
    output, status = Open3.capture2e(environment, "node", ".github/scripts/runtime-artifact.mjs",
      "verify", path, "backend-rs", environment.fetch("IMAGE"), *binaries, chdir: directory)
    raise output unless status.success?
  end
end

puts "Backend Rust E2E artifact and shared cache-key contract tests passed"
