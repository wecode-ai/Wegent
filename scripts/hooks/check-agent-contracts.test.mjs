import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  checkDesktopE2eDefaultTimeouts,
  checkMobileErrorBoundary,
  checkTrackedHygiene,
  runAllAgentContractChecks,
} from "./check-agent-contracts.mjs";

function write(root, rel, content) {
  const full = join(root, rel);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content, "utf8");
}

test("passes on the real repository", () => {
  assert.deepEqual(runAllAgentContractChecks(), []);
});

test("catches tracked credentials/test-results, mobile Snackbar, and 120s E2E step timeout", (t) => {
  const root = mkdtempSync(join(tmpdir(), "agent-contracts-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["config", "core.quotePath", "true"], { cwd: root });
  write(root, "frontend/e2e/.auth/user.json", "{}");
  write(root, "wework/test-results/run/app.log", "log");
  write(root, "docs/superpowers/plans/scratch.md", "# scratch\n");
  write(root, "docs/en/architecture/local-record.md", "# local\n");
  write(root, "docs/superpowers/plans/中文草稿.md", "# chinese scratch\n");
  write(root, "wework/test-results/中文目录/app.log", "log");
  execFileSync(
    "git",
    [
      "add",
      "-f",
      "frontend/e2e/.auth/user.json",
      "wework/test-results/run/app.log",
      "docs/superpowers/plans/scratch.md",
      "docs/en/architecture/local-record.md",
      "docs/superpowers/plans/中文草稿.md",
      "wework/test-results/中文目录/app.log",
    ],
    {
      cwd: root,
    },
  );
  const hygiene = checkTrackedHygiene(root);
  assert.equal(hygiene.length, 6);
  assert.ok(hygiene.some((msg) => msg.includes("中文草稿.md")));
  assert.ok(hygiene.some((msg) => msg.includes("中文目录/app.log")));

  write(
    root,
    "wework-mobile/src/components/BadScreen.tsx",
    "import { Snackbar, Text } from 'react-native-paper'\nexport const Bad = () => null\n",
  );
  assert.equal(checkMobileErrorBoundary(root).length, 1);

  write(
    root,
    "wework/e2e/desktop/helpers.mjs",
    "const STEP_TIMEOUT_MS = 120_000\n",
  );
  assert.equal(checkDesktopE2eDefaultTimeouts(root).length, 1);
});
