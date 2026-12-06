#!/usr/bin/env node
/**
 * Enforce frontend & Wework i18n namespace registration and locale key/placeholder parity.
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const PLURAL_SUFFIX_RE = /_(zero|one|two|few|many|other)$/;
const PLACEHOLDER_RE = /\{\{(\w+)\}\}/g;

export function flattenKeys(obj, prefix = "") {
  const out = new Map();
  for (const [k, v] of Object.entries(obj)) {
    const full = prefix ? `${prefix}.${k}` : k;
    if (v !== null && typeof v === "object" && !Array.isArray(v)) {
      for (const [ck, cv] of flattenKeys(v, full)) out.set(ck, cv);
    } else {
      out.set(full, v);
    }
  }
  return out;
}

function placeholders(val) {
  if (typeof val !== "string") return [];
  return [
    ...new Set([...val.matchAll(PLACEHOLDER_RE)].map((m) => m[1])),
  ].sort();
}

export function checkFrontendI18n(repoRoot = DEFAULT_ROOT) {
  const errors = [];
  const localesDir = join(repoRoot, "frontend/src/i18n/locales");
  const setupSource = readFileSync(
    join(repoRoot, "frontend/src/i18n/setup.ts"),
    "utf8",
  );
  const enFiles = readdirSync(join(localesDir, "en"))
    .filter((f) => f.endsWith(".json"))
    .map((f) => f.replace(/\.json$/, ""))
    .sort();

  for (const ns of enFiles) {
    if (!new RegExp(`['"]${ns.replace("-", "\\-")}['"]`).test(setupSource)) {
      errors.push(
        `frontend/src/i18n/setup.ts is missing namespace registration for "${ns}" (found in locales/en/${ns}.json)`,
      );
    }
  }

  const langs = readdirSync(localesDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name !== "en")
    .map((d) => d.name)
    .sort();

  for (const ns of enFiles) {
    const enMap = flattenKeys(
      JSON.parse(readFileSync(join(localesDir, "en", `${ns}.json`), "utf8")),
    );
    for (const lang of langs) {
      const targetPath = join(localesDir, lang, `${ns}.json`);
      let targetMap;
      try {
        targetMap = flattenKeys(JSON.parse(readFileSync(targetPath, "utf8")));
      } catch {
        errors.push(
          `Missing or invalid locale file: frontend/src/i18n/locales/${lang}/${ns}.json`,
        );
        continue;
      }
      for (const key of enMap.keys()) {
        if (!targetMap.has(key)) {
          errors.push(
            `Missing key "${key}" in frontend/src/i18n/locales/${lang}/${ns}.json`,
          );
        } else {
          const ep = placeholders(enMap.get(key));
          const tp = placeholders(targetMap.get(key));
          if (ep.join(",") !== tp.join(",")) {
            errors.push(
              `Placeholder mismatch for "${key}" in frontend/${lang}/${ns}.json: expected [${ep}], got [${tp}]`,
            );
          }
        }
      }
      for (const key of targetMap.keys()) {
        if (!enMap.has(key)) {
          errors.push(
            `Extra key "${key}" in frontend/src/i18n/locales/${lang}/${ns}.json (missing in en)`,
          );
        }
      }
    }
  }
  return errors;
}

export function checkWeworkI18n(repoRoot = DEFAULT_ROOT) {
  const errors = [];
  const localesDir = join(repoRoot, "wework/src/i18n/locales");
  const indexSource = readFileSync(
    join(repoRoot, "wework/src/i18n/index.ts"),
    "utf8",
  );
  const storybookSource = readFileSync(
    join(repoRoot, "wework/.storybook/preview.tsx"),
    "utf8",
  );

  const enFiles = readdirSync(join(localesDir, "en"))
    .filter((f) => f.endsWith(".json"))
    .map((f) => f.replace(/\.json$/, ""))
    .sort();
  const zhFiles = readdirSync(join(localesDir, "zh-CN"))
    .filter((f) => f.endsWith(".json"))
    .map((f) => f.replace(/\.json$/, ""))
    .sort();

  if (enFiles.join(",") !== zhFiles.join(",")) {
    errors.push(
      `Wework locale file mismatch: en=[${enFiles}] vs zh-CN=[${zhFiles}]`,
    );
  }

  for (const ns of enFiles) {
    const pattern = new RegExp(`locales/en/${ns}\\.json`);
    if (!pattern.test(indexSource) && !pattern.test(storybookSource)) {
      errors.push(
        `wework/src/i18n/index.ts is missing namespace registration for "${ns}"`,
      );
    }
    const enMap = flattenKeys(
      JSON.parse(readFileSync(join(localesDir, "en", `${ns}.json`), "utf8")),
    );
    const zhMap = flattenKeys(
      JSON.parse(readFileSync(join(localesDir, "zh-CN", `${ns}.json`), "utf8")),
    );
    const enBase = new Set(
      [...enMap.keys()].map((k) => k.replace(PLURAL_SUFFIX_RE, "")),
    );
    const zhBase = new Set(
      [...zhMap.keys()].map((k) => k.replace(PLURAL_SUFFIX_RE, "")),
    );

    for (const bk of enBase) {
      if (!zhBase.has(bk)) {
        errors.push(
          `Missing key "${bk}" in wework/src/i18n/locales/zh-CN/${ns}.json`,
        );
      }
    }
    for (const bk of zhBase) {
      if (!enBase.has(bk)) {
        errors.push(
          `Missing key "${bk}" in wework/src/i18n/locales/en/${ns}.json`,
        );
      }
    }
    for (const [key, enVal] of enMap.entries()) {
      const zhVal =
        zhMap.get(key) ?? zhMap.get(key.replace(PLURAL_SUFFIX_RE, ""));
      if (zhVal !== undefined) {
        const ep = placeholders(enVal);
        const zp = placeholders(zhVal);
        if (ep.join(",") !== zp.join(",")) {
          errors.push(
            `Placeholder mismatch for "${key}" in wework/${ns}.json: en=[${ep}] vs zh-CN=[${zp}]`,
          );
        }
      }
    }
  }
  return errors;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const errors = [...checkFrontendI18n(), ...checkWeworkI18n()];
  if (errors.length > 0) {
    console.error(`i18n parity check failed (${errors.length} violation(s)):`);
    for (const err of errors) console.error(`  - ${err}`);
    process.exitCode = 1;
  } else {
    console.log(
      "i18n parity check passed (frontend + wework namespaces, keys, and placeholders).",
    );
  }
}
