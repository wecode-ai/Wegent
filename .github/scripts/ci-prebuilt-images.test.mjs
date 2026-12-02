import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { prebuiltImage } from "./ci-prebuilt-images.mjs";
import { runtimeArtifact } from "./runtime-artifact.mjs";

const root = new URL("../../", import.meta.url);
const pinnedBase = `ghcr.io/example/base@sha256:${"a".repeat(64)}`;

test("Executor dependency stubs match internal crate targets", () => {
  for (const directory of ["executor/crates", "shared/rust"]) {
    for (const entry of readdirSync(new URL(`${directory}/`, root), {
      withFileTypes: true,
    })) {
      if (!entry.isDirectory()) continue;
      const crate = new URL(`${directory}/${entry.name}/`, root);
      const manifest = new URL("Cargo.toml", crate);
      if (!existsSync(manifest)) continue;
      const message = `${directory}/${entry.name}: update the Executor dependency stubs for this crate layout`;
      const content = readFileSync(manifest, "utf8");
      assert(existsSync(new URL("src/lib.rs", crate)), message);
      assert.doesNotMatch(content, /^\s*\[\s*\[\s*bin\s*\]\s*\]/m, message);
      const sections = content.split(/^[ \t]*\[/m);
      const packageSection =
        sections.find((section) => /^\s*package\s*\]/.test(section)) ?? "";
      const build = packageSection
        .match(/^[ \t]*build\s*=\s*([^\n#]+)/m)?.[1]
        .trim();
      assert(!build || build === "false", message);
      const forbiddenTargets = build === "false"
        ? ["src/main.rs", "src/bin"]
        : ["build.rs", "src/main.rs", "src/bin"];
      for (const target of forbiddenTargets) {
        assert(!existsSync(new URL(target, crate)), `${message} (${target})`);
      }
      const librarySection =
        sections.find((section) => /^\s*lib\s*\]/.test(section)) ?? "";
      const libPath = librarySection.match(
        /^[ \t]*path\s*=\s*["']([^"']+)["']/m,
      )?.[1];
      assert(!libPath || libPath === "src/lib.rs", message);
    }
  }
});

test("dependency keys follow build inputs and survive application-only changes", () => {
  const directory = mkdtempSync(join(tmpdir(), "wegent-ci-images-"));
  try {
    for (const input of [
      ".github/ci/rust-toolchain",
      ".github/runtime-images/backend-rs-builder.Dockerfile",
      "frontend/e2e/fixtures/claudecode-executor/Dockerfile",
      "executor/Cargo.toml",
      "executor/Cargo.lock",
      "executor/crates",
      "executor/vendor",
      "shared/rust",
      "shared/assets",
      "sdk/plugin-creator",
      "sdk/plugin-auth",
      "backend-rs/Cargo.toml",
      "backend-rs/Cargo.lock",
      "backend-rs/be-server/Cargo.toml",
      "backend-rs/src/task_export_docx/templates/thumbnail.jpeg",
      "backend-rs/backend-config",
    ]) {
      mkdirSync(dirname(join(directory, input)), { recursive: true });
      cpSync(new URL(input, root), join(directory, input), { recursive: true });
    }
    const key = (kind = "executor-deps", base = pinnedBase) =>
      prebuiltImage(kind, "Example", base, directory).image;
    const executor = key();
    const backend = key("backend-rs-deps");
    mkdirSync(join(directory, "executor/src"), { recursive: true });
    writeFileSync(
      join(directory, "executor/src/new.rs"),
      "application changes",
    );
    assert.equal(key(), executor);
    mkdirSync(join(directory, "backend-rs/be-server/src"), { recursive: true });
    writeFileSync(
      join(directory, "backend-rs/be-server/src/main.rs"),
      "application changes",
    );
    assert.equal(key("backend-rs-deps"), backend);
    const librarySource = join(directory, "backend-rs/backend-config/src/lib.rs");
    const originalLibrarySource = readFileSync(librarySource, "utf8");
    writeFileSync(librarySource, `${originalLibrarySource}\n// Changed library\n`);
    assert.notEqual(key("backend-rs-deps"), backend);
    writeFileSync(librarySource, originalLibrarySource);
    const sharedSource = join(directory, "shared/rust/crypto/src/lib.rs");
    const originalSource = readFileSync(sharedSource, "utf8");
    writeFileSync(
      sharedSource,
      `${originalSource}\n// Changed shared algorithm\n`,
    );
    assert.equal(
      key(),
      executor,
      "Shared implementation changes must reuse third-party dependencies",
    );
    assert.notEqual(key("backend-rs-deps"), backend);
    writeFileSync(sharedSource, originalSource);
    for (const input of [
      "shared/assets/calendars/china-workdays.json",
      "shared/assets/calendars/LICENSE.chinesecalendar",
    ]) {
      const source = join(directory, input);
      const original = readFileSync(source, "utf8");
      writeFileSync(source, `${original}\nChanged calendar build input\n`);
      assert.equal(key(), executor, input);
      assert.notEqual(key("backend-rs-deps"), backend, input);
      writeFileSync(source, original);
    }
    for (const input of [
      "shared/assets/codex-models/openai.json",
      "shared/assets/codexDiscoveryInstructions.md",
      "sdk/plugin-auth/tool.py",
      "sdk/plugin-creator/SKILL.md",
    ]) {
      const source = join(directory, input);
      const original = readFileSync(source, "utf8");
      writeFileSync(source, `${original}\nChanged embedded build input\n`);
      assert.equal(
        key(),
        executor,
        `${input} is compiled in the real-source stage`,
      );
      assert.equal(key("backend-rs-deps"), backend);
      writeFileSync(source, original);
    }
    const manifest = join(directory, "executor/crates/task-store/Cargo.toml");
    const originalManifest = readFileSync(manifest, "utf8");
    writeFileSync(manifest, `${originalManifest}\n# Changed manifest\n`);
    assert.notEqual(key(), executor);
    writeFileSync(manifest, originalManifest);
    writeFileSync(
      join(directory, "executor/Cargo.lock"),
      "changed dependencies",
    );
    assert.notEqual(key(), executor);
    assert.equal(key("backend-rs-deps"), backend);
    writeFileSync(join(directory, ".github/ci/rust-toolchain"), "1.99.2");
    assert.notEqual(key("backend-rs-deps"), backend);
    assert.notEqual(
      key(),
      key("executor-deps", pinnedBase.replace(/a{64}$/, "b".repeat(64))),
    );
    assert.throws(() => key("executor-deps", "base:latest"), /immutable/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

function workflow(name) {
  return JSON.parse(
    execFileSync(
      "ruby",
      [
        "-ryaml",
        "-rjson",
        "-e",
        "puts JSON.generate(YAML.load_file(ARGV[0]))",
        `.github/workflows/${name}.yml`,
      ],
      { cwd: root, encoding: "utf8" },
    ),
  );
}

test("publication normalizes registry caches and manual seeds cannot overwrite shared caches", () => {
  const directory = mkdtempSync(join(tmpdir(), "wegent-ci-publisher-"));
  try {
    const docker = join(directory, "docker");
    writeFileSync(
      docker,
      '#!/usr/bin/env bash\nset -euo pipefail\nprintf "%s\\n" "$*" >> "$TEST_DOCKER_LOG"\nif [[ "$1 $2" == "buildx imagetools" ]]; then exit 1; fi\n',
    );
    chmodSync(docker, 0o755);
    for (const [component, ref] of [
      ["executor", "refs/heads/main"],
      ["executor", "refs/heads/topic"],
      ["backend-rs", "refs/heads/main"],
      ["backend-rs", "refs/heads/topic"],
    ]) {
      const cache = component === "executor"
        ? "ghcr.io/example/wegent-executor:buildcache-e2e"
        : "ghcr.io/example/wegent-backend-rs-e2e:buildcache";
      const log = join(
        directory,
        component + "-" + (ref.endsWith("main") ? "main.log" : "manual.log"),
      );
      const result = spawnSync(
        "bash",
        [".github/scripts/publish-ci-prebuild.sh", component],
        {
          cwd: root,
          env: {
            ...process.env,
            PATH: `${directory}:${process.env.PATH}`,
            GITHUB_REPOSITORY_OWNER: "Example",
            GITHUB_REPOSITORY: "Example/Wegent",
            GITHUB_REF: ref,
            BASE_IMAGE: pinnedBase,
            RUNTIME_IMAGE: "ghcr.io/example/runtime:test",
            EXECUTOR_BUILD_CACHE:
              "ghcr.io/Example/wegent-executor:buildcache-e2e",
            TEST_DOCKER_LOG: log,
          },
          encoding: "utf8",
        },
      );
      assert.equal(result.status, 0, result.stderr);
      const calls = readFileSync(log, "utf8").split("\n");
      const builds = calls.filter((line) => line.startsWith("buildx build "));
      assert.equal(builds.length, 2);
      for (const [index, build] of builds.entries()) {
        assert.ok(
          build.includes(
            "--cache-from type=registry,ref=" + cache,
          ),
        );
        assert.equal(
          build.includes("--cache-to"),
          ref === "refs/heads/main" && (component === "executor" || index === 0),
        );
      }
      assert.equal(calls.filter((line) => line.startsWith("push ")).length, 2);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("fork and trusted PRs reuse image hits and export cold fork binaries before images", () => {
  const producer = workflow("e2e-tests").jobs["build-executor-e2e-runtime"];
  const transport = producer.steps.find((step) => step.id === "transport");
  assert.equal(
    producer.outputs.artifact,
    "${{ steps.transport.outputs.artifact }}",
  );
  assert.equal(
    producer.steps.find((step) => step.name === "Upload Executor E2E binary")
      .if,
    undefined,
  );
  const restore = producer.steps.find(
    (step) => step.id === "executor-pr-cache",
  );
  const publish = producer.steps.find(
    (step) => step.name === "Publish same-PR Executor binary",
  );
  const check = producer.steps.find((step) => step.id === "image-check");
  assert.ok(
    check.env.CACHE_PR_NUMBER.includes(
      "pull_request.head.repo.full_name == github.repository",
    ),
  );
  assert.ok(check.run.includes("binary-amd64-v1-$digest-pr-$CACHE_PR_NUMBER"));
  assert.ok(check.run.includes('sha256sum < "$manifest"'));
  assert.equal(restore.if, "steps.image-check.outputs.cache-ref != ''");
  assert.equal(restore.env.CACHE_REF, publish.env.CACHE_REF);
  for (const artifact of ["true", "false"]) {
    for (const exists of ["true", "false"]) {
      for (const pinned of [true, false]) {
        const directory = mkdtempSync(
          join(tmpdir(), "executor-image-transport-"),
        );
        const output = join(directory, "output");
        const result = spawnSync("bash", ["-e", "-c", transport.run], {
          encoding: "utf8",
          env: {
            ...process.env,
            FORK_ARTIFACT: artifact,
            IMAGE: pinned
              ? `ghcr.io/example/executor@sha256:${"a".repeat(64)}`
              : "ghcr.io/example/executor:source",
            GITHUB_OUTPUT: output,
          },
        });
        assert.equal(result.status, 0, result.stderr);
        const archive = artifact === "true" && !pinned;
        assert.equal(readFileSync(output, "utf8"), `artifact=${archive}\n`);
        rmSync(directory, { recursive: true, force: true });
        const steps = {
          access: { outputs: { artifact } },
          "image-check": { outputs: { exists } },
          transport: { outputs: { artifact: String(archive) } },
          "executor-pr-cache": { outputs: { "cache-hit": "" } },
        };
        const enabled = (name) => {
          const step = producer.steps.find((item) => item.name === name);
          assert.ok(step, name);
          return step.if
            ? runInNewContext(
                step.if
                  .replaceAll("steps.image-check", 'steps["image-check"]')
                  .replaceAll(
                    "steps.executor-pr-cache.outputs.cache-hit",
                    'steps["executor-pr-cache"].outputs["cache-hit"]',
                  ),
                { steps },
              )
            : true;
        };
        assert.equal(
          enabled("Check content-addressed Executor E2E image"),
          true,
        );
        for (const name of [
          "Build fork Executor E2E binary",
          "Build fork Executor E2E image",
          "Verify fork Executor image matches exported binary",
        ]) {
          assert.equal(enabled(name), artifact === "true" && exists !== "true");
        }
        assert.equal(
          enabled("Build and publish Executor E2E image"),
          artifact !== "true" && exists !== "true",
        );
        assert.equal(
          enabled("Restore published Executor runtime"),
          exists === "true",
        );
        assert.equal(
          enabled("Extract Executor binary"),
          artifact !== "true" || exists === "true",
        );
        assert.equal(enabled("Archive fork Executor E2E runtime"), archive);
        for (let part = 0; part < 4; part++) {
          assert.equal(
            enabled(`Upload fork Executor E2E runtime part ${part}`),
            archive,
          );
        }
        assert.equal(enabled("Log in to GHCR"), artifact !== "true");
        if (exists === "true" && artifact === "false") {
          steps["executor-pr-cache"].outputs["cache-hit"] = "true";
          assert.equal(enabled("Restore published Executor runtime"), false);
          assert.equal(enabled("Extract Executor binary"), false);
        }
      }
    }
  }
});

test("Executor dependency misses select a source-only build and hits select the published image", () => {
  const producer = workflow("e2e-tests").jobs["build-executor-e2e-runtime"];
  const resolve = producer.steps.find((step) => step.id === "dependencies");
  const directory = mkdtempSync(join(tmpdir(), "executor-dependencies-"));
  try {
    const docker = join(directory, "docker");
    writeFileSync(
      docker,
      '#!/usr/bin/env bash\n[[ "$1 $2" == "manifest inspect" && "$3" == "$TEST_SEED" ]]\n',
    );
    chmodSync(docker, 0o755);
    const image = prebuiltImage(
      "executor-deps",
      "example",
      pinnedBase,
    ).restoreImage;
    const output = join(directory, "output");
    for (const seed of ["", image]) {
      writeFileSync(output, "");
      const result = spawnSync("bash", ["-e", "-c", resolve.run], {
        cwd: root,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${directory}:${process.env.PATH}`,
          GITHUB_REPOSITORY_OWNER: "example",
          GITHUB_OUTPUT: output,
          BASE_IMAGE: pinnedBase,
          TEST_SEED: seed,
        },
      });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(
        readFileSync(output, "utf8"),
        `image=${seed || "builder-sources"}\n`,
      );
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("new Executor builds yield a binary when registry readback is unavailable", () => {
  const producer = workflow("e2e-tests").jobs["build-executor-e2e-runtime"];
  const build = producer.steps.find(
    (step) => step.name === "Build and publish Executor E2E image",
  );
  assert.equal(build.with.push, true);
  assert.equal(build.with.load, true);
  const extract = producer.steps.find(
    (step) => step.name === "Extract Executor binary",
  );
  const forkBinary = producer.steps.find(
    (step) => step.name === "Build fork Executor E2E binary",
  );
  const forkImage = producer.steps.find(
    (step) => step.name === "Build fork Executor E2E image",
  );
  assert.equal(forkBinary.with.target, "executor-binary");
  assert.equal(
    forkBinary.with.outputs,
    "type=local,dest=executor/target/release",
  );
  for (const input of ["file", "context", "build-args", "cache-from"]) {
    assert.equal(forkBinary.with[input], forkImage.with[input]);
  }
  assert.equal(forkImage.with.target, "runtime-from-binary");
  assert.equal(
    forkImage.with["build-contexts"],
    "executor-binary-context=executor/target/release",
  );
  assert.equal(forkImage.with.load, true);
  const dockerfile = readFileSync(new URL(forkBinary.with.file, root), "utf8");
  const stages = dockerfile.split(/^FROM /m).slice(1);
  const stage = (name) => {
    const value = stages.find((part) =>
      part.split("\n")[0].endsWith(" AS " + name),
    );
    assert.ok(value, name);
    return value;
  };
  assert.match(
    stage("executor-binary"),
    /COPY --from=builder .*\/wegent-executor \/wegent-executor/,
  );
  assert.match(
    stage("runtime-from-binary"),
    /^runtime-base AS runtime-from-binary\n/,
  );
  assert.match(
    stage("runtime-from-binary"),
    /COPY --from=executor-binary-context \/wegent-executor \/app\/executor/,
  );
  assert.doesNotMatch(
    stage("runtime-from-binary"),
    /--from=builder|cargo build/,
  );
  const verify = producer.steps.find(
    (step) =>
      step.name === "Verify fork Executor image matches exported binary",
  );
  assert.match(verify.run, /verify-executor-e2e-image\.sh/);
  assert.match(verify.run, /executor\/target\/release/);
  const handoff = [
    "Build fork Executor E2E binary",
    "Describe Executor E2E artifact",
    "Upload Executor E2E binary",
    "Build fork Executor E2E image",
    "Verify fork Executor image matches exported binary",
    "Archive fork Executor E2E runtime",
    ...Array.from(
      { length: 4 },
      (_, part) => `Upload fork Executor E2E runtime part ${part}`,
    ),
  ];
  assert.deepEqual(
    producer.steps
      .map((step) => step.name)
      .filter((name) => handoff.includes(name)),
    handoff,
  );
  const directory = mkdtempSync(join(tmpdir(), "executor-local-export-"));
  try {
    const docker = join(directory, "docker");
    writeFileSync(
      docker,
      `#!${process.execPath}
import { appendFileSync, writeFileSync } from 'node:fs'
const args = process.argv.slice(2)
appendFileSync(process.env.TEST_DOCKER_LOG, JSON.stringify(args) + '\\n')
if (args[0] === 'pull') process.exit(37)
if (args[0] === 'create') {
  if (args[1] !== process.env.EXECUTOR_E2E_IMAGE) process.exit(38)
  console.log('built-container')
} else if (args[0] === 'cp') {
  if (process.env.TEST_COPY_FAILURE) process.exit(39)
  writeFileSync(args.at(-1), 'built-executor')
} else if (args[0] !== 'rm') process.exit(40)
`,
    );
    chmodSync(docker, 0o755);
    const log = join(directory, "docker.log");
    for (const copyFailure of ["", "true"]) {
      writeFileSync(log, "");
      const result = spawnSync(
        "bash",
        ["--noprofile", "--norc", "-e", "-c", extract.run],
        {
          cwd: directory,
          encoding: "utf8",
          env: {
            ...process.env,
            PATH: `${directory}:${process.env.PATH}`,
            EXECUTOR_E2E_IMAGE: "ghcr.io/example/executor:new-build",
            TEST_DOCKER_LOG: log,
            TEST_COPY_FAILURE: copyFailure,
          },
        },
      );
      assert.equal(result.status, copyFailure ? 39 : 0, result.stderr);
      const calls = readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .map(JSON.parse);
      assert.deepEqual(
        calls.map((args) => args[0]),
        ["create", "cp", "rm"],
      );
      assert.deepEqual(calls[1], [
        "cp",
        "built-container:/app/executor",
        "executor/target/release/wegent-executor",
      ]);
      assert.equal(
        readFileSync(
          join(directory, "executor/target/release/wegent-executor"),
          "utf8",
        ),
        "built-executor",
      );
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("Fork Executor consumers do not require a registry login for public images", () => {
  const consumer = workflow("e2e-tests").jobs["executor-e2e-tests"];
  const login = consumer.steps.find((step) => step.name === "Log in to GHCR");
  const enabled = (eventName, headRepository) =>
    login.if === undefined ||
    runInNewContext(login.if, {
      github: {
        event_name: eventName,
        repository: "wecode-ai/Wegent",
        event: {
          pull_request: { head: { repo: { full_name: headRepository } } },
        },
      },
    });
  assert.equal(enabled("pull_request", "fork-owner/Wegent"), false);
  assert.equal(enabled("pull_request", "wecode-ai/Wegent"), true);
  assert.equal(enabled("workflow_dispatch"), true);
  assert.equal(enabled("merge_group"), true);
});

test("Executor consumers pull public pins anonymously and propagate either image pull failure", () => {
  const consumer = workflow("e2e-tests").jobs["executor-e2e-tests"];
  const pull = consumer.steps.find((step) => step.name === "Pull E2E images");
  const verification = consumer.steps.find((step) =>
    step.name.startsWith("Verify Executor E2E image against"),
  );
  assert.equal(verification.if, undefined);
  assert.match(verification.run, /verify-executor-e2e-image\.sh/);
  const binary = consumer.steps.find(
    (step) => step.name === "Download Executor E2E binary",
  );
  assert.match(binary.run, /runtime-artifact\.mjs verify/);

  const directory = mkdtempSync(join(tmpdir(), "executor-image-pull-"));
  try {
    const docker = join(directory, "docker");
    writeFileSync(
      docker,
      `#!${process.execPath}
import { appendFileSync, readFileSync } from 'node:fs'
const args = process.argv.slice(2)
const config = args[0] === '--config' ? args[1] : undefined
appendFileSync(process.env.TEST_DOCKER_LOG, JSON.stringify({ args, config: config ? JSON.parse(readFileSync(config + '/config.json')) : undefined }) + '\\n')
const image = args.at(-1)
if (image.includes(process.env.TEST_PULL_FAILURE || 'no-failure')) process.exit(37)
`,
    );
    chmodSync(docker, 0o755);
    const log = join(directory, "docker.log");
    const run = (archive, pinned, failure = "") => {
      writeFileSync(log, "");
      // Host shell startup files must not put the real Docker ahead of this fixture.
      const result = spawnSync(
        "bash",
        ["--noprofile", "--norc", "-e", "-c", pull.run],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            PATH: `${directory}:${process.env.PATH}`,
            TMPDIR: directory,
            PLATFORM_E2E_IMAGE: "ghcr.io/example/platform:source",
            EXECUTOR_E2E_IMAGE: pinned
              ? pinnedBase
              : "ghcr.io/example/executor:source",
            USE_EXECUTOR_ARTIFACT: String(archive),
            TEST_DOCKER_LOG: log,
            TEST_PULL_FAILURE: failure,
          },
        },
      );
      assert.equal(result.status, failure ? 37 : 0, result.stderr);
      const calls = readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .map(JSON.parse);
      for (const call of calls) {
        if (call.args[0] === "--config") {
          assert.deepEqual(call.config, { auths: {} });
          assert.equal(
            existsSync(call.args[1]),
            false,
            "anonymous config must be removed",
          );
        }
      }
      return calls;
    };
    for (const archive of [false, true]) {
      for (const pinned of [false, true]) {
        const calls = run(archive, pinned);
        assert.equal(calls.length, archive ? 1 : 2);
        assert.deepEqual(
          calls.find((call) => call.args.at(-1).includes("platform")).args,
          ["pull", "ghcr.io/example/platform:source"],
        );
        if (!archive) {
          const executor = calls.find(
            (call) => !call.args.at(-1).includes("platform"),
          );
          assert.equal(executor.args[0], pinned ? "--config" : "pull");
        }
      }
    }
    run(false, true, "platform");
    run(false, true, "base");
    run(false, false, "executor");
    run(true, true, "platform");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("Executor image payload must match the same-head runtime manifest and always cleans up", () => {
  const directory = mkdtempSync(join(tmpdir(), "executor-image-verify-"));
  try {
    const bin = join(directory, "bin");
    const scratch = join(directory, "scratch");
    const artifact = join(directory, "artifact");
    for (const path of [bin, scratch, artifact]) mkdirSync(path);
    const expected = join(artifact, "wegent-executor");
    const corrupt = join(directory, "corrupt");
    writeFileSync(expected, "same-head executable bytes");
    writeFileSync(corrupt, "different image payload");
    const head = "b".repeat(40);
    runtimeArtifact(
      "create",
      artifact,
      "executor",
      pinnedBase,
      ["wegent-executor"],
      head,
    );
    const log = join(directory, "docker.log");
    const docker = join(bin, "docker");
    writeFileSync(
      docker,
      `#!${process.execPath}
import { appendFileSync, copyFileSync } from 'node:fs'
const args = process.argv.slice(2)
appendFileSync(process.env.TEST_DOCKER_LOG, JSON.stringify(args) + '\\n')
if (args[0] === process.env.TEST_DOCKER_FAILURE) process.exit(38)
if (args[0] === 'create') process.stdout.write('test-container\\n')
else if (args[0] === 'cp') {
  if (args[1] !== 'test-container:/app/executor') process.exit(39)
  copyFileSync(process.env.TEST_BINARY, args[2])
} else if (args[0] !== 'rm') process.exit(40)
`,
    );
    chmodSync(docker, 0o755);
    const run = ({
      image = pinnedBase,
      source = pinnedBase,
      sha = head,
      binary = expected,
      failure = "",
    } = {}) => {
      writeFileSync(log, "");
      const result = spawnSync(
        "bash",
        [
          ".github/scripts/verify-executor-e2e-image.sh",
          image,
          source,
          artifact,
        ],
        {
          cwd: root,
          encoding: "utf8",
          env: {
            ...process.env,
            PATH: `${bin}:${process.env.PATH}`,
            TMPDIR: scratch,
            RUNTIME_HEAD_SHA: sha,
            TEST_BINARY: binary,
            TEST_DOCKER_LOG: log,
            TEST_DOCKER_FAILURE: failure,
          },
        },
      );
      const calls = readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .map(JSON.parse);
      assert.deepEqual(calls[0], ["create", image]);
      if (failure !== "create")
        assert.deepEqual(calls.at(-1), ["rm", "-f", "test-container"]);
      assert.deepEqual(
        readdirSync(scratch),
        [],
        "temporary image payload must be removed",
      );
      return result;
    };
    assert.equal(run().status, 0);
    assert.equal(
      run({ image: "wegent/e2e-claudecode-executor:latest" }).status,
      0,
    );
    const corrupted = run({ binary: corrupt });
    assert.notEqual(corrupted.status, 0);
    assert.match(corrupted.stderr, /checksum mismatch/);
    const wrongHead = run({ sha: "c".repeat(40) });
    assert.notEqual(wrongHead.status, 0);
    assert.match(wrongHead.stderr, /headSha mismatch/);
    const wrongSource = run({ source: "ghcr.io/example/other:source" });
    assert.notEqual(wrongSource.status, 0);
    assert.match(wrongSource.stderr, /sourceRef mismatch/);
    for (const failure of ["create", "cp", "rm"])
      assert.notEqual(run({ failure }).status, 0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("prebuild publication is limited to main and explicit manual dispatches", () => {
  const publisher = workflow("ci-cache-warmup").jobs["warm-executor-e2e-image"];
  const needs = { changes: { result: "success", outputs: { docker: "true" } } };
  for (const event_name of ["pull_request", "push", "workflow_dispatch"]) {
    for (const ref of ["refs/heads/main", "refs/heads/topic"]) {
      for (const prebuild of ["linux", "macos-runtimes", "frontend"]) {
        const enabled = runInNewContext(publisher.if, {
          github: { event_name, ref },
          inputs: { prebuild },
          needs,
          always: () => true,
        });
        assert.equal(
          enabled,
          (event_name === "workflow_dispatch" && prebuild === "linux") ||
            (event_name === "push" && ref === "refs/heads/main"),
        );
        const native =
          workflow("ci-cache-warmup").jobs["publish-macos-runtime-prebuilds"];
        assert.equal(
          runInNewContext(native.if, {
            github: { event_name, ref },
            inputs: { prebuild },
          }),
          event_name === "workflow_dispatch" && prebuild === "macos-runtimes",
        );
      }
    }
  }
  assert.deepEqual(publisher.strategy.matrix.component, [
    "executor",
    "backend-rs",
    "downloads",
  ]);
  const downloads = readFileSync(
    new URL("../runtime-images/ci-downloads.Dockerfile", import.meta.url),
    "utf8",
  );
  assert.match(
    downloads,
    /go install github.com\/minio\/minio@9e49d5e7a648f00e26f2246f4dc28e6b07f8c84a/,
  );
  assert.match(downloads, /prepareSharedElectronZip/);
  assert.match(downloads, /codex-binaries.lock.json/);
});

test("native CI promotion uses the existing publisher on Linux without rebuilding Rust", () => {
  const job =
    workflow("ci-cache-warmup").jobs["publish-macos-runtime-prebuilds"];
  const rust = job.steps.find(
    (step) => step.uses === "./.github/actions/setup-rust-cache",
  );
  const build = job.steps.find(
    (step) => step.name === "Restore or build native runtime prebuilds",
  );
  const restore = job.steps.find(
    (step) => step.name === "Restore verified native runtimes from CI",
  );
  assert.equal(job.permissions.actions, "read");
  assert.equal(job.permissions.packages, "write");
  assert.equal(
    restore.env.SOURCE_RUN,
    "${{ inputs.macos_runtime_source_run }}",
  );
  assert.match(restore.run, /restore-macos-ci-runtimes.mjs "\$SOURCE_RUN"/);
  for (const source of ["", "41521135983"]) {
    const context = { inputs: { macos_runtime_source_run: source } };
    assert.equal(
      runInNewContext(job["runs-on"].slice(3, -2), context),
      source ? "ubuntu-latest" : "macos-15",
    );
    for (const step of [rust, build])
      assert.equal(runInNewContext(step.if, context), !source);
    assert.equal(runInNewContext(restore.if, context), Boolean(source));
  }
});

test("Linux native probes restore verified Electron downloads before the official installer", () => {
  const result = spawnSync(
    "ruby",
    [
      "-ryaml",
      "-rjson",
      "-e",
      "puts JSON.generate({core: YAML.load_file(ARGV[0])['jobs']['wework-desktop-core-e2e']['steps'], unit: YAML.load_file(ARGV[1])['jobs']['test-wework']['steps'], action: YAML.load_file(ARGV[2])['runs']['steps']})",
      ".github/workflows/wework-e2e.yml",
      ".github/workflows/test.yml",
      ".github/actions/prepare-electron-installer-cache/action.yml",
    ],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  const { core: steps, unit, action } = JSON.parse(result.stdout);
  const primeIndex = steps.findIndex(
    (step) => step.name === "Restore verified Electron installer cache",
  );
  const installIndex = steps.findIndex(
    (step) =>
      step.name ===
      "Install Electron for native startup and schema verification",
  );
  assert(primeIndex >= 0 && primeIndex < installIndex);
  const prime = steps[primeIndex];
  assert.equal(prime.if, steps[installIndex].if);
  assert.equal(
    prime.uses,
    "./.github/actions/prepare-electron-installer-cache",
  );
  const unitPrime = unit.find((step) => step.name === prime.name);
  assert.equal(unitPrime.uses, prime.uses);
  assert.equal(unitPrime.if, "matrix.shard == 1");
  assert.equal(unitPrime.with?.["shared-zip-artifact"], undefined);
  assert.equal(
    prime.with["shared-zip-artifact"],
    "${{ needs.build-wework-desktop-core-e2e.outputs.electron-installer-zip }}",
  );
  const bundleRestore = action.find(
    (step) => step.name === "Restore published Electron downloads",
  );
  const sharedDownload = action.find(
    (step) => step.name === "Download the shared Electron ZIP",
  );
  assert.equal(sharedDownload.with.name, "${{ inputs.shared-zip-artifact }}");
  for (const artifact of ["", "wework-desktop-electron-installer-zip"]) {
    const context = { inputs: { "shared-zip-artifact": artifact } };
    const enabled = (step) =>
      runInNewContext(
        step.if.replace("inputs.shared-zip-artifact", 'inputs["shared-zip-artifact"]'),
        context,
      );
    assert.equal(enabled(bundleRestore), !artifact);
    assert.equal(enabled(sharedDownload), Boolean(artifact));
  }
  assert(
    unit.indexOf(unitPrime) <
      unit.findIndex(
        (step) => step.name === "Prepare Wework Electron dependencies",
      ),
  );
  const commands = action.map((step) => step.run).join("\n");
  assert(commands.includes(".github/scripts/restore-ci-downloads.sh"));
  const restore = readFileSync(
    ".github/scripts/restore-ci-downloads.sh",
    "utf8",
  );
  assert(restore.includes("install_missing_apt_packages skopeo"));
  assert(
    restore.indexOf("skopeo inspect") <
      restore.indexOf("install_missing_apt_packages umoci"),
  );
  assert(
    commands.includes("pnpm --dir wework/electron install --frozen-lockfile"),
  );
  assert(
    commands.includes(
      "node .github/scripts/prime-ci-electron-installer-cache.mjs",
    ),
  );
  const moduleInstall = action.find((step) =>
    step.run?.includes("pnpm --dir wework/electron install --frozen-lockfile"),
  );
  assert.equal(moduleInstall.env.ELECTRON_SKIP_BINARY_DOWNLOAD, "1");
  const installerPrime = action.find((step) =>
    step.run?.includes(
      "node .github/scripts/prime-ci-electron-installer-cache.mjs",
    ),
  );
  assert.equal(installerPrime.env.GH_TOKEN, "${{ github.token }}");
  assert.equal(
    steps[installIndex].env.WEWORK_ELECTRON_DEPENDENCIES_READY,
    "true",
  );
  assert(
    steps[installIndex].run.includes("node wework/scripts/prepare-electron.mjs"),
  );
});

test("the desktop producer exports only its verified installer ZIP and corrupt shared ZIPs fail closed", () => {
  const producer = workflow("wework-e2e").jobs["build-wework-desktop-core-e2e"];
  const locate = producer.steps.find((step) => step.id === "electron-installer");
  const upload = producer.steps.find(
    (step) => step.name === "Upload verified Electron installer ZIP",
  );
  assert.equal(upload.with.name, "wework-desktop-electron-installer-zip");
  assert.equal(upload.with.path, "${{ steps.electron-installer.outputs.path }}");
  assert.equal(upload.with["compression-level"], 0);
  for (const cached of [false, true]) {
    for (const selected of [false, true]) {
      const context = {
        steps: { "shared-build": { outputs: { "cache-hit": String(cached) } } },
        needs: {
          changes: {
            outputs: {
              wework_desktop_core_e2e_matrix: selected
                ? "startup-fault-isolation"
                : "core-task-flow",
            },
          },
        },
        contains: (value, part) => value.includes(part),
      };
      const condition = locate.if.replace(
        "steps.shared-build.outputs.cache-hit",
        'steps["shared-build"].outputs["cache-hit"]',
      );
      assert.equal(runInNewContext(condition, context), !cached && selected);
    }
  }

  const directory = mkdtempSync(join(tmpdir(), "ci-electron-zip-"));
  try {
    const packageRoot = join(directory, "wework/electron/node_modules/electron");
    const helpers = join(directory, "wework/scripts/lib");
    const zipDirectory = join(directory, "electron-zips");
    mkdirSync(packageRoot, { recursive: true });
    mkdirSync(helpers, { recursive: true });
    mkdirSync(zipDirectory);
    symlinkSync(
      fileURLToPath(new URL("wework/scripts/lib/electron-zip-cache.mjs", root)),
      join(helpers, "electron-zip-cache.mjs"),
    );
    const version = "1.2.3";
    const fileName = `electron-v${version}-${process.platform}-${process.arch}.zip`;
    const zip = join(zipDirectory, fileName);
    const bytes = Buffer.from("verified installer ZIP fixture");
    writeFileSync(join(packageRoot, "package.json"), JSON.stringify({ version }));
    writeFileSync(
      join(packageRoot, "checksums.json"),
      JSON.stringify({ [fileName]: createHash("sha256").update(bytes).digest("hex") }),
    );
    writeFileSync(zip, bytes);
    const output = join(directory, "output");
    const env = {
      ...process.env,
      WEWORK_ELECTRON_ZIP_DIR: zipDirectory,
      GITHUB_OUTPUT: output,
    };
    const exportZip = () =>
      spawnSync("bash", ["-e", "-c", locate.run], { cwd: directory, env, encoding: "utf8" });
    const valid = exportZip();
    assert.equal(valid.status, 0, valid.stderr);
    assert.equal(readFileSync(output, "utf8"), `path=${zip}\n`);
    writeFileSync(zip, "corrupt");
    rmSync(output);
    const corrupt = exportZip();
    assert.notEqual(corrupt.status, 0);
    assert.equal(existsSync(output), false);
    const prime = spawnSync(
      process.execPath,
      [fileURLToPath(new URL(".github/scripts/prime-ci-electron-installer-cache.mjs", root))],
      {
        cwd: directory,
        env: { ...env, WEWORK_CI_SHARED_ELECTRON_ZIP_DIR: zipDirectory },
        encoding: "utf8",
      },
    );
    assert.notEqual(prime.status, 0);
    assert.match(prime.stderr, /same-run Electron ZIP is missing or failed checksum verification/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

for (const published of [false, true]) {
  test(`download cache preparation defers extraction tools (published=${published})`, () => {
    const parsed = spawnSync(
      "ruby",
      [
        "-ryaml",
        "-rjson",
        "-e",
        "puts JSON.generate(YAML.load_file(ARGV[0])['runs']['steps'])",
        ".github/actions/prepare-electron-installer-cache/action.yml",
      ],
      { encoding: "utf8" },
    );
    assert.equal(parsed.status, 0, parsed.stderr);
    const steps = JSON.parse(parsed.stdout);
    const install = steps.findIndex(
      (step) => step.name === "Install locked Electron package dependencies",
    );
    assert(install > 0);
    const temporary = mkdtempSync(join(tmpdir(), "unused-oci-tools-"));
    const bin = join(temporary, "bin");
    mkdirSync(bin);
    const tools = spawnSync(
      "bash",
      ["-c", "command -v bash; command -v dirname; command -v grep"],
      { encoding: "utf8" },
    );
    assert.equal(tools.status, 0, tools.stderr);
    const paths = tools.stdout.trim().split("\n");
    for (const [index, name] of ["bash", "dirname", "grep"].entries()) {
      symlinkSync(paths[index], join(bin, name));
    }
    const commands = {
      node: 'if [[ "$1" == -p ]]; then echo ghcr.io/example/downloads:missing; else echo \'{"restoreImage":"ghcr.io/example/downloads:missing"}\'; fi',
      "dpkg-query": '[[ "${@: -1}" == skopeo ]] && printf "ii "',
      skopeo: `exit ${published ? 0 : 1}`,
      "apt-get": 'echo "$*" >> "$APT_CALL_LOG"; exit 31',
      sudo: 'exec "$@"',
    };
    try {
      for (const [name, command] of Object.entries(commands)) {
        const file = join(bin, name);
        writeFileSync(file, `#!/usr/bin/env bash\n${command}\n`);
        chmodSync(file, 0o755);
      }
      const log = join(temporary, "apt.log");
      const result = spawnSync(
        "bash",
        [
          "-e",
          "-o",
          "pipefail",
          "-c",
          steps
            .slice(0, install)
            .map((step) => step.run)
            .join("\n"),
        ],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            PATH: bin,
            GITHUB_REPOSITORY_OWNER: "example",
            WEWORK_CI_DOWNLOAD_CACHE_DIR: join(temporary, "cache"),
            RUNNER_TEMP: temporary,
            APT_CALL_LOG: log,
          },
        },
      );
      if (published) {
        assert.equal(result.status, 31, result.stderr);
        assert.equal(
          readFileSync(log, "utf8"),
          "-o APT::Update::Error-Mode=any update\n",
        );
      } else {
        assert.equal(result.status, 0, result.stderr);
        assert.match(result.stdout, /No published CI downloads/);
        assert.equal(
          existsSync(log),
          false,
          "An absent cache must not require an OCI unpacker",
        );
      }
    } finally {
      rmSync(temporary, { recursive: true, force: true });
    }
  });
}

test("download bundles are restored once and reject unexpected archive paths", () => {
  const directory = mkdtempSync(join(tmpdir(), "wegent-ci-downloads-"));
  try {
    const bin = join(directory, "bin");
    mkdirSync(bin);
    const executable = (path, content) => {
      writeFileSync(
        path,
        `#!/usr/bin/env bash\nset -euo pipefail\n${content}\n`,
      );
      chmodSync(path, 0o755);
    };
    for (const input of [
      ".github/scripts/ci-prebuilt-images.mjs",
      ".github/scripts/resolve-ci-image.mjs",
      ".github/scripts/restore-ci-downloads.sh",
      ".github/scripts/lib/apt-packages.sh",
      ".github/runtime-images/ci-downloads.Dockerfile",
      "wework/electron/package.json",
      "wework/electron/pnpm-lock.yaml",
      "wework/codex-binaries.lock.json",
      "LICENSES/Apache-2.0.txt",
      "wework/third_party/codex/NOTICE",
      "wework/third_party/codex/RATATUI-LICENSE.txt",
      "wework/scripts/prepare-codex-binary.mjs",
      "wework/scripts/lib/process-lock.mjs",
      "wework/scripts/lib/electron-zip-cache.mjs",
    ]) {
      mkdirSync(dirname(join(directory, input)), { recursive: true });
      cpSync(new URL(input, root), join(directory, input));
    }
    for (const entry of ["codex", "electron-zips", "minio"])
      mkdirSync(join(directory, "payload", entry), { recursive: true });
    executable(join(directory, "payload/minio/minio"), 'test "$1" = --version');
    writeFileSync(
      join(directory, "payload/codex/locked.tgz"),
      "verified by Codex consumer",
    );
    const archive = join(directory, "downloads.tar.gz");
    execFileSync("tar", [
      "-czf",
      archive,
      "-C",
      join(directory, "payload"),
      "codex",
      "electron-zips",
      "minio",
    ]);
    executable(join(bin, "skopeo"), 'test "$TEST_IMAGE_EXISTS" = true');
    executable(join(bin, "umoci"), "exit 0");
    executable(
      join(bin, "tar"),
      'if [[ "$1" == -tzf && "$TEST_UNSAFE" == true ]]; then echo ../unsafe; else exec /usr/bin/tar "$@"; fi',
    );
    executable(
      join(directory, ".github/scripts/restore-oci-runtime-binary.sh"),
      'test -z "$GITHUB_TOKEN$GITHUB_ACTOR"\nif [[ "${TEST_RESTORE_EXIT:-0}" != 0 ]]; then echo "synthetic restore failure" >&2; exit "$TEST_RESTORE_EXIT"; fi\ncp "$TEST_ARCHIVE" "$3"\necho restored >> "$TEST_RESTORE_LOG"',
    );
    const env = {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      GITHUB_REPOSITORY_OWNER: "example",
      GITHUB_TOKEN: "synthetic-read-token",
      GITHUB_ACTOR: "fork-author",
      WEWORK_CI_DOWNLOAD_CACHE_DIR: join(directory, "cache"),
      RUNNER_TEMP: join(directory, "runner"),
      TEST_IMAGE_EXISTS: "true",
      TEST_UNSAFE: "false",
      TEST_ARCHIVE: archive,
      TEST_RESTORE_LOG: join(directory, "restore.log"),
    };
    const run = (overrides) =>
      spawnSync("bash", [".github/scripts/restore-ci-downloads.sh"], {
        cwd: directory,
        env: { ...env, ...overrides },
        encoding: "utf8",
      });
    assert.equal(run({ TEST_IMAGE_EXISTS: "false" }).status, 0);
    assert.equal(existsSync(env.TEST_RESTORE_LOG), false);
    const unavailable = run({ TEST_RESTORE_EXIT: "75" });
    assert.equal(unavailable.status, 0, unavailable.stderr);
    assert.match(unavailable.stderr, /synthetic restore failure/);
    assert.match(unavailable.stdout, /CI download cache is unavailable/);
    assert.equal(existsSync(env.TEST_RESTORE_LOG), false);
    assert.equal(
      existsSync(join(env.WEWORK_CI_DOWNLOAD_CACHE_DIR, "ci-downloads-image")),
      false,
    );
    const broken = run({ TEST_RESTORE_EXIT: "1" });
    assert.notEqual(broken.status, 0);
    assert.match(broken.stderr, /synthetic restore failure/);
    assert.equal(existsSync(env.TEST_RESTORE_LOG), false);
    const success = run({});
    assert.equal(success.status, 0, success.stderr);
    assert.ok(existsSync(join(env.RUNNER_TEMP, "wework-minio/bin/minio")));
    assert.equal(run({}).status, 0);
    assert.equal(readFileSync(env.TEST_RESTORE_LOG, "utf8"), "restored\n");
    const unsafe = run({
      TEST_UNSAFE: "true",
      WEWORK_CI_DOWNLOAD_CACHE_DIR: join(directory, "unsafe-cache"),
    });
    assert.notEqual(unsafe.status, 0);
    assert.match(unsafe.stderr, /unexpected path/);
    assert.equal(
      existsSync(join(directory, "unsafe-cache/ci-downloads-image")),
      false,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
