// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

'use client'

import { memo, useCallback, useEffect, useMemo, useState } from 'react'
import { ArrowLeft, Check, KeyRound, Loader2 } from 'lucide-react'
import { adminApis } from '@/apis/admin'
import { ApiError } from '@/apis/client'
import type { ConnectorProfile, InstalledPiece, PieceReview } from '@/apis/connectorProfiles'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { DialogFooter } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { useTranslation } from '@/hooks/useTranslation'
import { ConnectorAccessFields, useConnectorAccess } from './ConnectorAccessFields'

type Action = InstalledPiece['actions'][number]

interface ReviewProps {
  piece: InstalledPiece
  usedSlugs?: ReadonlySet<string>
  isCurrent: () => boolean
  onBack: () => void
  saving: boolean
  setSaving: (busy: boolean) => void
  onSaved: (saved: ConnectorProfile) => void
  failure: (reason: unknown) => string
}

const summaryKeys = new Set([
  'id',
  'name',
  'title',
  'full_name',
  'number',
  'state',
  'status',
  'url',
  'html_url',
  'link',
  'found',
])
const authOrder = ['SECRET_TEXT', 'BASIC_AUTH', 'CUSTOM_AUTH', 'OAUTH2']

function validHost(host: string) {
  if (
    !host.includes('.') ||
    !host.split('.').every(part => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part))
  )
    return false
  try {
    return new URL('https://' + host).hostname === host && !/^\d+\.\d+\.\d+\.\d+$/.test(host)
  } catch {
    return false
  }
}

function outputSelection(value: string, options: ReadonlySet<string>) {
  const keys = [
    ...new Set(
      value
        .split(/[,，]/)
        .map(key => key.trim())
        .filter(Boolean)
    ),
  ]
  if (
    keys.length > 128 ||
    keys.some(key =>
      options.size
        ? !options.has(key)
        : !/^[a-zA-Z0-9_-]{1,80}$/.test(key) ||
          ['__proto__', 'prototype', 'constructor'].includes(key)
    )
  )
    return undefined
  return keys
}

function defaultKeys(action: Action) {
  return action.outputs.filter(key => summaryKeys.has(key))
}

type ChangeFields = (action: string, keys: string[] | undefined) => void

// Keep incomplete input local. The parent needs only the edited, parsed key lists.
const OutputFields = memo(function OutputFields({
  action,
  remote,
  disabled,
  onChange,
}: {
  action: Action
  remote: boolean
  disabled: boolean
  onChange: ChangeFields
}) {
  const { t } = useTranslation('admin')
  const id = 'marketplace-outputs-' + action.name
  const options = useMemo(() => new Set(action.outputs), [action])
  const [draft, setDraft] = useState<string>()
  const [expanded, setExpanded] = useState(false)
  const value = draft ?? (remote ? defaultKeys(action).join(', ') : '')
  const selection = outputSelection(value, options)
  const invalid = !selection || (remote && !selection.length && draft !== undefined)
  const checked = new Set(selection)
  const change = (input: string) => {
    setDraft(input)
    onChange(action.name, outputSelection(input, options))
  }
  const fields = (
    <div className="space-y-1">
      <Label htmlFor={id} className="text-xs">
        {t('connector_apps.marketplace.outputs')}
      </Label>
      <Input
        id={id}
        data-testid={id}
        autoComplete="off"
        autoCapitalize="none"
        spellCheck={false}
        value={value}
        className="max-md:h-11"
        aria-describedby={id + '-hint'}
        disabled={disabled}
        required={remote}
        aria-invalid={invalid}
        onChange={event => change(event.target.value)}
      />
      <div id={id + '-hint'} className="text-xs text-text-secondary">
        {invalid && <p className="text-error">{t('connector_apps.marketplace.invalid_fields')}</p>}
        {options.size ? (
          <details onToggle={event => setExpanded(event.currentTarget.open)}>
            <summary
              className="cursor-pointer py-1.5 max-md:min-h-11"
              data-testid={id + '-options'}
            >
              {t('connector_apps.marketplace.options', { count: options.size })}
            </summary>
            {expanded && (
              <div className="flex flex-wrap gap-1.5 py-1">
                {Array.from(options, key => {
                  const picked = checked.has(key)
                  return (
                    <Button
                      type="button"
                      size="sm"
                      variant={picked ? 'primary' : 'outline'}
                      key={key}
                      className="min-w-0 max-w-full whitespace-normal break-all max-md:min-h-11 max-md:min-w-11"
                      aria-pressed={picked}
                      data-testid={'marketplace-field-' + action.name + '-' + key}
                      disabled={disabled || (!picked && checked.size >= 128)}
                      onClick={() => {
                        const next = new Set(checked)
                        if (picked) next.delete(key)
                        else next.add(key)
                        change([...next].join(', '))
                      }}
                    >
                      {picked && <Check className="h-3 w-3 shrink-0" aria-hidden />}
                      {key}
                    </Button>
                  )
                })}
              </div>
            )}
          </details>
        ) : (
          <p>{t('connector_apps.marketplace.manual')}</p>
        )}
      </div>
    </div>
  )
  return (
    <div className="px-3 pb-3 md:pl-10">
      {remote ? (
        fields
      ) : (
        <details>
          <summary
            data-testid={id + '-local'}
            className="cursor-pointer py-1 text-xs text-text-secondary max-md:min-h-11"
          >
            {t('connector_apps.marketplace.local_outputs')}
          </summary>
          {fields}
        </details>
      )}
    </div>
  )
})

const ToolPicker = memo(function ToolPicker({
  actions,
  selectedTools,
  requiresAuth,
  remote,
  saving,
  onSelect,
  changeFields,
}: {
  actions: Action[]
  selectedTools: ReadonlySet<Action>
  requiresAuth?: boolean
  remote: boolean
  saving: boolean
  onSelect: (action: Action, checked: boolean) => void
  changeFields: ChangeFields
}) {
  const { t } = useTranslation('admin')
  const mixed = actions.some(action => action.require_auth !== actions[0].require_auth)
  return (
    <fieldset className="min-w-0 space-y-2" disabled={saving}>
      <legend className="text-sm font-semibold">
        {t('connector_apps.marketplace.actions')}
        <span className="ml-2 text-xs font-normal text-text-secondary" aria-live="polite">
          {t(
            selectedTools.size
              ? 'connector_apps.import.selected'
              : 'connector_apps.import.choose_tools',
            { count: selectedTools.size, total: actions.length }
          )}
        </span>
      </legend>
      {mixed && (
        <p className="text-xs text-text-secondary">{t('connector_apps.marketplace.mixed')}</p>
      )}
      <div className="divide-y divide-border rounded-lg border border-border">
        {actions.map(action => {
          const selected = selectedTools.has(action)
          const disabled =
            saving ||
            (!selected &&
              ((requiresAuth !== undefined && action.require_auth !== requiresAuth) ||
                selectedTools.size >= 128))
          return (
            <div key={action.name} className={selected ? 'bg-primary/5' : undefined}>
              <label className="flex min-h-11 cursor-pointer items-start gap-3 p-3 has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-60">
                <Checkbox
                  data-testid={`marketplace-tool-${action.name}`}
                  className="mt-0.5"
                  disabled={disabled}
                  checked={selected}
                  onCheckedChange={checked => onSelect(action, checked === true)}
                />
                <span className="min-w-0 space-y-1">
                  <span className="block break-words text-sm font-medium">
                    {action.display_name}
                    {mixed && (
                      <span className="ml-2 text-xs text-text-secondary">
                        {t(
                          action.require_auth
                            ? 'connector_apps.import.connection_required'
                            : 'connector_apps.auth.none'
                        )}
                      </span>
                    )}
                  </span>
                  {action.description && (
                    <span className="block break-words text-xs leading-5 text-text-secondary">
                      {action.description}
                    </span>
                  )}
                </span>
              </label>
              {selected && (
                <OutputFields
                  action={action}
                  remote={remote}
                  disabled={saving}
                  onChange={changeFields}
                />
              )}
            </div>
          )
        })}
      </div>
    </fieldset>
  )
})

export function ConnectorPackageReview({
  piece,
  usedSlugs,
  isCurrent,
  onBack,
  saving,
  setSaving,
  onSaved,
  failure,
}: ReviewProps) {
  const { t } = useTranslation('admin')
  const identity = piece.package.replace(/^@activepieces\/piece-/, '')
  const access = useConnectorAccess(identity, piece.name, usedSlugs)
  const [hostInput, setHost] = useState('')
  const [method, setMethod] = useState<'GET' | 'POST'>('GET')
  const [error, setError] = useState('')

  const [selectedTools, setSelectedTools] = useState(() => new Set(piece.actions.slice(0, 1)))
  const [edits, setEdits] = useState(() => new Map<string, string[] | undefined>())
  const changeFields = useCallback<ChangeFields>((name, keys) => {
    setEdits(previous => new Map(previous).set(name, keys))
  }, [])
  const selectTool = useCallback((action: Action, checked: boolean) => {
    setSelectedTools(previous => {
      const next = new Set(previous)
      if (checked) next.add(action)
      else next.delete(action)
      return next
    })
    if (!checked)
      setEdits(previous => {
        if (!previous.has(action.name)) return previous
        const next = new Map(previous)
        next.delete(action.name)
        return next
      })
  }, [])
  const choices = useMemo(
    () => [...piece.auth].sort((a, b) => authOrder.indexOf(a.type) - authOrder.indexOf(b.type)),
    [piece.auth]
  )
  const [choice, setChoice] = useState('0')

  // Server errors describe the submitted values, including the shared access fields.
  useEffect(() => {
    setError('')
  }, [
    hostInput,
    method,
    choice,
    selectedTools,
    edits,
    access.name,
    access.slug,
    access.roles,
    access.restricted,
  ])

  const requiresAuth = selectedTools.values().next().value?.require_auth
  const auth = requiresAuth ? choices[Number(choice)] : undefined
  const host = hostInput.trim().toLowerCase()
  const remote = requiresAuth || !!host

  const outputs = useMemo(() => {
    const chosen = new Map<string, string[]>()
    for (const action of selectedTools) {
      const keys = edits.has(action.name)
        ? edits.get(action.name)
        : remote
          ? defaultKeys(action)
          : []
      if (!keys || (remote && !keys.length)) return undefined
      if (keys.length) chosen.set(action.name, keys)
    }
    return Object.fromEntries(chosen)
  }, [selectedTools, remote, edits])
  const invalidHost = !!host && !validHost(host)
  const valid =
    access.valid &&
    selectedTools.size > 0 &&
    selectedTools.size <= 128 &&
    (!requiresAuth || auth) &&
    (!remote || (!!host && !invalidHost))
  const enable = async () => {
    if (!valid || !outputs || saving || !isCurrent()) return
    const tools = Array.from(selectedTools, action => action.name)
    const review: PieceReview = {
      package: piece.package,
      version: piece.version,
      sha256: piece.sha256,
      tools,
      auth,
      ...(remote ? { host, method } : {}),
      outputs,
    }
    setSaving(true)
    setError('')
    let activating = false
    try {
      const release = await adminApis.publishConnectorPackage(review)
      if (!isCurrent()) return
      if (
        release.piece !== identity ||
        release.version !== piece.version ||
        release.tool_count !== tools.length
      ) {
        setError('changed')
        return
      }
      // The backend resolves deployment-specific OAuth clients by the published digest.
      const auth_type =
        auth?.type === 'OAUTH2'
          ? (await adminApis.getConnectorRelease(release.digest)).auth_type
          : release.auth_type
      if (!isCurrent()) return
      activating = true
      const saved = await adminApis.importConnectorRelease(release.digest, {
        ...access.identity,
        auth_type,
        tools,
        revision: null,
      })
      if (isCurrent()) onSaved(saved)
    } catch (reason) {
      if (isCurrent())
        setError(
          activating && reason instanceof ApiError && reason.status === 409
            ? 'conflict'
            : failure(reason)
        )
    } finally {
      if (isCurrent()) setSaving(false)
    }
  }

  return (
    <div className="flex min-h-0 flex-col">
      <div className="min-h-0 space-y-4 overflow-y-auto p-4 md:px-6">
        <div className="space-y-1.5">
          <Label htmlFor="marketplace-host">
            {t(
              requiresAuth
                ? 'connector_apps.marketplace.host'
                : 'connector_apps.marketplace.optional_host'
            )}
          </Label>
          <Input
            id="marketplace-host"
            data-testid="marketplace-host"
            value={hostInput}
            disabled={saving}
            required={!!requiresAuth}
            maxLength={253}
            autoCapitalize="none"
            spellCheck={false}
            autoComplete="off"
            className="max-md:h-11"
            placeholder="api.example.com"
            aria-describedby="marketplace-host-hint"
            aria-invalid={invalidHost}
            onChange={event => setHost(event.target.value)}
          />
          <p
            id="marketplace-host-hint"
            className={invalidHost ? 'text-xs text-error' : 'text-xs leading-5 text-text-secondary'}
          >
            {t(
              invalidHost
                ? 'connector_apps.marketplace.invalid_host'
                : remote
                  ? 'connector_apps.marketplace.host_hint'
                  : 'connector_apps.marketplace.local_hint'
            )}
          </p>
        </div>
        {requiresAuth && (
          <div className="flex flex-wrap items-center gap-2 text-sm text-text-secondary">
            <KeyRound className="h-4 w-4 shrink-0" aria-hidden />
            {choices.length > 1 ? (
              <Select value={choice} onValueChange={setChoice} disabled={saving}>
                <SelectTrigger
                  className="min-w-0 flex-1 max-md:h-11"
                  data-testid="marketplace-auth"
                  aria-label={t('connector_apps.fields.auth_type')}
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {choices.map((item, index) => (
                    <SelectItem
                      key={index}
                      value={String(index)}
                      className="max-md:min-h-11"
                      data-testid={`marketplace-auth-${index}`}
                    >
                      {item.display_name} · {item.type}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : (
              <span className="break-words">
                {t('connector_apps.profiles.personal_credentials')}
              </span>
            )}
            <span className="text-xs">
              {t(
                auth?.type === 'OAUTH2'
                  ? 'connector_apps.marketplace.oauth'
                  : 'connector_apps.marketplace.personal'
              )}
            </span>
          </div>
        )}

        <ToolPicker
          actions={piece.actions}
          selectedTools={selectedTools}
          requiresAuth={requiresAuth}
          remote={remote}
          saving={saving}
          onSelect={selectTool}
          changeFields={changeFields}
        />
        <details className="space-y-3">
          <summary
            data-testid="marketplace-advanced"
            className="min-h-11 cursor-pointer break-words py-3 text-sm font-medium text-text-secondary"
          >
            {t('connector_apps.marketplace.advanced')}
          </summary>
          <ConnectorAccessFields access={access} saving={saving}>
            {remote && (
              <div className="space-y-1.5">
                <Label htmlFor="marketplace-method">{t('connector_apps.marketplace.method')}</Label>
                <Select
                  disabled={saving}
                  value={method}
                  onValueChange={v => setMethod(v === 'GET' ? 'GET' : 'POST')}
                >
                  <SelectTrigger
                    data-testid="marketplace-method"
                    id="marketplace-method"
                    className="max-md:h-11"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {['GET', 'POST'].map(v => (
                      <SelectItem
                        key={v}
                        value={v}
                        className="max-md:min-h-11"
                        data-testid={`marketplace-method-${v}`}
                      >
                        {v}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}
          </ConnectorAccessFields>
          <p className="break-all text-xs text-text-muted">SHA-256 · {piece.sha256}</p>
        </details>
      </div>
      <div className="space-y-2 border-t border-border p-4 md:px-6">
        {error && (
          <p role="alert" className="text-sm text-error">
            {t(`connector_apps.marketplace.errors.${error}`)}
          </p>
        )}
        <p className="line-clamp-2 break-words text-xs text-text-secondary">
          {access.restricted && access.identity.allowed_roles.length
            ? t('connector_apps.marketplace.scope_roles', {
                roles: access.identity.allowed_roles.join(', '),
              })
            : t('connector_apps.marketplace.scope', {
                audience: t(
                  access.restricted
                    ? 'connector_apps.visibility.roles'
                    : 'connector_apps.visibility.all'
                ),
              })}
        </p>
        <DialogFooter className="flex-row flex-wrap justify-between gap-2 sm:justify-between">
          <Button
            variant="ghost"
            type="button"
            className="max-md:h-11"
            data-testid="marketplace-back"
            disabled={saving}
            onClick={onBack}
          >
            <ArrowLeft className="h-4 w-4" aria-hidden />
            {t('connector_apps.import.back')}
          </Button>
          <Button
            variant="primary"
            type="button"
            onClick={enable}
            className="max-md:h-11"
            data-testid="marketplace-publish"
            disabled={saving || !valid || !outputs}
          >
            {saving ? (
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
            ) : (
              <Check className="h-4 w-4" aria-hidden />
            )}
            {t('connector_apps.marketplace.enable')}
          </Button>
        </DialogFooter>
      </div>
    </div>
  )
}
