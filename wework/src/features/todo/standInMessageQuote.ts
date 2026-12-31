import { useMemo, useSyncExternalStore } from 'react'
import {
  createScopedDraftStore,
  type ScopedDraftStore,
} from '@/features/workbench/scopedDraftStore'
import { prepareMessageQuote, type QuoteInput } from '@wegent/collaboration/conversation'

type QuoteError = { error: 'no_text' | 'failed' }
type QuoteResult = string | QuoteError
type Projection = { worker: Worker; ready: Promise<QuoteResult> }
type QuoteSnapshot = QuoteResult | Projection

function prepare(input: QuoteInput): QuoteSnapshot {
  const result = (source: string): QuoteResult => source || { error: 'no_text' }
  try {
    const worker = prepareMessageQuote(input)
    if (typeof worker === 'string') return result(worker)
    const ready = new Promise<QuoteResult>(resolve => {
      worker.onmessage = ({ data }: MessageEvent<string>) => resolve(result(data))
      worker.onmessageerror = worker.onerror = () => resolve({ error: 'failed' })
    })
    return { worker, ready }
  } catch {
    return { error: 'failed' }
  }
}

// Keep transcript text and in-flight work out of the persisted composer drafts.
const quotesByOwner = new WeakMap<
  ScopedDraftStore,
  { store: ScopedDraftStore; projections: Map<string, Projection | QuoteError> }
>()

export function createMessageQuoteDraft(owner: ScopedDraftStore, scope: string) {
  let state = quotesByOwner.get(owner)
  if (!state) {
    state = { store: createScopedDraftStore(), projections: new Map() }
    quotesByOwner.set(owner, state)
  }
  const { store, projections } = state
  function read(): QuoteSnapshot {
    return projections.get(scope) ?? store.read(scope).value
  }
  function replace(next: QuoteSnapshot = '') {
    const previous = projections.get(scope)
    if (previous && 'worker' in previous) previous.worker.terminate()
    if (typeof next === 'string') projections.delete(scope)
    else projections.set(scope, next)
    store.replace(scope, typeof next === 'string' ? next : '')
  }
  return {
    subscribe: (notify: () => void) => store.subscribe(scope, notify),
    read,
    invalid: () => {
      const current = projections.get(scope)
      return current && 'error' in current
    },
    revision: () => store.read(scope).revision,
    replace,
    quote(input: QuoteInput) {
      const next = prepare(input)
      replace(next)
      if (typeof next === 'string' || 'error' in next) return
      void next.ready.then(result => {
        if (projections.get(scope) === next) replace(result)
        else next.worker.terminate()
      })
    },
    take() {
      const current = read()
      if (typeof current !== 'string' && 'error' in current) return
      // Transfer the work to this submission. Later edits can only cancel their own worker.
      projections.delete(scope)
      store.discard(scope)
      return typeof current === 'string' ? current : current.ready
    },
  }
}

export type MessageQuoteDraft = ReturnType<typeof createMessageQuoteDraft>

const subscribeNone = () => () => {}
const empty = () => ''

export function useMessageQuoteDraft(owner: ScopedDraftStore, scope: string | null) {
  const draft = useMemo(
    () => (scope ? createMessageQuoteDraft(owner, scope) : undefined),
    [owner, scope]
  )
  const read = draft?.read ?? empty
  const source = useSyncExternalStore(draft?.subscribe ?? subscribeNone, read, read)
  return { quoteDraft: draft, quoteSource: source }
}
