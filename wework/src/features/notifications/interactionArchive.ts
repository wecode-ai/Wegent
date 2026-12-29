import {
  commitLocalStorageValue,
  readCommittedLocalStorageValue,
} from '@/desktop/localStoragePersistence'
import type { InteractionHistory } from './RuntimeInteractionsContext'
import { createRequestId } from '@/lib/request-id'
import {
  archiveInteraction,
  INTERACTION_HISTORY_LIMIT,
  parseInteractionHistory,
  saveInteractionState,
} from './interactionStorage'
import {
  interactionSource,
  interactionOriginalScheme,
  type RuntimeInteraction,
} from './runtimeInteractions'

export function interactionHistoryEntry(
  item: RuntimeInteraction,
  answeredAt: number
): InteractionHistory {
  return {
    id: item.id,
    source: interactionSource(item),
    title: item.task.task.title,
    question: item.question,
    address: item.task.address,
    originalUrl: interactionOriginalScheme(item),
    sourceMessageIds: item.sourceMessageIds,
    issueClosure: item.issueClosure,
    answeredAt,
  }
}

/** Hold the account-scoped lock through queued storage and its durable acknowledgement. */
export async function persistInteractionArchive(
  key: string,
  entry: InteractionHistory | InteractionHistory[],
  onCommitted: (history: InteractionHistory[]) => void
): Promise<void> {
  await navigator.locks.request(key, async () => {
    const raw = await readCommittedLocalStorageValue(key)
    let current: InteractionHistory[]
    try {
      current = parseInteractionHistory(raw)
    } catch (error) {
      if (!(error instanceof SyntaxError) || raw === null) throw error
      await commitLocalStorageValue(`${key}:recovery:${createRequestId('history')}`, raw)
      current = []
    }
    const next = Array.isArray(entry)
      ? entry.reduce(archiveInteraction, current)
      : archiveInteraction(current, entry)
    if (next !== current) await commitLocalStorageValue(key, JSON.stringify(next))
    onCommitted(next)
  })
}

/** Take request locks in stable order, then commit one history snapshot per closed batch. */
export async function archiveClosedQuestions(
  requests: RuntimeInteraction[],
  owner: {
    historyKey: string
    acceptancePrefix: string
    isHandled(id: string): boolean
    retainDraft(entries: InteractionHistory[]): Promise<void>
    commit(history: InteractionHistory[], ids: Set<string>): void
  }
) {
  const entries = requests
    .filter(item => item.issueClosure && !owner.isHandled(item.id))
    .map(item => interactionHistoryEntry(item, item.issueClosure!.at))
    .sort((a, b) => (a.id < b.id ? -1 : a.id === b.id ? 0 : 1))
  // Bound simultaneous locks to the maximum history page.
  for (let start = 0; start < entries.length; start += INTERACTION_HISTORY_LIMIT) {
    const batch = entries.slice(start, start + INTERACTION_HISTORY_LIMIT)
    const lock = async (index: number): Promise<void> => {
      if (index < batch.length)
        return navigator.locks.request(owner.historyKey + ':' + batch[index].id, () =>
          lock(index + 1)
        )
      const pending = batch.filter(entry => !owner.isHandled(entry.id))
      if (!pending.length) return
      await owner.retainDraft(pending)
      await persistInteractionArchive(owner.historyKey, pending, history => {
        const ids = new Set(pending.map(entry => entry.id))
        for (const id of ids) saveInteractionState(owner.acceptancePrefix + id, true)
        owner.commit(history, ids)
      })
    }
    await lock(0)
  }
}
