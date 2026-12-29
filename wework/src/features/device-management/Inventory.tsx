import { useState, useSyncExternalStore, type ReactNode } from 'react'
import type { createAsyncResource } from '@wegent/chat-core/async-resource'
import { IconButton } from '@wegent/collaboration/controls/IconButton'
import { ListPagination } from '@wegent/collaboration/controls/ListPagination'
import { RefreshCw } from 'lucide-react'
import { installedPluginMarketplaceId } from '@/components/plugins/pluginDistribution'
import { formatPluginVersion } from '@/components/plugins/plugin-display'
import { useTranslation } from '@/hooks/useTranslation'
import type { InstalledPlugin } from '@/types/api'

import { pluginName } from './deviceManagement'

export function Inventory<T>({
  resource,
  title,
  empty,
  failure,
  testId,
  render,
  actions,
  busy,
  onRefresh,
}: {
  resource: ReturnType<typeof createAsyncResource<{ items: T[]; partial?: boolean }>>
  title: string
  empty: string
  failure: string
  testId: string
  render(item: T, ready: boolean): ReactNode
  actions?: ReactNode
  busy?: boolean
  onRefresh?(): void
}) {
  const { t } = useTranslation('common')
  const snapshot = useSyncExternalStore(resource.subscribe, resource.getSnapshot)
  const { status } = snapshot
  const data = snapshot.data?.items
  const incomplete = status === 'error' || snapshot.data?.partial
  const pending = status === 'loading' || status === 'idle'
  const refresh = incomplete ? t('workbench.retry') : t('common.refresh')
  return (
    <section aria-label={title} aria-busy={pending}>
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="mr-auto text-sm font-medium">
          {title} {data && <span className="ml-1 text-text-secondary">{data.length}</span>}
        </h3>
        {actions}
        <IconButton
          density="compact"
          aria-label={refresh}
          tooltip={refresh}
          data-testid={testId + '-refresh'}
          pending={pending}
          disabled={busy}
          onClick={() => {
            onRefresh?.()
            void resource.reload()
          }}
        >
          <RefreshCw aria-hidden className="size-4" />
        </IconButton>
      </div>
      {incomplete && (
        <p role="alert" className="py-2 text-sm text-destructive">
          {status === 'error' ? failure : t('workbench.device_management_partial')}
        </p>
      )}
      {!data && pending && (
        <p role="status" className="py-3 text-sm text-text-secondary">
          {t('common.loading')}
        </p>
      )}
      {data && (
        <InventoryList
          data={data}
          testId={testId}
          empty={
            !incomplete &&
            status === 'ready' && <p className="py-3 text-sm text-text-secondary">{empty}</p>
          }
          render={item => render(item, status === 'ready')}
        />
      )}
    </section>
  )
}

const pageSize = 8
export function InventoryList<T>({
  data,
  testId,
  empty,
  render,
  onPageChange,
}: {
  data: readonly T[]
  testId: string
  empty: ReactNode
  render(item: T): ReactNode
  onPageChange?(): void
}) {
  const { t } = useTranslation('common')
  const [requested, setPage] = useState(0)
  const pages = Math.ceil(data.length / pageSize)
  const page = Math.max(0, Math.min(requested, pages - 1))

  return (
    <>
      <div data-testid={testId} className="divide-y divide-border/60">
        {data.length ? data.slice(page * pageSize, (page + 1) * pageSize).map(render) : empty}
      </div>
      {pages > 1 && (
        <ListPagination
          page={page}
          pages={pages}
          testId={testId + '-pages'}
          openPage={next => {
            onPageChange?.()
            setPage(next)
          }}
          navigation={{
            previous: t('workbench.cloud_work_previous'),
            next: t('workbench.cloud_work_next'),
          }}
        />
      )}
    </>
  )
}

export function PluginIdentity({
  plugin,
  version,
}: {
  plugin: InstalledPlugin
  version?: string | null
}) {
  const secondary = [installedPluginMarketplaceId(plugin), formatPluginVersion(version)].filter(
    Boolean
  )
  return (
    <div className="min-w-0 flex-1 break-words">
      <p className="font-medium">{pluginName(plugin)}</p>
      <p className="text-xs text-text-secondary">{secondary.join(' · ')}</p>
    </div>
  )
}
