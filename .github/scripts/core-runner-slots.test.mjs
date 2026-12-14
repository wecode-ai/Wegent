import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { expandDesktopCheckpoints } from "../../wework/e2e/desktop/checkpoints.mjs";
import {
  balanceLinuxCoreMatrix,
  balanceLinuxMatrices,
  orderLinuxCheckpoints,
} from "./order-wework-linux-e2e.mjs";
import { isResourceExclusiveCheckpoint } from "../../wework/e2e/desktop/checkpoint-scheduler.mjs";
import { balanceUnitTests } from "./balance-wework-unit-tests.mjs";
import {
  balanceWindowsMatrix,
  selectWindowsCheckpoints,
} from "./balance-wework-windows-e2e.mjs";
import { coreRunnerSlots } from "./core-runner-slots.mjs";

const root = new URL("../../", import.meta.url);
function fullMatrix(lane = "core") {
  const directory = mkdtempSync(join(tmpdir(), "ci-runner-capacity-"));
  try {
    const output = join(directory, "output");
    execFileSync(
      "bash",
      [".github/scripts/classify-wework-desktop-e2e.sh", "--all"],
      {
        cwd: root,
        env: { ...process.env, GITHUB_OUTPUT: output },
      },
    );
    const line = readFileSync(output, "utf8")
      .split("\n")
      .find((value) => value.startsWith(`wework_desktop_${lane}_e2e_matrix=`));
    return JSON.parse(line.slice(line.indexOf("=") + 1));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

const original = fullMatrix();
const checkpoints = (matrix) =>
  matrix.include
    .flatMap((entry) => expandDesktopCheckpoints(entry.segments.split(",")))
    .sort();

test("capacity scales selected runners and stays bounded by available work", () => {
  assert.equal(coreRunnerSlots(original.include, 160, 1.5).length, 5);
  assert.equal(
    coreRunnerSlots(original.include.slice(0, 2), 20, 1.5).length,
    1,
  );
  assert.deepEqual(coreRunnerSlots(original.include, 10, 1.5), []);
  assert.deepEqual(coreRunnerSlots([], 0, 1.5), []);
  assert.deepEqual(coreRunnerSlots(original.include, 160), []);
  for (const scale of [0, -1, NaN, Infinity])
    assert.throws(
      () => coreRunnerSlots(original.include, 160, scale),
      /Invalid/,
    );
});

test("benchmark checkpoints cannot create empty ordinary runners in narrow selections", () => {
  const matrix = {
    include: [
      { id: "core-6", segments: "running-conversation-history" },
      ...original.include.filter((entry) =>
        ["core-9", "core-10"].includes(entry.id),
      ),
    ],
  };
  const result = balanceLinuxCoreMatrix(matrix, undefined, 1.5);
  assert.equal(result.include.length, matrix.include.length);
  assert.deepEqual(checkpoints(result), checkpoints(matrix));
});

test("workflow reallocates Linux desktop slots and keeps sharding tests in CI", () => {
  const readWorkflow = (path) =>
    JSON.parse(
      execFileSync(
        "ruby",
        [
          "-ryaml",
          "-rjson",
          "-e",
          "puts JSON.generate(YAML.load_file(ARGV[0]))",
          path,
        ],
        { cwd: root, encoding: "utf8" },
      ),
    );
  const desktop = readWorkflow(".github/workflows/wework-e2e.yml");
  const step = desktop.jobs.changes.steps.find(
    (entry) => entry.id === "linux-matrix",
  );
  const cloud = fullMatrix("cloud");
  const { scopes } = JSON.parse(
    readFileSync(
      new URL("../ci/wework-linux-checkpoint-durations.json", import.meta.url),
      "utf8",
    ),
  );
  const output = execFileSync(
    process.execPath,
    [".github/scripts/order-wework-linux-e2e.mjs", "--balance-linux"],
    {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        CORE_MATRIX: JSON.stringify(original),
        CLOUD_MATRIX: JSON.stringify(cloud),
      },
    },
  ).trim();
  const matrices = Object.fromEntries(output.split("\n").map((line) => {
    const index = line.indexOf("=");
    return [line.slice(0, index), JSON.parse(line.slice(index + 1))];
  }));
  assert.match(step.run, /--balance-linux/);
  assert.equal(matrices.core.include.length, 13);
  assert.equal(matrices.cloud.include.length, 14);
  assert.deepEqual(checkpoints(matrices.core), checkpoints(original));
  assert.deepEqual(checkpoints(matrices.cloud), checkpoints(cloud));
  for (const checkpoint of [
    "conversation-state",
    "stand-in-assignment-notifications",
  ]) {
    assert.equal(
      matrices.cloud.include.find((entry) =>
        entry.segments.split(",").includes(checkpoint),
      ).segments,
      checkpoint,
    );
  }
  assert.deepEqual(matrices, balanceLinuxMatrices(original, cloud));
  for (const matrix of Object.values(matrices)) {
    assert(matrix.include.every((entry) => entry.segments.length > 0));
  }
  for (const selected of [
    { core: original, cloud: { include: [] } },
    { core: { include: [] }, cloud },
    { core: { include: original.include.slice(0, 2) }, cloud },
    { core: original, cloud: { include: cloud.include.slice(0, 2) } },
  ]) {
    const balanced = balanceLinuxMatrices(selected.core, selected.cloud);
    assert.deepEqual(
      balanced.core,
      balanceLinuxCoreMatrix(selected.core, scopes.core, 1.5, "core"),
    );
    assert.deepEqual(
      balanced.cloud,
      balanceLinuxCoreMatrix(selected.cloud, scopes.cloud, 1.5, "cloud"),
    );
  }
  // Narrow selections still need both receivers for concurrent cold starts.
  const narrow = balanceLinuxMatrices(original, {
    include: [
      {
        id: "cloud-3",
        segments: "plugin-write-coordination,stand-in-assignment-notifications",
      },
      {
        id: "cloud-7",
        segments: "plugin-periodic-reconcile,plugin-package-integrity-recovery",
      },
    ],
  });
  assert.equal(narrow.cloud.include.length, 3);
  for (const entry of narrow.cloud.include) {
    const selected = entry.segments.split(",");
    assert.ok(
      !selected.includes("plugin-periodic-reconcile") ||
        !selected.includes("plugin-package-integrity-recovery"),
    );
  }
  const units = readWorkflow(".github/workflows/test.yml").jobs["test-wework"];
  assert.deepEqual(units.strategy.matrix.shard, [1, 2, 3, 4]);
  assert(
    units.steps
      .find((entry) => entry.name === "Run Wework tests")
      .run.includes("--shard=${{ matrix.shard }}/4"),
  );
  const lint = readFileSync(
    new URL("../workflows/lint.yml", import.meta.url),
    "utf8",
  );
  assert(lint.includes(".github/scripts/core-runner-slots.test.mjs"));
});

for (const [platform, balance, script, args] of [
  ["Windows", balanceWindowsMatrix, "balance-wework-windows-e2e.mjs", []],
  [
    "Linux",
    balanceLinuxCoreMatrix,
    "order-wework-linux-e2e.mjs",
    ["--balance-core"],
  ],
]) {
  test(`${platform} uses 15 nonempty runners with exact coverage and exclusive benchmarks`, () => {
    const snapshot = JSON.stringify(original);
    const result = balance(original, undefined, 1.5);
    const eligible = platform === "Windows" ? selectWindowsCheckpoints(original) : original;
    assert.equal(result.include.length, 15);
    assert.equal(new Set(result.include.map((entry) => entry.id)).size, 15);
    assert.deepEqual(checkpoints(result), checkpoints(eligible));
    assert.equal(
      new Set(checkpoints(result)).size,
      checkpoints(eligible).length,
    );
    if (platform === "Linux") {
      const runner = (checkpoint) =>
        result.include.find((entry) => entry.segments.split(",").includes(checkpoint))?.id;
      assert.ok(runner("core-task-flow"));
    }
    for (const id of ["core-9", "core-10"]) {
      const originalShard = original.include.find((entry) => entry.id === id);
      const actual = result.include.find((entry) => entry.id === id);
      if (platform === "Linux" && id === "core-9") {
        assert.equal(actual.segments.split(",")[0], "human-interactions-hidden");
        assert.equal(isResourceExclusiveCheckpoint("human-interactions-hidden", true), true);
        assert.ok(actual.segments.includes(","), "Core 9 should receive parallel work after its prefix");
        continue;
      }
      const expected = platform === "Linux"
        ? { ...originalShard, segments: originalShard.segments.split(",")[0] }
        : originalShard;
      assert.deepEqual(
        actual,
        expected,
      );
    }
    assert.equal(JSON.stringify(original), snapshot);
    assert.deepEqual(balance(original, undefined, 1.5), result);
    const cli = execFileSync(
      process.execPath,
      [`.github/scripts/${script}`, ...args],
      {
        cwd: root,
        encoding: "utf8",
        env: {
          ...process.env,
          CORE_MATRIX: snapshot,
          CORE_RUNNER_SCALE: "1.5",
        },
      },
    ).trim();
    assert.deepEqual(JSON.parse(cli.slice("matrix=".length)), result);
  });
}

test("additional Linux runners reduce the measured four-worker critical path", () => {
  const {
    scopes: { core: seconds },
    workers,
  } = JSON.parse(
    readFileSync(
      new URL("../ci/wework-linux-checkpoint-durations.json", import.meta.url),
      "utf8",
    ),
  );
  const longest = (matrix) =>
    Math.max(
      ...matrix.include.map((entry) => {
        const selected = orderLinuxCheckpoints(
          entry.segments.split(","),
          "core",
        );
        const exclusive = selected.filter((checkpoint) =>
          isResourceExclusiveCheckpoint(checkpoint, true),
        );
        const loads = Array(workers).fill(
          exclusive.reduce(
            (sum, checkpoint) => sum + (seconds[checkpoint] ?? 180),
            0,
          ),
        );
        for (const checkpoint of selected.filter(
          (value) => !exclusive.includes(value),
        )) {
          const worker = loads.indexOf(Math.min(...loads));
          loads[worker] += seconds[checkpoint] ?? 180;
        }
        return Math.max(...loads);
      }),
    );
  const before = longest(balanceLinuxCoreMatrix(original));
  const after = longest(balanceLinuxCoreMatrix(original, undefined, 1.5));
  assert(after < before, `${before}s -> ${after}s`);
  console.log(
    `Measured Linux checkpoint critical path: ${before}s -> ${after}s`,
  );
});

test("four unit shards preserve every measured file once and halve predicted renderer work", () => {
  const evidence = JSON.parse(
    readFileSync(
      new URL("../ci/wework-unit-test-durations.json", import.meta.url),
      "utf8",
    ),
  );
  const files = Object.keys(evidence.milliseconds);
  const split = (count) =>
    Array.from({ length: count }, (_, index) =>
      balanceUnitTests(files, index + 1, count),
    );
  const longest = (shards) =>
    Math.max(
      ...shards.map((shard) =>
        shard.reduce(
          (sum, file) =>
            sum + evidence.milliseconds[file] + evidence.perFileOverheadMs,
          0,
        ),
      ),
    );
  assert.deepEqual(split(4).flat().sort(), [...files].sort());
  assert(longest(split(4)) < longest(split(2)) * 0.55);
});

test("Cloud capacity adds four runners without duplicating or dropping checkpoints", () => {
  const matrix = fullMatrix("cloud");
  const seconds = JSON.parse(
    readFileSync(
      new URL("../ci/wework-linux-checkpoint-durations.json", import.meta.url),
    ),
  ).scopes.cloud;
  const balanced = balanceLinuxCoreMatrix(matrix, seconds, 1.5, "cloud");
  assert.equal(balanced.include.length, 12);
  assert.deepEqual(checkpoints(balanced), checkpoints(matrix));
  assert.equal(new Set(checkpoints(balanced)).size, checkpoints(matrix).length);
  assert(balanced.include.every((entry) => entry.segments.length > 0));
  // Moved Assistant groups are expanded before balancing; every actual Cloud
  // checkpoint must have a measured duration, including group members.
  assert.deepEqual(
    checkpoints(matrix).filter((checkpoint) => seconds[checkpoint] === undefined),
    [],
  );
});
