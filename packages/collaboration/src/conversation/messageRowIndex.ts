import type { WorkbenchMessage } from '@wegent/chat-core/runtime-conversation'
import {
  appendHistory,
  createHistoryFold,
  SnapshotMap,
} from '@wegent/chat-core/runtime-conversation-turns'
import { getMessageLayoutSignature } from './messagePretextLayout'

interface Row {
  id: string
  size?: string
}

interface RowIndex {
  signatures: SnapshotMap<string>
  lastAssistant: SnapshotMap<string>
  rows: Row[]
  append?: { base: SnapshotMap<string>; rows: Row[] }
}

interface StringIndex {
  set(key: string, value: string): void
}

function indexRows(
  messages: WorkbenchMessage[],
  virtual: boolean,
  signatures: StringIndex,
  lastAssistant: StringIndex
) {
  return messages.map(message => {
    if (message.role === 'assistant' && message.turnId) {
      lastAssistant.set(message.turnId, message.id)
    }
    const signature = virtual ? getMessageLayoutSignature(message) : undefined
    if (signature !== undefined) signatures.set(message.id, signature)
    // ResizeObserver tracks live growth without invalidating TanStack's key reader.
    return { id: message.id, size: message.status === 'streaming' ? undefined : signature }
  })
}

function createPageIndex(virtual: boolean) {
  return createHistoryFold<WorkbenchMessage, RowIndex>((messages, previous) => {
    const signatures = previous?.signatures.fork() ?? new SnapshotMap<string>()
    const lastAssistant = previous?.lastAssistant.fork() ?? new SnapshotMap<string>()
    const rows = indexRows(messages, virtual, signatures, lastAssistant)
    return {
      signatures,
      lastAssistant,
      rows: previous ? appendHistory(previous.rows, rows) : rows,
      append: previous && { base: previous.signatures, rows },
    }
  })
}

const virtualPages = createPageIndex(true)
const ordinaryPages = createPageIndex(false)

export function indexMessageRows(messages: WorkbenchMessage[], virtual: boolean) {
  const { index, tail } = (virtual ? virtualPages : ordinaryPages)(messages)
  const signatures = new Map<string, string>()
  const lastAssistant = new Map<string, string>()
  const rows = indexRows(tail, virtual, signatures, lastAssistant)
  return {
    signatures: { messages: index.signatures, append: index.append, tail: signatures },
    lastAssistant: (id: string) => lastAssistant.get(id) ?? index.lastAssistant.get(id),
    geometry: { history: index.rows, tail: rows },
  }
}

type Geometry = { history: Row[]; tail: Row[] }

export function rowAt(rows: Geometry, index: number): Row | undefined {
  return index < rows.history.length ? rows.history[index] : rows.tail[index - rows.history.length]
}

// A refresh can replace all row objects without changing the virtual layout.
// Remember the verified prefix while retaining the original stable key reader.
const verified = new WeakMap<Geometry, WeakSet<Row[]>>()

export function sameGeometry(previous: Geometry, next: Geometry) {
  if (previous === next) return true
  const length = next.history.length + next.tail.length
  if (previous.history.length + previous.tail.length !== length) return false
  const prefixes = verified.get(previous)
  const shared = previous.history === next.history || prefixes?.has(next.history)
  for (let i = shared ? next.history.length : 0; i < length; i++) {
    const before = rowAt(previous, i)!
    const after = rowAt(next, i)!
    if (before.id !== after.id || before.size !== after.size) return false
  }
  if (!shared) {
    if (prefixes) prefixes.add(next.history)
    else verified.set(previous, new WeakSet([next.history]))
  }
  return true
}
