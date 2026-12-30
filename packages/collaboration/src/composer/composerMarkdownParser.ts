import type { RootContent, PhrasingContent, Nodes } from "mdast";
import type { Mark, Node as PMNode, Schema } from "prosemirror-model";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { isHttpUrl } from "@wegent/chat-core/http-url";
import { HTTP_PROSE_DELIMITER, splitHttpAutolink } from '../markdown/link-preview'
import { parseComposerMentions } from './composerMentions'
import { createDraftWriter, serializeMarkdownDocument } from './composerMarkdownSerializer'
import { linkEdge, nextComposerLinkInstance, type ComposerLinkSpan } from './composerLinks'

const parser = unified().use(remarkParse).use(remarkGfm);

// Remark removes one leading BOM before calculating positions. Drafts retain
// it, so map the syntax tree back to the original source before using offsets.
function parseSource(value: string) {
  const tree = parser.parse(value)
  if (!value.startsWith('\uFEFF')) return tree
  function restore(node: Nodes) {
    if (node.position) {
      for (const point of [node.position.start, node.position.end]) {
        if (point.offset !== undefined) point.offset++
        if (point.line === 1) point.column++
      }
    }
    if ('children' in node) node.children.forEach(restore)
  }
  restore(tree)
  return tree
}

function readComposerMarkdownNode(node: Nodes): string {
  if (node.type === "definition") return "";
  if (node.type === "break") return "\n";
  if (node.type === "html" && /^<br\s*\/?>$/i.test(node.value)) return "\n";
  if (node.type === "image" || node.type === "imageReference")
    return node.alt ?? "";
  if ("value" in node) return node.value;
  if (!("children" in node)) return " ";
  const inline = [
    "paragraph",
    "heading",
    "tableCell",
    "strong",
    "emphasis",
    "delete",
    "link",
    "linkReference",
  ].includes(node.type);
  return node.children.map(readComposerMarkdownNode).join(inline ? "" : "\n");
}

/** Read the same Markdown grammar as the editor without exposing its source syntax. */
export function composerMarkdownText(
  value: string,
  options?: { firstLine?: boolean },
): string {
  const text = readComposerMarkdownNode(parser.parse(value)).trim();
  const selected = options?.firstLine
    ? (text.split(/\r?\n/).find((line) => line.trim()) ?? "")
    : text;
  return selected.replace(/\s+/g, " ").trim();
}

export type ComposerMarkdownSummarySegment =
  | { kind: "text"; text: string; code?: boolean }
  | { kind: "link"; url: string; label: string; explicit: boolean };

const INLINE_MARKDOWN_NODES = new Set([
  "paragraph",
  "heading",
  "tableCell",
  "strong",
  "emphasis",
  "delete",
  "link",
  "linkReference",
]);

/**
 * Parse Markdown once into ordered text and link segments, resolving both inline
 * links and reference-style definitions while separating link labels from bare URLs.
 */
export function extractComposerMarkdownSummary(value: string): {
  text: string;
  segments: ComposerMarkdownSummarySegment[];
} {
  if (!value) return { text: "", segments: [] };
  const tree = parseSource(value)
  const definitions = new Map<string, string>();
  const collectDefinitions = (node: Nodes) => {
    if (node.type === "definition" && node.identifier && node.url) {
      const key = node.identifier.toLowerCase();
      if (!definitions.has(key)) definitions.set(key, node.url);
      return;
    }
    if ("children" in node) {
      for (const child of node.children) collectDefinitions(child);
    }
  };
  collectDefinitions(tree);

  const segments: ComposerMarkdownSummarySegment[] = [];
  const pushText = (chunk: string, code = false) => {
    if (!chunk) return;
    const previous = segments[segments.length - 1];
    if (previous && previous.kind === "text" && Boolean(previous.code) === code) {
      previous.text += chunk;
    } else {
      segments.push(code ? { kind: "text", text: chunk, code: true } : { kind: "text", text: chunk });
    }
  };

  const visit = (node: Nodes) => {
    if (node.type === "definition") return;
    if (node.type === "break") {
      pushText("\n");
      return;
    }
    if (node.type === "html" && /^<br\s*\/?>$/i.test(node.value)) {
      pushText("\n");
      return;
    }
    if (node.type === "image" || node.type === "imageReference") {
      pushText(node.alt ?? "", true);
      return;
    }
    if (node.type === "inlineCode" || node.type === "code") {
      pushText(node.value, true);
      return;
    }
    if (node.type === "link") {
      const label = readComposerMarkdownNode(node);
      if (isHttpUrl(node.url)) {
        const start = node.position?.start.offset;
        const explicit = typeof start === "number" ? value[start] === "[" : false;
        segments.push({ kind: "link", url: node.url, label, explicit });
      } else {
        pushText(label, true);
      }
      return;
    }
    if (node.type === "linkReference") {
      const label = readComposerMarkdownNode(node);
      const resolvedUrl = definitions.get(node.identifier.toLowerCase());
      if (resolvedUrl && isHttpUrl(resolvedUrl)) {
        segments.push({ kind: "link", url: resolvedUrl, label, explicit: true });
      } else {
        pushText(label, true);
      }
      return;
    }
    if ("value" in node) {
      pushText(node.value);
      return;
    }
    if (!("children" in node)) {
      pushText(" ");
      return;
    }
    const inline = INLINE_MARKDOWN_NODES.has(node.type);
    node.children.forEach((child, index) => {
      if (!inline && index > 0) pushText("\n");
      visit(child);
    });
  };

  visit(tree);
  const text = segments
    .map((segment) => (segment.kind === "link" ? segment.label : segment.text))
    .join("")
    .replace(/\s+/g, " ")
    .trim();
  return { text, segments };
}

// A swallowed label leaves its closing delimiter in a text node. Look only
// for delimiters of pending URLs. The parser still decides if a link is valid.
function pendingLinkDelimiters(value: string, offsets: readonly number[]) {
  const delimiters: number[] = []
  const lastClose = value.lastIndexOf(')')
  let tokenEnd = -1
  for (const offset of offsets) {
    if (offset >= lastClose) break
    const enclosed = value[offset - 1] === '<'
    let at = enclosed ? offset - 1 : offset
    while (at > 0 && /\s/.test(value[at - 1])) at--
    if (at < 2 || !value.startsWith('](', at - 2)) continue
    // A later, unrelated link can supply the only ')' in the document.
    // After a bare destination and whitespace only a title or ')' can follow.
    if (!enclosed) {
      if (offset > tokenEnd) {
        tokenEnd = offset
        while (tokenEnd < value.length && !/[\s)]/.test(value[tokenEnd])) tokenEnd++
        while (tokenEnd < value.length && /\s/.test(value[tokenEnd])) tokenEnd++
      }
      if (![')', '(', '"', "'"].includes(value[tokenEnd])) continue
    }
    delimiters.push(at - 2)
  }
  return delimiters
}

// Give GFM a boundary before a possible label, even for "url[label](...)"
// with no separator. Undo the temporary spaces in source order so edit ranges
// always refer to the original draft. Only keep grammar-confirmed labels.
function separateLinkLabels(value: string, labels: Pick<LinkLabelRange, 'from' | 'label'>[]) {
  const parts: string[] = []
  let cursor = 0
  for (const { label } of labels) {
    parts.push(value.slice(cursor, label), ' ')
    cursor = label
  }
  const projected = parts.join('') + value.slice(cursor)
  const tree = parseSource(projected)
  const confirmed: LinkLabelRange[] = []
  let gaps = 0
  function original(offset: number) {
    while (gaps < labels.length && labels[gaps].label + gaps < offset) gaps++
    return offset - gaps
  }
  // GFM can split a path such as "My Project/__init__.py" across text
  // and emphasis nodes. Composer references stay on one source line.
  let lineEnd = -1
  const mentionEnds = new Map<number, number>()
  function mentionEndAt(offset: number) {
    if (offset >= lineEnd) {
      const newline = value.indexOf('\n', offset)
      lineEnd = newline < 0 ? value.length : newline
      mentionEnds.clear()
      for (const mention of parseComposerMentions(value.slice(offset, lineEnd))) {
        mentionEnds.set(offset + mention.start, offset + mention.end)
      }
    }
    return mentionEnds.get(offset)
  }
  function restore(node: Nodes) {
    const position = node.position
    const start = position?.start.offset
    const end = position?.end.offset
    if (position && start !== undefined) position.start.offset = original(start)
    const candidate = labels[gaps - 1]
    const first = gaps
    if ('children' in node) node.children.forEach(restore)
    if (position && end !== undefined) {
      position.end.offset = original(end)
      if ((node.type === 'link' || node.type === 'image') && candidate && candidate.label === position.start.offset) {
        confirmed.push({ ...candidate, to: position.end.offset })
      }
      if (node.type === 'text' && start !== undefined && position.start.offset !== undefined) {
        const raw = value.slice(position.start.offset, position.end.offset)
        if (node.value === projected.slice(start, end)) node.value = raw
        for (let index = first; index < gaps; index++) {
          const range = labels[index]
          // A gap alone precedes a normal Markdown link handled above.
          if (range.label === position.end.offset) continue
          // An image starts at "!", while its file reference starts at "[".
          const to = mentionEndAt(value[range.label] === '!' ? range.label + 1 : range.label)
          if (to !== undefined) confirmed.push({ ...range, to })
        }
      }
    }
  }
  restore(tree)
  return { tree, confirmed }
}

export interface LinkLabelRange {
  from: number
  label: number
  to: number
  rejected?: boolean
}

interface PendingLinks {
  offsets?: readonly number[]
  isReferenceStart?: (offset: number) => boolean
  labels: LinkLabelRange[]
}

// A destination already rendered as a mark or file chip is not a pending
// URL. Use its exact boundary on the first parse, even while typing the
// preceding URL. The scans stop at the next URL and never overlap.
function knownLinkLabels(value: string, scan?: PendingLinks) {
  const known = scan?.labels.filter(range => !range.rejected) ?? []
  const { offsets, isReferenceStart } = scan ?? {}
  if (!offsets || !isReferenceStart || !value.includes('](')) return known
  const merged: Pick<LinkLabelRange, 'from' | 'label'>[] = []
  let current = 0
  for (let index = 0; index < offsets.length; index++) {
    const from = offsets[index]
    const end = offsets[index + 1] ?? value.length
    for (let label = from; label < end && !/\s/.test(value[label]); label++) {
      if (value[label] !== '[' || !isReferenceStart(label)) continue
      while (current < known.length && known[current].label < label) merged.push(known[current++])
      if (known[current]?.label !== label) merged.push({ from, label })
      break
    }
  }
  return merged.length ? merged.concat(known.slice(current)) : known
}

// GFM can swallow the start of the next Markdown link into a bare URL.
function parseEditorMarkdown(value: string, scan?: PendingLinks) {
  const pending = scan?.offsets && pendingLinkDelimiters(value, scan.offsets)
  // On an unrelated edit, try the previously confirmed boundaries first.
  // The current grammar must still recognize each one, even after a paste
  // that places the old text inside a code block.
  const known = knownLinkLabels(value, scan)
  const rejected = scan?.labels.some(range => range.rejected)
    ? new Map(scan.labels.filter(range => range.rejected).map(range => [range.label, range]))
    : undefined
  const prior = known.length ? separateLinkLabels(value, known) : undefined
  const valid = prior && prior.confirmed.length === known.length
  if (scan) scan.labels = []
  const tree = valid ? prior.tree : parseSource(value)
  let delimiter = value.indexOf('](')
  if (delimiter < 0) return tree
  if (pending?.length === 0) {
    if (scan && valid) scan.labels = prior.confirmed
    return tree
  }
  let next = 0
  let needsCorrection = !pending
  const labels: LinkLabelRange[] = []
  function visit(node: Nodes, blockEnd: number) {
    if (node.type !== 'link') {
      if (pending && !needsCorrection && labels.length && node.type === 'text') {
        const start = node.position?.start.offset
        const end = node.position?.end.offset
        if (start !== undefined && end !== undefined) {
          while (next < pending.length && pending[next] < start) next++
          needsCorrection = next < pending.length && pending[next] < end
        }
      }
      if ('children' in node) {
        if (node.type === 'paragraph' || node.type === 'heading' || node.type === 'tableCell') {
          blockEnd = node.position?.end.offset ?? blockEnd
        }
        for (const child of node.children) visit(child, blockEnd)
      }
      return
    }
    const start = node.position?.start.offset
    if (start === undefined || !node.url.includes('[') || !value.startsWith(node.url, start)) return
    // A closing bracket can belong to a nested label or inline code. Let
    // Markdown confirm the opening instead of splitting at the last ']'.
    for (let i = 0; i < node.url.length; i++) {
      if (node.url[i] === '\\') {
        i++
        continue
      }
      if (node.url[i] !== '[') continue
      // A closed URL component such as ?q[tag]=x cannot start a later link.
      // Leave escapes, nested labels and code spans to the Markdown grammar.
      let close = i + 1
      while (close < node.url.length && !'[]\\`'.includes(node.url[close])) close++
      if (value[start + close] === ']' && value[start + close + 1] !== '(') {
        i = close
        continue
      }
      const opening: number = start + i - (node.url[i - 1] === '!' ? 1 : 0)
      // A bracketed query parameter cannot take its closing delimiter from
      // another paragraph. Advance once in source order across all candidates.
      if (delimiter >= 0 && delimiter < opening) delimiter = value.indexOf('](', opening)
      if (delimiter < 0 || delimiter >= blockEnd) break
      const unchanged: LinkLabelRange | undefined = rejected?.get(opening)
      if (unchanged?.from === start) scan?.labels.push(unchanged)
      else labels.push({ from: start, label: opening, to: start + node.url.length })
    }
  }
  visit(tree, value.length)
  if (!labels.length || !needsCorrection) {
    if (scan && valid) scan.labels = prior.confirmed.concat(scan.labels)
    return tree
  }
  const candidates = valid ? labels.concat(prior.confirmed).sort((a, b) => a.label - b.label) : labels
  const corrected = separateLinkLabels(value, candidates)
  if (scan) {
    const accepted = new Set(corrected.confirmed.map(range => range.label))
    let end = -1
    for (const range of labels) {
      if (accepted.has(range.label)) continue
      if (range.to > end) {
        const newline = value.indexOf('\n', range.to)
        end = newline < 0 ? value.length : newline
      }
      scan.labels.push({ ...range, to: end, rejected: true })
    }
    scan.labels = corrected.confirmed.concat(scan.labels)
  }
  if (!corrected.confirmed.length) return tree
  if (valid && corrected.confirmed.length === prior.confirmed.length &&
    corrected.confirmed.every((range, index) => range.label === prior.confirmed[index].label)) {
    return prior.tree
  }
  return corrected.confirmed.length === candidates.length
    ? corrected.tree
    : separateLinkLabels(value, corrected.confirmed).tree
}

// Split bare URLs only, never delimited Markdown destinations.
function composerLinksInNode(value: string, node: Extract<Nodes, { type: 'link' }>) {
  const start = node.position?.start.offset
  const end = node.position?.end.offset
  if (start === undefined || end === undefined) return []
  const url = node.url
  const bare = end - start === url.length && value.startsWith(url, start)
  if (bare && (HTTP_PROSE_DELIMITER.test(url) || /[)\]}"'”’]/.test(url)) && /^https?:\/\//i.test(url)) {
    return splitHttpAutolink(url, value[start - 1]).map(({ index, url }) => {
      const from = start + index
      return { start: from, end: from + url.length, url, label: url, bare }
    })
  }
  return [{ start, end, url, label: readComposerMarkdownNode(node), bare }]
}

export function findComposerMarkdownLinks(value: string, scan?: PendingLinks) {
  if (!/https?:\/\//i.test(value)) return []
  return linksInTree(value, parseEditorMarkdown(value, scan).children, scan?.offsets)
}

function linksInTree(value: string, nodes: RootContent[], offsets?: readonly number[]) {
  let next = 0
  const links: {
    url: string;
    label: string;
    start: number;
    end: number;
    textStart: number;
    textEnd: number;
  }[] = [];
  const visit = (node: RootContent | PhrasingContent) => {
    if (node.type === "link" && node.position) {
      for (const { start, end, url, label } of composerLinksInNode(value, node)) {
        if (offsets) {
          while (next < offsets.length && offsets[next] < start) next++
          if (next === offsets.length || offsets[next] >= end) continue
        }
        if (!isHttpUrl(url)) continue
        links.push({
          url, label, start, end,
          textStart: value[start] === '[' ? (node.children[0]?.position?.start.offset ?? start) : start,
          // The editor maps a link's ending caret after its closing Markdown syntax.
          textEnd: end,
        })
      }
      return;
    }
    if ("children" in node) node.children.forEach(visit);
  };
  nodes.forEach(visit)
  return links;
}

export interface DraftSource {
  base: number
  links: ComposerLinkSpan[]
  literals: { start: number; end: number }[]
}

// When the editor cannot reproduce the Markdown spelling, retain references
// outside code and use the original parse to keep code examples literal.
function draftSource(value: string, nodes: RootContent[], base = 0): DraftSource {
  const source: DraftSource = {
    base,
    links: [],
    literals: [],
  }
  const visit = (node: Nodes) => {
    if (node.type === 'link' || node.type === 'inlineCode' || node.type === 'code' || node.type === 'html') {
      // GFM can synthesize a link inside square brackets without source offsets.
      if (node.position?.start.offset === undefined || node.position.end.offset === undefined) return
      if (node.type !== 'link') {
        source.literals.push({ start: node.position.start.offset - base, end: node.position.end.offset - base })
        return
      }
      for (const { start, end, url, label, bare } of composerLinksInNode(value, node)) {
        // Explicit links have their own delimiters. Only bare URLs need to
        // remember a punctuation run, which can span many adjacent labels.
        const before = bare ? linkEdge(value, start - 1, -1) : value[start - 1] ?? ''
        const after = bare ? linkEdge(value, end, 1) : value[end] ?? ''
        const boundary = /\S/.test(before) || /\S/.test(after) ? { before, after } : null
        const labelStart = node.children[0]?.position?.start.offset
        const labelEnd = node.children.at(-1)?.position?.end.offset
        source.links.push({
          start: start - base, end: end - base, url, label, boundary,
          labelStart: bare || labelStart === undefined ? undefined : labelStart - start,
          labelEnd: bare || labelEnd === undefined ? undefined : labelEnd - start,
        })
      }
    } else if ('children' in node) node.children.forEach(visit)
  }
  nodes.forEach(visit)
  return source
}

type PlainDocument = (
  value: string,
  autolinks?: boolean,
  draft?: DraftSource
) => PMNode

// Keep ordinary text and existing mention/link chips on their lossless text path.
function readComposerMarkdownSource(value: string, plainDocument: PlainDocument, scan?: PendingLinks) {
  const tree = parseEditorMarkdown(value, scan)
  const raw = (node: RootContent | PhrasingContent) =>
    node.position ? value.slice(node.position.start.offset, node.position.end.offset) : readComposerMarkdownNode(node)
  const isBareLink = (node: PhrasingContent) =>
    node.type === "link" && !/^[<[]/.test(raw(node));
  const isRich = (node: RootContent) =>
    node.type !== 'paragraph' ||
    node.children.some(child => {
      if (child.type === 'text') return false
      if (child.type !== 'link') return true
      if (isBareLink(child)) return false
      const chip = plainDocument(raw(child)).firstChild?.firstChild
      return !chip?.isAtom || chip.isText
    })
  return { tree, raw, isBareLink, isRich }
}

export function parseComposerMarkdown(
  value: string,
  schema: Schema,
  plainDocument: PlainDocument,
  preserveDraftSource = false,
  linkInstanceAt: (offset?: number) => string = nextComposerLinkInstance,
  labels: LinkLabelRange[] = []
): PMNode {
  const scan = preserveDraftSource && value.includes('](') ? { labels } : undefined
  const { tree, raw, isBareLink, isRich } = readComposerMarkdownSource(value, plainDocument, scan)
  // The decoration plugin sees the same source after a lossless draft parse.
  // Share only the link ranges, never the whole Markdown tree.
  function draft(doc: PMNode) {
    if (!scan) return doc
    const written = serializeMarkdownDocument(doc)
    const { links, positions } = written
    if (written.text === value && (links.unmarked.length || scan.labels.length)) {
      const offsets = links.unmarked.map(pos => positions.get(pos)!)
      written.parsedLinks = {
        labels: scan.labels,
        links: offsets.length ? linksInTree(value, tree.children, offsets) : [],
      }
    }
    return doc
  }
  const firstRich = tree.children.findIndex(isRich)
  // Keep quotes and other punctuation literal when restoring draft URLs.
  if (firstRich < 0) {
    return preserveDraftSource
      ? draft(plainDocument(value, false, draftSource(value, tree.children)))
      : plainDocument(value, true)
  }
  const inline = (
    nodes: PhrasingContent[],
    marks: readonly Mark[] = [],
  ): PMNode[] =>
    nodes.flatMap((node) => {
      const markName = (
        { strong: "strong", emphasis: "em", delete: "strike" } as Record<
          string,
          string
        >
      )[node.type];
      if (markName && "children" in node) {
        return inline(
          node.children as PhrasingContent[],
          schema.marks[markName].create().addToSet(marks),
        );
      }
      if (node.type === "inlineCode")
        return node.value
          ? [
              schema.text(
                node.value,
                schema.marks.code.create().addToSet(marks),
              ),
            ]
          : [];
      if (
        node.type === "break" ||
        (node.type === "html" && /^<br\s*\/?\s*>$/i.test(node.value))
      ) {
        return [schema.nodes.hard_break.create(null, null, marks)];
      }
      if (node.type === "link") {
        const source = preserveDraftSource ? draftSource(value, [node], node.position?.start.offset) : undefined
        const chips = plainDocument(raw(node), false, source).firstChild
        if (isBareLink(node)) {
          const content: PMNode[] = [];
          chips?.forEach((child) =>
            content.push(
              child.mark(
                child.isText && !source
                  ? schema.marks.link.create({ href: node.url, autolink: true, instance: linkInstanceAt(node.position?.start.offset) }).addToSet(marks)
                  : child.marks.reduce((set, mark) => mark.addToSet(set), marks),
              ),
            ),
          );
          return content;
        }
        if (
          chips?.childCount === 1 &&
          chips.firstChild?.isAtom &&
          !chips.firstChild.isText
        ) {
          return [chips.firstChild.mark(marks)];
        }
        return inline(
          node.children,
          schema.marks.link
            .create({ href: node.url, title: node.title, instance: linkInstanceAt(node.position?.start.offset) })
            .addToSet(marks),
        );
      }
      const text = node.type === "text" ? node.value : raw(node);
      const result: PMNode[] = [];
      plainDocument(text).forEach((paragraph, _offset, index) => {
        if (index) result.push(schema.nodes.hard_break.create());
        paragraph.forEach((child) =>
          result.push(
            child.mark(
              child.marks.reduce((set, mark) => mark.addToSet(set), marks),
            ),
          ),
        );
      });
      return result;
    });
  const block = (node: RootContent): PMNode => {
    switch (node.type) {
      case "paragraph": {
        const content = inline(node.children);
        const trailing = value.slice(
          node.children.at(-1)?.position?.end.offset,
          node.position?.end.offset,
        );
        if (/^[ \t]+$/.test(trailing)) content.push(schema.text(trailing));
        return schema.node("paragraph", { markdown: true }, content);
      }
      case "heading":
        return schema.node(
          "heading",
          { level: node.depth },
          inline(node.children),
        );
      case "blockquote": {
        // Markdown allows an empty quote, but a ProseMirror quote needs a block.
        const content = node.children.map(block);
        if (!content.length) content.push(schema.node("paragraph"));
        return schema.node("blockquote", null, content);
      }
      case "code":
        return schema.node(
          "code_block",
          { language: node.lang || "" },
          node.value ? schema.text(node.value) : undefined,
        );
      case "thematicBreak":
        return schema.node("horizontal_rule");
      case "list":
        return schema.node(
          node.ordered ? "ordered_list" : "bullet_list",
          { start: node.start ?? 1 },
          node.children.map(block),
        );
      case "listItem": {
        const content = node.children.map(block);
        // ProseMirror list items always start with a paragraph. Markdown also
        // permits empty items and items that start with another block.
        if (content[0]?.type.name !== "paragraph") {
          content.unshift(schema.node("paragraph"));
        }
        return schema.node(
          "list_item",
          { checked: node.checked ?? null },
          content,
        );
      }
      case "table":
        return schema.node(
          "table",
          null,
          node.children.map((row, index) =>
            schema.node(
              "table_row",
              null,
              row.children.map((cell, column) =>
                schema.node(
                  index === 0 ? "table_header" : "table_cell",
                  { align: node.align?.[column] ?? null },
                  schema.node(
                    "paragraph",
                    { markdown: true },
                    inline(cell.children),
                  ),
                ),
              ),
            ),
          ),
        );
      default:
        return schema.node(
          "paragraph",
          null,
          raw(node) ? schema.text(raw(node)) : undefined,
        );
    }
  };
  const richBlock = (node: RootContent) => {
    if (node.type !== 'code') return block(node)
    // Markdown removes the first indent. Preserve it for top-level snippets, including
    // the final newline of a whole-file drop, without parsing code as links or mentions.
    const source = raw(node)
    if (!/^[ \t]/.test(source)) return block(node)
    const text = (tree.children.length === 1 ? value : source).replace(/\r\n?/g, '\n')
    return schema.node('code_block', { fenced: false }, schema.text(text))
  }
  if (preserveDraftSource) {
    return draft(draftDocument(value, tree.children, firstRich, schema, plainDocument, isRich, richBlock))
  }
  const blocks = tree.children.map(richBlock)
  if (blocks.at(-1)?.type.name !== "paragraph")
    blocks.push(schema.node("paragraph", { trailing: true }));
  return schema.node("doc", null, blocks);
}

// The table editing plugin pads ragged rows after parsing, shifting draft cells.
function hasRaggedTable(node: RootContent): boolean {
  if (node.type === 'table') {
    return node.children.some(row => row.children.length !== node.children[0].children.length)
  }
  return (node.type === 'blockquote' || node.type === 'list' || node.type === 'listItem') &&
    node.children.some(hasRaggedTable)
}

// Markdown strips up to the opening fence's indent on each line. Keep that
// prefix separate from the editable code, including partially indented lines.
function readDraftFence(raw: string, indent: number, body: string) {
  const bodyStart = raw.indexOf('\n') + 1
  if (!bodyStart || (raw[indent] !== '`' && raw[indent] !== '~')) return null
  const open = raw.slice(0, bodyStart)
  if (!indent) {
    return raw.startsWith(body, bodyStart)
      ? { open, close: raw.slice(bodyStart + body.length) }
      : null
  }
  const prefixes: string[] = []
  if (!body) return { open, close: raw.slice(bodyStart), prefixes }
  let cursor = bodyStart
  for (const line of body.split('\n')) {
    const newline = raw.indexOf('\n', cursor)
    const end = newline < 0 ? raw.length : newline
    const offset = end - line.length
    if (offset < cursor || !raw.startsWith(line, offset)) return null
    prefixes.push(raw.slice(cursor, offset))
    cursor = end + 1
  }
  return { open, close: raw.slice(cursor - 1), prefixes, originalBody: body }
}

// Preserve each literal block as one editable block, including nested fences.
function draftTextSection(
  value: string, nodes: RootContent[], start: number, end: number, schema: Schema, plain: PlainDocument
) {
  const blocks: PMNode[] = []
  let cursor = start
  const pending: RootContent[] = []
  function appendText(until: number) {
    if (until < cursor) return
    const source = draftSource(value, pending, cursor)
    pending.length = 0
    plain(value.slice(cursor, until), false, source).forEach(node => blocks.push(node))
  }
  function visit(node: RootContent) {
    if (node.type === 'list' || node.type === 'listItem' || node.type === 'blockquote') {
      node.children.forEach(visit)
      return
    }
    if (node.type !== 'code' && node.type !== 'html') {
      pending.push(node)
      return
    }
    const indent = node.position!.start.column - 1
    const from = node.position!.start.offset! - indent
    // A fence closed by the end of a container may already include its final
    // line break. Only consume the separator once, never the next line's text.
    const endOffset = node.position!.end.offset!
    const separator = value.indexOf('\n', Math.max(from, endOffset - 1))
    const to = separator < 0 ? end : Math.min(end, separator)
    appendText(from - 1)
    const raw = value.slice(from, to)
    cursor = to + 1
    if (node.type === 'html') {
      blocks.push(schema.node('paragraph', null, raw ? schema.text(raw) : undefined))
      return
    }
    // Keep literal list and quote markers together with a noncanonical fence.
    const fence = /\S/.test(raw.slice(0, indent)) ? null : readDraftFence(raw, indent, node.value)
    const body = fence ? node.value : raw
    const attrs = {
      language: node.lang || '',
      fenced: Boolean(fence),
      draftFence: fence ?? { open: '', close: '' },
    }
    blocks.push(schema.node('code_block', attrs, body ? schema.text(body) : undefined))
  }
  nodes.forEach(visit)
  if (!blocks.length) return plain(value.slice(start, end), false, draftSource(value, pending, start)).content
  appendText(end)
  return schema.node('doc', null, blocks).content
}

// Only split between top-level Markdown nodes, never inside code, lists or tables.
// A non-canonical section must not flatten references or formatting in other sections.
function draftDocument(
  value: string,
  nodes: RootContent[],
  firstRich: number,
  schema: Schema,
  plain: PlainDocument,
  isRich: (node: RootContent) => boolean,
  render: (node: RootContent) => PMNode
) {
  const writer = createDraftWriter(schema)
  let first = 0
  let start = 0
  for (let index = 0; index < nodes.length; index++) {
    const last = index === nodes.length - 1
    const end = last ? value.length : nodes[index].position!.end.offset!
    if (!last && !value.startsWith('\n\n', end)) continue
    const source = value.slice(start, end)
    const section = nodes.slice(first, index + 1)
    // Appending the first rich block must not reinterpret earlier plain lines
    // as Markdown paragraphs and replace their editable blank lines.
    const rich = index >= firstRich && (!source.includes('\n') || first <= firstRich || section.some(isRich))
    const asText = () => draftTextSection(value, section, start, end, schema, plain)
    const content = rich && !section.some(hasRaggedTable)
      ? schema.node('doc', null, section.map(render)).content
      : asText()
    writer.append(source, content, asText)
    first = index + 1
    start = end + 2
  }
  return writer.finish()
}
