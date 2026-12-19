import { useState, useSyncExternalStore } from 'react'
import { createAsyncResource } from '@wegent/chat-core/async-resource'
import { Button } from '@wegent/collaboration/markdown/Button'
import { resolveRuntimeProviderExtension } from '@/providers'
import { useTranslation } from '@/hooks/useTranslation'
import { SettingsRow, SettingsSegmentedControl } from '@/components/settings/settings-ui'

export function LocalCodexTransportSettings() {
  const { t } = useTranslation('common')
  const settingsService = resolveRuntimeProviderExtension('settings')
  const [resource] = useState(() =>
    createAsyncResource('codex/transport', () => settingsService.getTransport())
  )
  const snapshot = useSyncExternalStore(resource.subscribe, resource.getSnapshot)
  const [saving, setSaving] = useState(false)
  const [saveFailed, setSaveFailed] = useState(false)
  const label = t('workbench.local_codex_transport_title')

  const changeTransport = async (transport: string) => {
    if (saving || transport === snapshot.data) return
    setSaving(true)
    setSaveFailed(false)
    try {
      await settingsService.saveTransport(transport)
      resource.update(() => transport)
    } catch {
      setSaveFailed(true)
      await resource.reload()
    } finally {
      setSaving(false)
    }
  }

  return (
    <SettingsRow
      label={label}
      description={
        <>
          {t('workbench.local_codex_transport_description')}
          {saveFailed && (
            <span role="alert" className="mt-1 block text-error">
              {t('workbench.local_codex_transport_save_failed')}
            </span>
          )}
          {snapshot.status === 'error' && (
            <span role="alert" className="mt-1 block text-error">
              {t('workbench.local_codex_transport_load_failed')}
            </span>
          )}
        </>
      }
    >
      {snapshot.status === 'error' ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-testid="local-codex-transport-retry"
          onClick={() => void resource.reload()}
        >
          {t('common.retry')}
        </Button>
      ) : (
        <SettingsSegmentedControl
          label={label}
          value={snapshot.data ?? ''}
          options={settingsService.supportedTransports}
          disabled={snapshot.status !== 'ready' || saving}
          onChange={transport => {
            if (transport) void changeTransport(transport)
          }}
        />
      )}
    </SettingsRow>
  )
}
