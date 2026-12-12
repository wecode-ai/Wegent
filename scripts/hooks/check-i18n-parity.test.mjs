import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { checkFrontendI18n, checkWeworkI18n } from "./check-i18n-parity.mjs";

function write(root, rel, content) {
  const full = join(root, rel);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content, "utf8");
}

test("passes on the real repository locales and namespace registrations", () => {
  assert.deepEqual(checkFrontendI18n(), []);
  assert.deepEqual(checkWeworkI18n(), []);
});

test("rejects unregistered namespaces, zh-only frontend files, unused imports, missing keys, and placeholder drift", (t) => {
  const root = mkdtempSync(join(tmpdir(), "i18n-parity-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  write(
    root,
    "frontend/src/i18n/setup.ts",
    `export const supportedLanguages = ['en', 'zh-CN']
async function loadTranslations() {
  const namespaces = ['common', 'loaderOnly']
}
i18next.init({
  ns: ['common', 'initOnly'],
})
`,
  );
  write(
    root,
    "frontend/src/i18n/locales/en/common.json",
    JSON.stringify({ greet: "Hello {{name}}", onlyEn: "Only EN" }),
  );
  write(
    root,
    "frontend/src/i18n/locales/en/loaderOnly.json",
    JSON.stringify({ k: "v" }),
  );
  write(
    root,
    "frontend/src/i18n/locales/en/initOnly.json",
    JSON.stringify({ k: "v" }),
  );
  write(
    root,
    "frontend/src/i18n/locales/en/unregistered.json",
    JSON.stringify({ k: "v" }),
  );
  write(
    root,
    "frontend/src/i18n/locales/zh-CN/common.json",
    JSON.stringify({ greet: "你好 {{user}}" }),
  );
  write(
    root,
    "frontend/src/i18n/locales/zh-CN/loaderOnly.json",
    JSON.stringify({ k: "值" }),
  );
  write(
    root,
    "frontend/src/i18n/locales/zh-CN/initOnly.json",
    JSON.stringify({ k: "值" }),
  );
  write(
    root,
    "frontend/src/i18n/locales/zh-CN/unregistered.json",
    JSON.stringify({ k: "值" }),
  );
  write(
    root,
    "frontend/src/i18n/locales/zh-CN/zhOnly.json",
    JSON.stringify({ k: "仅中文" }),
  );

  const feErrors = checkFrontendI18n(root);
  assert.ok(
    feErrors.some((e) =>
      e.includes('missing "unregistered" in loadTranslations() namespaces list'),
    ),
  );
  assert.ok(
    feErrors.some((e) =>
      e.includes('missing "unregistered" in initI18n() ns list'),
    ),
  );
  assert.ok(
    feErrors.some((e) =>
      e.includes('missing "loaderOnly" in initI18n() ns list'),
    ),
  );
  assert.ok(
    feErrors.some((e) =>
      e.includes('missing "initOnly" in loadTranslations() namespaces list'),
    ),
  );
  assert.ok(
    feErrors.some((e) =>
      e.includes(
        "Extra locale file frontend/src/i18n/locales/zh-CN/zhOnly.json (missing in en)",
      ),
    ),
  );
  assert.ok(
    feErrors.some((e) =>
      e.includes('missing "zhOnly" in loadTranslations() namespaces list'),
    ),
  );
  assert.ok(feErrors.some((e) => e.includes('Missing key "onlyEn"')));
  assert.ok(
    feErrors.some((e) => e.includes('Placeholder mismatch for "greet"')),
  );

  // Wework:
  // - common: properly imported & registered in resources + ns (using spread form)
  // - importedOnly: imported in index.ts but NOT added to resources or ns -> must fail
  // - appOnly: only imported/registered in Storybook preview.tsx -> must fail
  // - componentCatalog: Storybook-only allowlisted & properly registered in preview.tsx -> must pass
  write(
    root,
    "wework/src/i18n/index.ts",
    `import enCommon from './locales/en/common.json'
import zhCommon from './locales/zh-CN/common.json'
import enImportedOnly from './locales/en/importedOnly.json'
import zhImportedOnly from './locales/zh-CN/importedOnly.json'
i18n.init({
  resources: {
    en: {
      common: { ...enCommon },
    },
    'zh-CN': {
      common: { ...zhCommon },
    },
  },
  ns: ['common'],
})
`,
  );
  write(
    root,
    "wework/.storybook/preview.tsx",
    `import enCatalog from '../src/i18n/locales/en/componentCatalog.json'
import zhCatalog from '../src/i18n/locales/zh-CN/componentCatalog.json'
import enAppOnly from '../src/i18n/locales/en/appOnly.json'
import zhAppOnly from '../src/i18n/locales/zh-CN/appOnly.json'
i18n.init({
  resources: {
    en: {
      componentCatalog: enCatalog,
      appOnly: enAppOnly,
    },
    'zh-CN': {
      componentCatalog: zhCatalog,
      appOnly: zhAppOnly,
    },
  },
})
`,
  );
  write(
    root,
    "wework/src/i18n/locales/en/componentCatalog.json",
    JSON.stringify({ title: "Catalog" }),
  );
  write(
    root,
    "wework/src/i18n/locales/zh-CN/componentCatalog.json",
    JSON.stringify({ title: "组件库" }),
  );
  write(
    root,
    "wework/src/i18n/locales/en/importedOnly.json",
    JSON.stringify({ hello: "Hello" }),
  );
  write(
    root,
    "wework/src/i18n/locales/zh-CN/importedOnly.json",
    JSON.stringify({ hello: "你好" }),
  );
  write(
    root,
    "wework/src/i18n/locales/en/appOnly.json",
    JSON.stringify({ hello: "Hello" }),
  );
  write(
    root,
    "wework/src/i18n/locales/zh-CN/appOnly.json",
    JSON.stringify({ hello: "你好" }),
  );
  write(
    root,
    "wework/src/i18n/locales/en/common.json",
    JSON.stringify({
      items_one: "{{count}} item",
      items_other: "{{count}} items",
      ready_one: "{{count}} ready",
      ready_other: "{{count}} ready items",
      missingOther_one: "{{count}} file",
      badPlaceholder_one: "{{count}} {{kind}}",
      badPlaceholder_other: "{{count}} items",
      missingZh: "x",
    }),
  );
  write(
    root,
    "wework/src/i18n/locales/zh-CN/common.json",
    JSON.stringify({
      items: "{{count}} 项",
      ready_other: "{{count}} 项就绪",
      missingOther: "{{count}} 个文件",
      badPlaceholder_other: "{{count}} 项",
    }),
  );

  const wwErrors = checkWeworkI18n(root);
  assert.ok(
    wwErrors.some((e) =>
      e.includes(
        'wework/src/i18n/index.ts is missing en/zh-CN import for namespace "appOnly"',
      ),
    ),
    `Expected missing index.ts import for appOnly, got:\n${wwErrors.join("\n")}`,
  );
  assert.ok(
    wwErrors.some((e) =>
      e.includes('does not register "importedOnly" under resources.en'),
    ),
    `Expected missing resources.en registration for importedOnly, got:\n${wwErrors.join("\n")}`,
  );
  assert.ok(
    wwErrors.some((e) =>
      e.includes("does not register \"importedOnly\" under resources['zh-CN']"),
    ),
    `Expected missing resources['zh-CN'] registration for importedOnly, got:\n${wwErrors.join("\n")}`,
  );
  assert.ok(
    wwErrors.some((e) =>
      e.includes('missing "importedOnly" in the i18next ns: [...]'),
    ),
    `Expected missing ns array entry for importedOnly, got:\n${wwErrors.join("\n")}`,
  );
  assert.ok(
    wwErrors.some((e) =>
      e.includes('Missing English plural counterpart "missingOther_other"'),
    ),
    `Expected missing plural counterpart missingOther_other, got:\n${wwErrors.join("\n")}`,
  );
  assert.ok(
    wwErrors.some((e) =>
      e.includes('Placeholder mismatch for "badPlaceholder_one"'),
    ),
    `Expected placeholder mismatch for badPlaceholder_one vs zh-CN _other, got:\n${wwErrors.join("\n")}`,
  );
  assert.ok(
    wwErrors.some((e) => e.includes('Missing key "missingZh"')),
    `Expected Missing key missingZh, got:\n${wwErrors.join("\n")}`,
  );
  assert.ok(
    !wwErrors.some(
      (e) =>
        e.includes("componentCatalog") ||
        e.includes("items") ||
        e.includes("ready"),
    ),
    `Unexpected errors for valid namespaces/plurals:\n${wwErrors.join("\n")}`,
  );
});

test("handles comments with apostrophes/brackets, cross-property spreads, and missing zh-CN files gracefully", (t) => {
  const root = mkdtempSync(join(tmpdir(), "i18n-parity-edge-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // Comments with apostrophes and brackets must not break array extraction,
  // AND commented-out namespace names must NOT count as valid registrations.
  write(
    root,
    "frontend/src/i18n/setup.ts",
    `export const supportedLanguages = ['en', 'zh-CN']
async function loadTranslations() {
  const namespaces = [
    // don't remove 'common' or ] bracket
    /* block comment with ' and ] and 'commentedOut' */
    'common',
    // 'commentedOut',
  ]
}
i18next.init({
  ns: [
    // it's registered here
    'common',
    // 'commentedOut',
  ],
})
`,
  );
  write(
    root,
    "frontend/src/i18n/locales/en/common.json",
    JSON.stringify({ ok: "OK" }),
  );
  write(
    root,
    "frontend/src/i18n/locales/zh-CN/common.json",
    JSON.stringify({ ok: "好" }),
  );
  write(
    root,
    "frontend/src/i18n/locales/en/commentedOut.json",
    JSON.stringify({ ok: "OK" }),
  );
  write(
    root,
    "frontend/src/i18n/locales/zh-CN/commentedOut.json",
    JSON.stringify({ ok: "好" }),
  );
  const feCommentErrors = checkFrontendI18n(root);
  assert.ok(
    feCommentErrors.some((e) =>
      e.includes('missing "commentedOut" in loadTranslations() namespaces list'),
    ),
    `Expected commented-out namespace to fail loader check, got:\n${feCommentErrors.join("\n")}`,
  );
  assert.ok(
    feCommentErrors.some((e) =>
      e.includes('missing "commentedOut" in initI18n() ns list'),
    ),
    `Expected commented-out namespace to fail init check, got:\n${feCommentErrors.join("\n")}`,
  );
  assert.ok(
    !feCommentErrors.some((e) => e.includes('"common"')),
    `Unexpected error for valid "common" namespace:\n${feCommentErrors.join("\n")}`,
  );

  // Cross-property spread (`a: {}, b: { ...enB, ...enA }`) must NOT count as registering `a`,
  // missing zh-CN/missingZhFile.json must collect an error instead of throwing ENOENT,
  // and `en` + `zh-CN` both having only `_other` with `{{count}}` must flag missing `_one`.
  write(
    root,
    "wework/src/i18n/index.ts",
    `import enA from './locales/en/a.json'
import zhA from './locales/zh-CN/a.json'
import enB from './locales/en/b.json'
import zhB from './locales/zh-CN/b.json'
import enMissing from './locales/en/missingZhFile.json'
import zhMissing from './locales/zh-CN/missingZhFile.json'
i18n.init({
  resources: {
    en: {
      // don't match across properties
      a: {},
      b: { ...enB, ...enA },
      missingZhFile: enMissing,
    },
    'zh-CN': {
      a: zhA,
      b: zhB,
      missingZhFile: zhMissing,
    },
  },
  ns: ['a', 'b', 'missingZhFile'],
})
`,
  );
  write(root, "wework/.storybook/preview.tsx", "");
  write(
    root,
    "wework/src/i18n/locales/en/a.json",
    JSON.stringify({
      k: "v",
      literal_other: "Other",
      orphanPlural_other: "{{count}} items",
    }),
  );
  write(
    root,
    "wework/src/i18n/locales/zh-CN/a.json",
    JSON.stringify({
      k: "值",
      literal_other: "其他",
      orphanPlural_other: "{{count}} 项",
    }),
  );
  write(
    root,
    "wework/src/i18n/locales/en/b.json",
    JSON.stringify({ k: "v", missingInB: "x" }),
  );
  write(
    root,
    "wework/src/i18n/locales/zh-CN/b.json",
    JSON.stringify({ k: "值" }),
  );
  write(
    root,
    "wework/src/i18n/locales/en/missingZhFile.json",
    JSON.stringify({ k: "v" }),
  );

  const wwErrors = checkWeworkI18n(root);
  assert.ok(
    wwErrors.some((e) => e.includes('does not register "a" under resources.en')),
    `Expected cross-property spread for "a" to fail, got:\n${wwErrors.join("\n")}`,
  );
  assert.ok(
    wwErrors.some((e) =>
      e.includes('Missing English plural counterpart "orphanPlural_one"'),
    ),
    `Expected missing English _one when both en and zh-CN only have {{count}} _other, got:\n${wwErrors.join("\n")}`,
  );
  assert.ok(
    !wwErrors.some((e) => e.includes("literal_other") || e.includes("literal_one")),
    `Non-plural literal_other without {{count}} should not be flagged:\n${wwErrors.join("\n")}`,
  );
  assert.ok(
    wwErrors.some((e) =>
      e.includes(
        "Missing or invalid locale file: wework/src/i18n/locales/zh-CN/missingZhFile.json",
      ),
    ),
    `Expected missing zh-CN file to be collected as an error, got:\n${wwErrors.join("\n")}`,
  );
  assert.ok(
    wwErrors.some((e) => e.includes('Missing key "missingInB"')),
    `Expected remaining namespaces to still be checked after missing file, got:\n${wwErrors.join("\n")}`,
  );
});

test("reports missing required frontend locale directories declared in supportedLanguages", (t) => {
  const root = mkdtempSync(join(tmpdir(), "i18n-parity-missing-lang-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  write(
    root,
    "frontend/src/i18n/setup.ts",
    `export const supportedLanguages = ['en', 'zh-CN', 'ja']
async function loadTranslations() {
  const namespaces = ['common']
}
i18next.init({
  ns: ['common'],
})
`,
  );
  write(
    root,
    "frontend/src/i18n/locales/en/common.json",
    JSON.stringify({ ok: "OK" }),
  );
  // zh-CN and ja directories are completely absent; an undeclared fr directory exists.
  write(
    root,
    "frontend/src/i18n/locales/fr/common.json",
    JSON.stringify({ ok: "OK" }),
  );

  const errors = checkFrontendI18n(root);
  assert.ok(
    errors.some((e) =>
      e.includes(
        'Missing locale directory for declared language "zh-CN": frontend/src/i18n/locales/zh-CN',
      ),
    ),
    `Expected missing zh-CN directory error, got:\n${errors.join("\n")}`,
  );
  assert.ok(
    errors.some((e) =>
      e.includes(
        'Missing locale directory for declared language "ja": frontend/src/i18n/locales/ja',
      ),
    ),
    `Expected missing ja directory error, got:\n${errors.join("\n")}`,
  );
  assert.ok(
    errors.some((e) =>
      e.includes(
        "Undeclared locale directory frontend/src/i18n/locales/fr (not listed in supportedLanguages)",
      ),
    ),
    `Expected undeclared fr directory error, got:\n${errors.join("\n")}`,
  );
});

test("reports declared frontend namespace whose files are missing across all languages", (t) => {
  const root = mkdtempSync(join(tmpdir(), "i18n-parity-missing-ns-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  write(
    root,
    "frontend/src/i18n/setup.ts",
    `export const supportedLanguages = ['en', 'zh-CN']
async function loadTranslations() {
  const namespaces = ['common', 'missingEverywhere']
}
i18next.init({
  ns: ['common', 'missingEverywhere'],
})
`,
  );
  write(
    root,
    "frontend/src/i18n/locales/en/common.json",
    JSON.stringify({ ok: "OK" }),
  );
  write(
    root,
    "frontend/src/i18n/locales/zh-CN/common.json",
    JSON.stringify({ ok: "确定" }),
  );

  const errors = checkFrontendI18n(root);
  assert.ok(
    errors.some((e) =>
      e.includes(
        'Missing locale file for declared namespace "missingEverywhere": frontend/src/i18n/locales/en/missingEverywhere.json',
      ),
    ),
    `Expected missing en namespace error, got:\n${errors.join("\n")}`,
  );
  assert.ok(
    errors.some((e) =>
      e.includes(
        'Missing locale file for declared namespace "missingEverywhere": frontend/src/i18n/locales/zh-CN/missingEverywhere.json',
      ),
    ),
    `Expected missing zh-CN namespace error, got:\n${errors.join("\n")}`,
  );
});
