import type { Fragment, Mark, Node as PMNode, Schema } from "prosemirror-model";
import type { findComposerMarkdownLinks, LinkLabelRange } from './composerMarkdownParser'
import { linkEdge, serializeComposerLink, type ComposerLinkBoundary, type ComposerLinkEditRange } from './composerLinks'

interface WrittenLink {
  instance: string
  offset: number
  end: number
  url: string
  label: string
  inCell: boolean
}

interface WrittenLinks {
  marked?: Map<string, WrittenLink[]>
  instancesByOffset?: Map<number, string>
  unmarked: number[]
  chips?: Map<number, ComposerLinkEditRange>
}

function recordLink(links: WrittenLinks, link: WrittenLink) {
  const index = links.marked ??= new Map()
  const ranges = index.get(link.instance)
  if (ranges) ranges.push(link)
  else {
    index.set(link.instance, [link])
    // Only the first range of a split mark can keep its instance on reparse.
    const instances = links.instancesByOffset ??= new Map()
    instances.set(link.offset, link.instance)
  }
}

interface SerializedDocument {
  text: string;
  positions: Map<number, number>;
  links: WrittenLinks
  parsedLinks?: { labels: LinkLabelRange[]; links: ReturnType<typeof findComposerMarkdownLinks> }
  offsetLookup?: ReturnType<typeof buildOffsetLookup>;
}

// Undo history retains content fragments, but it does not need their cursor indexes.
const cache = new WeakMap<PMNode, SerializedDocument>()

export function reuseComposerSerialization(parsed: PMNode, applied: PMNode) {
  const result = cache.get(parsed)
  if (result && parsed.content.eq(applied.content)) cache.set(applied, result)
}

interface InlineMarkSpan {
  source: Mark;
  mark: Mark;
  from: number;
  to: number;
}

// Each contiguous span is scanned and normalized only once per inline fragment.
function inlineMarks(
  fragment: Fragment,
  index: number,
  spans: Map<string, InlineMarkSpan>,
): readonly Mark[] {
  return (
    fragment
      .child(index)
      .marks.filter((mark) => mark.type.name !== "composer_mention_separator")
      .map((mark) => {
        const cached = spans.get(mark.type.name);
        if (cached && index < cached.to && cached.source.eq(mark))
          return cached;
        let to = index + 1;
        while (
          to < fragment.childCount &&
          mark.isInSet(fragment.child(to).marks)
        )
          to++;
        const span = { source: mark, mark, from: index, to };
        span.mark = normalizeDraftLink(fragment, span)
        spans.set(mark.type.name, span);
        return span;
      })
      // Keep wider formatting spans outside nested marks after normalization.
      .sort((left, right) => left.from - right.from || right.to - left.to)
      .map(({ mark }) => mark)
  );
}

// Keep the original syntax while the label and bare URL boundaries are intact.
function normalizeDraftLink(
  fragment: Fragment,
  { mark, from, to }: InlineMarkSpan,
): Mark {
  if (mark.type.name !== 'link' || !(mark.attrs.autolink || mark.attrs.spelling)) return mark
  let label = "";
  for (let i = from; i < to; i++) label += fragment.child(i).textContent;
  return label !== (mark.attrs.spelling?.text ?? mark.attrs.href) ||
    (mark.attrs.autolink && needsLinkBoundary(fragment, from, to, mark.attrs.boundary))
    ? mark.type.create({ ...mark.attrs, autolink: false, spelling: null })
    : mark;
}

// Existing punctuation belongs to the surrounding prose. New adjacent text or
// an atomic reference needs an explicit Markdown boundary before serialization.
function needsLinkBoundary(fragment: Fragment, from: number, to: number, original?: ComposerLinkBoundary | null) {
  const touches = (index: number, step: -1 | 1, previous?: string) => {
    // Markdown can split a punctuation run across several adjacent inline nodes.
    let insertedAtom = false
    const next = () => {
      const node = fragment.maybeChild(index)
      index += step
      if (!node || node.type.name === 'hard_break') return ''
      // Compare against Markdown delimiters instead of the visible label.
      const link = node.marks.find(mark => mark.type.name === 'link' && !mark.attrs.autolink)
      if (link) {
        const { href, spelling } = link.attrs
        return spelling ? spelling.open + spelling.text + spelling.close
          : serializeComposerLink({ url: href, label: node.textContent })
      }
      const text = node.text ?? node.attrs.reference ?? node.attrs.source
      if (typeof text === 'string') return text
      insertedAtom = true
      return ''
    }
    const text = next()
    const edge = linkEdge(text, step === 1 ? 0 : text.length - 1, step, next)
    return insertedAtom || (edge !== '' && edge !== previous)
  }
  return touches(from - 1, -1, original?.before) || touches(to, 1, original?.after)
}

export function serializeMarkdownDocument(doc: PMNode): SerializedDocument {
  const cached = cache.get(doc)
  if (cached) return cached;
  const positions = new Map<number, number>()
  const writer = new MarkdownWriter(positions)
  writer.blocks(doc.content, 0);
  return cacheDocument(doc, writer.text, positions, writer.links)
}

function cacheDocument(doc: PMNode, text: string, positions: Map<number, number>, links: WrittenLinks): SerializedDocument {
  positions.set(0, 0)
  positions.set(doc.content.size, text.length)
  const result = { text, positions, links }
  cache.set(doc, result)
  return result
}

function isDraftLine(node?: PMNode | null) {
  return (node?.type.name === 'paragraph' && !node.attrs.markdown) || Boolean(node?.attrs.draftFence)
}

function usesSingleLineBreak(previous?: PMNode | null, next?: PMNode | null) {
  return isDraftLine(previous) && isDraftLine(next)
}

// Most text maps to a single run of consecutive offsets. Defer expanding each
// run until the section is accepted so discarded formatting never fills the index.
class DraftOffsets {
  private readonly runs: { from: number; to: number; delta: number }[] = []

  set(position: number, offset: number) {
    const delta = offset - position
    const last = this.runs[this.runs.length - 1]
    if (last && last.delta === delta && last.to + 1 === position) last.to = position
    else this.runs.push({ from: position, to: position, delta })
  }

  commit(positions: Map<number, number>) {
    for (const { from, to, delta } of this.runs) {
      for (let position = from; position <= to; position++) positions.set(position, position + delta)
    }
  }
}

export function createDraftWriter(schema: Schema) {
  const blocks: PMNode[] = []
  const positions = new Map<number, number>()
  const links: WrittenLinks = { unmarked: [] }
  let size = 0
  let text = ''

  function write(content: Fragment) {
    const pad = usesSingleLineBreak(blocks.at(-1), content.firstChild)
    const prefix = blocks.length === 0 ? '' : pad ? '\n' : '\n\n'
    const fragment = pad ? content.addToStart(schema.node('paragraph')) : content
    const offsets = new DraftOffsets()
    const writer = new MarkdownWriter(offsets, text.length + prefix.length)
    writer.blocks(fragment, size)
    return { fragment, text: prefix + writer.text, offsets, links: writer.links }
  }

  return {
    append(source: string, content: Fragment, literal: () => Fragment) {
      let section = write(content)
      if (section.text !== (blocks.length ? '\n\n' + source : source)) {
        section = write(literal())
      }
      section.offsets.commit(positions)
      section.links.marked?.forEach(ranges => {
        for (const link of ranges) recordLink(links, link)
      })
      for (const position of section.links.unmarked) links.unmarked.push(position)
      if (section.links.chips) {
        const chips = links.chips ??= new Map()
        for (const [offset, range] of section.links.chips) chips.set(offset, range)
      }
      section.fragment.forEach(node => blocks.push(node))
      size += section.fragment.size
      text += section.text
    },
    finish() {
      if (blocks.at(-1)?.type.name !== 'paragraph') {
        blocks.push(schema.node('paragraph', { trailing: true }))
        positions.set(size + 1, text.length)
      }
      const doc = schema.node('doc', null, blocks)
      cacheDocument(doc, text, positions, links)
      return doc
    },
  }
}

export function serializeMarkdownFragment(fragment: Fragment): string {
  const writer = new MarkdownWriter();
  writer.blocks(fragment, 0);
  return writer.text;
}

export function serializedOffsetFromPosition(
  doc: PMNode,
  position: number,
): number {
  const result = serializeMarkdownDocument(doc);
  return result.positions.get(position) ?? 0;
}

export function isPositionInTableCell(doc: PMNode, position: number): boolean {
  const resolved = doc.resolve(position);
  for (let depth = resolved.depth; depth > 0; depth--) {
    const typeName = resolved.node(depth).type.name;
    if (typeName === "table_cell" || typeName === "table_header") return true;
  }
  return false;
}

export function serializeComposerLinkNode(
  node: PMNode,
  options?: { inCell?: boolean; parent?: Fragment; index?: number },
): string {
  const label = String(node.attrs.label ?? "");
  const url = String(node.attrs.url ?? "");
  const source = node.attrs.source
  if (typeof source === 'string') {
    const { parent, index = 0 } = options ?? {}
    if (source !== url || !parent || !needsLinkBoundary(parent, index, index + 1, node.attrs.boundary)) {
      return source
    }
  }
  return serializeComposerLink({ label, url }, options);
}

function buildOffsetLookup(doc: PMNode, positions: Map<number, number>) {
  const textblocks: { offset: number; first: number; last: number }[] = [];
  const atoms: { offset: number; end: number; position: number }[] = [];
  doc.descendants((node, position) => {
    if (node.isTextblock) {
      // Textblock positions are written in document order by MarkdownWriter.
      const last = position + 1 + node.content.size;
      for (let cursor = position + 1; cursor <= last; cursor++) {
        const offset = positions.get(cursor);
        if (offset === undefined) continue;
        const previous = textblocks.at(-1);
        if (previous?.offset === offset) previous.last = cursor;
        else textblocks.push({ offset, first: cursor, last: cursor });
      }
    }
    if (!node.isInline || !node.isAtom || node.isText) return true;
    const offset = positions.get(position);
    const end = positions.get(position + node.nodeSize);
    if (offset !== undefined && end !== undefined) {
      atoms.push({ offset, end, position: position + node.nodeSize });
    }
    return false;
  });
  return { textblocks, atoms };
}

function firstAtOrAfter(entries: readonly { offset: number }[], offset: number) {
  let low = 0;
  let high = entries.length;
  while (low < high) {
    const mid = low + Math.floor((high - low) / 2);
    if (entries[mid].offset < offset) low = mid + 1;
    else high = mid;
  }
  return low;
}

function offsetLookup(doc: PMNode) {
  const serialized = serializeMarkdownDocument(doc);
  return (serialized.offsetLookup ??= buildOffsetLookup(doc, serialized.positions))
}

export function markedComposerLinkAt(doc: PMNode, instance: string, getPosition: () => number) {
  const { positions, links } = serializeMarkdownDocument(doc)
  const ranges = links.marked?.get(instance)
  if (!ranges) return
  // Splitting a marked run can leave the same instance on both sides.
  let link = ranges[0]
  if (ranges.length > 1) {
    const offset = positions.get(getPosition())
    if (offset === undefined) return
    link = ranges[firstAtOrAfter(ranges, offset + 1) - 1]
    if (!link || offset >= link.end) return
  }
  return { ...link, start: link.offset }
}

// Atomic spans are disjoint and sorted, so the last candidate suffices.
export function overlapsComposerAtom(doc: PMNode, start: number, end: number): boolean {
  const { atoms } = offsetLookup(doc)
  const last = atoms[firstAtOrAfter(atoms, end) - 1]
  return last !== undefined && last.end > start
}

export function positionFromSerializedOffset(
  doc: PMNode,
  offset: number,
  exactBias: -1 | 1 = 1,
): number {
  const { atoms, textblocks } = offsetLookup(doc)
  // Offsets inside an atomic reference belong to its end, never its label.
  const atom = atoms[firstAtOrAfter(atoms, offset) - 1];
  if (atom && offset < atom.end) return atom.position;

  const index = firstAtOrAfter(textblocks, offset);
  const before = textblocks[index - 1];
  const after = textblocks[index];
  if (after && (!before || after.offset - offset <= offset - before.offset)) {
    return after.offset === offset && exactBias === -1 ? after.first : after.last;
  }
  return before?.first ?? 1;
}

class MarkdownWriter {
  text = "";
  readonly links: WrittenLinks = { unmarked: [] }
  private activeLink?: WrittenLink
  private readonly positions?: Map<number, number> | DraftOffsets
  private readonly sourceOffset: number
  constructor(positions?: Map<number, number> | DraftOffsets, sourceOffset = 0) {
    this.positions = positions
    this.sourceOffset = sourceOffset
  }
  prefix = "";
  private lastWasNewline = false;

  private beginLine() {
    this.text += this.prefix
    this.lastWasNewline = false
  }

  emit(value: string) {
    if (!value) return;
    if (!this.prefix) {
      this.text += value;
      this.lastWasNewline = value.endsWith("\n");
      return;
    }
    for (const character of value) {
      if (this.lastWasNewline && character !== "\n") this.beginLine()
      this.text += character;
      this.lastWasNewline = character === "\n";
    }
  }

  at(position: number) {
    this.positions?.set(position, this.sourceOffset + this.text.length)
  }

  blocks(fragment: Fragment, start: number, inCell = false) {
    let previous: PMNode | undefined;
    fragment.forEach((node, offset) => {
      if (node.attrs.trailing && node.content.size === 0) {
        this.at(start + offset + 1);
        return;
      }
      if (previous) {
        this.emit(
          inCell
            ? "<br>"
            : usesSingleLineBreak(previous, node)
              ? "\n"
              : "\n\n",
        );
      }
      this.block(node, start + offset, inCell);
      previous = node;
    });
  }

  block(node: PMNode, position: number, inCell = false) {
    this.at(position);
    switch (node.type.name) {
      case "paragraph":
      case "heading":
        if (node.type.name === "heading")
          this.emit(`${"#".repeat(node.attrs.level)} `);
        this.inline(
          node.content,
          position + 1,
          inCell,
          Boolean(node.attrs.markdown) || node.type.name === "heading",
        );
        break;
      case "code_block": {
        if (node.attrs.draftFence) {
          this.draftCode(node, position + 1)
          break
        }
        if (!node.attrs.fenced) {
          this.literal(node.textContent, position + 1)
          break
        }
        const fence = "`".repeat(
          Math.max(
            3,
            ...Array.from(
              node.textContent.matchAll(/`+/g),
              (match) => match[0].length + 1,
            ),
          ),
        );
        this.emit(`${fence}${node.attrs.language}\n`);
        this.literal(node.textContent, position + 1);
        this.emit(`\n${fence}`);
        break;
      }
      case "blockquote": {
        this.emit("> ");
        const prefix = this.prefix;
        this.prefix += "> ";
        this.blocks(node.content, position + 1);
        this.prefix = prefix;
        break;
      }
      case "bullet_list":
      case "ordered_list":
        node.forEach((item, offset, index) => {
          if (index) this.emit("\n");
          this.at(position + 1 + offset);
          const marker =
            node.type.name === "ordered_list"
              ? `${Number(node.attrs.start) + index}. `
              : "- ";
          this.emit(marker);
          if (item.attrs.checked !== null)
            this.emit(item.attrs.checked ? "[x] " : "[ ] ");
          const prefix = this.prefix;
          this.prefix += " ".repeat(marker.length);
          this.blocks(item.content, position + 2 + offset);
          this.prefix = prefix;
        });
        break;
      case "table":
        node.forEach((row, offset, index) => {
          if (index) this.emit("\n");
          this.emit("| ");
          row.forEach((cell, cellOffset, column) => {
            if (column) this.emit(" | ");
            this.blocks(cell.content, position + offset + cellOffset + 3, true);
          });
          this.emit(" |");
          if (index === 0) {
            this.emit("\n| ");
            row.forEach((cell, _offset, column) => {
              if (column) this.emit(" | ");
              const alignment = cell.attrs.align;
              this.emit(
                alignment === "center"
                  ? ":---:"
                  : alignment === "left"
                    ? ":---"
                    : alignment === "right"
                      ? "---:"
                      : "---",
              );
            });
            this.emit(" |");
          }
        });
        break;
      case "horizontal_rule":
        this.emit("---");
        break;
      default:
        if (node.isInline) this.inlineNode(node, position, inCell, false);
        else this.blocks(node.content, position + 1, inCell);
    }
    this.at(position + node.nodeSize);
  }

  inline(fragment: Fragment, start: number, inCell: boolean, escape: boolean) {
    let active: readonly Mark[] = [];
    const spans = new Map<string, InlineMarkSpan>();
    this.at(start);
    fragment.forEach((node, offset, index) => {
      const marks = inlineMarks(fragment, index, spans);
      let shared = 0;
      while (
        shared < active.length &&
        shared < marks.length &&
        active[shared].eq(marks[shared])
      )
        shared++;
      for (let index = active.length - 1; index >= shared; index--)
        this.mark(active[index], false, node);
      // A continuation prefix belongs to the container, outside any inline
      // link or chip that starts this line. Record the range after the prefix.
      if (this.lastWasNewline && node.type.name !== 'hard_break') this.beginLine()
      for (let index = shared; index < marks.length; index++)
        this.mark(marks[index], true, node, inCell);
      active = marks;
      this.inlineNode(node.mark(marks), start + offset, inCell, escape, fragment, index);
    });
    for (let index = active.length - 1; index >= 0; index--)
      this.mark(active[index], false);
    this.at(start + fragment.size);
  }

  private codeFence = "`";
  private codePadding = "";

  mark(mark: Mark, open: boolean, node?: PMNode, inCell = false) {
    switch (mark.type.name) {
      case "strong":
        this.emit("**");
        break;
      case "em":
        this.emit("*");
        break;
      case "strike":
        this.emit("~~");
        break;
      case "code":
        if (open) {
          const text = node?.text || "";
          this.codeFence = "`".repeat(
            Math.max(
              1,
              ...Array.from(
                text.matchAll(/`+/g),
                (match) => match[0].length + 1,
              ),
            ),
          );
          this.codePadding = /^`|`$|^ .+ $/.test(text) ? " " : "";
        }
        this.emit(
          open
            ? this.codeFence + this.codePadding
            : this.codePadding + this.codeFence,
        );
        break;
      case "link":
        if (open && this.positions) {
          this.activeLink = {
            instance: mark.attrs.instance, offset: this.sourceOffset + this.text.length,
            end: 0, url: mark.attrs.href, label: '', inCell,
          }
        }
        if (mark.attrs.spelling) this.emit(open ? mark.attrs.spelling.open : mark.attrs.spelling.close)
        else if (!mark.attrs.autolink) this.emit(
          open
            ? "["
            : `](${mark.attrs.href}${mark.attrs.title ? ` "${String(mark.attrs.title).replaceAll('"', '\\"')}"` : ""})`,
        );
        if (!open && this.activeLink) {
          if (mark.attrs.spelling) this.activeLink.label = mark.attrs.spelling.label
          this.activeLink.end = this.sourceOffset + this.text.length
          recordLink(this.links, this.activeLink)
          this.activeLink = undefined
        }
        break;
    }
  }

  inlineNode(
    node: PMNode,
    position: number,
    inCell: boolean,
    escape: boolean,
    parent?: Fragment,
    index?: number
  ) {
    this.at(position);
    if (this.activeLink) this.activeLink.label += node.type.name === 'hard_break' ? '\n' : node.textContent
    if (node.isText) {
      const literal = node.marks.some(
        (mark) => mark.type.name === "code" || mark.attrs.autolink || mark.attrs.spelling,
      );
      const value = node.text || "";
      // Remember typed URLs during the existing pass. Parsed links and code
      // already have their own rendering and never need a second Markdown pass.
      if (this.positions && !literal && !this.activeLink && /https?:\/\//i.test(value)) {
        for (const match of value.matchAll(/https?:\/\//gi)) this.links.unmarked.push(position + match.index)
      }
      for (let index = 0; index < value.length; index++) {
        const character = value[index];
        if (
          (inCell && character === "|") ||
          ((escape || node.marks.some((mark) => mark.type.name === "link")) &&
            !literal &&
            /[\\`*_[\]<>~]/.test(character))
        )
          this.emit("\\");
        this.emit(character === "\n" && inCell ? "<br>" : character);
        this.at(position + index + 1);
      }
    } else if (node.type.name === "composer_mention") {
      this.emit(String(node.attrs.reference));
    } else if (node.type.name === "composer_link") {
      const start = this.sourceOffset + this.text.length
      this.emit(serializeComposerLinkNode(node, { inCell, parent, index }));
      // The next caret can include closing marks. Keep the exact chip range
      // before writing those marks, so opening it never scans adjacent text.
      if (this.positions) {
        const chips = this.links.chips ??= new Map()
        chips.set(start, { start, end: this.sourceOffset + this.text.length, inCell })
      }
    } else if (node.type.name === "hard_break")
      this.emit(inCell ? "<br>" : "\n");
    this.at(position + node.nodeSize);
  }

  private draftCode(node: PMNode, start: number) {
    const fence = node.attrs.draftFence as {
      open: string
      close: string
      prefixes?: string[]
      originalBody?: string
    }
    let { open, close } = fence
    const body = node.textContent
    const edited = body !== fence.originalBody
    // A newly pasted line may otherwise close the original fence early.
    const marker = open.trimStart().match(/^(?:`+|~+)/)?.[0]
    if (edited && marker && body.includes(marker)) {
      let width = marker.length
      for (const [, run] of body.matchAll(/^ {0,3}(`+|~+)[ \t]*$/gm)) {
        if (run.startsWith(marker)) width = Math.max(width, run.length + 1)
      }
      if (width > marker.length) {
        const extra = marker[0].repeat(width - marker.length)
        open = open.replace(marker, extra + marker)
        close = close.replace(marker, extra + marker)
      }
    }
    this.emit(open)
    if (fence.prefixes && body) {
      const indent = open.slice(0, open.length - open.trimStart().length)
      let index = 0
      let position = start
      for (const line of body.split('\n')) {
        if (index) this.emit('\n')
        // Supply the full fence indent before any indentation typed into the code.
        const prefix = fence.prefixes[index++] ?? indent
        this.emit(edited && /^[ \t]/.test(line) ? indent : prefix)
        this.literal(line, position)
        position += line.length + 1
      }
    } else {
      this.literal(body, start)
    }
    if (body && close && !close.startsWith('\n')) this.emit('\n')
    this.emit(close)
  }

  literal(value: string, start: number) {
    this.at(start);
    for (let index = 0; index < value.length; index++) {
      this.emit(value[index]);
      this.at(start + index + 1);
    }
  }
}
