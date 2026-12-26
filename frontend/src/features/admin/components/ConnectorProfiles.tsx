// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

'use client'

import { memo, useEffect, useState } from 'react'
import { Cable, Loader2 } from 'lucide-react'
import { adminApis } from '@/apis/admin'
import { apiClient, ApiError } from '@/apis/client'
import type { ConnectorProfile } from '@/apis/connectorProfiles'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Tag } from '@/components/ui/tag'
import { useToast } from '@/hooks/use-toast'
import { useTranslation } from '@/hooks/useTranslation'

export const ConnectorProfiles = memo(function ConnectorProfiles({
  showEmpty,
}: {
  showEmpty: boolean
}) {
  const { t } = useTranslation('admin')
  const { toast } = useToast()
  const [scope] = useState(() => apiClient.getCacheScope())
  const [{ profiles, generation }, setCatalog] = useState<{
    profiles: ConnectorProfile[]
    generation: number
  }>({ profiles: [], generation: 0 })
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed'>('loading')

  useEffect(() => {
    if (status !== 'loading' || scope !== apiClient.getCacheScope()) return
    let active = true
    void adminApis.getConnectorProfiles().then(
      result => {
        if (!active || scope !== apiClient.getCacheScope()) return
        setCatalog(previous => ({ profiles: result, generation: previous.generation + 1 }))
        setStatus('ready')
      },
      () => {
        if (active) setStatus('failed')
      }
    )
    return () => {
      active = false
    }
  }, [scope, status])

  if (status === 'ready' && profiles.length === 0) {
    return showEmpty ? (
      <div className="rounded-lg border border-dashed border-border py-16 text-center">
        <Cable className="mx-auto mb-3 h-10 w-10 text-text-muted" />
        <p className="text-sm text-text-muted">{t('connector_apps.empty')}</p>
      </div>
    ) : null
  }

  return (
    <section
      className="space-y-3"
      data-testid="connector-profiles"
      aria-busy={status === 'loading'}
    >
      <div>
        <h3 className="text-base font-semibold text-text-primary">
          {t('connector_apps.profiles.title')}
        </h3>
        <p className="mt-1 text-sm text-text-muted">{t('connector_apps.profiles.description')}</p>
      </div>
      {status === 'loading' && <Loader2 className="h-5 w-5 animate-spin text-text-muted" />}
      {status === 'failed' && (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-error">
          {t('connector_apps.profiles.load_failed')}
          <Button
            variant="outline"
            size="sm"
            className="max-md:h-11"
            onClick={() => setStatus('loading')}
            data-testid="retry-connector-profiles"
          >
            {t('common:actions.retry')}
          </Button>
        </div>
      )}
      <div className="grid gap-3 lg:grid-cols-2">
        {profiles.map(profile => (
          <ProfileCard
            key={`${profile.slug}:${generation}`}
            initial={profile}
            scope={scope}
            disabled={status !== 'ready'}
            reload={() => {
              toast({ variant: 'destructive', title: t('connector_apps.profiles.conflict') })
              setStatus('loading')
            }}
          />
        ))}
      </div>
    </section>
  )
})

function ProfileCard({
  initial,
  scope,
  disabled,
  reload,
}: {
  initial: ConnectorProfile
  scope: unknown
  disabled: boolean
  reload: () => void
}) {
  const { t } = useTranslation('admin')
  const [profile, setProfile] = useState(initial)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState(false)
  const { slug, name, description, enabled, auth_type, tools, allowed_roles, revision } = profile

  const toggle = async () => {
    if (saving || disabled || scope !== apiClient.getCacheScope()) return
    setSaving(true)
    setError(false)
    try {
      const updated = await adminApis.setConnectorProfileEnabled(slug, !enabled, revision)
      if (scope === apiClient.getCacheScope()) setProfile(updated)
    } catch (error) {
      if (scope !== apiClient.getCacheScope()) return
      setError(true)
      if (error instanceof ApiError && (error.status === 404 || error.status === 409)) reload()
    } finally {
      setSaving(false)
    }
  }

  return (
    <Card className="min-w-0 space-y-2 p-4" data-testid={`connector-profile-${slug}`}>
      <div className="flex flex-wrap items-center gap-2">
        <h4 className="break-all text-sm font-semibold text-text-primary">{name}</h4>
        <Tag variant={enabled ? 'success' : 'default'}>
          {t(enabled ? 'connector_apps.enabled' : 'connector_apps.disabled')}
        </Tag>
        <Button
          variant="outline"
          size="sm"
          disabled={disabled || saving}
          className="ml-auto max-md:h-11"
          onClick={() => void toggle()}
          data-testid={`toggle-connector-profile-${slug}`}
        >
          {saving && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
          {t(enabled ? 'connector_apps.disable' : 'connector_apps.enable')}
        </Button>
      </div>
      {error && (
        <p role="alert" className="text-sm text-error">
          {t(
            enabled ? 'connector_apps.errors.disable_failed' : 'connector_apps.errors.enable_failed'
          )}
        </p>
      )}
      {description && <p className="break-words text-sm text-text-secondary">{description}</p>}
      <div className="flex flex-wrap items-center gap-2 text-xs text-text-muted">
        <code className="break-all">{slug}</code>
        <Tag>
          {auth_type === 'bearer'
            ? t('connector_apps.profiles.personal_credentials')
            : t(`connector_apps.auth.${auth_type}`)}
        </Tag>
        <Tag>
          {allowed_roles.length ? allowed_roles.join(', ') : t('connector_apps.visibility.all')}
        </Tag>
      </div>
      <dl className="flex flex-wrap gap-x-2 text-xs text-text-secondary">
        <dt className="font-medium">{t('connector_apps.profiles.tools')}</dt>
        <dd className="min-w-0 break-words">{tools.join(', ')}</dd>
      </dl>
    </Card>
  )
}
