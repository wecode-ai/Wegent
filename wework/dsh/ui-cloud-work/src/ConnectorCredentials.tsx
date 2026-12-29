import { useState } from 'react'
import type { WegentConnectorApp } from '@/api/cloud/connectorApps'
import { ConfirmDialog } from '@/components/common/ConfirmDialog'
import { ConnectorCredentialDialog } from '@/components/plugins/ConnectorCredentialDialog'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import type { PersonalChange } from './connectorConnectionsSource'

interface Props {
  app: WegentConnectorApp
  disabled: boolean
  onChange: (app: WegentConnectorApp, change: PersonalChange) => Promise<string | undefined>
}

export function ConnectorCredentials({ app, disabled, onChange }: Props) {
  const { t } = useTranslation('common')
  const [dialog, setDialog] = useState<'edit' | 'disconnect'>()
  const [failure, setFailure] = useState<string>()
  const saved = app.connection.status === 'connected' || app.connection.status === 'expired'
  const disconnect = async () => {
    const error = await onChange(app, { action: 'disconnect' })
    if (error) setFailure(error)
    else setDialog(undefined)
  }

  return (
    <>
      <Button
        type="button"
        size="sm"
        variant={saved ? 'outline' : 'primary'}
        data-testid={`connector-credentials-${app.slug}`}
        disabled={disabled}
        onClick={() => setDialog('edit')}
      >
        {t(
          saved ? 'workbench.connector_credentials_replace' : 'workbench.connector_credentials_add'
        )}
      </Button>
      {saved && (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          data-testid={`connector-disconnect-${app.slug}`}
          disabled={disabled}
          onClick={() => {
            setFailure(undefined)
            setDialog('disconnect')
          }}
        >
          {t('workbench.cloud_connection_disconnect')}
        </Button>
      )}
      {dialog === 'edit' && (
        <ConnectorCredentialDialog
          app={app}
          pending={disabled}
          onClose={() => setDialog(undefined)}
          onSave={fields => onChange(app, { action: 'save', fields })}
        />
      )}
      {dialog === 'disconnect' && (
        <ConfirmDialog
          open
          destructive
          focusCancel
          pending={disabled}
          title={t('workbench.connector_credentials_disconnect_title', { name: app.name })}
          description={
            <>
              {t('workbench.connector_credentials_disconnect_hint')}
              {failure && (
                <p role="alert" className="text-destructive">
                  {failure}
                </p>
              )}
            </>
          }
          cancelLabel={t('common.cancel')}
          confirmLabel={t('workbench.cloud_connection_disconnect')}
          confirmTestId="confirm-connector-disconnect"
          cancelTestId="cancel-connector-disconnect"
          onClose={() => setDialog(undefined)}
          onConfirm={() => void disconnect()}
        />
      )}
    </>
  )
}
