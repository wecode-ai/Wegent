// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

'use client'

import { useCallback, useEffect, useState } from 'react'
import {
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  Download,
  Loader2,
  Puzzle,
  Search,
} from 'lucide-react'
import { adminApis } from '@/apis/admin'
import { ApiError } from '@/apis/client'
import type { ConnectorListing, ConnectorProfile, InstalledPiece } from '@/apis/connectorProfiles'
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
import { useTranslation } from '@/hooks/useTranslation'
import { cn } from '@/lib/utils'
import { ConnectorPackageReview } from './ConnectorPackageReview'
import { useConnectorResource } from './useConnectorResource'

interface MarketplaceProps {
  usedSlugs?: ReadonlySet<string>
  isCurrent: () => boolean
  onClose: () => void
  onSaved: (saved: ConnectorProfile) => void
}

const errors: Record<number, string> = {
  400: 'invalid',
  422: 'invalid',
  409: 'changed',
  429: 'busy',
  502: 'upstream',
  503: 'unavailable',
  507: 'full',
}

function failure(reason: unknown) {
  return reason instanceof ApiError ? (errors[reason.status] ?? 'failed') : 'failed'
}

const pageSize = 20
type Query = { query: string; installed: boolean; offset: number }
type ResultsProps = Query &
  Pick<MarketplaceProps, 'isCurrent'> & {
    pending?: ConnectorListing
    onInstall: (entry: ConnectorListing) => void
    onPage: (offset: number) => void
  }

function Results({
  query,
  installed,
  offset,
  isCurrent,
  pending,
  onInstall,
  onPage,
}: ResultsProps) {
  const { t } = useTranslation('admin')
  const load = useCallback(
    (signal: AbortSignal) => adminApis.searchConnectorMarketplace(query, installed, offset, signal),
    [query, installed, offset]
  )
  const page = useConnectorResource(load, isCurrent)
  const { data, status } = page
  return (
    <>
      {status === 'failed' && (
        <div
          role="alert"
          className="flex items-center justify-between gap-3 px-4 py-3 text-sm text-error md:px-6"
        >
          {t(`connector_apps.marketplace.errors.${failure(page.failure)}`)}
          <Button
            variant="outline"
            size="sm"
            className="max-md:h-11"
            data-testid="marketplace-retry"
            onClick={page.reload}
          >
            {t('common:actions.retry')}
          </Button>
        </div>
      )}
      <div
        className="min-h-0 divide-y divide-border overflow-y-auto px-4 md:px-6"
        aria-busy={status === 'loading'}
      >
        {status === 'loading' && (
          <p
            role="status"
            className="flex items-center justify-center gap-2 py-8 text-sm text-text-muted"
          >
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
            {t('connector_apps.marketplace.loading')}
          </p>
        )}
        {data?.items.length === 0 && (
          <p role="status" className="py-8 text-center text-sm text-text-muted">
            {t(
              installed && !query
                ? 'connector_apps.marketplace.empty'
                : 'connector_apps.search_empty'
            )}
          </p>
        )}
        {data?.items.map(entry => {
          const piece = entry.package.replace(/^@activepieces\/piece-/, '')
          const key = `${piece}-${entry.version}`
          const active = pending?.package === entry.package && pending.version === entry.version
          return (
            <div
              className="flex items-center gap-3 py-4"
              key={key}
              data-testid={`marketplace-item-${key}`}
            >
              <span
                aria-hidden
                className="hidden h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary md:flex"
              >
                <Puzzle className="h-5 w-5" />
              </span>
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="break-words text-sm font-semibold text-text-primary">
                    {entry.name}
                  </span>
                  <span className="text-xs text-text-secondary">v{entry.version}</span>
                  {entry.installed && (
                    <Tag variant="success">{t('connector_apps.marketplace.installed')}</Tag>
                  )}
                </div>
                <p className="line-clamp-2 break-words text-sm text-text-secondary">
                  {entry.description}
                </p>
                <span className="break-all text-xs text-text-muted">{entry.package}</span>
              </div>
              <Button
                data-testid={`marketplace-install-${piece}`}
                size="sm"
                className="shrink-0 max-md:h-11"
                disabled={!!pending || status !== 'ready'}
                aria-busy={active}
                onClick={() => onInstall(entry)}
              >
                {active ? (
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
                ) : entry.installed ? (
                  <ChevronRight className="h-4 w-4" aria-hidden />
                ) : (
                  <Download className="h-4 w-4" aria-hidden />
                )}
                {t(
                  entry.installed
                    ? 'connector_apps.marketplace.configure'
                    : 'connector_apps.marketplace.install'
                )}
              </Button>
            </div>
          )
        })}
      </div>
      {data && (data.total > 0 || offset > 0) && (
        <div className="flex items-center justify-between gap-3 border-t border-border px-4 py-2 text-sm text-text-secondary md:px-6">
          <span role="status">
            {t('connector_apps.marketplace.range', {
              first: data.items.length ? offset + 1 : 0,
              last: data.items.length ? offset + data.items.length : 0,
              total: data.total,
            })}
          </span>
          {(offset > 0 || data.total > pageSize) && (
            <div className="flex gap-1">
              <Button
                variant="ghost"
                size="icon"
                className="max-md:h-11 max-md:w-11"
                disabled={!!pending || !offset}
                aria-label={t('common:common.previous')}
                data-testid="marketplace-previous"
                onClick={() => onPage(offset - pageSize)}
              >
                <ChevronLeft aria-hidden className="h-4 w-4" />
              </Button>
              <Button
                variant="ghost"
                size="icon"
                className="max-md:h-11 max-md:w-11"
                disabled={!!pending || offset + pageSize >= data.total}
                aria-label={t('common:common.next')}
                data-testid="marketplace-next"
                onClick={() => onPage(offset + pageSize)}
              >
                <ChevronRight aria-hidden className="h-4 w-4" />
              </Button>
            </div>
          )}
        </div>
      )}
    </>
  )
}

export function ConnectorMarketplace({ isCurrent, usedSlugs, onSaved, onClose }: MarketplaceProps) {
  const { t } = useTranslation('admin')
  const [search, setSearch] = useState('')
  const [page, setPage] = useState<Query>({ query: '', offset: 0, installed: false })
  const [piece, setPiece] = useState<InstalledPiece>()
  const [pending, setPending] = useState<ConnectorListing>()
  const [saving, setSaving] = useState(false)
  const [installError, setInstallError] = useState('')
  const busy = !!pending || saving
  const dirty = search.trim() !== page.query
  const showList = useCallback((query: string, installed: boolean) => {
    setPage({ query: query.trim(), installed, offset: 0 })
    setInstallError('')
  }, [])
  useEffect(() => {
    if (!dirty) return
    const timer = setTimeout(() => showList(search, page.installed), 250)
    return () => clearTimeout(timer)
  }, [dirty, search, page.installed, showList])

  const install = async (entry: ConnectorListing) => {
    if (busy || !isCurrent()) return
    setPending(entry)
    setInstallError('')
    try {
      const detail = await adminApis.installConnectorPackage(entry)
      if (!isCurrent()) return
      if (
        detail.package !== entry.package ||
        detail.version !== entry.version ||
        (!detail.problem && !/^[a-f0-9]{64}$/.test(detail.sha256))
      ) {
        setInstallError('changed')
        return
      }
      setPiece(detail)
    } catch (reason) {
      if (isCurrent()) setInstallError(failure(reason))
    } finally {
      if (isCurrent()) setPending(undefined)
    }
  }
  const back = () => setPiece(undefined)
  return (
    <Dialog open onOpenChange={open => !open && !busy && onClose()}>
      <DialogContent
        data-testid="connector-marketplace-dialog"
        className={cn(
          'flex w-[calc(100%-1.5rem)] max-w-2xl flex-col gap-0 overflow-hidden rounded-xl p-0',
          piece
            ? 'max-h-[92dvh]'
            : 'top-[max(4dvh,calc(50dvh-20rem))] max-h-[min(40rem,92dvh)] translate-y-0'
        )}
        closeButtonProps={{
          'aria-label': t('common:actions.close'),
          'data-testid': 'close-connector-marketplace',
          disabled: busy,
          className:
            'flex items-center justify-center max-md:right-1 max-md:top-1 max-md:h-11 max-md:w-11',
        }}
      >
        <DialogHeader className="space-y-1 border-b border-border p-4 pr-12 text-left md:px-6 md:pr-12">
          <DialogTitle className="line-clamp-2 break-words leading-snug">
            {piece ? piece.name : t('connector_apps.marketplace.title')}
          </DialogTitle>
          <DialogDescription className="break-words text-text-secondary">
            {piece ? (
              <span className="flex flex-wrap items-center gap-x-2 gap-y-1 break-all">
                {!piece.problem && (
                  <Tag variant="success">{t('connector_apps.marketplace.installed')}</Tag>
                )}
                {piece.package} · v{piece.version}
              </span>
            ) : (
              t('connector_apps.marketplace.hint')
            )}
          </DialogDescription>
        </DialogHeader>
        {piece ? (
          piece.problem ? (
            <div className="space-y-4 overflow-y-auto p-4 md:p-6">
              <p
                role="status"
                className="text-sm text-text-secondary"
                data-testid="marketplace-problem"
              >
                {t(`connector_apps.marketplace.${piece.problem}`)}
              </p>
              <Button
                variant="outline"
                className="max-md:h-11"
                data-testid="marketplace-back"
                onClick={back}
              >
                <ArrowLeft className="h-4 w-4" aria-hidden />
                {t('connector_apps.import.back')}
              </Button>
            </div>
          ) : (
            <ConnectorPackageReview
              failure={failure}
              piece={piece}
              usedSlugs={usedSlugs}
              isCurrent={isCurrent}
              onBack={back}
              saving={saving}
              setSaving={setSaving}
              onSaved={onSaved}
            />
          )
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-3 border-b border-border px-4 py-3 md:px-6">
              <div className="relative flex-1 basis-52">
                <Search
                  aria-hidden
                  className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-text-muted"
                />
                <Input
                  data-testid="marketplace-search"
                  className="pl-9 max-md:h-11"
                  type="search"
                  maxLength={100}
                  value={search}
                  placeholder={t('connector_apps.marketplace.search')}
                  aria-label={t('connector_apps.marketplace.search')}
                  disabled={!!pending}
                  onChange={event => setSearch(event.target.value)}
                  onKeyDown={event => {
                    if (event.key === 'Enter' && !event.nativeEvent.isComposing)
                      showList(search, page.installed)
                  }}
                />
              </div>
              <div className="flex gap-1 rounded-lg bg-surface p-1 max-md:w-full">
                {(['all', 'installed'] as const).map(tab => {
                  const active = page.installed === (tab === 'installed')
                  return (
                    <Button
                      key={tab}
                      variant={active ? 'outline' : 'ghost'}
                      size="sm"
                      aria-pressed={active}
                      data-testid={`marketplace-${tab}`}
                      className="max-md:h-11 max-md:flex-1"
                      disabled={!!pending}
                      onClick={() => showList(search, tab === 'installed')}
                    >
                      {t(`connector_apps.marketplace.${tab}`)}
                    </Button>
                  )
                })}
              </div>
            </div>
            {installError && (
              <p role="alert" className="px-4 pt-3 text-sm text-error md:px-6">
                {t(`connector_apps.marketplace.errors.${installError}`)}
              </p>
            )}
            {!dirty && (
              <Results
                key={JSON.stringify(page)}
                {...page}
                isCurrent={isCurrent}
                pending={pending}
                onInstall={install}
                onPage={offset => {
                  setPage({ ...page, offset })
                  setInstallError('')
                }}
              />
            )}
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}
