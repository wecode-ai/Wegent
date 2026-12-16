import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const workflow = readFileSync(
  new URL("../workflows/wework-e2e.yml", import.meta.url),
  "utf8",
);
const expression = workflow.match(
  /^      windows_desktop_core_e2e: \$\{\{ (.+) \}\}$/m,
)?.[1];
assert.ok(expression, "Windows scheduling must have a shared output");
const jsExpression = expression
  .replaceAll("labels.*.name", "labels")
  .replace("steps.windows-matrix", 'steps["windows-matrix"]');
const evaluate = new Function(
  "github",
  "inputs",
  "steps",
  "contains",
  `return ${jsExpression}`,
);
const contains = (values, value) => values.includes(value);
const steps = {
  classify: { outputs: { wework_desktop_core_e2e: "true" } },
  "windows-matrix": { outputs: { matrix: "" } },
};
for (const [name, eventName, action, labels, draft, label, expected, matrix] of [
  [
    "label applied",
    "pull_request",
    "labeled",
    ["ci:all"],
    false,
    "ci:all",
    true,
  ],
  [
    "subsequent push",
    "pull_request",
    "synchronize",
    ["ci:all"],
    false,
    undefined,
    true,
  ],
  [
    "ready for review",
    "pull_request",
    "ready_for_review",
    ["ci:all"],
    false,
    undefined,
    true,
  ],
  [
    "unrelated label",
    "pull_request",
    "labeled",
    ["ci:all", "bug"],
    false,
    "bug",
    false,
  ],
  ["ordinary PR", "pull_request", "synchronize", [], false, undefined, false],
  [
    "draft PR",
    "pull_request",
    "synchronize",
    ["ci:all"],
    true,
    undefined,
    false,
  ],
  ["schedule", "schedule", undefined, [], false, undefined, true],
  ["manual run", "workflow_dispatch", undefined, [], false, undefined, true],
  ["merge queue", "merge_group", undefined, [], false, undefined, false],
  [
    "empty matrix",
    "workflow_dispatch",
    undefined,
    [],
    false,
    undefined,
    false,
    { include: [] },
  ],
]) {
  const github = {
    event_name: eventName,
    event: { action, label: { name: label }, pull_request: { labels, draft } },
  };
  steps["windows-matrix"].outputs.matrix = JSON.stringify(matrix ?? { include: [{}] });
  assert.equal(
    evaluate(github, {}, steps, contains),
    expected,
    name,
  );
}

steps["windows-matrix"].outputs.matrix = JSON.stringify({ include: [{}] });
assert.equal(
  evaluate(
    { event_name: "workflow_dispatch" },
    { opencode_without_codex_only: true },
    steps,
    contains,
  ),
  false,
  "OpenCode-only manual runs must omit Windows even with a populated matrix",
);

const gate = "needs.changes.outputs.windows_desktop_core_e2e == 'true'";
const cloudBlock = workflow
  .split("  wework-desktop-cloud-e2e:\n")[1]
  .split(/\n  [\w-]+:\n/)[0];
assert.match(
  cloudBlock,
  /if: contains\(matrix.segments, 'plugin-write-coordination'\)[^\n]*\n\s+uses: \.\/\.github\/actions\/setup-minio-e2e/,
  "Cloud plugin write coordination must use real object storage for sync recovery",
);
assert.doesNotMatch(
  cloudBlock,
  /'plugin-(?:catalog|operation)-boundaries'/,
  "Plugin resilience must reuse the existing cloud checkpoint resources",
);
for (const job of [
  "wework-desktop-core-e2e",
  "wework-desktop-windows-core-e2e",
]) {
  const block = workflow.split(`  ${job}:\n`)[1].split(/\n  [\w-]+:\n/)[0];
  assert.match(
    block,
    /if: .*contains\(matrix.segments, 'collaboration-issue-mcp-comments'\).*contains\(matrix.segments, 'collaboration-delivery-editing'\)/,
    `${job} must prepare real object storage for both collaboration segments`,
  );
  if (job === "wework-desktop-windows-core-e2e") {
    assert.match(
      block,
      /Copy-Item -LiteralPath \$source -Destination \$target -Force/,
    );
    assert.match(
      block,
      /Join-Path \$env:GITHUB_WORKSPACE "wework\\test-results\\windows-e2e-tools\\minio"/,
    );
    assert.match(block, /WEWORK_E2E_MINIO_BIN=\$target/);
    assert.doesNotMatch(
      block,
      /uses: \.\/\.github\/actions\/setup-minio-e2e/,
      "A later composite setup must not overwrite the standard user's workspace path",
    );
  } else {
    assert.match(block, /uses: \.\/\.github\/actions\/setup-minio-e2e/);
  }
}
for (const job of [
  "build-wework-desktop-windows-core-e2e",
  "wework-desktop-windows-core-e2e",
]) {
  const block = workflow.split(`  ${job}:\n`)[1].split(/\n  [\w-]+:\n/)[0];
  assert.equal(block.match(/^    if: (.+)$/m)?.[1], gate, job);
}
assert.ok(
  workflow.includes("RUN_WINDOWS_DESKTOP_CORE_E2E: ${{ " + gate + " }}"),
);

const script = execFileSync(
  "ruby",
  [
    "-ryaml",
    "-e",
    `jobs = YAML.safe_load(STDIN.read).fetch("jobs")
     steps = jobs.fetch("wework-e2e-summary").fetch("steps")
     check = steps.find { |step| step["name"] == "Check Wework E2E results" }
     print check.fetch("run")`,
  ],
  { input: workflow, encoding: "utf8" },
);
for (const [buildResult, shardResult, expected, scheduled = "true"] of [
  ["success", "success", 0],
  ["skipped", "success", 1],
  ["success", "skipped", 1],
  ["failure", "success", 1],
  ["success", "failure", 1],
  ["success", "cancelled", 1],
  ["failure", "skipped", 1],
  ["failure", "skipped", 0, "false"],
]) {
  const result = spawnSync("bash", ["-eo", "pipefail", "-c", script], {
    env: {
      ...process.env,
      CHANGES_RESULT: "success",
      GITHUB_STEP_SUMMARY: "/dev/null",
      RUN_WINDOWS_DESKTOP_CORE_E2E: scheduled,
      WINDOWS_DESKTOP_CORE_BUILD_RESULT: buildResult,
      WINDOWS_DESKTOP_CORE_E2E_RESULT: shardResult,
    },
    encoding: "utf8",
  });
  assert.equal(
    result.status,
    expected,
    `${buildResult}/${shardResult}: ${result.stdout}${result.stderr}`,
  );
  const unsuccessful = [];
  if (scheduled === "true" && buildResult !== "success") {
    unsuccessful.push(`- Windows Wework desktop Core E2E build completed with: ${buildResult}`);
  }
  if (scheduled === "true" && shardResult !== "success") {
    unsuccessful.push(`- Windows Wework desktop Core E2E completed with: ${shardResult}`);
  }
  assert.deepEqual(
    result.stdout.split("\n").filter((line) => line.startsWith("- ")),
    unsuccessful,
  );
}
assert.ok(
  workflow.includes(
    "node wework/e2e/desktop/run-checkpoints.mjs --memory-only",
  ),
);
console.log("Windows CI event coverage and required-result checks passed");
