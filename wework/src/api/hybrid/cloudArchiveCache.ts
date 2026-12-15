import { ApiError } from '../http'
import type { ArchiveReadOptions, ArchiveReadResult } from '../runtimeWork'
import type { ArchivedConversationItem, ArchivedConversationsListResponse } from '@/types/api'

interface Entry {
  generation: number
  data?: ArchivedConversationsListResponse
  failed?: boolean
  settledAt: number
}

const MAX_AGE_MS = 30_000
type LoadCloud = () => Promise<ArchivedConversationsListResponse>

/** Each hybrid service owns its cloud snapshots, independent of the local archive list. */
export function createCloudArchiveCache(notify: () => void) {
  const entries = new Map<string, Entry>()
  const pending = new Set<string>()
  let generation = 0

  async function refresh(key: string, load: LoadCloud) {
    const started = generation
    pending.add(key)
    try {
      const data = await load()
      if (started === generation) entries.set(key, { generation, data, settledAt: Date.now() })
    } catch (error) {
      const denied = error instanceof ApiError && (error.status === 401 || error.status === 403)
      if (denied) entries.delete(key)
      if (started === generation) {
        // Remember failures until an explicit retry or expiry to avoid a notification loop.
        entries.set(key, {
          generation,
          data: entries.get(key)?.data,
          failed: true,
          settledAt: Date.now(),
        })
      }
    } finally {
      pending.delete(key)
      // A stale completion wakes the active page for one fresh read, even after deletion.
      notify()
    }
  }

  return {
    async read(
      key: string,
      local: ArchivedConversationsListResponse,
      load: LoadCloud,
      options?: ArchiveReadOptions
    ): Promise<ArchiveReadResult> {
      if (options?.awaitCloud) return mergeArchiveLists(local, await load())
      const cached = entries.get(key)
      const stale = cached?.generation !== generation || Date.now() - cached.settledAt >= MAX_AGE_MS
      if (!pending.has(key) && (stale || options?.forceRefresh)) void refresh(key, load)
      const cloudStatus = pending.has(key) ? 'loading' : cached?.failed ? 'failed' : undefined
      return {
        ...(cached?.data ? mergeArchiveLists(local, cached.data) : local),
        cloudStatus,
      }
    },
    invalidate() {
      generation += 1
    },
    clear() {
      generation += 1
      entries.clear()
    },
  }
}

function mergeArchiveLists(
  localList: ArchivedConversationsListResponse,
  cloudList: ArchivedConversationsListResponse
): ArchivedConversationsListResponse {
  const items = [...localList.items, ...cloudList.items]
  return {
    items: items.sort(compareArchivedConversationUpdatedAt),
    projectGroups: [...localList.projectGroups, ...cloudList.projectGroups],
    total: localList.total + cloudList.total,
  }
}

function compareArchivedConversationUpdatedAt(
  left: ArchivedConversationItem,
  right: ArchivedConversationItem
): number {
  const leftTime = left.updatedAt ? new Date(left.updatedAt).getTime() : 0
  const rightTime = right.updatedAt ? new Date(right.updatedAt).getTime() : 0
  return rightTime - leftTime
}
