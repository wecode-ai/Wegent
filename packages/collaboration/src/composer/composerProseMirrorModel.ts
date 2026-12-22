import {
  composerMarkdownNodes,
  composerMarkdownMarks,
} from "./composerMarkdownSchema";
import { isHttpUrl } from '@wegent/chat-core/http-url'
import {
  findComposerMarkdownLinks,
  parseComposerMarkdown,
  type DraftSource,
  type LinkLabelRange,
} from "./composerMarkdownParser";
import {
  serializeComposerLinkNode,
  serializeMarkdownDocument,
  serializeMarkdownFragment,
} from "./composerMarkdownSerializer";
import {
  Schema,
  type MarkSpec,
  type Node as ProseMirrorNode,
  type NodeSpec,
  type Slice,
} from "prosemirror-model";
import {
  createComposerMentionElement,
  parseComposerMentions,
  type ComposerMentionPayload,
  type ParsedComposerMention,
} from "./composerMentions";
import {
  createComposerLinkElement,
  nextComposerLinkInstance,
  parseComposerLinkElement,
  parseComposerLinks,
  draftLinkSpelling,
  type ComposerLinkPayload,
  type ParsedComposerLink,
} from "./composerLinks";

export const OBJECT_REPLACEMENT_CHARACTER = "\uFFFC";

const mentionNodeSpec: NodeSpec = {
  attrs: {
    name: { default: "" },
    label: { default: "" },
    reference: { default: "" },
  },
  inline: true,
  group: "inline",
  atom: true,
  draggable: false,
  selectable: false,
  toDOM(node) {
    return createComposerMentionElement(node.attrs as ComposerMentionPayload);
  },
  parseDOM: [
    {
      tag: "span[data-composer-skill-reference]",
      getAttrs(element) {
        if (!(element instanceof HTMLElement)) return false;
        const name = element.getAttribute("data-composer-skill-name") ?? "";
        return {
          name,
          label: element.getAttribute("data-composer-skill-label") || name,
          reference:
            element.getAttribute("data-composer-skill-reference") ?? "",
        };
      },
    },
  ],
};

const mentionSeparatorMarkSpec: MarkSpec = {
  inclusive: false,
  toDOM: () => ["span", { class: "composer-mention-separator" }, 0],
  parseDOM: [{ tag: "span.composer-mention-separator" }],
};

const linkNodeSpec: NodeSpec = {
  attrs: {
    url: { default: "" },
    label: { default: "" },
    iconUrl: { default: "" },
    provider: { default: "" },
    source: { default: null },
    boundary: { default: null },
  },
  inline: true,
  group: "inline",
  atom: true,
  draggable: false,
  selectable: false,
  toDOM(node) {
    return createComposerLinkElement(node.attrs as ComposerLinkPayload);
  },
  parseDOM: [
    {
      tag: "span[data-composer-link-url]",
      getAttrs(element) {
        if (!(element instanceof HTMLElement)) return false;
        return parseComposerLinkElement(element);
      },
    },
    {
      tag: "a[data-composer-link-url], a[href]",
      priority: 60,
      getAttrs(element) {
        if (!(element instanceof HTMLElement)) return false;
        return parseComposerLinkElement(element);
      },
    },
  ],
};

export const composerSchema = new Schema({
  nodes: {
    doc: { content: "block+" },
    paragraph: {
      group: "block",
      attrs: { markdown: { default: false }, trailing: { default: false } },
      content: "inline*",
      toDOM: () => ["p", 0],
      parseDOM: [{ tag: "p" }],
    },
    text: { group: "inline" },
    hard_break: {
      inline: true,
      group: "inline",
      selectable: false,
      toDOM: () => ["br"],
      parseDOM: [{ tag: "br" }],
    },
    ...composerMarkdownNodes,
    composer_mention: mentionNodeSpec,
    composer_link: linkNodeSpec,
  },
  marks: {
    ...composerMarkdownMarks,
    composer_mention_separator: mentionSeparatorMarkSpec,
  },
});

function sanitizeComposerText(value: string) {
  return value.replace(/\r\n?/g, '\n').replaceAll(OBJECT_REPLACEMENT_CHARACTER, '')
}

export function createComposerDocument(
  value: string,
  preserveDraftSource = false,
  linkInstanceAt: (offset?: number) => string = nextComposerLinkInstance,
  labels?: LinkLabelRange[],
): ProseMirrorNode {
  // Draft URL ranges and the editable text must use the same line endings.
  return parseComposerMarkdown(
    preserveDraftSource ? sanitizeComposerText(value) : value,
    composerSchema,
    createPlainComposerDocument.bind(null, linkInstanceAt),
    preserveDraftSource,
    linkInstanceAt,
    labels,
  )
}

function createPlainComposerDocument(
  linkInstanceAt: (offset: number) => string,
  value: string,
  autolinks = false,
  draft?: DraftSource,
): ProseMirrorNode {
  const sanitizedValue = draft ? value : sanitizeComposerText(value)
  const paragraphs: ProseMirrorNode[] = [];
  let content: ProseMirrorNode[] = [];
  const tokens = mergeComposerTokens(
    parseTextMentions(sanitizedValue, draft?.literals),
    parseComposerLinks(sanitizedValue, draft?.links)
  )
  let offset = 0;
  let linkIndex = 0
  let literalIndex = 0
  const appendPlain = (until: number) => {
    // Internal line breaks in a literal are not paragraph boundaries.
    while (draft && literalIndex < draft.literals.length && draft.literals[literalIndex].start < until) {
      const { start, end } = draft.literals[literalIndex++]
      if (start < offset || end > until) continue
      const raw = sanitizedValue.slice(start, end)
      if (!raw.includes('\n')) continue
      content = appendComposerText(paragraphs, content, sanitizedValue.slice(offset, start))
      content.push(composerSchema.text(raw))
      offset = end
    }
    content = appendComposerText(
      paragraphs, content, sanitizedValue.slice(offset, until),
      autolinks ? linkInstanceAt : undefined, offset,
    )
    offset = until
  }
  const appendText = (until: number) => {
    if (draft) {
      while (linkIndex < draft.links.length && draft.links[linkIndex].start < until) {
        const span = draft.links[linkIndex++]
        const { start, end, url, label, boundary } = span
        if (start < offset || end > until || !isHttpUrl(url)) continue
        const raw = sanitizedValue.slice(start, end)
        const autolink = raw === url
        const spelling = draftLinkSpelling(raw, span)
        appendPlain(start)
        const mark = composerSchema.marks.link.create({
          href: url, autolink, spelling, boundary, instance: linkInstanceAt(draft.base + start),
        })
        content.push(composerSchema.text(spelling?.text ?? (autolink ? url : label), [mark]))
        offset = end
      }
    }
    appendPlain(until)
  }

  for (const token of tokens) {
    const { start, end } = token.payload
    if (start < offset) continue
    appendText(start)
    if (token.kind === "mention") {
      content.push(composerSchema.nodes.composer_mention.create(token.payload));
    } else {
      content.push(composerSchema.nodes.composer_link.create(token.payload))
    }
    offset = end
    if (sanitizedValue[offset] === " ") {
      content.push(
        composerSchema.text(" ", [
          composerSchema.marks.composer_mention_separator.create(),
        ]),
      );
      offset += 1;
    }
  }
  appendText(sanitizedValue.length)
  paragraphs.push(composerSchema.node("paragraph", null, content));
  return composerSchema.node("doc", null, paragraphs);
}

function appendComposerText(
  paragraphs: ProseMirrorNode[],
  initialContent: ProseMirrorNode[],
  text: string,
  linkInstanceAt?: (offset: number) => string,
  lineStart = 0,
): ProseMirrorNode[] {
  let content = initialContent;
  text.split("\n").forEach((line, index) => {
    if (index > 0) {
      paragraphs.push(composerSchema.node("paragraph", null, content));
      content = [];
    }
    let offset = 0;
    if (linkInstanceAt) {
      for (const link of findComposerMarkdownLinks(line)) {
        if (line[link.start] === '<' || line[link.start] === '[') continue
        if (link.start > offset) content.push(composerSchema.text(line.slice(offset, link.start)))
        const instance = linkInstanceAt(lineStart + link.start)
        content.push(composerSchema.text(line.slice(link.start, link.end), [
          composerSchema.marks.link.create({ href: link.url, autolink: true, instance }),
        ]))
        offset = link.end
      }
    }
    if (offset < line.length)
      content.push(composerSchema.text(line.slice(offset)));
    lineStart += line.length + 1
  });
  return content;
}

type MergedToken =
  | { kind: 'mention'; payload: ParsedComposerMention }
  | { kind: 'link'; payload: ParsedComposerLink }

function parseTextMentions(value: string, literals?: DraftSource['literals']): ParsedComposerMention[] {
  if (!literals?.length) return parseComposerMentions(value)

  // Never feed literal code or HTML to the reference parsers.
  const mentions: ParsedComposerMention[] = []
  let offset = 0
  const appendUntil = (end: number) => {
    if (end <= offset) return
    for (const mention of parseComposerMentions(value.slice(offset, end))) {
      mention.start += offset
      mention.end += offset
      mentions.push(mention)
    }
  }
  for (const literal of literals) {
    appendUntil(literal.start)
    offset = literal.end
  }
  appendUntil(value.length)
  return mentions
}

function mergeComposerTokens(
  mentions: ParsedComposerMention[],
  links: ParsedComposerLink[],
): MergedToken[] {
  // Both inputs are ordered by start. Mentions win ties. Even a shadowed token
  // can overlap a later token, so keep the furthest end across both streams.
  const merged: MergedToken[] = []
  let coveredUntil = 0
  let mention = 0
  let link = 0
  while (mention < mentions.length || link < links.length) {
    const takeMention =
      link === links.length ||
      (mention < mentions.length && mentions[mention].start <= links[link].start)
    const token: MergedToken = takeMention
      ? { kind: 'mention', payload: mentions[mention++] }
      : { kind: 'link', payload: links[link++] }
    const { start, end } = token.payload
    if (start >= coveredUntil) merged.push(token)
    coveredUntil = Math.max(coveredUntil, end)
  }
  return merged
}

export { serializeComposerLinkNode };

export function serializeComposerDocument(doc: ProseMirrorNode): string {
  return serializeMarkdownDocument(doc).text;
}

export function serializeComposerSlice(slice: Slice): string {
  return serializeMarkdownFragment(slice.content);
}
