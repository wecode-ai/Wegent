import type { MarkSpec, NodeSpec } from "prosemirror-model";
import { tableNodes } from "prosemirror-tables";
import { isHttpUrl } from '@wegent/chat-core/http-url'
import { composerTextLinkAttributes, nextComposerLinkInstance } from './composerLinks'

export const composerMarkdownNodes: Record<string, NodeSpec> = {
  heading: {
    attrs: { level: { default: 1 } },
    content: "inline*",
    group: "block",
    defining: true,
    toDOM: (node) => [`h${node.attrs.level}`, 0],
    parseDOM: [1, 2, 3, 4, 5, 6].map((level) => ({
      tag: `h${level}`,
      attrs: { level },
    })),
  },
  blockquote: {
    content: "block+",
    group: "block",
    defining: true,
    toDOM: () => ["blockquote", 0],
    parseDOM: [{ tag: "blockquote" }],
  },
  code_block: {
    attrs: { language: { default: '' }, fenced: { default: true }, draftFence: { default: null } },
    content: "text*",
    marks: "",
    group: "block",
    code: true,
    defining: true,
    toDOM: (node) => [
      "pre",
      node.attrs.fenced ? {} : { 'data-composer-indented': '' },
      [
        "code",
        node.attrs.language ? { class: `language-${node.attrs.language}` } : {},
        0,
      ],
    ],
    parseDOM: [
      {
        tag: "pre",
        preserveWhitespace: "full",
        getAttrs: (element) => ({
          fenced: !element.hasAttribute('data-composer-indented'),
          language:
            element
              .querySelector("code")
              ?.className.match(/(?:^|\s)language-([^\s]+)/)?.[1] ?? "",
        }),
      },
    ],
  },
  bullet_list: {
    content: "list_item+",
    group: "block",
    toDOM: () => ["ul", 0],
    parseDOM: [{ tag: "ul" }],
  },
  ordered_list: {
    attrs: { start: { default: 1 } },
    content: "list_item+",
    group: "block",
    toDOM: (node) => ["ol", { start: node.attrs.start }, 0],
    parseDOM: [
      {
        tag: "ol",
        getAttrs: (element) => ({
          start: Number(element.getAttribute("start") || 1),
        }),
      },
    ],
  },
  list_item: {
    attrs: { checked: { default: null } },
    content: "paragraph block*",
    defining: true,
    toDOM: (node) => [
      "li",
      node.attrs.checked === null
        ? {}
        : { "data-checked": String(node.attrs.checked) },
      0,
    ],
    parseDOM: [
      {
        tag: "li",
        getAttrs: (element) => {
          const checked = element.getAttribute("data-checked");
          return {
            checked:
              checked === "true" ? true : checked === "false" ? false : null,
          };
        },
      },
    ],
  },
  horizontal_rule: {
    group: "block",
    toDOM: () => ["hr"],
    parseDOM: [{ tag: "hr" }],
  },
  ...tableNodes({
    tableGroup: "block",
    cellContent: "paragraph+",
    cellAttributes: {
      align: {
        default: null,
        getFromDOM: (element) => element.style.textAlign || null,
        setDOMAttr: (value, attrs) => {
          if (value) attrs.style = `text-align: ${value}`;
        },
      },
    },
  }),
};

export const composerMarkdownMarks: Record<string, MarkSpec> = {
  strong: {
    inclusive: false,
    toDOM: () => ["strong", 0],
    parseDOM: [
      { tag: "strong" },
      { tag: "b" },
      {
        style: "font-weight",
        getAttrs: (value) =>
          value === "bold" || Number(value) >= 600 ? null : false,
      },
    ],
  },
  em: {
    inclusive: false,
    toDOM: () => ["em", 0],
    parseDOM: [{ tag: "em" }, { tag: "i" }, { style: "font-style=italic" }],
  },
  strike: {
    inclusive: false,
    toDOM: () => ["s", 0],
    parseDOM: [
      { tag: "s" },
      { tag: "del" },
      {
        style: "text-decoration",
        getAttrs: (value) => (value.includes("line-through") ? null : false),
      },
      {
        style: "text-decoration-line",
        getAttrs: (value) => (value.includes("line-through") ? null : false),
      },
    ],
  },
  link: {
    attrs: {
      href: {},
      instance: {},
      title: { default: null },
      autolink: { default: false },
      spelling: { default: null },
      boundary: { default: null },
    },
    inclusive: false,
    toDOM: (node) => [
      "a",
      {
        href: /^(?:https?:|mailto:|\/|#)/i.test(node.attrs.href)
          ? node.attrs.href
          : undefined,
        title: node.attrs.title,
        'data-composer-link-instance': node.attrs.instance,
        "data-composer-autolink": node.attrs.autolink ? "true" : undefined,
        tabindex: -1,
        ...(isHttpUrl(node.attrs.href) ? composerTextLinkAttributes(node.attrs.href) : {}),
      },
      0,
    ],
    parseDOM: [
      {
        tag: "a[href]",
        getAttrs: (element) => ({
          href: element.getAttribute("href"),
          instance: nextComposerLinkInstance(),
          title: element.getAttribute("title"),
          autolink: element.getAttribute("data-composer-autolink") === "true",
        }),
      },
    ],
  },
  code: {
    code: true,
    inclusive: false,
    toDOM: () => ["code", 0],
    parseDOM: [{ tag: "code" }],
  },
};
