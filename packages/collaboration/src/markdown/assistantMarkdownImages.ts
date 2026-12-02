import type { Definition, Image, ImageReference, Nodes } from 'mdast'
import remarkParse from 'remark-parse'
import { unified } from 'unified'

const parser = unified().use(remarkParse)

export interface MarkdownImageReference {
  url: string
  alt: string
  title?: string
}

/** Extract rendered Markdown images, excluding code examples and raw HTML. */
export function extractMarkdownImages(content: string): MarkdownImageReference[] {
  if (!content.includes('![')) return []
  const definitions = new Map<string, Definition>()
  const images: (Image | ImageReference)[] = []
  const pending: Nodes[] = [parser.parse(content)]
  while (pending.length) {
    const node = pending.pop()!
    if (node.type === 'definition') {
      if (!definitions.has(node.identifier)) definitions.set(node.identifier, node)
    } else if (node.type === 'image' || node.type === 'imageReference') {
      images.push(node)
    } else if ('children' in node) {
      for (let index = node.children.length - 1; index >= 0; index -= 1) {
        pending.push(node.children[index])
      }
    }
  }
  return images.flatMap(image => {
    const target = image.type === 'image' ? image : definitions.get(image.identifier)
    return target
      ? [
          {
            url: target.url,
            alt: image.alt || '',
            title: target.title ?? undefined,
          },
        ]
      : []
  })
}
