import { useMemo } from 'react'
import { splitMermaidBlocks } from '../../../packages/collaboration/src/markdown/assistantMarkdownWindowing'

// Parse only when a fence closes. Keep the unfinished tail in the native streaming renderer.
export function useDiagramParts(
  markdown: string,
  streaming: boolean
): ReturnType<typeof splitMermaidBlocks> {
  const end = streaming ? lastFenceEnd(markdown) : markdown.length
  const prefix = markdown.slice(0, end)
  const parts = useMemo(() => splitMermaidBlocks(prefix), [prefix])
  if (end === markdown.length) return parts
  if (parts.length === 1 && !parts[0].diagram) return [{ markdown }]
  const tail = markdown.slice(end)
  if (!tail.trim()) return parts
  const last = parts.at(-1)!
  return last.diagram
    ? [...parts, { markdown: tail }]
    : [...parts.slice(0, -1), { markdown: last.markdown + tail }]
}

function lastFenceEnd(markdown: string) {
  const index = Math.max(markdown.lastIndexOf('```'), markdown.lastIndexOf('~~~'))
  if (index === -1) return 0
  const end = markdown.indexOf('\n', index)
  if (end >= 0) return end
  return /^[ \t]*$/.test(markdown.slice(index + 3))
    ? markdown.length
    : markdown.lastIndexOf('\n', index) + 1
}
