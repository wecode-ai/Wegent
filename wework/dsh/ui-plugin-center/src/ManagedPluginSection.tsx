import { Switch } from '@wegent/collaboration/controls/Switch'
import { Button } from '@wegent/collaboration/markdown/Button'
import { useOptionalCloudConnection } from '@/features/cloud-connection/useCloudConnection'
import { useTranslation } from '@/hooks/useTranslation'

export function ManagedPluginSection() {
  const { t } = useTranslation('common')
  const { managedPlugins, apiBaseUrl } = useOptionalCloudConnection()
  if (!managedPlugins || (!managedPlugins.items.length && !managedPlugins.failed)) return null
  const { items, busy, failed, refresh } = managedPlugins
  return (
    <section className="mb-5 rounded-lg border border-border p-4">
      <h2 className="text-sm font-medium">{t('workbench.managed_plugins_title')}</h2>
      <p className="mt-1 break-all text-xs text-text-secondary">{apiBaseUrl}</p>
      <p className="my-2 text-sm text-text-secondary">{t('workbench.managed_plugins_notice')}</p>
      {items.map(item => (
        <div key={item.id} className="flex min-h-11 items-center justify-between gap-3">
          <span className="break-all text-sm">
            {item.id} <span className="text-text-secondary">{item.version}</span>
          </span>
          <Switch
            aria-label={item.id}
            data-testid={'managed-plugin-toggle-' + item.id}
            disabled={busy}
            checked={item.enabled}
            onCheckedChange={enabled => refresh({ id: item.id, enabled })}
          />
        </div>
      ))}
      {failed && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-testid="managed-plugins-retry"
          onClick={() => refresh()}
        >
          {t('workbench.managed_plugins_retry')}
        </Button>
      )}
    </section>
  )
}
