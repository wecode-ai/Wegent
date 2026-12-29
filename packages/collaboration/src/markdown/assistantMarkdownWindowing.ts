import type { Root, RootContent } from "mdast";
import remarkParse from "remark-parse";
import { unified } from "unified";

const STATIC_MARKDOWN_WINDOW_THRESHOLD = 4_000;
const STATIC_MARKDOWN_CHUNK_TARGET = 1_200;
const parser = unified().use(remarkParse);

/** Reference definitions belong to the full Markdown source, not one display chunk. */
export function hasMarkdownReferenceDefinitions(content: string): boolean {
  if (!content.includes("]:")) return false;
  const containsDefinition = (node: Root | RootContent): boolean =>
    node.type === "definition" ||
    ("children" in node && node.children.some(containsDefinition));
  return containsDefinition(parser.parse(content));
}

export function isOversizedAtomicMarkdownChunk(content: string): boolean {
  return content.length >= STATIC_MARKDOWN_WINDOW_THRESHOLD;
}

export function splitStaticMarkdownChunks(content: string): string[] {
  if (
    content.length < STATIC_MARKDOWN_WINDOW_THRESHOLD ||
    !/^#{1,3}\s/m.test(content)
  ) {
    return [content];
  }

  const chunks: string[] = [];
  let current = "";
  let fenceMarker: "`" | "~" | null = null;
  for (const line of content.match(/.*(?:\n|$)/g) ?? []) {
    if (
      !fenceMarker &&
      /^#{1,3}\s/.test(line) &&
      current.length >= STATIC_MARKDOWN_CHUNK_TARGET
    ) {
      chunks.push(current);
      current = "";
    }
    current += line;
    const fence = line.match(/^\s*(`{3,}|~{3,})/);
    if (!fence) continue;
    const marker = fence[1]?.[0];
    if (marker !== "`" && marker !== "~") continue;
    fenceMarker =
      fenceMarker === null
        ? marker
        : fenceMarker === marker
          ? null
          : fenceMarker;
  }
  if (current) chunks.push(current);
  return chunks.length > 1 ? chunks : [content];
}

/** Keep examples nested in other fences intact and leave partial diagrams to the text renderer. */
export function splitMermaidBlocks(content: string): { markdown: string; diagram?: string }[] {
  if (!/^ {0,3}(?:`{3,}|~{3,})[ \t]*(?:mermaid|mmd)(?:\s|$)/im.test(content))
    return [{ markdown: content }]
  const sections: { markdown: string; diagram?: string }[] = []
  const root = parser.parse(content)
  const definitions = new Map<string, RootContent>()
  for (const node of root.children) {
    if (node.type === 'definition' && !definitions.has(node.identifier))
      definitions.set(node.identifier, node)
  }
  const references = new Set<string>()
  const collect = (node: RootContent) => {
    if (node.type === 'linkReference' || node.type === 'imageReference')
      references.add(node.identifier)
    if ('children' in node) node.children.forEach(collect)
  }
  let cursor = 0
  const appendText = (end: number) => {
    let markdown = content.slice(cursor, end)
    for (const id of references) {
      const position = definitions.get(id)?.position
      const start = position?.start.offset
      if (start !== undefined && (start < cursor || start >= end))
        markdown += '\n\n' + content.slice(start, position?.end.offset)
    }
    references.clear()
    if (markdown.trim()) sections.push({ markdown })
  }
  for (const node of root.children) {
    if (definitions.size) collect(node)
    if (node.type !== 'code' || !/^(mermaid|mmd)$/i.test(node.lang ?? '') || !node.value.trim())
      continue
    const start = node.position?.start.offset
    const end = node.position?.end.offset
    if (start === undefined || end === undefined) continue
    const markdown = content.slice(start, end)
    const fence = /^(`{3,}|~{3,})/.exec(markdown)?.[1]
    if (
      !fence ||
      !new RegExp('[\\r\\n] {0,3}' + fence[0] + '{' + fence.length + ',}[ \\t]*$').test(markdown)
    )
      continue
    appendText(start)
    sections.push({ markdown, diagram: node.value })
    cursor = end
  }
  if (!sections.length) return [{ markdown: content }]
  appendText(content.length)
  return sections
}
