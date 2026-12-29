// Admit one compiler at a time, dropping queued rows when the list recycles them.
const waiting = new Set<() => void>()
let current: (() => void) | undefined

export function scheduleDiagram(start: () => void) {
  waiting.add(start)
  function advance() {
    if (current) return
    current = waiting.values().next().value
    if (current) {
      waiting.delete(current)
      current()
    }
  }
  advance()
  return () => {
    waiting.delete(start)
    if (current === start) {
      current = undefined
      advance()
    }
  }
}
