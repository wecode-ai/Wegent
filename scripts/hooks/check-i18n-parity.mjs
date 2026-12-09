#!/usr/bin/env node
/**
 * Enforce frontend & Wework i18n namespace registration and locale key/placeholder parity.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const PLURAL_SUFFIX_RE = /_(zero|one|two|few|many|other)$/;
const PLACEHOLDER_RE = /\{\{(\w+)\}\}/g;
const STORYBOOK_ONLY_NAMESPACES = new Set(["componentCatalog"]);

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

function escapeRe(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripJsComments(source) {
  let out = "";
  let quote = null;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (quote) {
      out += ch;
      if (ch === "\\" && i + 1 < source.length) {
        out += source[++i];
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      const nl = source.indexOf("\n", i + 2);
      if (nl === -1) break;
      out += "\n";
      i = nl;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      if (end === -1) break;
      i = end + 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
    }
    out += ch;
  }
  return out;
}

function extractBalancedBlock(source, openIndex, openChar = "{", closeChar = "}") {
  if (openIndex < 0 || source[openIndex] !== openChar) return null;
  let depth = 0;
  let quote = null;
  for (let i = openIndex; i < source.length; i++) {
    const ch = source[i];
    if (quote) {
      if (ch === "\\") {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      const nl = source.indexOf("\n", i + 2);
      if (nl === -1) return null;
      i = nl;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      if (end === -1) return null;
      i = end + 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === openChar) depth++;
    else if (ch === closeChar) {
      depth--;
      if (depth === 0) return source.slice(openIndex, i + 1);
    }
  }
  return null;
}

function extractObjectPropertyBlock(source, propPattern) {
  const match = propPattern.exec(source);
  if (!match) return null;
  const openIdx = source.indexOf("{", match.index + match[0].length - 1);
  return extractBalancedBlock(source, openIdx, "{", "}");
}

function extractArrayPropertyBlock(source, propPattern) {
  const match = propPattern.exec(source);
  if (!match) return null;
  const openIdx = source.indexOf("[", match.index + match[0].length - 1);
  return extractBalancedBlock(source, openIdx, "[", "]");
}

function findImportedVar(source, locale, ns) {
  const re = new RegExp(
    `import\\s+([A-Za-z_$][\\w$]*)\\s+from\\s+['"][^'"]*locales/${escapeRe(locale)}/${escapeRe(ns)}\\.json['"]`,
  );
  const m = re.exec(source);
  return m ? m[1] : null;
}

function isBoundInLocaleResources(localeBlock, ns, varName) {
  if (!localeBlock || !varName) return false;
  const directRe = new RegExp(
    `(?:['"]${escapeRe(ns)}['"]|\\b${escapeRe(ns)})\\s*:\\s*${escapeRe(varName)}\\b`,
  );
  if (directRe.test(localeBlock)) return true;
  const nsObjBlock = extractObjectPropertyBlock(
    localeBlock,
    new RegExp(`(?:['"]${escapeRe(ns)}['"]|\\b${escapeRe(ns)})\\s*:\\s*\\{`),
  );
  if (!nsObjBlock) return false;
  return new RegExp(`\\.\\.\\.${escapeRe(varName)}\\b`).test(nsObjBlock);
}

function verifyWeworkRegistration(source, fileLabel, ns, { requireNsArray }) {
  const errors = [];
  const enVar = findImportedVar(source, "en", ns);
  const zhVar = findImportedVar(source, "zh-CN", ns);
  if (!enVar || !zhVar) {
    errors.push(
      `${fileLabel} is missing en/zh-CN import for namespace "${ns}"`,
    );
    return errors;
  }

  const resourcesBlock = extractObjectPropertyBlock(source, /\bresources\s*:\s*\{/);
  const enBlock = resourcesBlock
    ? extractObjectPropertyBlock(resourcesBlock, /(?:['"]en['"]|\ben)\s*:\s*\{/)
    : null;
  const zhBlock = resourcesBlock
    ? extractObjectPropertyBlock(resourcesBlock, /['"]zh-CN['"]\s*:\s*\{/)
    : null;

  if (!isBoundInLocaleResources(enBlock, ns, enVar)) {
    errors.push(
      `${fileLabel} imports "${enVar}" but does not register "${ns}" under resources.en`,
    );
  }
  if (!isBoundInLocaleResources(zhBlock, ns, zhVar)) {
    errors.push(
      `${fileLabel} imports "${zhVar}" but does not register "${ns}" under resources['zh-CN']`,
    );
  }

  if (requireNsArray) {
    const nsArrayBlock = extractArrayPropertyBlock(source, /\bns\s*:\s*\[/);
    const nsEntryRe = new RegExp(`['"]${escapeRe(ns)}['"]`);
    if (!nsArrayBlock || !nsEntryRe.test(nsArrayBlock)) {
      errors.push(
        `${fileLabel} is missing "${ns}" in the i18next ns: [...] registration list`,
      );
    }
  }
  return errors;
}

export function checkFrontendI18n(repoRoot = DEFAULT_ROOT) {
  const errors = [];
  const localesDir = join(repoRoot, "frontend/src/i18n/locales");
  const setupSource = stripJsComments(
    readFileSync(join(repoRoot, "frontend/src/i18n/setup.ts"), "utf8"),
  );
  const supportedLangsBlock = extractArrayPropertyBlock(
    setupSource,
    /\bsupportedLanguages(?:\s*:[^=]+)?\s*=\s*\[/,
  );
  const declaredLangs = supportedLangsBlock
    ? [...supportedLangsBlock.matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1])
    : [];
  if (declaredLangs.length === 0) {
    errors.push(
      "frontend/src/i18n/setup.ts is missing supportedLanguages declaration",
    );
  }
  const declaredLangSet = new Set(declaredLangs);
  if (declaredLangs.length > 0 && !declaredLangSet.has("en")) {
    errors.push(
      'frontend/src/i18n/setup.ts supportedLanguages must include "en"',
    );
  }

  const existingDirs = new Set(
    existsSync(localesDir)
      ? readdirSync(localesDir, { withFileTypes: true })
          .filter((d) => d.isDirectory())
          .map((d) => d.name)
      : [],
  );
  for (const lang of declaredLangs) {
    if (!existingDirs.has(lang)) {
      errors.push(
        `Missing locale directory for declared language "${lang}": frontend/src/i18n/locales/${lang}`,
      );
    }
  }
  for (const dir of [...existingDirs].sort()) {
    if (declaredLangs.length > 0 && !declaredLangSet.has(dir)) {
      errors.push(
        `Undeclared locale directory frontend/src/i18n/locales/${dir} (not listed in supportedLanguages)`,
      );
    }
  }

  if (!existingDirs.has("en")) {
    if (!declaredLangSet.has("en")) {
      errors.push("Missing locale directory: frontend/src/i18n/locales/en");
    }
    return errors;
  }

  const enFiles = readdirSync(join(localesDir, "en"))
    .filter((f) => f.endsWith(".json"))
    .map((f) => f.replace(/\.json$/, ""))
    .sort();
  const enFileSet = new Set(enFiles);

  const langs = [
    ...new Set([
      ...declaredLangs.filter((l) => l !== "en"),
      ...[...existingDirs].filter((d) => d !== "en"),
    ]),
  ].sort();

  const allNamespaces = new Set(enFiles);
  for (const lang of langs) {
    if (!existingDirs.has(lang)) continue;
    const langFiles = readdirSync(join(localesDir, lang))
      .filter((f) => f.endsWith(".json"))
      .map((f) => f.replace(/\.json$/, ""))
      .sort();
    for (const ns of langFiles) {
      allNamespaces.add(ns);
      if (!enFileSet.has(ns)) {
        errors.push(
          `Extra locale file frontend/src/i18n/locales/${lang}/${ns}.json (missing in en)`,
        );
      }
    }
  }

  const loaderNsBlock = extractArrayPropertyBlock(
    setupSource,
    /\bconst\s+namespaces\s*=\s*\[/,
  );
  const initNsBlock = extractArrayPropertyBlock(setupSource, /\bns\s*:\s*\[/);
  const loaderNamespaces = loaderNsBlock
    ? [...loaderNsBlock.matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1])
    : [];
  const initNamespaces = initNsBlock
    ? [...initNsBlock.matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1])
    : [];
  const loaderNsSet = new Set(loaderNamespaces);
  const initNsSet = new Set(initNamespaces);
  const declaredNamespaces = new Set([...loaderNamespaces, ...initNamespaces]);

  if (loaderNamespaces.length === 0) {
    errors.push(
      "frontend/src/i18n/setup.ts is missing loadTranslations() namespaces declaration",
    );
  }
  if (initNamespaces.length === 0) {
    errors.push(
      "frontend/src/i18n/setup.ts is missing initI18n() ns declaration",
    );
  }

  for (const ns of [...new Set([...allNamespaces, ...declaredNamespaces])].sort()) {
    if (!loaderNsSet.has(ns)) {
      errors.push(
        `frontend/src/i18n/setup.ts is missing "${ns}" in loadTranslations() namespaces list`,
      );
    }
    if (!initNsSet.has(ns)) {
      errors.push(
        `frontend/src/i18n/setup.ts is missing "${ns}" in initI18n() ns list`,
      );
    }
  }

  for (const ns of [...declaredNamespaces].sort()) {
    if (!enFileSet.has(ns)) {
      errors.push(
        `Missing locale file for declared namespace "${ns}": frontend/src/i18n/locales/en/${ns}.json`,
      );
    }
    for (const lang of langs) {
      if (!existingDirs.has(lang)) continue;
      if (!existsSync(join(localesDir, lang, `${ns}.json`))) {
        errors.push(
          `Missing locale file for declared namespace "${ns}": frontend/src/i18n/locales/${lang}/${ns}.json`,
        );
      }
    }
  }

  for (const ns of enFiles) {
    const enMap = flattenKeys(
      JSON.parse(readFileSync(join(localesDir, "en", `${ns}.json`), "utf8")),
    );
    for (const lang of langs) {
      if (!existingDirs.has(lang)) continue;
      const targetPath = join(localesDir, lang, `${ns}.json`);
      if (!existsSync(targetPath)) {
        if (!declaredNamespaces.has(ns)) {
          errors.push(
            `Missing or invalid locale file: frontend/src/i18n/locales/${lang}/${ns}.json`,
          );
        }
        continue;
      }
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
  const indexSource = stripJsComments(
    readFileSync(join(repoRoot, "wework/src/i18n/index.ts"), "utf8"),
  );
  const storybookSource = stripJsComments(
    readFileSync(join(repoRoot, "wework/.storybook/preview.tsx"), "utf8"),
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
    if (STORYBOOK_ONLY_NAMESPACES.has(ns)) {
      errors.push(
        ...verifyWeworkRegistration(
          storybookSource,
          "wework/.storybook/preview.tsx",
          ns,
          { requireNsArray: false },
        ),
      );
    } else {
      errors.push(
        ...verifyWeworkRegistration(indexSource, "wework/src/i18n/index.ts", ns, {
          requireNsArray: true,
        }),
      );
    }

    let enMap;
    try {
      enMap = flattenKeys(
        JSON.parse(readFileSync(join(localesDir, "en", `${ns}.json`), "utf8")),
      );
    } catch {
      errors.push(
        `Missing or invalid locale file: wework/src/i18n/locales/en/${ns}.json`,
      );
      continue;
    }
    let zhMap;
    try {
      zhMap = flattenKeys(
        JSON.parse(
          readFileSync(join(localesDir, "zh-CN", `${ns}.json`), "utf8"),
        ),
      );
    } catch {
      errors.push(
        `Missing or invalid locale file: wework/src/i18n/locales/zh-CN/${ns}.json`,
      );
      continue;
    }

    const checkedPluralBases = new Set();

    for (const [key, enVal] of enMap.entries()) {
      const suffixMatch = key.match(PLURAL_SUFFIX_RE);
      const zhExactVal = zhMap.get(key);
      const isCountPlural =
        suffixMatch !== null &&
        (placeholders(enVal).includes("count") ||
          placeholders(zhExactVal).includes("count"));

      if (suffixMatch && (!zhMap.has(key) || isCountPlural)) {
        const base = key.slice(0, -suffixMatch[0].length);
        const suffix = suffixMatch[1];
        const hasEnOne = enMap.has(`${base}_one`);
        const hasEnOther = enMap.has(`${base}_other`);
        const zhPluralVal =
          zhExactVal ?? zhMap.get(base) ?? zhMap.get(`${base}_other`);

        if (zhPluralVal === undefined) {
          errors.push(
            `Missing key "${key}" in wework/src/i18n/locales/zh-CN/${ns}.json`,
          );
          continue;
        }

        if (!checkedPluralBases.has(base)) {
          checkedPluralBases.add(base);
          if (suffix === "one" && !hasEnOther) {
            errors.push(
              `Missing English plural counterpart "${base}_other" in wework/src/i18n/locales/en/${ns}.json`,
            );
          } else if (suffix === "other" && !hasEnOne) {
            errors.push(
              `Missing English plural counterpart "${base}_one" in wework/src/i18n/locales/en/${ns}.json`,
            );
          }
        }

        const ep = placeholders(enVal);
        const zp = placeholders(zhPluralVal);
        if (ep.join(",") !== zp.join(",")) {
          errors.push(
            `Placeholder mismatch for "${key}" in wework/${ns}.json: en=[${ep}] vs zh-CN=[${zp}]`,
          );
        }
        continue;
      }

      if (!zhMap.has(key)) {
        errors.push(
          `Missing key "${key}" in wework/src/i18n/locales/zh-CN/${ns}.json`,
        );
        continue;
      }

      const zhVal = zhMap.get(key);
      const ep = placeholders(enVal);
      const zp = placeholders(zhVal);
      if (ep.join(",") !== zp.join(",")) {
        errors.push(
          `Placeholder mismatch for "${key}" in wework/${ns}.json: en=[${ep}] vs zh-CN=[${zp}]`,
        );
      }
    }

    for (const key of zhMap.keys()) {
      if (enMap.has(key)) continue;
      const base = key.endsWith("_other") ? key.slice(0, -"_other".length) : key;
      if (enMap.has(`${base}_one`) && enMap.has(`${base}_other`)) {
        continue;
      }
      errors.push(
        `Missing key "${key}" in wework/src/i18n/locales/en/${ns}.json`,
      );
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
