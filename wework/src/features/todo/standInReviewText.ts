const changeBlock = /^(`{3,}|~{3,})stand-in-(patch|duties)[ \t]*\r?\n([\s\S]*?)\r?\n\1[ \t]*$/m
const oldAddition =
  /^## (?:待应用的职责补充|候选职责改动|Proposed additions|Candidate duty changes)[ \t]*\r?$/im

/** Resolve every edit against the same reviewed text before constructing the candidate. */
function applyReviewPatch(source: string, payload: string): string | null {
  let edits: unknown
  try {
    edits = JSON.parse(payload)
  } catch {
    return null
  }
  if (!Array.isArray(edits)) return null
  const ranges = []
  for (const edit of edits) {
    if (typeof edit?.before !== 'string' || typeof edit.after !== 'string') return null
    const start = edit.before ? source.indexOf(edit.before) : source.length
    if (start < 0 || (edit.before && source.lastIndexOf(edit.before) !== start)) return null
    ranges.push({ start, end: start + edit.before.length, after: edit.after })
  }
  ranges.sort((a, b) => a.start - b.start)
  let cursor = 0
  const parts = []
  for (const { start, end, after } of ranges) {
    if (start < cursor) return null
    parts.push(source.slice(cursor, start), after)
    cursor = end
  }
  parts.push(source.slice(cursor))
  return parts.join('')
}

export function standInReviewCandidate(content: string, baseline: string) {
  const block = changeBlock.exec(content)
  if (block) return block[2] === 'patch' ? applyReviewPatch(baseline, block[3]) : block[3].trim()
  if (/^(?:`{3,}|~{3,})stand-in-patch\b/m.test(content)) return null
  const heading = oldAddition.exec(content)
  if (!heading) return undefined
  const addition = content
    .slice(heading.index + heading[0].length)
    .split(/^#{1,2}\s/m, 1)[0]
    .trim()
  return addition ? [baseline.trimEnd(), addition].filter(Boolean).join('\n\n') : undefined
}

export function standInReviewSummary(content: string) {
  // Hide structured edits as soon as their opening fence arrives on the stream.
  return content
    .replace(
      /^(`{3,}|~{3,})stand-in-(?:patch|duties)\b[^\n]*(?:\n[\s\S]*?(?:^\1[ \t]*\r?$|(?![\s\S])))?/gm,
      ''
    )
    .replace(
      /^## (?:待应用的职责补充|候选职责改动|当前职责|原职责|Proposed additions|Candidate duty changes|Current duties|Original duties)[ \t]*\r?\n[\s\S]*?(?=^## |(?![\s\S]))/gim,
      ''
    )
    .trim()
}
