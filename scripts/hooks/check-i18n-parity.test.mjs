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

test("rejects unregistered namespaces, missing locale keys, and placeholder drift", (t) => {
  const root = mkdtempSync(join(tmpdir(), "i18n-parity-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  write(root, "frontend/src/i18n/setup.ts", "const namespaces = ['common']\n");
  write(
    root,
    "frontend/src/i18n/locales/en/common.json",
    JSON.stringify({ greet: "Hello {{name}}", onlyEn: "Only EN" }),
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
    "frontend/src/i18n/locales/zh-CN/unregistered.json",
    JSON.stringify({ k: "值" }),
  );

  const feErrors = checkFrontendI18n(root);
  assert.ok(
    feErrors.some((e) =>
      e.includes('missing namespace registration for "unregistered"'),
    ),
  );
  assert.ok(feErrors.some((e) => e.includes('Missing key "onlyEn"')));
  assert.ok(
    feErrors.some((e) => e.includes('Placeholder mismatch for "greet"')),
  );

  write(
    root,
    "wework/src/i18n/index.ts",
    "import './locales/en/common.json'\n",
  );
  write(root, "wework/.storybook/preview.tsx", "");
  write(
    root,
    "wework/src/i18n/locales/en/common.json",
    JSON.stringify({
      items_one: "{{count}} item",
      items_other: "{{count}} items",
      missingZh: "x",
    }),
  );
  write(
    root,
    "wework/src/i18n/locales/zh-CN/common.json",
    JSON.stringify({ items: "{{count}} 项" }),
  );

  const wwErrors = checkWeworkI18n(root);
  assert.equal(wwErrors.length, 1);
  assert.match(wwErrors[0], /Missing key "missingZh"/);
});
