import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdtempSync,
  writeFileSync,
  readFileSync,
  chmodSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  deliveryImageRequired,
  assertHealthy,
  assertLegacyTraffic,
  assertStopped,
  assertRouteOwnership,
  collectAndCleanup,
  collectRustLogs,
  containerLogs,
} from "./verify-backend-delivery-image.mjs";

test("stopped-container Rust logs are retained and secrets redacted before publication", (t) => {
  const evidence = mkdtempSync(join(tmpdir(), "delivery-rust-evidence-"));
  t.after(() => rmSync(evidence, { recursive: true, force: true }));
  let staging;
  collectRustLogs(
    "stopped-gateway",
    evidence,
    (text) => text.replaceAll("synthetic-secret", "<REDACTED>"),
    (command, args) => {
      assert.equal(command, "docker");
      assert.equal(args[0], "cp");
      assert.equal(args[1], "stopped-gateway:/app/logs/backend/rust/.");
      staging = args[2];
      writeFileSync(
        join(staging, "startup.log"),
        "stage=mysql secret=synthetic-secret\n",
      );
      return { status: 0 };
    },
  );
  const body = readFileSync(join(evidence, "stopped-gateway-rust.log"), "utf8");
  assert.match(body, /stage=mysql secret=<REDACTED>/);
  assert.doesNotMatch(body, /synthetic-secret/);
  assert.throws(() => readFileSync(join(staging, "startup.log")), /ENOENT/);
});

test("startup supplies independent internal credentials and redacts them on failure", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "delivery-environment-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const capture = join(directory, "container-arguments.json");
  const executable = join(directory, "docker");
  writeFileSync(
    executable,
    `#!${process.execPath}
const fs = require('node:fs')
const args = process.argv.slice(2)
if (args[0] === 'image') {
  console.log(JSON.stringify([{ Id: 'fixture-image', Config: { Labels: { 'org.opencontainers.image.revision': 'fixture-revision' } } }]))
} else if (args[0] === 'exec') {
  console.log(args.includes('redis-cli') ? 'PONG' : '1')
} else if (args[0] === 'run' && args.includes('fixture-image')) {
  fs.writeFileSync(${JSON.stringify(capture)}, JSON.stringify(args))
  process.exit(81)
}
`,
  );
  chmodSync(executable, 0o755);
  const result = spawnSync(
    process.execPath,
    [
      ".github/scripts/verify-backend-delivery-image.mjs",
      "--image",
      "fixture-image",
      "--revision",
      "fixture-revision",
      "--evidence",
      join(directory, "evidence"),
    ],
    {
      encoding: "utf8",
      env: { ...process.env, PATH: `${directory}:${process.env.PATH}` },
    },
  );
  assert.notEqual(
    result.status,
    0,
    "The process fixture deliberately rejects container startup",
  );
  const args = JSON.parse(readFileSync(capture, "utf8"));
  const environment = Object.fromEntries(
    args.flatMap((value, index) => {
      if (args[index - 1] !== "-e") return [];
      const separator = value.indexOf("=");
      return [[value.slice(0, separator), value.slice(separator + 1)]];
    }),
  );
  assert.match(environment.INTERNAL_SERVICE_TOKEN ?? "", /^[a-f0-9]{64}$/);
  assert.notEqual(environment.INTERNAL_SERVICE_TOKEN, environment.SECRET_KEY);
  for (const key of ["INTERNAL_SERVICE_TOKEN", "SECRET_KEY"]) {
    assert.ok(
      !(result.stdout + result.stderr).includes(environment[key]),
      `${key} must be redacted`,
    );
  }
});

test("evidence write failures cannot prevent container and network cleanup", () => {
  const calls = [];
  const fullDisk = new Error("ENOSPC");
  assert.throws(
    () =>
      collectAndCleanup(() => {
        throw fullDisk;
      }, [() => calls.push("container"), () => calls.push("network")]),
    (error) => error.errors.includes(fullDisk),
  );
  assert.deepEqual(calls, ["container", "network"]);
  const failedCleanup = new Error("cleanup failed");
  assert.throws(
    () =>
      collectAndCleanup(
        () => calls.push("logs"),
        [
          () => {
            throw failedCleanup;
          },
          () => calls.push("last cleanup"),
        ],
      ),
    (error) => error.errors.includes(failedCleanup),
  );
  assert.equal(calls.at(-1), "last cleanup");
  const originalFailure = new Error("route probe failed");
  assert.throws(
    () => collectAndCleanup(() => {}, [], originalFailure),
    (error) => error.errors.includes(originalFailure),
  );
});

test("delivery inputs select the real image without selecting unrelated UI changes", () => {
  for (const file of [
    "docker/backend/Dockerfile",
    "backend/app/main.py",
    "backend-rs/config/routes.toml",
    "backend-rs/scripts/start-hybrid-backend.sh",
    "backend-rs/execution-completion/Cargo.toml",
    "shared/setup.py",
    "chat_shell/pyproject.toml",
    "knowledge_engine/pyproject.toml",
    ".dockerignore",
    ".github/ci/rust-toolchain",
    ".github/scripts/verify-backend-delivery-image.mjs",
    ".github/workflows/e2e-tests.yml",
    "scripts/stage-cloud-builtin-plugins.mjs",
    "wework/scripts/lib/bundled-plugin-resources.mjs",
    "wework/scripts/lib/component-content-hash.mjs",
    "wework/electron/src/runtime/component-content-hash-runtime.mjs",
    "wework/resources/bundled-plugins/wework-personal/.agents/plugins/marketplace.json",
    "packages/smart-app-sdk/wegent.js",
    "wework/dsh/dws/package.json",
    "docs/zh/wework/plugins-and-skills.md",
    "docs/en/wework/plugins-and-skills.md",
  ]) {
    assert.equal(deliveryImageRequired([file]), true, file);
  }
  for (const file of [
    "frontend/src/app/page.tsx",
    "docs/zh/index.md",
    "backend/tests/services/execution/test_stalled_tasks.py",
    "backend-rs/execution-completion/src/persist.rs",
  ]) {
    assert.equal(deliveryImageRequired([file]), false, file);
  }
  assert.equal(deliveryImageRequired([]), false);
});

test("classification CLI emits only the CI boolean and supports full regression", () => {
  for (const [input, flags, expected] of [
    ["frontend/src/app/page.tsx\n", [], "false"],
    ["docker/backend/Dockerfile\n", [], "true"],
    ["", ["--force"], "true"],
  ]) {
    const run = spawnSync(
      process.execPath,
      [
        ".github/scripts/verify-backend-delivery-image.mjs",
        "--classify",
        ...flags,
      ],
      { encoding: "utf8", input },
    );
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout.trim(), expected);
  }
});

test("HTTP success and nested health fields cannot hide an unhealthy database", () => {
  assert.doesNotThrow(() =>
    assertHealthy({ status: "healthy", shutting_down: false }),
  );
  assert.throws(() =>
    assertHealthy({ status: "unhealthy", database: "error" }),
  );
  assert.throws(() => assertHealthy({ database: { status: "healthy" } }));
  assert.throws(() =>
    assertHealthy({ status: "healthy", shutting_down: true }),
  );
});

test("shutdown must exit with the expected signal, without OOM or a still-running container", () => {
  assert.doesNotThrow(() =>
    assertStopped({ Running: false, OOMKilled: false, ExitCode: 143 }, 143),
  );
  assert.doesNotThrow(() =>
    assertStopped({ Running: false, OOMKilled: false, ExitCode: 137 }, 137),
  );
  assert.throws(() =>
    assertStopped({ Running: true, OOMKilled: false, ExitCode: 143 }, 143),
  );
  assert.throws(() =>
    assertStopped({ Running: false, OOMKilled: true, ExitCode: 137 }, 137),
  );
  assert.throws(() =>
    assertStopped({ Running: false, OOMKilled: false, ExitCode: 137 }, 143),
  );
});

test("probes fail if route selection no longer covers both real implementations", () => {
  const rust = { methods: ["GET"], path: "/api/users/me" };
  assert.doesNotThrow(() => assertRouteOwnership([rust]));
  assert.throws(() => assertRouteOwnership([]));
  assert.throws(() =>
    assertRouteOwnership([rust, { methods: ["GET"], path: "/api/*path" }]),
  );
  assert.throws(() =>
    assertRouteOwnership([
      rust,
      { methods: ["GET"], path: "/api/knowledge-bases/:id" },
    ]),
  );
});

test("both Legacy probes must reach Python through the gateway", () => {
  const rust = { methods: ["GET"], path: "/api/users/me" };
  for (const route of [
    { methods: ["GET"], path: "/api/legacy-delivery/*path" },
    { methods: ["POST"], path: "/api/knowledge-bases/:id" },
  ]) {
    assert.throws(() => assertRouteOwnership([rust, route]));
  }
});

test("delivery logs retain requests on both Docker output streams", () => {
  const logs = containerLogs("hybrid", (command, args) => {
    assert.equal(command, "docker");
    assert.deepEqual(args, ["logs", "hybrid"]);
    return {
      status: 0,
      stdout: "startup\n",
      stderr: "request : GET /api/ready  probe\n",
    };
  });
  assert.equal(logs, "startup\nrequest : GET /api/ready  probe\n");
});

test("incomplete Docker logs cannot prove routing even when markers are present", () => {
  const stdout =
    "request : GET /api/legacy-delivery/knowledge-bases/all-grouped  probe\n";
  for (const result of [
    { status: 1 },
    { status: null, signal: "SIGTERM" },
    { status: 0, error: new Error("ENOBUFS") },
  ]) {
    assert.throws(() => containerLogs("legacy", () => ({ ...result, stdout })));
  }
});

test("Legacy evidence rejects bypasses, duplicate requests and local GET leakage", () => {
  const local = "request : GET /api/knowledge-bases/all-grouped  local\n";
  const get =
    "request : GET /api/legacy-delivery/knowledge-bases/all-grouped  get\n";
  const post = "request : POST /api/knowledge-bases/all-grouped  post\n";
  const current = local + get + post;
  const legacy = get + post;
  assert.doesNotThrow(() => assertLegacyTraffic(current, legacy));
  assert.throws(() => assertLegacyTraffic(local, legacy));
  assert.throws(() => assertLegacyTraffic(current, get));
  assert.throws(() => assertLegacyTraffic(current, post));
  assert.throws(() => assertLegacyTraffic(current, legacy + get));
  assert.throws(() => assertLegacyTraffic(current, legacy + local));
});

test("independent runtime and delivery jobs retain their deadlines and required summary gates", () => {
  const workflow = JSON.parse(
    execFileSync(
      "ruby",
      [
        "-ryaml",
        "-rjson",
        "-e",
        "puts JSON.generate(YAML.load_file(ARGV[0]))",
        ".github/workflows/e2e-tests.yml",
      ],
      { encoding: "utf8" },
    ),
  );
  const jobs = workflow.jobs;
  const selection = jobs.changes.steps.find((step) => step.id === "delivery");
  assert.match(selection.run, /git diff --name-only --no-renames/);
  const backend = jobs["build-backend-rs-e2e-runtime"];
  const delivery = jobs["verify-backend-delivery-image"];
  assert.ok(delivery, "Delivery verification needs its own job");
  assert.equal(backend["timeout-minutes"], 25);
  assert.equal(delivery["timeout-minutes"], 60);
  assert.equal(delivery.needs, "changes");
  assert.match(delivery.if, /backend_delivery_image/);
  assert.ok(!backend.if.includes("backend_delivery_image"));
  assert.deepEqual(delivery.permissions, {
    contents: "read",
    packages: "write",
  });
  const prCache = delivery.env.DELIVERY_PR_CACHE;
  assert.match(prCache, /github.event_name == 'pull_request'/);
  assert.ok(
    prCache.includes(
      "github.event.pull_request.head.repo.full_name == github.repository",
    ),
  );
  assert.ok(
    prCache.includes("wegent-backend-delivery-ci:buildcache-amd64-pr-{1}"),
  );
  assert.match(prCache, /github.event.pull_request.number/);
  const login = delivery.steps.find((step) => step.name.startsWith("Log in"));
  assert.equal(login.if, "env.DELIVERY_PR_CACHE != ''");
  assert.ok(
    !backend.steps.some((step) => step.name.includes("Backend delivery")),
    "Runtime production must not include delivery work",
  );
  const builds = Object.values(jobs)
    .flatMap((job) => job.steps ?? [])
    .filter((step) => step.name === "Build Backend delivery image");
  assert.equal(builds.length, 1);
  assert.ok(delivery.steps.includes(builds[0]));
  assert.equal(builds[0].with.file, "docker/backend/Dockerfile");
  assert.equal(builds[0].with.load, true);
  assert.equal(builds[0].with.push, false);
  assert.equal(
    builds[0].with["cache-from"].trim().split("\n")[0],
    "type=registry,ref=ghcr.io/${{ github.repository_owner }}/wegent-backend:buildcache-amd64",
  );
  assert.ok(
    builds[0].with["cache-from"].includes(
      "format('type=registry,ref={0}', env.DELIVERY_PR_CACHE)",
    ),
  );
  assert.equal(
    builds[0].with["cache-to"],
    "${{ env.DELIVERY_PR_CACHE != '' && format('type=registry,ref={0},mode=max,compression=zstd,compression-level=1,ignore-error=true', env.DELIVERY_PR_CACHE) || '' }}",
  );
  const verify = delivery.steps.find(
    (step) => step.name === "Verify Backend delivery image",
  );
  assert.match(verify.run, /verify-backend-delivery-image\.mjs/);
  assert.match(verify.run, /--revision/);
  const evidence = delivery.steps.find(
    (step) => step.name === "Upload Backend delivery evidence",
  );
  assert.equal(evidence.if, "always()");
  assert.equal(evidence.with.name, "backend-delivery-evidence");
  const summary = jobs["platform-e2e-summary"];
  assert.ok(summary.needs.includes("build-backend-rs-e2e-runtime"));
  assert.ok(summary.needs.includes("verify-backend-delivery-image"));
  const check = summary.steps[0];
  assert.equal(
    check.env.BACKEND_BUILD_RESULT,
    "${{ needs.build-backend-rs-e2e-runtime.result }}",
  );
  assert.equal(
    check.env.DELIVERY_BUILD_RESULT,
    "${{ needs.verify-backend-delivery-image.result }}",
  );
  for (const [
    runtimeSelected,
    deliverySelected,
    runtimeResult,
    deliveryResult,
    expected,
  ] of [
    ["false", "false", "skipped", "skipped", 0],
    ["true", "false", "success", "skipped", 0],
    ["false", "true", "skipped", "success", 0],
    ["true", "true", "success", "success", 0],
    ...["failure", "skipped", "cancelled"].flatMap((result) => [
      ["true", "false", result, "skipped", 1],
      ["true", "true", result, "success", 1],
      ["false", "true", "skipped", result, 1],
      ["true", "true", "success", result, 1],
    ]),
  ]) {
    const run = spawnSync("bash", ["-e", "-c", summary.steps[0].run], {
      encoding: "utf8",
      env: {
        ...process.env,
        CHANGES_RESULT: "success",
        RUN_E2E: "false",
        RUN_BACKEND_RUNTIME: runtimeSelected,
        RUN_DELIVERY: deliverySelected,
        BACKEND_BUILD_RESULT: runtimeResult,
        DELIVERY_BUILD_RESULT: deliveryResult,
      },
    });
    assert.equal(run.status, expected, run.stdout + run.stderr);
  }
});
