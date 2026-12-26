// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

'use client'

import { useCallback, useMemo, useState } from 'react'
import { ArrowLeft, ChevronRight, Loader2, PackageOpen, Puzzle, Search } from 'lucide-react'
import { adminApis } from '@/apis/admin'
import { ApiError } from '@/apis/client'
import type { ConnectorImport, ConnectorProfile, ConnectorRelease } from '@/apis/connectorProfiles'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Tag } from '@/components/ui/tag'
import { matchesConnectorAppQuery } from '@/features/settings/connectorAppSearch'
import { useTranslation } from '@/hooks/useTranslation'
import { ConnectorImportForm } from './ConnectorImportForm'
import { useConnectorResource } from './useConnectorResource'

interface ImportDialogProps {
  profile?: ConnectorProfile
  usedSlugs?: ReadonlySet<string>
  isCurrent: () => boolean
  onClose: () => void
  onConflict: () => void
  onSaved: (saved: ConnectorProfile) => void
}

const versions = new Intl.Collator('en', { numeric: true })

function releaseAction(release: ConnectorRelease, current?: ConnectorProfile['release']) {
  if (!current) return 'create'
  const change = versions.compare(release.version, current.version)
  if (change > 0) return 'upgrade'
  if (change < 0) return 'rollback'
  return release.digest === current.digest ? 'current' : 'switch'
}

export function ConnectorImportDialog({
  profile,
  usedSlugs,
  isCurrent,
  onClose,
  onConflict,
  onSaved,
}: ImportDialogProps) {
  const { t } = useTranslation('admin')
  const [selected, setSelected] = useState<ConnectorRelease>()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const library = useConnectorResource(adminApis.getConnectorReleases, isCurrent)
  const current = profile?.release
  const releases = useMemo(() => {
    const options = (library.data ?? []).filter(item => !current || item.piece === current.piece)
    return options.sort(
      (a, b) => a.piece.localeCompare(b.piece) || versions.compare(b.version, a.version)
    )
  }, [current, library.data])

  const save = async (payload: ConnectorImport) => {
    if (!selected || !isCurrent() || saving) return
    setError('')
    setSaving(true)
    try {
      const saved = await adminApis.importConnectorRelease(selected.digest, payload)
      if (!isCurrent()) return
      onSaved(saved)
    } catch (reason) {
      if (!isCurrent()) return
      const status = reason instanceof ApiError ? reason.status : undefined
      if (status === 409 && profile) {
        onClose()
        onConflict()
      } else {
        setError(
          status === 409
            ? 'conflict'
            : status === 404
              ? 'unavailable'
              : status === 422
                ? 'invalid'
                : 'save_failed'
        )
      }
    } finally {
      if (isCurrent()) setSaving(false)
    }
  }

  const back = () => {
    setSelected(undefined)
    setError('')
  }

  return (
    <Dialog open onOpenChange={open => !open && !saving && onClose()}>
      <DialogContent
        data-testid="connector-import-dialog"
        className="flex max-h-[92dvh] w-[calc(100%-1.5rem)] max-w-2xl flex-col gap-0 overflow-hidden rounded-xl p-0"
        closeButtonProps={{
          'aria-label': t('common:actions.close'),
          'data-testid': 'close-connector-import',
          disabled: saving,
          className:
            'flex items-center justify-center max-md:right-1 max-md:top-1 max-md:h-11 max-md:w-11',
        }}
      >
        <DialogHeader className="border-b border-border p-4 pr-12 text-left md:p-6 md:pr-12">
          <DialogTitle className="break-words leading-snug">
            {selected
              ? t('connector_apps.import.configure', { name: profile?.name ?? selected.name })
              : profile
                ? t('connector_apps.import.edit', { name: profile.name })
                : t('connector_apps.import.title')}
          </DialogTitle>
          <DialogDescription className="break-words text-text-secondary">
            {selected ? (
              <ReleaseIdentity release={selected} />
            ) : current ? (
              t('connector_apps.import.edit_hint', { version: current.version })
            ) : (
              t('connector_apps.import.choose_hint')
            )}
          </DialogDescription>
        </DialogHeader>
        {selected ? (
          <ReleaseEditor
            key={selected.digest}
            release={selected}
            profile={profile}
            usedSlugs={usedSlugs}
            isCurrent={isCurrent}
            saving={saving}
            error={error}
            onBack={back}
            onSave={save}
          />
        ) : (
          <div className="min-h-0 space-y-3 overflow-y-auto p-4 md:p-6">
            {library.status === 'loading' && <Loading />}
            {library.status === 'failed' && <Retry kind="releases" onRetry={library.reload} />}
            {library.status === 'ready' && !releases.length && (
              <div className="space-y-3 py-6 text-center">
                <PackageOpen className="mx-auto h-9 w-9 text-text-muted" aria-hidden />
                <p role="status" className="text-sm text-text-secondary">
                  {t(
                    library.data === null
                      ? 'connector_apps.import.unconfigured'
                      : current
                        ? 'connector_apps.import.no_versions'
                        : 'connector_apps.import.empty'
                  )}
                </p>
                <Button
                  variant="outline"
                  className="max-md:h-11"
                  onClick={library.reload}
                  data-testid="refresh-connector-releases"
                >
                  {t('connector_apps.import.refresh')}
                </Button>
              </div>
            )}
            {releases.length > 0 && (
              <ReleasePicker releases={releases} current={current} onSelect={setSelected} />
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}

function ReleaseIdentity({
  release,
  showVersion = true,
}: {
  release: ConnectorRelease
  showVersion?: boolean
}) {
  return (
    <span className="inline-flex flex-wrap items-center gap-x-2 text-xs text-text-muted">
      <span className="break-all">{release.piece}</span>
      {showVersion && <span className="font-medium text-text-secondary">v{release.version}</span>}
      <code title={release.digest}>{release.digest.slice(0, 12)}</code>
    </span>
  )
}

function ReleasePicker({
  releases,
  current,
  onSelect,
}: {
  releases: ConnectorRelease[]
  current?: ConnectorProfile['release']
  onSelect: (release: ConnectorRelease) => void
}) {
  const { t } = useTranslation('admin')
  const [query, setQuery] = useState('')
  const matches = query.trim()
    ? releases.filter(item =>
        matchesConnectorAppQuery(
          {
            name: item.name,
            slug: item.piece,
            keywords: [`v${item.version}`, item.digest],
          },
          query
        )
      )
    : releases
  return (
    <>
      {releases.length > 5 && (
        <div className="relative">
          <Search
            className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-text-muted"
            aria-hidden
          />
          <Input
            type="search"
            className="pl-9 max-md:h-11"
            value={query}
            onChange={event => setQuery(event.target.value)}
            aria-label={t('connector_apps.import.search')}
            placeholder={t('connector_apps.import.search')}
            data-testid="search-connector-releases"
          />
        </div>
      )}
      {!matches.length && (
        <p role="status" className="py-4 text-center text-sm text-text-muted">
          {t('connector_apps.search_empty')}
        </p>
      )}
      <div className="divide-y divide-border overflow-hidden rounded-lg border border-border">
        {matches.map(release => (
          <button
            type="button"
            key={release.digest}
            data-testid={`connector-release-${release.digest}`}
            onClick={() => onSelect(release)}
            className="flex w-full items-center gap-3 p-4 text-left transition-colors hover:bg-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary"
          >
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
              <Puzzle className="h-5 w-5" aria-hidden />
            </span>
            <span className="min-w-0 flex-1 space-y-1">
              <span className="flex flex-wrap items-center gap-2 text-sm font-semibold text-text-primary">
                <span className="min-w-0 break-words">
                  {current ? `v${release.version}` : release.name}
                </span>
                {current && (
                  <Tag variant={current.digest === release.digest ? 'info' : 'default'}>
                    {t(`connector_apps.import.version.${releaseAction(release, current)}`)}
                  </Tag>
                )}
              </span>
              <ReleaseIdentity release={release} showVersion={!current} />
              {release.description && (
                <span className="line-clamp-2 break-words text-sm text-text-secondary">
                  {release.description}
                </span>
              )}
              <span className="block text-xs text-text-muted">
                {t('connector_apps.import.tools', { count: release.tool_count })} ·{' '}
                {t(
                  release.auth_type === 'bearer'
                    ? 'connector_apps.import.connection_required'
                    : 'connector_apps.auth.none'
                )}
              </span>
            </span>
            <ChevronRight className="h-4 w-4 shrink-0 text-text-muted" aria-hidden />
          </button>
        ))}
      </div>
    </>
  )
}

interface ReleaseEditorProps extends Pick<
  ImportDialogProps,
  'profile' | 'usedSlugs' | 'isCurrent'
> {
  release: ConnectorRelease
  saving: boolean
  error: string
  onBack: () => void
  onSave: (payload: ConnectorImport) => void
}

function ReleaseEditor({ release, profile, isCurrent, ...props }: ReleaseEditorProps) {
  const { t } = useTranslation('admin')
  const load = useCallback(
    (signal: AbortSignal) => adminApis.getConnectorRelease(release.digest, signal),
    [release.digest]
  )
  const detail = useConnectorResource(load, isCurrent)
  if (!detail.data) {
    return (
      <div className="space-y-3 p-4 md:p-6">
        {detail.status === 'failed' ? (
          <Retry kind="release" onRetry={detail.reload} />
        ) : (
          <Loading />
        )}
        <Button
          variant="ghost"
          className="max-md:h-11"
          data-testid="back-connector-releases"
          onClick={props.onBack}
        >
          <ArrowLeft className="h-4 w-4" aria-hidden /> {t('connector_apps.import.back')}
        </Button>
      </div>
    )
  }
  const action = releaseAction(release, profile?.release)
  return (
    <ConnectorImportForm
      {...props}
      profile={profile}
      release={detail.data}
      submitLabel={t(`connector_apps.import.confirm.${action}`, { version: release.version })}
    />
  )
}

function Loading() {
  const { t } = useTranslation('admin')
  return (
    <div role="status" className="flex justify-center gap-2 py-8 text-sm text-text-muted">
      <Loader2 className="h-5 w-5 animate-spin" aria-hidden />
      {t('connector_apps.import.loading')}
    </div>
  )
}

function Retry({ kind, onRetry }: { kind: 'release' | 'releases'; onRetry: () => void }) {
  const { t } = useTranslation('admin')
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center justify-between gap-3 text-sm text-error"
    >
      {t(`connector_apps.import.${kind}_failed`)}
      <Button
        variant="outline"
        className="max-md:h-11"
        data-testid={`retry-connector-${kind}`}
        onClick={onRetry}
      >
        {t('common:actions.retry')}
      </Button>
    </div>
  )
}
