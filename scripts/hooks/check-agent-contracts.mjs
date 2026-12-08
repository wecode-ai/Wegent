#!/usr/bin/env node
/**
 * Enforce repository-wide agent hygiene, mobile error-boundary, and desktop E2E contracts.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

const FORBIDDEN_TRACKED_PATTERNS = [
  { re: /(?:^|\/)\.live-architecture(?:\/|$)/, label: ".live-architecture/" },
  { re: /^docs\/superpowers\//, label: "docs/superpowers/" },
  { re: /^docs\/(?:en|zh)\/architecture\//, label: "docs/{en,zh}/architecture/" },
  { re: /(?:^|\/)test-results\//, label: "test-results/" },
  { re: /(?:^|\/)playwright-report\//, label: "playwright-report/" },
  {
    re: /(?:^|\/)\.auth\/[^/]+\.json$/,
    label: ".auth/*.json session credentials",
  },
];

function walkFiles(dir, extRe) {
  let out = [];
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if (err && err.code === "ENOENT") return out;
    throw err;
  }
  for (const entry of entries) {
    if (
      ["node_modules", "dist", "target", "vendor", "test-results"].includes(
        entry.name,
      )
    )
      continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out = out.concat(walkFiles(full, extRe));
    else if (extRe.test(entry.name)) out.push(full);
  }
  return out;
}

export function checkTrackedHygiene(repoRoot = DEFAULT_ROOT) {
  const errors = [];
  const out = execFileSync("git", ["ls-files", "-z"], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  for (const file of out.split("\0").filter(Boolean)) {
    if (!existsSync(join(repoRoot, file))) continue;
    for (const { re, label } of FORBIDDEN_TRACKED_PATTERNS) {
      if (re.test(file)) {
        errors.push(
          `Forbidden tracked artifact/credential (${label}): ${file}`,
        );
      }
    }
  }
  return errors;
}

export function checkMobileErrorBoundary(repoRoot = DEFAULT_ROOT) {
  const errors = [];
  const mobileSrc = join(repoRoot, "wework-mobile/src");
  for (const file of walkFiles(mobileSrc, /\.(ts|tsx)$/)) {
    if (/\.(test|spec)\.(ts|tsx)$/.test(file)) continue;
    const src = readFileSync(file, "utf8");
    if (
      /import\s*\{[^}]*\bSnackbar\b[^}]*\}\s*from\s*['"]react-native-paper['"]/.test(
        src,
      )
    ) {
      errors.push(
        `${file.slice(repoRoot.length + 1)}: Do not use react-native-paper Snackbar; use showErrorAlert, NativeErrorAlert, or ErrorNotice.`,
      );
    }
  }
  return errors;
}

export function checkDesktopE2eDefaultTimeouts(repoRoot = DEFAULT_ROOT) {
  const errors = [];
  const e2eDir = join(repoRoot, "wework/e2e/desktop");
  for (const file of walkFiles(e2eDir, /\.(mjs|js|ts)$/)) {
    if (file.includes("upgrade-")) continue;
    const src = readFileSync(file, "utf8");
    if (
      /\b(?:DEFAULT_STEP_TIMEOUT_MS|STEP_TIMEOUT_MS)\s*=\s*120_?000\b/.test(src)
    ) {
      errors.push(
        `${file.slice(repoRoot.length + 1)}: Do not restore a broad 120s default desktop E2E step timeout (keep 10s default and pass explicit timeoutMs only for slow operations).`,
      );
    }
  }
  return errors;
}

export function runAllAgentContractChecks(repoRoot = DEFAULT_ROOT) {
  return [
    ...checkTrackedHygiene(repoRoot),
    ...checkMobileErrorBoundary(repoRoot),
    ...checkDesktopE2eDefaultTimeouts(repoRoot),
  ];
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const errors = runAllAgentContractChecks();
  if (errors.length > 0) {
    console.error(
      `Agent contract check failed (${errors.length} violation(s)):`,
    );
    for (const err of errors) console.error(`  - ${err}`);
    process.exitCode = 1;
  } else {
    console.log(
      "Agent contract checks passed (tracked hygiene, mobile error boundary, E2E timeouts).",
    );
  }
}
