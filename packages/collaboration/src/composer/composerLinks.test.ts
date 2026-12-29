// @vitest-environment jsdom
import { expect, it } from "vitest";
import { parseComposerClipboardHtml, serializeComposerClipboardHtml } from './composerClipboard'
import { createComposerLinkElement, parseComposerLinkElement } from './composerLinks'
import { composerMarkdownText } from "./composerMarkdownParser";
import {
  createComposerDocument,
  serializeComposerDocument,
} from "./composerProseMirrorModel";

it('keeps URLs inside file and link labels from shadowing adjacent links', () => {
  const url = 'https://github.com/example/first'
  const other = 'https://github.com/example/second'
  const file = `[source ${url}](file:///notes)`
  const link = `[see ${url}](${other})`
  const doc = createComposerDocument(`${url} ${file} ${link} ${other}`)
  expect(serializeComposerDocument(doc)).toBe(
    `[example/first](${url}) ${file} ${link} [example/second](${other})`
  )
})

it('preserves literal code URLs when a selected code block is copied into another draft', () => {
  const value = '    url = "https://github.com/wecode-ai/Wegent/pull/5305"'
  const doc = createComposerDocument(value)
  const html = serializeComposerClipboardHtml(doc.slice(0, doc.firstChild!.nodeSize))
  const pasted = parseComposerClipboardHtml(html)
  expect(serializeComposerDocument(pasted!)).toBe(value)
})

it('preserves the full link label when copying a compact composer chip', () => {
  const payload = {
    url: 'https://github.com/wecode-ai/Wegent/pull/5306',
    label: 'Review ' + '👩🏽‍💻'.repeat(24) + ' changes',
    iconUrl: 'https://github.githubassets.com/favicons/favicon.svg',
    provider: 'github',
  }
  const chip = createComposerLinkElement(payload)
  expect(chip.title).toBe(payload.label)
  expect(chip.getAttribute('aria-label')).toBe(payload.label)
  expect(chip.textContent).toBe(payload.label)
  expect(parseComposerLinkElement(chip)).toEqual(payload)
})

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
    source: null,
    boundary: null,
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

it("preserves CSS bold, italic, and strikethrough styles on pasted HTML links", () => {
  const githubUrl = "https://github.com/wecode-ai/Wegent/pull/5305";
  const styledCases: [string, string][] = [
    [
      `<a href="${githubUrl}"><span style="font-weight: bold">PR #5305</span></a>`,
      `**[PR #5305](${githubUrl})**`,
    ],
    [
      `<a href="${githubUrl}"><span style="font-weight: 700">PR #5305</span></a>`,
      `**[PR #5305](${githubUrl})**`,
    ],
    [
      `<a href="${githubUrl}"><span style="font-style: italic">PR #5305</span></a>`,
      `*[PR #5305](${githubUrl})*`,
    ],
    [
      `<a href="${githubUrl}"><span style="text-decoration: line-through">PR #5305</span></a>`,
      `~~[PR #5305](${githubUrl})~~`,
    ],
    [
      `<a href="${githubUrl}" style="font-style: italic">PR #5305</a>`,
      `*[PR #5305](${githubUrl})*`,
    ],
    [
      `<a href="${githubUrl}" style="text-decoration-line: line-through">PR #5305</a>`,
      `~~[PR #5305](${githubUrl})~~`,
    ],
  ];

  for (const [html, expectedMarkdown] of styledCases) {
    const doc = parseComposerClipboardHtml(html);
    expect(doc?.firstChild?.firstChild?.type.name).toBe("text");
    expect(serializeComposerDocument(doc!)).toBe(expectedMarkdown);
  }

  const plainStyledDoc = parseComposerClipboardHtml(
    `<a href="${githubUrl}" style="color: rgb(9, 105, 218); font-weight: 400; text-decoration: underline">wecode-ai/Wegent#5305</a>`,
  );
  expect(plainStyledDoc?.firstChild?.firstChild?.type.name).toBe(
    "composer_link",
  );
});

it("escapes Markdown syntax in composer_link labels so literal punctuation survives serialization and parsing", () => {
  const githubUrl = "https://github.com/wecode-ai/Wegent/pull/5305";
  const literalLabel = "*literal* _under_ `code` ~strike~ <tag> [a] \\b";
  const doc = parseComposerClipboardHtml(
    `<a href="${githubUrl}">*literal* _under_ \`code\` ~strike~ &lt;tag&gt; [a] \\b</a>`,
  );

  expect(doc?.firstChild?.firstChild?.type.name).toBe("composer_link");
  expect(doc?.firstChild?.firstChild?.attrs.label).toBe(literalLabel);

  const serialized = serializeComposerDocument(doc!);
  expect(serialized).toBe(
    `[\\*literal\\* \\_under\\_ \\\`code\\\` \\~strike\\~ \\<tag\\> \\[a\\] \\\\b](${githubUrl})`,
  );
  expect(composerMarkdownText(serialized)).toBe(literalLabel);

  const restored = createComposerDocument(serialized);
  expect(restored.firstChild?.firstChild?.type.name).toBe("composer_link");
  expect(restored.firstChild?.firstChild?.attrs.label).toBe(literalLabel);
  expect(serializeComposerDocument(restored)).toBe(serialized);

  const tableDoc = parseComposerClipboardHtml(
    `<table><tr><th>PR</th></tr><tr><td><a href="${githubUrl}">a | b</a></td></tr></table>`,
  );
  expect(serializeComposerDocument(tableDoc!)).toContain(
    `[a \\| b](${githubUrl})`,
  );
});
