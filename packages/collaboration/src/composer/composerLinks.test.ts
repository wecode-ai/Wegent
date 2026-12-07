// @vitest-environment jsdom
import { expect, it } from "vitest";
import { parseComposerClipboardHtml } from "./composerClipboard";
import { createComposerLinkElement } from "./composerLinks";
import { serializeComposerDocument } from "./composerProseMirrorModel";

it("allows long composer link labels to wrap", () => {
  const element = createComposerLinkElement({
    url: "https://github.com/example/repository/commit/abc",
    label: "a".repeat(120),
    iconUrl: "https://github.githubassets.com/favicons/favicon.svg",
    provider: "github",
  });

  const label = element.querySelector<HTMLSpanElement>(
    ".composer-mention-label",
  )!;
  expect(label.classList.contains("min-w-0")).toBe(true);
  expect(label.classList.contains("whitespace-normal")).toBe(true);
  expect(label.classList.contains("[overflow-wrap:anywhere]")).toBe(true);
});

it("parses copied rendered link chips into composer_link nodes even without the icon element", () => {
  const url = "https://github.com/wecode-ai/Wegent/pull/5306";
  const html = `<a data-testid="composer-link-chip" data-composer-link-url="${url}" data-composer-link-provider="github" href="${url}" title="${url}" class="composer-link-node composer-mention-link"><span class="composer-mention-label">PR #5306</span></a> 已合并`;

  const doc = parseComposerClipboardHtml(html);

  expect(doc).not.toBeNull();
  const chip = doc!.firstChild?.firstChild;
  expect(chip?.type.name).toBe("composer_link");
  expect(chip?.attrs).toEqual({
    url,
    label: "PR #5306",
    iconUrl: "https://github.githubassets.com/favicons/favicon.svg",
    provider: "github",
  });
  expect(serializeComposerDocument(doc!)).toBe(`[PR #5306](${url}) 已合并`);
});

it("parses recognized external HTML links into composer_link nodes and abbreviates bare URL labels", () => {
  const url = "https://github.com/wecode-ai/Wegent/pull/5305";
  const labeledDoc = parseComposerClipboardHtml(
    `<a href="${url}">wecode-ai/Wegent#5305</a> 修复中`,
  );
  const bareDoc = parseComposerClipboardHtml(
    `<a href="${url}">${url}</a> 修复中`,
  );

  expect(labeledDoc?.firstChild?.firstChild?.type.name).toBe("composer_link");
  expect(labeledDoc?.firstChild?.firstChild?.attrs.label).toBe(
    "wecode-ai/Wegent#5305",
  );
  expect(serializeComposerDocument(labeledDoc!)).toBe(
    `[wecode-ai/Wegent#5305](${url}) 修复中`,
  );

  expect(bareDoc?.firstChild?.firstChild?.type.name).toBe("composer_link");
  expect(bareDoc?.firstChild?.firstChild?.attrs.label).toBe(
    "wecode-ai/Wegent#5305",
  );
  expect(serializeComposerDocument(bareDoc!)).toBe(
    `[wecode-ai/Wegent#5305](${url}) 修复中`,
  );
});

it("keeps unrecognized, richly formatted, empty, and unsafe HTML links out of composer_link", () => {
  const githubUrl = "https://github.com/wecode-ai/Wegent/pull/5305";

  const externalDoc = parseComposerClipboardHtml(
    `<a href="https://example.invalid">external</a>`,
  );
  expect(externalDoc?.firstChild?.firstChild?.type.name).toBe("text");
  expect(serializeComposerDocument(externalDoc!)).toBe(
    "[external](https://example.invalid)",
  );

  const formattedDoc = parseComposerClipboardHtml(
    `<a href="${githubUrl}"><strong>PR #5305</strong></a>`,
  );
  expect(formattedDoc?.firstChild?.firstChild?.type.name).toBe("text");
  expect(
    formattedDoc?.firstChild?.firstChild?.marks.map((mark) => mark.type.name),
  ).toEqual(expect.arrayContaining(["link", "strong"]));

  const emptyDoc = parseComposerClipboardHtml(`<a href="${githubUrl}"></a>`);
  expect(emptyDoc).toBeNull();

  const unsafeDoc = parseComposerClipboardHtml(
    `<a data-composer-link-url="javascript:alert(1)" href="javascript:alert(1)">click</a>`,
  );
  expect(unsafeDoc).toBeNull();
});
