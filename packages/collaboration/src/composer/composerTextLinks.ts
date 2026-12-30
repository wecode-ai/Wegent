import { Plugin, PluginKey, type Transaction } from "prosemirror-state";
import type { Node as PMNode } from "prosemirror-model";
import { Decoration, DecorationSet, type EditorView } from "prosemirror-view";
import { findComposerMarkdownLinks, type LinkLabelRange } from './composerMarkdownParser'
import { composerTextLinkAttributes } from './composerLinks'
import {
  isPositionInTableCell,
  markedComposerLinkAt,
  overlapsComposerAtom,
  positionFromSerializedOffset,
  serializeMarkdownDocument,
} from "./composerMarkdownSerializer";
import type { ComposerLinkNodeViewCallbacks } from "./ComposerLinkNodeView";

const linkKey = new PluginKey<ReturnType<typeof buildTextLinks>>(
  "composer-text-links",
);
type OpenLink = NonNullable<ComposerLinkNodeViewCallbacks["onEditLink"]>;

// Only changes to delimiters, paragraph breaks or block markers can finish
// a rejected destination or multiline title on another line.
function changesLinkContext(text: string, start: number, end: number) {
  if (/[\n\r\\[\]()<>'"`]/.test(text.slice(start, end))) return true
  const from = start === 0 ? 0 : text.lastIndexOf('\n', start - 1) + 1
  const to = text.indexOf('\n', end)
  const line = text.slice(from, to < 0 ? text.length : to)
  return !/^ {0,3}[\p{L}\p{N}]/u.test(line) || /^ {0,3}\d{1,9}\.(?: |$)/.test(line) ||
    /[\\()<>"]|(?<!\p{L})'|'(?!\p{L})/u.test(line)
}

// Keep source offsets even when all URLs are already rendered as marks. The
// editor has no position for every Markdown delimiter, so map the edit once
// into source coordinates instead of round-tripping each label through a caret.
function unchangedLabels(transaction: Transaction, text: string, positions: Map<number, number>) {
  const before = serializeMarkdownDocument(transaction.before)
  const labels = before.parsedLinks?.labels
  if (!labels?.length || transaction.mapping.maps.length !== 1) return []
  let change: [number, number, number, number] | undefined
  let count = 0
  transaction.mapping.maps[0].forEach((from, to, insertedFrom, insertedTo) => {
    if (++count === 1) change = [from, to, insertedFrom, insertedTo]
  })
  if (count !== 1 || !change) return []
  const [from, to, insertedFrom, insertedTo] = change
  const left = before.positions.get(from)
  const right = before.positions.get(to)
  const start = positions.get(insertedFrom)
  const end = positions.get(insertedTo)
  const shift = text.length - before.text.length
  if (left === undefined || right === undefined || start !== left || end !== right + shift) return []

  const retained: LinkLabelRange[] = []
  let recheckFrom: number | undefined
  for (const range of labels) {
    if (range.from > right) {
      retained.push(!shift ? range : {
        ...range, from: range.from + shift, label: range.label + shift, to: range.to + shift,
      })
    } else if (range.to < left) {
      if (range.rejected) {
        // A changed continuation can only complete a title in the same block.
        if (recheckFrom === undefined) {
          const structural = changesLinkContext(before.text, left, right) || changesLinkContext(text, start, end)
          recheckFrom = structural ? before.text.lastIndexOf('\n\n', left - 2) + 2 : left
        }
        if (range.to >= recheckFrom) continue
      }
      retained.push(range)
    }
  }
  return retained
}

// Parsed links already have interactive marks. Only newly typed or literal
// Markdown URLs need decorations, which ProseMirror distributes across blocks.
function buildTextLinks(doc: PMNode, transaction?: Transaction) {
  const written = serializeMarkdownDocument(doc)
  const { text, positions, links: { unmarked: unmarkedUrls }, parsedLinks } = written
  const labels = parsedLinks?.labels ?? (transaction ? unchangedLabels(transaction, text, positions) : [])
  if (!unmarkedUrls.length) {
    if (!parsedLinks && labels.length) written.parsedLinks = { labels, links: [] }
    return { decorations: DecorationSet.empty }
  }
  const scan = {
    offsets: parsedLinks ? [] : unmarkedUrls.map(pos => positions.get(pos)!),
    isReferenceStart: (offset: number) =>
      written.links.instancesByOffset?.has(offset) || overlapsComposerAtom(doc, offset, offset + 1),
    labels,
  }
  const candidates = parsedLinks?.links ?? findComposerMarkdownLinks(text, scan)
  if (!parsedLinks && scan.labels.length) written.parsedLinks = { labels: scan.labels, links: candidates }
  const links = candidates.flatMap((link) => {
    if (overlapsComposerAtom(doc, link.textStart, link.textEnd)) return []
    const from = positionFromSerializedOffset(doc, link.textStart);
    const to = positionFromSerializedOffset(doc, link.textEnd);
    if (from >= to) return [];
    return [{ ...link, from, to }]
  });
  const decorations = DecorationSet.create(
    doc,
    links.map((link) =>
      Decoration.inline(link.from, link.to, {
        nodeName: "span",
        ...composerTextLinkAttributes(link.url, link.start),
      }),
    ),
  );
  return { links: new Map(links.map(link => [String(link.start), link])), decorations }
}

export function openComposerTextLink(
  view: EditorView,
  event: MouseEvent | KeyboardEvent,
  onOpen: OpenLink,
): boolean {
  if (!(event.target instanceof Element)) return false;
  const anchor = event.target.closest<HTMLElement>("[data-composer-text-link]");
  if (!anchor || !view.dom.contains(anchor)) return false;
  if (event instanceof KeyboardEvent && !["Enter", " "].includes(event.key))
    return false;
  if (
    event instanceof MouseEvent &&
    (event.button !== 0 || event.detail > 1 || !view.state.selection.empty)
  )
    return false;
  const key = anchor.dataset.composerTextLink
  if (key === undefined) return false
  const link = key === ''
    ? markedComposerLinkAt(view.state.doc, anchor.dataset.composerLinkInstance ?? '', () => view.posAtDOM(anchor, 0))
    : linkKey.getState(view.state)?.links?.get(key)
  if (!link) return false;
  event.preventDefault();
  event.stopPropagation();
  onOpen(
    {
      url: link.url,
      label: link.label,
      iconUrl: '',
      provider: '',
    },
    anchor,
    {
      start: link.start,
      end: link.end,
      inCell: 'inCell' in link ? link.inCell : isPositionInTableCell(view.state.doc, link.from),
    },
  );
  return true;
}

export function composerTextLinks(onOpen: OpenLink): Plugin {
  return new Plugin({
    key: linkKey,
    state: {
      init: (_, state) => buildTextLinks(state.doc),
      apply: (transaction, previous) =>
        transaction.docChanged ? buildTextLinks(transaction.doc, transaction) : previous,
    },
    props: {
      decorations: (state) => linkKey.getState(state)?.decorations,
      handleDOMEvents: {
        click: (view, event) => openComposerTextLink(view, event, onOpen),
      },
    },
  });
}
