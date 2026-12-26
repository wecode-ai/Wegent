// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

'use client'

import { type FormEvent, useState } from 'react'
import { Loader2 } from 'lucide-react'
import { adminApis } from '@/apis/admin'
import { ApiError } from '@/apis/client'
import type { ConnectorCredentialField } from '@/apis/connectorProfiles'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useToast } from '@/hooks/use-toast'
import { useTranslation } from '@/hooks/useTranslation'
import { notifyConnectorAuthorizationChanged } from '../connectorOAuth'
import { useCurrentConnectorScope } from '../useConnectorScope'

interface ConnectorCredentialsProps {
  slug: string
  name: string
  fields: ConnectorCredentialField[]
  revision: string
  scope: unknown
  disabled: boolean
}

export function ConnectorCredentials({
  label,
  ...props
}: ConnectorCredentialsProps & { label: string }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <Button
        variant="outline"
        size="sm"
        className="max-md:h-11"
        disabled={props.disabled}
        onClick={() => setOpen(true)}
        data-testid={`edit-connector-credentials-${props.slug}`}
      >
        {label}
      </Button>
      {open && <CredentialDialog {...props} onClose={() => setOpen(false)} />}
    </>
  )
}

function CredentialDialog({
  slug,
  name,
  fields,
  revision,
  scope,
  disabled,
  onClose,
}: ConnectorCredentialsProps & { onClose: () => void }) {
  const { t } = useTranslation('common')
  const { toast } = useToast()
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState(false)
  const isCurrent = useCurrentConnectorScope(scope)

  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (disabled || saving || !isCurrent()) return
    // Only the mounted form owns the input values. Never retain them in React or repopulate them.
    const form = event.currentTarget
    const values = Object.fromEntries(
      fields.map(({ key }) => [
        key,
        (form.elements.namedItem(`field-${key}`) as HTMLInputElement).value,
      ])
    )
    form.reset()
    setSaving(true)
    setFailed(false)
    try {
      await adminApis.saveConnectorCredentials(slug, values, revision)
      notifyConnectorAuthorizationChanged(scope)
      if (!isCurrent()) return
      onClose()
      toast({ title: t('common:integrations.connector_apps.credentials.saved') })
    } catch (error) {
      if (!isCurrent()) return
      if (error instanceof ApiError && (error.status === 409 || error.status === 404)) {
        onClose()
        toast({
          variant: 'destructive',
          title: t(
            error.status === 404
              ? 'common:integrations.connector_apps.unavailable'
              : 'common:integrations.connector_apps.credentials.changed'
          ),
        })
        notifyConnectorAuthorizationChanged(scope)
      } else {
        setFailed(true)
      }
    } finally {
      if (isCurrent()) setSaving(false)
    }
  }

  return (
    <Dialog
      open
      onOpenChange={next => {
        if (!next && !saving) onClose()
      }}
    >
      <DialogContent
        data-testid="connector-credentials-dialog"
        className="max-h-[88dvh] w-[calc(100%-1.5rem)] overflow-y-auto rounded-xl max-md:p-5"
        closeButtonProps={{
          'data-testid': 'close-connector-credentials',
          'aria-label': t('common:actions.close'),
          disabled: saving,
          className:
            'flex items-center justify-center max-md:right-2 max-md:top-2 max-md:h-11 max-md:w-11',
        }}
      >
        <DialogHeader className="text-left">
          <DialogTitle className="break-words pr-10 leading-snug">
            {t('common:integrations.connector_apps.credentials.title', { name })}
          </DialogTitle>
          <DialogDescription className="leading-relaxed text-text-secondary">
            {t('common:integrations.connector_apps.credentials.description')}
          </DialogDescription>
        </DialogHeader>
        <form method="post" autoComplete="off" className="space-y-4" onSubmit={save}>
          {fields.map(({ key, label, secret }) => (
            <div key={key} className="space-y-2">
              <Label htmlFor={`connector-${slug}-${key}`} className="break-words">
                {label}
              </Label>
              <Input
                id={`connector-${slug}-${key}`}
                name={`field-${key}`}
                data-testid={`connector-credential-${key}`}
                className="max-md:h-11"
                type={secret ? 'password' : 'text'}
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                required
                disabled={saving}
              />
            </div>
          ))}
          {failed && (
            <p role="alert" className="text-sm text-error">
              {t('common:integrations.connector_apps.credentials.save_failed')}
            </p>
          )}
          <DialogFooter className="flex-row justify-end gap-2 sm:space-x-0">
            <Button
              variant="outline"
              type="button"
              onClick={onClose}
              data-testid="cancel-connector-credentials"
              className="max-md:h-11 max-md:flex-1"
              disabled={saving}
            >
              {t('common:actions.cancel')}
            </Button>
            <Button
              variant="primary"
              type="submit"
              data-testid="save-connector-credentials"
              className="max-md:h-11 max-md:flex-1"
              disabled={saving || disabled}
            >
              {saving && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
              {t('common:actions.save')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
