import { ConfirmDialog } from '@/components/common/ConfirmDialog'
import { Button } from '@/components/ui/button'
import type { WegentConnectorApp } from '@/api/cloud/connectorApps'
import { useTranslation } from '@/hooks/useTranslation'
import { DialogSurface } from '@wegent/collaboration/controls/DialogSurface'
import { Field, FieldLabel } from '@wegent/collaboration/controls/Field'
import { TextField } from '@wegent/collaboration/controls/TextField'
import { useId, useRef, useState, type FormEvent } from 'react'

interface Props {
  app: WegentConnectorApp
  pending: boolean
  onClose: () => void
  onSave: (fields: Record<string, string>) => Promise<string | undefined>
}

/** Credentials belong only to this form and the authenticated request, never to a chat draft. */
export function ConnectorCredentialDialog({ app, pending, onClose, onSave }: Props) {
  const { t } = useTranslation('common')
  const id = useId()
  const form = useRef<HTMLFormElement>(null)
  const [discard, setDiscard] = useState(false)
  const [error, setError] = useState<string>()
  const close = () => {
    if (pending) return
    if (form.current && Array.from(new FormData(form.current).values()).some(Boolean)) {
      setDiscard(true)
    } else onClose()
  }
  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (pending || discard) return
    const data = new FormData(event.currentTarget)
    const fields = Object.fromEntries(
      (app.credential_fields ?? []).map(({ key }) => [key, String(data.get(`field-${key}`) ?? '')])
    )
    if (Object.values(fields).some(value => !value.trim())) {
      setError(t('workbench.connector_credentials_required'))
      return
    }
    setError(undefined)
    const failure = await onSave(fields)
    if (failure) setError(failure)
    else onClose()
  }

  return (
    <>
      <DialogSurface
        onClose={close}
        suspended={discard}
        render={
          <div
            data-testid="connector-credentials-dialog"
            aria-labelledby={id}
            aria-describedby={`${id}-help`}
            className="fixed inset-0 z-modal flex items-center justify-center bg-black/35 p-4"
          />
        }
      >
        <form
          ref={form}
          autoComplete="off"
          method="post"
          onSubmit={save}
          className="flex max-h-full w-full max-w-md flex-col gap-4 overflow-y-auto rounded-2xl border border-border bg-surface p-5 text-text-primary shadow-xl"
        >
          <header>
            <h2 id={id} className="break-words text-base font-semibold">
              {t('workbench.connector_credentials_title', { name: app.name })}
            </h2>
            <p id={`${id}-help`} className="mt-1 text-sm text-text-secondary">
              {t('workbench.connector_credentials_hint')}
            </p>
          </header>
          {app.credential_fields?.map(({ key, label, secret }) => (
            <Field key={key}>
              <FieldLabel className="break-words">{label}</FieldLabel>
              <TextField
                name={`field-${key}`}
                data-testid={`connector-credential-${key}`}
                type={secret ? 'password' : 'text'}
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                required
                readOnly={pending}
              />
            </Field>
          ))}
          {error ? (
            <p
              ref={node => {
                node?.focus()
              }}
              tabIndex={-1}
              role="alert"
              className="text-sm text-destructive"
            >
              {error}
            </p>
          ) : null}
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              data-testid="cancel-connector-credentials"
              disabled={pending}
              onClick={close}
            >
              {t('common.cancel')}
            </Button>
            <Button type="submit" data-testid="save-connector-credentials" disabled={pending}>
              {pending ? t('common.loading') : t('common.save')}
            </Button>
          </div>
        </form>
      </DialogSurface>
      <ConfirmDialog
        open={discard}
        title={t('workbench.connector_credentials_discard')}
        description={t('workbench.connector_credentials_discard_hint')}
        cancelLabel={t('workbench.connector_credentials_continue')}
        confirmLabel={t('workbench.connector_credentials_discard_action')}
        confirmTestId="discard-connector-credentials"
        cancelTestId="keep-connector-credentials"
        destructive
        focusCancel
        onClose={() => setDiscard(false)}
        onConfirm={onClose}
      />
    </>
  )
}
