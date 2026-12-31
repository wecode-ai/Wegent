import { useMemo, useSyncExternalStore } from 'react'
import {
  createScopedDraftStore,
  type ScopedDraftStore,
} from '@/features/workbench/scopedDraftStore'
import { prepareMessageQuote, type QuoteInput } from '@wegent/collaboration/conversation'

// Keep unsent transcript text out of the workbench's persisted draft collection.
const quotesByOwner = new WeakMap<
  ScopedDraftStore,
  {
    store: ScopedDraftStore
    pending: Map<string, Worker>
  }
>()

export function createMessageQuoteDraft(owner: ScopedDraftStore, scope: string) {
  // A panel can unmount during projection. Its draft still belongs to this conversation.
  let state = quotesByOwner.get(owner)
  if (!state) {
    state = { store: createScopedDraftStore(), pending: new Map() }
    quotesByOwner.set(owner, state)
  }
  const { store, pending } = state
  function cancel() {
    pending.get(scope)?.terminate()
    pending.delete(scope)
  }
  function replace(source = '') {
    cancel()
    store.replace(scope, source)
  }
  function quote(input: QuoteInput, fail: (reason: 'no_text' | 'failed') => void) {
    const finish = (source: string) => {
      replace(source)
      if (!source) fail('no_text')
    }
    try {
      const result = prepareMessageQuote(input)
      if (typeof result === 'string') return finish(result)
      cancel()
      pending.set(scope, result)
      result.onmessage = ({ data }: MessageEvent<string>) => {
        if (pending.get(scope) === result) finish(data)
      }
      result.onmessageerror = result.onerror = () => {
        if (pending.get(scope) !== result) return
        replace()
        fail('failed')
      }
      store.replace(scope, '')
    } catch {
      replace()
      fail('failed')
    }
  }
  return {
    subscribe: (notify: () => void) => store.subscribe(scope, notify),
    read: () => (pending.has(scope) ? null : store.read(scope).value),
    revision: () => store.read(scope).revision,
    replace,
    quote,
    take() {
      const { value } = store.read(scope)
      if (value) store.discard(scope)
      return value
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
