// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

'use client'

import { memo, useCallback, useMemo, useState } from 'react'
import { Cable, CheckCircle2, Loader2, PackagePlus, Puzzle, Store } from 'lucide-react'
import { adminApis } from '@/apis/admin'
import { ApiError } from '@/apis/client'
import type { ConnectorProfile } from '@/apis/connectorProfiles'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Tag } from '@/components/ui/tag'
import { useToast } from '@/hooks/use-toast'
import { useTranslation } from '@/hooks/useTranslation'
import { ConnectorImportDialog } from './ConnectorImportDialog'
import { ConnectorMarketplace } from './ConnectorMarketplace'
import { useConnectorResource } from './useConnectorResource'

type Target = 'new' | 'marketplace' | ConnectorProfile | null

export const ConnectorProfiles = memo(function ConnectorProfiles({
  showEmpty,
  isCurrent,
}: {
  showEmpty: boolean
  isCurrent: () => boolean
}) {
  const { t } = useTranslation('admin')
  const { toast } = useToast()
  const {
    data: profiles = [],
    status,
    generation,
    reload,
    update,
  } = useConnectorResource(adminApis.getConnectorProfiles, isCurrent)
  const [target, setTarget] = useState<Target>(null)
  const [savedName, setSavedName] = useState('')
  const begin = useCallback((next: Target) => {
    setSavedName('')
    setTarget(next)
  }, [])
  const usedSlugs = useMemo(
    () =>
      typeof target === 'string'
        ? new Set(profiles.map(profile => profile.slug.toLowerCase()))
        : undefined,
    [profiles, target]
  )
  const conflict = useCallback(() => {
    toast({ variant: 'destructive', title: t('connector_apps.profiles.conflict') })
    reload()
  }, [reload, t, toast])
  const imported = (saved: ConnectorProfile) => {
    setTarget(null)
    setSavedName(saved.name)
    if (status !== 'ready') return reload()
    update(items =>
      typeof target === 'string'
        ? [saved, ...items]
        : items.map(item => (item.slug === saved.slug ? saved : item))
    )
  }

  return (
    <section
      className="space-y-3"
      data-testid="connector-profiles"
      aria-busy={status === 'loading'}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1 basis-64">
          <h3 className="text-base font-semibold text-text-primary">
            {t('connector_apps.profiles.title')}
          </h3>
          <p role="status" className="mt-1 text-sm text-text-secondary">
            {savedName ? (
              <span className="flex items-center gap-1.5 break-words">
                <CheckCircle2 className="h-4 w-4 shrink-0 text-success" aria-hidden />
                <span className="min-w-0">
                  {t('connector_apps.import.saved', { name: savedName })}
                </span>
              </span>
            ) : (
              t('connector_apps.profiles.description')
            )}
          </p>
        </div>
        <div className="flex flex-wrap gap-2 max-md:w-full">
          <Button
            variant="primary"
            className="max-md:h-11 max-md:grow"
            data-testid="open-connector-marketplace"
            onClick={() => begin('marketplace')}
          >
            <Store className="h-4 w-4" aria-hidden />
            {t('connector_apps.marketplace.open')}
          </Button>
          <Button
            variant="outline"
            className="max-md:h-11 max-md:grow"
            data-testid="open-connector-import"
            onClick={() => begin('new')}
          >
            <PackagePlus className="h-4 w-4" aria-hidden />
            {t('connector_apps.import.open')}
          </Button>
        </div>
      </div>
      {target === 'marketplace' ? (
        <ConnectorMarketplace
          usedSlugs={usedSlugs}
          isCurrent={isCurrent}
          onClose={() => setTarget(null)}
          onSaved={imported}
        />
      ) : (
        target && (
          <ConnectorImportDialog
            profile={target === 'new' ? undefined : target}
            usedSlugs={usedSlugs}
            isCurrent={isCurrent}
            onClose={() => setTarget(null)}
            onConflict={conflict}
            onSaved={imported}
          />
        )
      )}
      {status === 'ready' && !profiles.length && showEmpty && (
        <div className="rounded-lg border border-dashed border-border py-16 text-center">
          <Cable className="mx-auto mb-3 h-10 w-10 text-text-muted" aria-hidden />
          <p className="text-sm text-text-muted">{t('connector_apps.empty')}</p>
        </div>
      )}
      {status === 'loading' && <Loader2 className="h-5 w-5 animate-spin text-text-muted" />}
      {status === 'failed' && (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-error">
          {t('connector_apps.profiles.load_failed')}
          <Button
            variant="outline"
            size="sm"
            className="max-md:h-11"
            onClick={reload}
            data-testid="retry-connector-profiles"
          >
            {t('common:actions.retry')}
          </Button>
        </div>
      )}
      <div className="grid gap-3 lg:grid-cols-2">
        {profiles.map(profile => (
          <ProfileCard
            key={`${profile.slug}:${generation}:${profile.revision}`}
            initial={profile}
            isCurrent={isCurrent}
            disabled={status !== 'ready'}
            reload={conflict}
            onAction={begin}
          />
        ))}
      </div>
    </section>
  )
})

type ProfileAction = 'enable' | 'disable'

const ProfileCard = memo(function ProfileCard({
  initial,
  isCurrent,
  disabled,
  reload,
  onAction,
}: {
  initial: ConnectorProfile
  isCurrent: () => boolean
  disabled: boolean
  reload: () => void
  onAction: (profile: ConnectorProfile | null) => void
}) {
  const { t } = useTranslation('admin')
  const [profile, setProfile] = useState(initial)
  const [saving, setSaving] = useState<ProfileAction | null>(null)
  const [error, setError] = useState<ProfileAction | null>(null)
  const { slug, name, description, enabled, auth_type, tools, allowed_roles, revision } = profile
  const changed = !enabled && profile.needs_reactivation

  const change = async (action: ProfileAction) => {
    if (saving || disabled || !isCurrent()) return
    onAction(null)
    setSaving(action)
    setError(null)
    try {
      const updated = await adminApis.setConnectorProfileEnabled(
        slug,
        action === 'enable',
        revision
      )
      if (isCurrent()) setProfile(updated)
    } catch (error) {
      if (!isCurrent()) return
      setError(action)
      if (error instanceof ApiError && (error.status === 404 || error.status === 409)) reload()
    } finally {
      if (isCurrent()) setSaving(null)
    }
  }

  const actionButton = (action: ProfileAction, testId: string) => (
    <Button
      variant="outline"
      size="sm"
      disabled={disabled || saving !== null}
      className="max-md:h-11"
      onClick={() => void change(action)}
      data-testid={testId}
    >
      {saving === action && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
      {t(`connector_apps.${action}`)}
    </Button>
  )

  return (
    <Card className="flex min-w-0 flex-col gap-2 p-4" data-testid={`connector-profile-${slug}`}>
      <div className="flex flex-wrap items-center gap-2 max-md:contents">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {profile.release && (
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
              <Puzzle className="h-4 w-4" aria-hidden />
            </span>
          )}
          <h4 className="min-w-0 break-words text-sm font-semibold text-text-primary">{name}</h4>
          <Tag variant={changed ? 'warning' : enabled ? 'success' : 'default'}>
            {t(
              changed
                ? 'connector_apps.profiles.changed'
                : enabled
                  ? 'connector_apps.enabled'
                  : 'connector_apps.disabled'
            )}
          </Tag>
        </div>
        <div className="ml-auto flex flex-wrap gap-2 max-md:order-last max-md:mt-1">
          {profile.release && (
            <Button
              variant="outline"
              size="sm"
              className="max-md:h-11"
              disabled={disabled || saving !== null}
              onClick={() => onAction(profile)}
              data-testid={`edit-connector-profile-${slug}`}
            >
              {t('connector_apps.import.manage')}
            </Button>
          )}
          {actionButton(enabled ? 'disable' : 'enable', `toggle-connector-profile-${slug}`)}
          {changed && actionButton('disable', `disable-connector-profile-${slug}`)}
        </div>
      </div>
      {profile.release && (
        <div
          className="flex flex-wrap items-center gap-x-2 text-xs text-text-secondary"
          data-testid={`connector-profile-release-${slug}`}
        >
          <span className="break-all">Activepieces · {profile.release.piece}</span>
          <span className="font-medium">v{profile.release.version}</span>
          <code className="text-text-muted" title={profile.release.digest}>
            {profile.release.digest.slice(0, 12)}
          </code>
        </div>
      )}
      {changed && (
        <p className="text-sm text-text-secondary">{t('connector_apps.profiles.changed_hint')}</p>
      )}
      {error && (
        <p role="alert" className="text-sm text-error">
          {t(`connector_apps.errors.${error}_failed`)}
        </p>
      )}
      {description && <p className="break-words text-sm text-text-secondary">{description}</p>}
      <div className="flex flex-wrap items-center gap-2 text-xs text-text-muted">
        <code className="break-all max-md:w-full">{slug}</code>
        <Tag>
          {auth_type === 'bearer'
            ? t('connector_apps.profiles.personal_credentials')
            : t(`connector_apps.auth.${auth_type}`)}
        </Tag>
        <Tag className="min-w-0 break-words">
          {allowed_roles.length ? allowed_roles.join(', ') : t('connector_apps.visibility.all')}
        </Tag>
      </div>
      <dl className="flex flex-wrap gap-x-2 text-xs text-text-secondary">
        <dt className="font-medium">{t('connector_apps.profiles.tools')}</dt>
        <dd className="min-w-0 break-words">{tools.join(', ')}</dd>
      </dl>
    </Card>
  )
})
