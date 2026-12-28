// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

'use client'

import { memo, useState, type Dispatch, type FormEvent, type SetStateAction } from 'react'
import { ArrowLeft, KeyRound, Loader2 } from 'lucide-react'
import type {
  ConnectorImport,
  ConnectorProfile,
  ConnectorReleaseDetail,
} from '@/apis/connectorProfiles'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { DialogFooter } from '@/components/ui/dialog'
import { useTranslation } from '@/hooks/useTranslation'
import { ConnectorAccessFields, useConnectorAccess } from './ConnectorAccessFields'

interface ImportFormProps {
  release: ConnectorReleaseDetail
  profile?: ConnectorProfile
  usedSlugs?: ReadonlySet<string>
  saving: boolean
  submitLabel: string
  error: string
  onBack: () => void
  onSave: (payload: ConnectorImport) => void
}

export function ConnectorImportForm({
  release,
  profile,
  usedSlugs,
  saving,
  submitLabel,
  error,
  onBack,
  onSave,
}: ImportFormProps) {
  const { t } = useTranslation('admin')
  const access = useConnectorAccess(release.piece, release.name, usedSlugs, profile)
  const [{ previous, removed }] = useState(() => {
    const available = new Set(release.tools.map(tool => tool.name))
    const previous = new Set(profile?.tools)
    return { previous, removed: [...previous].filter(tool => !available.has(tool)) }
  })
  const [toolCount, setToolCount] = useState(previous.size - removed.length)
  const valid = access.valid && toolCount > 0
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!valid || saving) return
    onSave({
      ...access.identity,
      auth_type: release.auth_type,
      tools: new FormData(event.currentTarget).getAll('tool').map(String),
      revision: profile?.revision ?? null,
    })
  }

  return (
    <form onSubmit={submit} className="flex min-h-0 flex-col">
      <div className="min-h-0 space-y-5 overflow-y-auto p-4 md:p-6">
        <ConnectorAccessFields access={access} saving={saving}>
          <div className={access.restricted ? 'md:col-span-2' : undefined}>
            <p className="text-sm font-medium">{t('connector_apps.fields.auth_type')}</p>
            <p className="mt-1.5 flex min-h-10 items-center gap-2 text-sm text-text-secondary">
              <KeyRound className="h-4 w-4 shrink-0" aria-hidden />
              <span className="min-w-0 break-words">
                {release.auth_type === 'bearer'
                  ? t('connector_apps.import.credentials', {
                      fields: release.credential_fields.map(field => field.label).join(', '),
                    })
                  : t(`connector_apps.auth.${release.auth_type}`)}
              </span>
            </p>
          </div>
        </ConnectorAccessFields>
        <fieldset className="min-w-0 space-y-2">
          <legend className="text-sm font-medium">
            {t('connector_apps.profiles.tools')}
            <span className="ml-2 text-xs font-normal text-text-muted" aria-live="polite">
              {toolCount === 0
                ? t('connector_apps.import.choose_tools')
                : t('connector_apps.import.selected', {
                    count: toolCount,
                    total: release.tools.length,
                  })}
            </span>
          </legend>
          {removed.length > 0 && (
            <p className="break-words text-sm text-text-secondary">
              {t('connector_apps.import.removed', { tools: removed.join(', ') })}
            </p>
          )}
          <ToolPicker
            release={release}
            previous={previous}
            saving={saving}
            onCountChange={setToolCount}
          />
        </fieldset>
      </div>
      <div className="space-y-3 border-t border-border p-4 md:px-6">
        {profile && (
          <p className="text-xs text-text-secondary">
            {t(
              profile.auth_type === 'none'
                ? 'connector_apps.import.apply'
                : 'connector_apps.import.reconnect'
            )}
          </p>
        )}
        {error && (
          <p role="alert" className="text-sm text-error">
            {t(`connector_apps.import.${error}`)}
          </p>
        )}
        <DialogFooter className="flex-row flex-wrap justify-between gap-2 sm:justify-between">
          <Button
            type="button"
            variant="ghost"
            data-testid="back-connector-releases"
            className="max-md:h-11"
            disabled={saving}
            onClick={onBack}
          >
            <ArrowLeft className="h-4 w-4" aria-hidden />
            {t('connector_apps.import.back')}
          </Button>
          <Button
            type="submit"
            variant="primary"
            className="max-md:h-11"
            disabled={saving || !valid}
            data-testid="confirm-connector-import"
          >
            {saving && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
            {submitLabel}
          </Button>
        </DialogFooter>
      </div>
    </form>
  )
}

const ToolPicker = memo(function ToolPicker({
  release,
  previous,
  saving,
  onCountChange,
}: Pick<ImportFormProps, 'release' | 'saving'> & {
  previous: Set<string>
  onCountChange: Dispatch<SetStateAction<number>>
}) {
  return (
    <div className="divide-y divide-border overflow-hidden rounded-lg border border-border">
      {release.tools.map(tool => (
        <label
          key={tool.name}
          className="flex min-h-11 cursor-pointer items-start gap-3 p-3 transition-colors hover:bg-surface has-[[data-state=checked]]:bg-primary/5"
        >
          <Checkbox
            name="tool"
            value={tool.name}
            disabled={saving}
            defaultChecked={previous.has(tool.name)}
            data-testid={`import-tool-${tool.name}`}
            className="mt-0.5"
            onCheckedChange={checked => {
              onCountChange(count => count + (checked ? 1 : -1))
            }}
          />
          <span className="min-w-0 space-y-1">
            <span className="flex flex-wrap items-center gap-x-2">
              <span className="min-w-0 break-words text-sm font-medium">{tool.display_name}</span>
              <code className="break-all text-xs text-text-muted">{tool.name}</code>
            </span>
            {tool.description && (
              <span className="block break-words text-sm text-text-secondary">
                {tool.description}
              </span>
            )}
          </span>
        </label>
      ))}
    </div>
  )
})
