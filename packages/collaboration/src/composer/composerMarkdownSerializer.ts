import type { Fragment, Mark, Node as PMNode } from "prosemirror-model";
import { serializeComposerLink } from "./composerLinks";

interface SerializedDocument {
  text: string;
  positions: Map<number, number>;
  offsetLookup?: ReturnType<typeof buildOffsetLookup>;
}

const cache = new WeakMap<PMNode, SerializedDocument>();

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
        span.mark = normalizeAutolink(fragment, span);
        spans.set(mark.type.name, span);
        return span;
      })
      // Keep wider formatting spans outside nested marks after normalization.
      .sort((left, right) => left.from - right.from || right.to - left.to)
      .map(({ mark }) => mark)
  );
}

// Bare URLs stay lossless until neighboring text needs an explicit link boundary.
function normalizeAutolink(
  fragment: Fragment,
  { mark, from, to }: InlineMarkSpan,
): Mark {
  if (mark.type.name !== "link" || !mark.attrs.autolink) return mark;
  let label = "";
  for (let i = from; i < to; i++) label += fragment.child(i).textContent;
  const before = from > 0 ? fragment.child(from - 1).textContent : "";
  const after = to < fragment.childCount ? fragment.child(to).textContent : "";
  return /\S$/.test(before) || /^\S/.test(after) || label !== mark.attrs.href
    ? mark.type.create({ ...mark.attrs, autolink: false })
    : mark;
}

export function serializeMarkdownDocument(doc: PMNode): SerializedDocument {
  const cached = cache.get(doc);
  if (cached) return cached;
  const writer = new MarkdownWriter();
  writer.blocks(doc.content, 0);
  writer.positions.set(0, 0);
  writer.positions.set(doc.content.size, writer.text.length);
  const result = { text: writer.text, positions: writer.positions };
  cache.set(doc, result);
  return result;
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
  options?: { inCell?: boolean },
): string {
  const label = String(node.attrs.label ?? "");
  const url = String(node.attrs.url ?? "");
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

export function positionFromSerializedOffset(
  doc: PMNode,
  offset: number,
  exactBias: -1 | 1 = 1,
): number {
  const serialized = serializeMarkdownDocument(doc);
  const { atoms, textblocks } = (serialized.offsetLookup ??= buildOffsetLookup(
    doc,
    serialized.positions,
  ));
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
  positions = new Map<number, number>();
  prefix = "";
  private lastWasNewline = false;

  emit(value: string) {
    if (!value) return;
    if (!this.prefix) {
      this.text += value;
      this.lastWasNewline = value.endsWith("\n");
      return;
    }
    for (const character of value) {
      if (this.lastWasNewline && character !== "\n")
        this.text += this.prefix;
      this.text += character;
      this.lastWasNewline = character === "\n";
    }
  }

  at(position: number) {
    this.positions.set(position, this.text.length);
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
            : previous.type.name === "paragraph" &&
                node.type.name === "paragraph" &&
                !previous.attrs.markdown &&
                !node.attrs.markdown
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
      for (let index = shared; index < marks.length; index++)
        this.mark(marks[index], true, node);
      active = marks;
      this.inlineNode(node.mark(marks), start + offset, inCell, escape);
    });
    for (let index = active.length - 1; index >= 0; index--)
      this.mark(active[index], false);
    this.at(start + fragment.size);
  }

  private codeFence = "`";
  private codePadding = "";

  mark(mark: Mark, open: boolean, node?: PMNode) {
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
        if (mark.attrs.autolink) break;
        this.emit(
          open
            ? "["
            : `](${mark.attrs.href}${mark.attrs.title ? ` "${String(mark.attrs.title).replaceAll('"', '\\"')}"` : ""})`,
        );
        break;
    }
  }

  inlineNode(node: PMNode, position: number, inCell: boolean, escape: boolean) {
    this.at(position);
    if (node.isText) {
      const literal = node.marks.some(
        (mark) => mark.type.name === "code" || mark.attrs.autolink,
      );
      const value = node.text || "";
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
      this.emit(serializeComposerLinkNode(node, { inCell }));
    } else if (node.type.name === "hard_break")
      this.emit(inCell ? "<br>" : "\n");
    this.at(position + node.nodeSize);
  }

  literal(value: string, start: number) {
    this.at(start);
    for (let index = 0; index < value.length; index++) {
      this.emit(value[index]);
      this.at(start + index + 1);
    }
  }
}
