import GithubSlugger from 'github-slugger'
import { toString } from 'hast-util-to-string'
import type { Root, RootContent } from 'hast'
import rehypeSanitize, { defaultSchema } from 'rehype-sanitize'
import type { StreamdownProps } from 'streamdown'

// Sanitizers interpret Windows drive letters as URI schemes.
const WINDOWS_DRIVE_PROTOCOLS = [...'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ']

declare module 'hast' {
  interface ElementData {
    headingSlug?: string
    tableMarkdown?: string
  }
}

function preserveMarkdownSource({ headings }: { headings: boolean }) {
  return (tree: Root, file: { value: unknown }) => {
    const slugger = headings ? new GithubSlugger() : undefined
    const source = String(file.value)
    const visit = (node: Root | RootContent) => {
      if (slugger && node.type === 'element' && /^h[1-6]$/.test(node.tagName)) {
        node.data = { ...node.data, headingSlug: slugger.slug(toString(node)) }
      }
      if (node.type === 'element' && node.tagName === 'table') {
        const start = node.position?.start.offset
        const end = node.position?.end.offset
        if (start !== undefined && end !== undefined) {
          node.data = {
            ...node.data,
            tableMarkdown: source.slice(start, end),
          }
        }
      }
      if ('children' in node) node.children.forEach(visit)
    }
    visit(tree)
  }
}

export function createMarkdownRehypePlugins(headings = false): StreamdownProps['rehypePlugins'] {
  return [
    // Wework handles file and application links directly. Keep HTML sanitization,
    // but omit Streamdown's URL hardener, which blocks local paths and file URLs.
    [
      rehypeSanitize,
      {
        ...defaultSchema,
        protocols: {
          ...defaultSchema.protocols,
          // Link protocols are validated by transformMarkdownUrl after parsing.
          href: undefined,
          src: [
            ...(defaultSchema.protocols?.src ?? []),
            'file',
            'wegent',
            ...WINDOWS_DRIVE_PROTOCOLS,
          ],
        },
        attributes: {
          ...defaultSchema.attributes,
          code: [...(defaultSchema.attributes?.code ?? []), 'metastring'],
        },
      },
    ],
    [preserveMarkdownSource, { headings }],
  ]
}
