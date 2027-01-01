import type { RequestUserInputOption } from '@wegent/chat-core/runtime'
import { useMemo, useSyncExternalStore } from 'react'
import { flushDesktopLocalStoragePersistence } from '@/desktop/localStoragePersistence'
import type { InteractionHistory, InteractionReplyDraft } from './RuntimeInteractionsContext'
import {
  readInteractionDraftState,
  saveInteractionState,
  type InteractionDraftState,
} from './interactionStorage'

interface AnswerChoice {
  index: number
  option: RequestUserInputOption
}

interface DraftMutation {
  state: InteractionDraftState
  save: boolean
  flush: boolean
  publish?: 'before' | 'after'
}

function draftText(value: InteractionDraftState[string] | undefined): string | undefined {
  return typeof value === 'string' ? value : value?.text
}

function retainedReplies(values: InteractionDraftState) {
  return Object.values(values).filter(
    (value): value is InteractionReplyDraft => typeof value === 'object'
  )
}

function retainedDraft(
  interaction: InteractionHistory,
  previous: InteractionDraftState[string] | undefined,
  unsaved: string | undefined,
  nativeReply?: { id: string; text: string }
): InteractionReplyDraft | undefined {
  const retained = typeof previous === 'object' ? previous : undefined
  // An acknowledgement retry must not replace newer edits.
  const freshReply =
    nativeReply && !retained?.nativeReplyIds.includes(nativeReply.id) ? nativeReply : undefined
  const text =
    unsaved !== undefined ? unsaved || freshReply?.text : (freshReply?.text ?? draftText(previous))
  if (!text) {
    if (nativeReply) throw new Error('Native interaction reply has no recoverable text')
    return
  }
  const ids = retained?.nativeReplyIds ?? []
  return { text, interaction, nativeReplyIds: freshReply ? [...ids, freshReply.id] : ids }
}

function withDraftText(
  state: InteractionDraftState,
  id: string,
  text: string
): InteractionDraftState {
  const next = { ...state }
  const previous = next[id]
  if (!text) delete next[id]
  else next[id] = typeof previous === 'object' ? { ...previous, text } : text
  return next
}

/** Storage is shared by every Wework window; mutate the latest map, never a stale snapshot. */
export function createInteractionDraftStore(accountKey: string) {
  const key = `wework.interactions:${accountKey}:drafts`
  const historyKey = `wework.interactions:${accountKey}:history`
  const initial = readInteractionDraftState(key, historyKey)
  let snapshot = { values: initial, replyDrafts: retainedReplies(initial) }
  let active = true
  let revision = 0
  let pending = 0
  let syncAfterPending = false
  let writes = Promise.resolve()
  const pendingText = new Map<string, string>()
  const listeners = new Set<() => void>()
  // Choices belong to this account and window. Never serialize one as free-form reply text.
  const choices = new Map<string, AnswerChoice>()
  const select = (id: string, choice?: AnswerChoice) => {
    if (!active) return
    if (choice) choices.set(id, choice)
    else if (!choices.delete(id)) return
    listeners.forEach(listener => listener())
  }
  const publish = (next: InteractionDraftState, editedId?: string) => {
    const { values, replyDrafts } = snapshot
    // A local edit changes just one key. Keep the recovery index stable while typing.
    if (editedId === undefined && JSON.stringify(next) === JSON.stringify(values)) return
    const retainedChanged =
      editedId === undefined ||
      typeof values[editedId] === 'object' ||
      typeof next[editedId] === 'object'
    snapshot = {
      values: next,
      replyDrafts: retainedChanged ? retainedReplies(next) : replyDrafts,
    }
    listeners.forEach(listener => listener())
  }
  const refresh = () => {
    let next = readInteractionDraftState(key, historyKey)
    for (const [id, text] of pendingText) next = withDraftText(next, id, text)
    publish(next)
  }
  const commitPendingText = (state: InteractionDraftState) => {
    for (const [id, text] of pendingText) {
      if (text ? draftText(state[id]) === text : !(id in state)) pendingText.delete(id)
    }
  }
  const enqueue = (update: (latest: InteractionDraftState) => DraftMutation | null) => {
    revision += 1
    const operationRevision = revision
    pending += 1
    const operation = writes.then(async () => {
      await navigator.locks.request(key, async () => {
        const latest = readInteractionDraftState(key, historyKey)
        const mutation = update(latest)
        if (!mutation) return
        if (mutation.save && !saveInteractionState(key, mutation.state))
          throw new Error('Could not save interaction draft')
        if (mutation.save) commitPendingText(mutation.state)
        const shouldPublish =
          active && operationRevision === revision && (mutation.save || mutation.publish)
        if (shouldPublish && mutation.publish !== 'after') publish(mutation.state)
        if (mutation.flush) await flushDesktopLocalStoragePersistence()
        if (shouldPublish && mutation.publish === 'after') publish(mutation.state)
      })
    })
    writes = operation.catch(() => undefined)
    const complete = () => {
      pending -= 1
      if (pending === 0 && syncAfterPending) {
        syncAfterPending = false
        if (active) refresh()
      }
    }
    void operation.then(complete, complete)
    return operation
  }
  const connect = () => {
    active = true
    refresh()
    const onStorage = (event: StorageEvent) => {
      if (event.key !== key && event.key !== null) return
      if (pending) syncAfterPending = true
      else refresh()
    }
    window.addEventListener('storage', onStorage)
    return () => {
      active = false
      window.removeEventListener('storage', onStorage)
    }
  }
  let disconnect: (() => void) | undefined
  return {
    getSnapshot: () => snapshot.values,
    getViewSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      if (listeners.size === 1) disconnect = connect()
      return () => {
        listeners.delete(listener)
        if (!listeners.size) {
          disconnect?.()
          disconnect = undefined
        }
      }
    },
    select,
    choice: (id: string) => choices.get(id),
    setDraft(id: string, text: string) {
      if (!active) return
      pendingText.set(id, text)
      const { values } = snapshot
      if (draftText(values[id]) !== text) publish(withDraftText(values, id, text), id)
      const operation = enqueue(latest => ({
        state: withDraftText(latest, id, text),
        save: true,
        flush: false,
      }))
      void operation.catch(error =>
        console.error('[Wework] Could not save interaction draft', error)
      )
    },
    /** Test and handoff barrier for queued mutations of this store. */
    flush: () => writes,
    async retainDraft(
      ...args: [InteractionHistory, { id: string; text: string }?] | [InteractionHistory[]]
    ) {
      if (!active) throw new Error('Interaction account changed')
      const [input, nativeReply] = args
      const entries = Array.isArray(input) ? input : [input]
      const applied = new Map<string, string>()
      await enqueue(latest => {
        let next = latest
        let found = false
        for (const interaction of entries) {
          const { id } = interaction
          const unsaved = pendingText.get(id)
          const entry = retainedDraft(interaction, latest[id], unsaved, nativeReply)
          if (!entry) continue
          found = true
          if (unsaved !== undefined) applied.set(id, unsaved)
          if (JSON.stringify(entry) === JSON.stringify(latest[id])) continue
          if (next === latest) next = { ...latest }
          next[id] = entry
        }
        if (!found) return null
        // A native acknowledgement must wait for durable storage even on retry.
        return {
          state: next,
          save: next !== latest,
          flush: next !== latest || !!nativeReply,
          publish: 'before',
        }
      })
      for (const { id } of entries) select(id)
      for (const [id, text] of applied) {
        if (pendingText.get(id) === text) pendingText.delete(id)
      }
    },
    async discardDraft(id: string): Promise<boolean> {
      if (!active) return false
      try {
        await enqueue(latest => {
          const exists = id in latest
          const next = { ...latest }
          delete next[id]
          return { state: next, save: exists, flush: true, publish: 'after' }
        })
        pendingText.delete(id)
        select(id)
        refresh()
        return true
      } catch (error) {
        console.error('[Wework] Could not discard interaction draft', error)
        return false
      }
    },
    retainedReply: (id: string) =>
      snapshot.replyDrafts.find(value => value.nativeReplyIds.includes(id)),
  }
}

/** Account-owned drafts publish input edits synchronously and expose explicit durable transfers. */
export function useInteractionDrafts(accountKey: string) {
  const store = useMemo(() => createInteractionDraftStore(accountKey), [accountKey])
  const answerChoices = useMemo(
    () => ({
      subscribe: store.subscribe,
      read: store.choice,
      select: store.select,
    }),
    [store]
  )
  const { values, replyDrafts } = useSyncExternalStore(store.subscribe, store.getViewSnapshot)
  return useMemo(
    () => ({
      drafts: Object.fromEntries(
        Object.entries(values).map(([id, value]) => [
          id,
          typeof value === 'string' ? value : value.text,
        ])
      ),
      replyDrafts,
      answerChoices,
      setDraft: store.setDraft,
      discardDraft: store.discardDraft,
      retainDraft: store.retainDraft,
      retainedReply: store.retainedReply,
    }),
    [store, values, replyDrafts, answerChoices]
  )
}
