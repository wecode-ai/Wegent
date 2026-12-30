import { BTreeEx } from 'sorted-btree/extended/index.js'
import { createAsyncResource } from '@wegent/chat-core/async-resource'
import type { ArchiveReadResult } from '@/api/runtimeWork'
import { createRuntimeWorkRefreshQueue } from '@/features/workbench/workbenchDataRefreshHelpers'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import type { ArchivedConversationItem } from '@/types/api'
import { listArchivedLocalHarnessSessions } from '@/lib/local-terminal'
import { itemAddressKey, localHarnessArchivedItem } from './archivedConversationItems'
import {
  hasArchivedBulkDeletedKey,
  subscribeArchivedBulkDeleteDeleted,
  subscribeArchivedCleanupError,
} from '@/components/settings/archivedConversationsSettingsState'

interface ArchivedSnapshot {
  items: ArchivedConversationItem[]
  receipts?: BTreeEx<number, ArchivedConversationItem>
  baseItems?: ArchivedConversationItem[]
  loading: boolean
  failure: { cause: unknown } | null
  cloudStatus?: ArchiveReadResult['cloudStatus']
}

/** Keep independent archive sources visible while the page owns its reads and cleanup subscriptions. */
export function createArchivedConversationsResource(
  api: NonNullable<WorkbenchServices['runtimeWorkApi']>
) {
  const listeners = new Set<() => void>()
  const hidden = new Map<string, ArchivedConversationItem>()
  const additions = new Map<string, { item: ArchivedConversationItem; version: number }>()
  const known = new Map<string, ArchivedConversationItem>()
  let version = 0
  let runtimeItems: ArchivedConversationItem[] = [],
    harnessItems: ArchivedConversationItem[] = []
  let state: ArchivedSnapshot = { items: [], loading: true, failure: null }
  let stopQuery: (() => void) | undefined,
    stopDeleted: (() => void) | undefined,
    stopCleanup: (() => void) | undefined
  const publish = (patch: Partial<ArchivedSnapshot>) => {
    const next = { ...state, ...patch }
    known.clear()
    const visible = (item: ArchivedConversationItem) => {
      const key = itemAddressKey(item)
      if (known.has(key) || hidden.has(key) || hasArchivedBulkDeletedKey(key)) return false
      known.set(key, item)
      return true
    }
    const items = next.items.filter(visible)
    for (const { item } of additions.values()) if (visible(item)) items.push(item)
    state = { ...next, items, baseItems: items, receipts: undefined }
    listeners.forEach(listener => listener())
  }
  const appendArchives = (items: ArchivedConversationItem[]) => {
    const added = items.filter(item => {
      const key = itemAddressKey(item)
      if (known.has(key) || hasArchivedBulkDeletedKey(key)) return false
      hidden.delete(key)
      known.set(key, item)
      additions.set(key, { item, version: version + 1 })
      return true
    })
    if (!added.length) return
    version += 1
    const { loading, failure, cloudStatus } = state
    const baseItems = state.baseItems ?? state.items
    const receipts = state.receipts?.clone() ?? new BTreeEx<number, ArchivedConversationItem>()
    for (const item of added) receipts.set(receipts.size, item)
    // Only full refreshes and explicit bulk operations need a flat list.
    let flat: ArchivedConversationItem[] | undefined
    state = {
      loading,
      failure,
      cloudStatus,
      baseItems,
      receipts,
      get items() {
        return (flat ??= baseItems.concat(Array.from(receipts.values())))
      },
    }
    listeners.forEach(listener => listener())
  }
  let forceCloudRefresh = true
  let needsHarnessRead = true
  let runtimeRefresh: ReturnType<typeof createRuntimeWorkRefreshQueue> | undefined
  const readHarness = async () =>
    (await listArchivedLocalHarnessSessions()).map(localHarnessArchivedItem)
  const loadSnapshot = async (signal: AbortSignal): Promise<ArchivedSnapshot> => {
    const startedVersion = version
    let failure: ArchivedSnapshot['failure'] = null
    let cloudStatus = state.cloudStatus
    const forceRefresh = forceCloudRefresh
    forceCloudRefresh = false
    await Promise.allSettled([
      (async () => {
        try {
          const response = await api.listArchivedConversations({}, { forceRefresh })
          if (signal.aborted) return
          runtimeItems = response.items
          cloudStatus = response.cloudStatus
          // Keep receipts newer than this read and cloud rows awaiting a fresh response.
          for (const [key, entry] of additions) {
            if (entry.version <= startedVersion && (entry.item.source === 'local' || !cloudStatus))
              additions.delete(key)
          }
          for (const item of runtimeItems) additions.delete(itemAddressKey(item))
        } catch (cause) {
          if (signal.aborted) return
          if (cloudStatus === 'loading') cloudStatus = undefined
          failure = { cause }
        }
        if (!signal.aborted) publish({ items: [...runtimeItems, ...harnessItems], failure })
      })(),
      (async () => {
        try {
          if (!needsHarnessRead) return
          const items = await readHarness()
          if (signal.aborted) return
          harnessItems = items
          needsHarnessRead = false
        } catch (cause) {
          if (signal.aborted) return
          failure = { cause }
        }
        if (!signal.aborted) publish({ items: [...runtimeItems, ...harnessItems], failure })
      })(),
    ])
    return { items: [...runtimeItems, ...harnessItems], failure, loading: false, cloudStatus }
  }
  const query = createAsyncResource('settings/archived-conversations', loadSnapshot)
  const reload = () => {
    if (state.cloudStatus === 'failed') forceCloudRefresh = true
    needsHarnessRead = true
    return query.reload()
  }
  const publishQuery = () => {
    const current = query.getSnapshot()
    if (current.status === 'loading') {
      version += 1
      publish({ loading: true, failure: null })
    } else if (current.status === 'ready' && current.data) publish(current.data)
    else if (current.status === 'error')
      publish({ loading: false, failure: { cause: current.error } })
  }
  return {
    getSnapshot: () => state,
    isActive: () => listeners.size > 0,
    subscribe(listener: () => void) {
      listeners.add(listener)
      if (listeners.size === 1) {
        runtimeRefresh = createRuntimeWorkRefreshQueue(() => query.reload())
        stopDeleted = subscribeArchivedBulkDeleteDeleted(keys => {
          for (const key of keys) {
            const item = known.get(key)
            if (item) hidden.set(key, item)
            additions.delete(key)
          }
          publish({})
        })
        stopCleanup = subscribeArchivedCleanupError(failedKey => {
          if (!failedKey) return
          const item = hidden.get(failedKey)
          if (item) return appendArchives([item])
          if (known.has(failedKey)) return
          if (state.cloudStatus === 'failed') forceCloudRefresh = true
          void runtimeRefresh?.refresh()
        })
        stopQuery = query.subscribe(publishQuery)
      }
      return () => {
        listeners.delete(listener)
        if (!listeners.size) {
          runtimeRefresh?.dispose()
          runtimeRefresh = undefined
          stopDeleted?.()
          stopDeleted = undefined
          stopCleanup?.()
          stopCleanup = undefined
          stopQuery?.()
          stopQuery = undefined
        }
      }
    },
    reload,
    appendArchives,
    forgetArchive(item: ArchivedConversationItem) {
      additions.delete(itemAddressKey(item))
    },
    refreshRuntime: () => runtimeRefresh?.refresh(),
    removeItem(item: ArchivedConversationItem) {
      if (!listeners.size) return
      version += 1
      hidden.set(itemAddressKey(item), item)
      additions.delete(itemAddressKey(item))
      publish({})
    },
    async fetchForDeletion(sources: ReadonlySet<ArchivedConversationItem['source']>) {
      const startedVersion = version
      const local = sources.has('local')
      const cloud = sources.has('cloud')
      // Verify only the affected sources, keeping unrelated snapshots and their status.
      const [response, harness] = await Promise.all([
        local && cloud
          ? api.listArchivedConversations({}, { awaitCloud: true })
          : api.listArchivedConversations({ source: local ? 'local' : 'cloud' }),
        local ? readHarness() : harnessItems,
      ])
      const runtime =
        local && cloud
          ? response.items
          : [...response.items, ...runtimeItems.filter(item => !sources.has(item.source))]
      return { runtime, harness, items: [...runtime, ...harness], version: startedVersion }
    },
    applyVerifiedItems(
      items: ArchivedConversationItem[],
      verified: {
        runtime: ArchivedConversationItem[]
        harness: ArchivedConversationItem[]
        version: number
      }
    ) {
      // Updating the query aborts an active read. Its result will already exclude deleted keys.
      if (!listeners.size || verified.version !== version || state.loading) return
      version += 1
      const retained = new Set(items.map(itemAddressKey))
      runtimeItems = verified.runtime.filter(item => retained.has(itemAddressKey(item)))
      harnessItems = verified.harness.filter(item => retained.has(itemAddressKey(item)))
      query.update(() => ({
        items,
        failure: state.failure,
        loading: false,
        cloudStatus: state.cloudStatus,
      }))
    },
  }
}
