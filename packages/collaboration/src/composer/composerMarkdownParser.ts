import type { RootContent, PhrasingContent, Nodes } from "mdast";
import type { Mark, Node as PMNode, Schema } from "prosemirror-model";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { isHttpUrl } from "@wegent/chat-core/http-url";

const parser = unified().use(remarkParse).use(remarkGfm);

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
  const tree = parser.parse(value);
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

export function findComposerMarkdownLinks(value: string) {
  const links: {
    url: string;
    start: number;
    end: number;
    textStart: number;
    textEnd: number;
  }[] = [];
  const visit = (node: RootContent | PhrasingContent) => {
    if (node.type === "link" && isHttpUrl(node.url) && node.position) {
      const start = node.position.start.offset!;
      const end = node.position.end.offset!;
      const explicit = value[start] === "[";
      links.push({
        url: node.url,
        start,
        end,
        textStart: explicit
          ? (node.children[0]?.position?.start.offset ?? start)
          : start,
        // The editor maps a link's ending caret after its closing Markdown syntax.
        textEnd: end,
      });
      return;
    }
    if ("children" in node) node.children.forEach(visit);
  };
  if (/https?:\/\//i.test(value)) parser.parse(value).children.forEach(visit);
  return links;
}

// Keep ordinary text and existing mention/link chips on their lossless text path.
export function parseComposerMarkdown(
  value: string,
  schema: Schema,
  plainDocument: (value: string, autolinks?: boolean) => PMNode,
): PMNode {
  const tree = parser.parse(value);
  const raw = (node: RootContent | PhrasingContent) =>
    value.slice(node.position?.start.offset, node.position?.end.offset);
  const isBareLink = (node: PhrasingContent) =>
    node.type === "link" && !/^[<[]/.test(raw(node));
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
        if (isBareLink(node)) {
          const content: PMNode[] = [];
          plainDocument(raw(node)).firstChild?.forEach((child) =>
            content.push(
              child.mark(
                child.isText
                  ? schema.marks.link
                      .create({
                        href: node.url,
                        autolink: true,
                      })
                      .addToSet(marks)
                  : marks,
              ),
            ),
          );
          return content;
        }
        const chips = plainDocument(raw(node)).firstChild;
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
            .create({ href: node.url, title: node.title })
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
      case "blockquote":
        return schema.node("blockquote", null, node.children.map(block));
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
  const rich = tree.children.some(
    (node) =>
      node.type !== "paragraph" ||
      node.children.some((child) => {
        if (child.type === "text") return false;
        if (child.type === "link") {
          if (isBareLink(child)) return false;
          const chip = plainDocument(raw(child)).firstChild?.firstChild;
          return !chip?.isAtom || chip.isText;
        }
        return true;
      }),
  );
  if (!rich) return plainDocument(value, true);
  const blocks = tree.children.map(node => {
    if (node.type !== 'code') return block(node)
    // Markdown removes the first indent. Preserve it for top-level snippets, including
    // the final newline of a whole-file drop, without parsing code as links or mentions.
    const source = raw(node)
    if (!/^[ \t]/.test(source)) return block(node)
    const text = (tree.children.length === 1 ? value : source).replace(/\r\n?/g, '\n')
    return schema.node('code_block', { fenced: false }, schema.text(text))
  })
  if (blocks.at(-1)?.type.name !== "paragraph")
    blocks.push(schema.node("paragraph", { trailing: true }));
  return schema.node("doc", null, blocks);
}
