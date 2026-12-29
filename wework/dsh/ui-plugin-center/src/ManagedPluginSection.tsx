import {
  PluginManagementList,
  PluginManagementRow,
} from '@/components/plugins/PluginManagementRows'
import { PluginSourceAvatar } from '@/components/plugins/PluginSourceAvatar'
import type { ManagedPluginControls } from '@/features/cloud-connection/CloudConnectionContext'
import { useTranslation } from '@/hooks/useTranslation'
import { Switch } from '@wegent/collaboration/controls/Switch'
import { Button } from '@wegent/collaboration/markdown/Button'
import { LoaderCircle, Server } from 'lucide-react'
import { memo, useId } from 'react'

export function ManagedPluginSection({
  controls,
  apiBaseUrl,
}: {
  controls: ManagedPluginControls
  apiBaseUrl: string
}) {
  const { t } = useTranslation('common')
  const descriptionId = useId()
  const { items, busy, failed, refresh } = controls
  return (
    <div className="space-y-4">
      <div id={descriptionId} className="space-y-1 text-sm text-text-secondary">
        <div className="flex items-start gap-2 font-medium text-text-primary">
          <Server className="mt-0.5 size-4 shrink-0" aria-hidden />
          <span className="select-text [overflow-wrap:anywhere]">{apiBaseUrl}</span>
        </div>
        <p>{t('workbench.managed_plugins_notice')}</p>
      </div>
      {failed && (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span role="alert" className="text-destructive">
            {t('workbench.managed_plugins_failed')}
          </span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="managed-plugins-retry"
            disabled={busy}
            onClick={() => refresh()}
          >
            {t('workbench.retry')}
          </Button>
        </div>
      )}
      <fieldset disabled={busy} aria-busy={busy} className="min-w-0">
        <ManagedPluginList items={items} refresh={refresh} descriptionId={descriptionId} />
      </fieldset>
      {busy && (
        <p role="status" className="flex items-center gap-2 text-sm text-text-secondary">
          <LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden />
          {t('workbench.cloud_work_syncing')}
        </p>
      )}
    </div>
  )
}

const ManagedPluginList = memo(function ManagedPluginList({
  items,
  refresh,
  descriptionId,
}: Pick<ManagedPluginControls, 'items' | 'refresh'> & { descriptionId: string }) {
  return (
    <PluginManagementList testId="managed-plugins-list">
      {items.map(item => (
        <PluginManagementRow
          key={item.id}
          testId={'managed-plugin-row-' + item.id}
          content={
            <>
              <PluginSourceAvatar name={item.id} logoUrl="" className="plugin-management-logo" />
              <div className="min-w-0 [overflow-wrap:anywhere]">
                <h2 className="text-base font-medium leading-5">{item.id}</h2>
                <p className="mt-0.5 text-sm leading-5 text-text-secondary">v{item.version}</p>
              </div>
            </>
          }
        >
          <Switch
            aria-label={item.id}
            aria-describedby={descriptionId}
            data-testid={'managed-plugin-toggle-' + item.id}
            checked={item.enabled}
            onCheckedChange={enabled => refresh({ id: item.id, enabled })}
          />
        </PluginManagementRow>
      ))}
    </PluginManagementList>
  )
})
