// Bound the work spent on indentation. A deep object with a wide array can expand
// to hundreds of megabytes, even inside the integration JSON input budget.
export function displayJson(value: unknown) {
  let remaining = 512
  function small(part: unknown, depth: number): boolean {
    if (depth > 8 || --remaining < 0) return false
    if (part === null || typeof part !== 'object') return true
    if (Array.isArray(part) && part.length > remaining) return false
    for (const key in part) {
      if (Object.hasOwn(part, key) && !small((part as Record<string, unknown>)[key], depth + 1))
        return false
    }
    return true
  }
  return JSON.stringify(value, null, small(value, 0) ? 2 : 0)
}

export const evidencePageSize = 2048

/** Parsing isolated pieces of a fenced block or image can turn inert text into a link.
 * For large documents only paginate unambiguous inline links shorter than half a page.
 * The full Markdown is always available as text. */
export function canRenderEvidence(text: string) {
  if (!text.includes('](')) return false
  if (text.length <= evidencePageSize) return true
  if (/[\\`<\t]|~{3}|^ {4}|!\[/m.test(text)) return false
  const rest = text.replace(/\[[^\[\]\r\n]{1,256}\]\(https?:\/\/[^\s()\[\]]{1,752}\)/g, '')
  return !/[\[\]]/.test(rest)
}

/** Prefer complete lines and ordinary Markdown links. Never drop a UTF-16 code unit. */
export function textPages(text: string, size: number) {
  const pages: string[] = []
  let start = 0
  while (text.length - start > size) {
    const page = text.slice(start, start + size)
    const line = page.lastIndexOf('\n') + 1
    let end = line > size / 2 ? line : size
    const link = page.lastIndexOf('[')
    if (end === size && link > size / 2) {
      const url = page.indexOf('](', link)
      if (url < 0 || page.indexOf(')', url + 2) < 0) end = link
    }
    if (end > 1 && /[\uD800-\uDBFF]/.test(page[end - 1])) end--
    pages.push(page.slice(0, end))
    start += end
  }
  pages.push(text.slice(start))
  return pages
}
