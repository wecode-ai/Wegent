const FENCE_OPEN_PATTERN = /^ {0,3}(`{3,}|~{3,})/
const FENCE_CLOSE_PATTERN = /^ {0,3}(`{3,}|~{3,})[ \t]*$/

// Removes fenced blocks and inline code spans so only rendered prose links remain.
export function stripMarkdownCode(content: string): string {
  let prose = ''
  let fence: string | null = null
  for (const text of content.split(/\r\n?|\n/)) {
    if (fence) {
      const closing = text.match(FENCE_CLOSE_PATTERN)?.[1]
      if (closing?.startsWith(fence[0]!) && closing.length >= fence.length) fence = null
      prose += '\n'
      continue
    }
    const opening = text.match(FENCE_OPEN_PATTERN)?.[1]
    if (opening) {
      fence = opening
      prose += '\n'
      continue
    }
    prose += text + '\n'
  }
  return prose.replace(/(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g, ' ')
}
