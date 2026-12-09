import type { Definition, Image, ImageReference, Nodes } from 'mdast'
import remarkParse from 'remark-parse'
import remarkGfm from 'remark-gfm'
import { unified } from 'unified'

const parser = unified().use(remarkParse).use(remarkGfm)

export interface MarkdownImageReference {
  url: string
  alt: string
  title?: string
}

export interface MarkdownImageOccurrence extends MarkdownImageReference {
  start: number
  end: number
  embedded: boolean
}

/** Collect source ranges without serializing or changing surrounding Markdown. */
export function extractMarkdownImageOccurrences(content: string): MarkdownImageOccurrence[] {
  if (!content.includes('![')) return []
  const definitions = new Map<string, Definition>()
  const images: { node: Image | ImageReference; embedded: boolean }[] = []
  const pending: { node: Nodes; embedded: boolean }[] = [
    { node: parser.parse(content), embedded: false },
  ]
  while (pending.length) {
    const { node, embedded } = pending.pop()!
    if (node.type === 'definition') {
      if (!definitions.has(node.identifier)) definitions.set(node.identifier, node)
    } else if (node.type === 'image' || node.type === 'imageReference') {
      images.push({ node, embedded })
    } else if ('children' in node) {
      for (let index = node.children.length - 1; index >= 0; index -= 1) {
        pending.push({
          node: node.children[index],
          embedded:
            embedded ||
            node.type === 'link' ||
            node.type === 'linkReference' ||
            node.type === 'heading' ||
            node.type === 'table',
        })
      }
    }
  }
  return images.flatMap(({ node, embedded }) => {
    const target = node.type === 'image' ? node : definitions.get(node.identifier)
    const start = node.position?.start.offset
    const end = node.position?.end.offset
    return target && start !== undefined && end !== undefined
      ? [
          {
            url: target.url,
            alt: node.alt || '',
            title: target.title ?? undefined,
            start,
            end,
            embedded,
          },
        ]
      : []
  })
}

/** Extract rendered Markdown images, excluding code examples and raw HTML. */
export function extractMarkdownImages(content: string): MarkdownImageReference[] {
  return extractMarkdownImageOccurrences(content).map(({ url, alt, title }) => ({
    url,
    alt,
    title,
  }))
}
