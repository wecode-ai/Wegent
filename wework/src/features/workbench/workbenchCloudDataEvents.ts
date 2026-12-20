import type { WorkbenchServices } from './workbenchServices'
import type {
  ArchivedConversationItem,
  RuntimeWorkSearchRequest,
  RuntimeWorkSearchResponse,
} from '@/types/api'

export const WORKBENCH_CLOUD_SEARCH_RESULTS_EVENT = 'wework:cloud-search-results'
export const WORKBENCH_ARCHIVES_CHANGED_EVENT = 'wework:cloud-archives-changed'
export const WORKBENCH_AUTOMATIONS_CHANGED_EVENT = 'wework:workbench-automations-changed'

const SEARCH_CACHE_LIMIT = 20

// Bound results kept by both the search panel and the longer-lived account services.
export function rememberSearchResults<T>(cache: Map<string, T>, query: string, items: T) {
  cache.delete(query)
  cache.set(query, items)
  if (cache.size <= SEARCH_CACHE_LIMIT) return
  const oldest = cache.keys().next().value
  if (oldest !== undefined) cache.delete(oldest)
}

export interface WorkbenchCloudSearchResultsDetail {
  request: RuntimeWorkSearchRequest
  response: RuntimeWorkSearchResponse
}

export function notifyWorkbenchCloudSearchResults(detail: WorkbenchCloudSearchResultsDetail): void {
  if (typeof window === 'undefined') return
  window.dispatchEvent(
    new CustomEvent<WorkbenchCloudSearchResultsDetail>(WORKBENCH_CLOUD_SEARCH_RESULTS_EVENT, {
      detail,
    })
  )
}

export function notifyWorkbenchArchivesChanged(): void {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new Event(WORKBENCH_ARCHIVES_CHANGED_EVENT))
}

export function notifyWorkbenchAutomationsChanged(): void {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new Event(WORKBENCH_AUTOMATIONS_CHANGED_EVENT))
}

type ArchiveApi = NonNullable<WorkbenchServices['runtimeWorkApi']>
export interface RuntimeArchiveDelta {
  owner: ArchiveApi['listArchivedConversations']
  readItems: () => ArchivedConversationItem[]
}

// Settings loads in its own DSH bundle. Resolve rows only for the active owner.
export function publishRuntimeArchives(
  api: WorkbenchServices['runtimeWorkApi'],
  readItems: () => ArchivedConversationItem[]
) {
  if (!api || typeof window === 'undefined') return
  window.dispatchEvent(
    new CustomEvent<RuntimeArchiveDelta>(WORKBENCH_ARCHIVES_CHANGED_EVENT, {
      detail: { owner: api.listArchivedConversations, readItems },
    })
  )
}
