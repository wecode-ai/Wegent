// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { useEffect, useState } from 'react'
import {
  modelDelegationApis as api,
  type ModelGrantPage,
  type OAuthReview,
} from '@/apis/oauthProvider'
import { OAuthUsage } from './OAuthUsage'
import { useUser } from '@/features/common/UserContext'
import { Button } from '@/components/ui/button'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { useTranslation } from '@/hooks/useTranslation'

export function AuthorizedApps() {
  const { user } = useUser()
  return user ? <Panel key={user.id} admin={false} /> : null
}

export function AdminReviews({ changes }: { changes: number }) {
  const { t } = useTranslation('settings')
  const [open, setOpen] = useState(false)
  return (
    <div className="space-y-3">
      <Button
        variant="outline"
        className="min-h-11"
        aria-expanded={open}
        data-testid="oauth-reviews"
        onClick={() => setOpen(!open)}
      >
        {t('delegation.admin')}
      </Button>
      {open && <Panel admin changes={changes} />}
    </div>
  )
}

function Panel({ admin, changes = 0 }: { admin: boolean; changes?: number }) {
  const [history, setHistory] = useState<number>()
  const [revoke, setRevoke] = useState<ModelGrantPage['items'][number]>()
  const { t } = useTranslation('settings')
  const [reviews, setReviews] = useState<OAuthReview[]>()
  const [grants, setGrants] = useState<ModelGrantPage>()
  const [revision, refresh] = useState(0)
  const [error, setError] = useState(false)
  const [busy, setBusy] = useState(false)
  const [pages, setPages] = useState<number[]>([])
  const cursor = pages.at(-1)
  const next = admin && reviews && reviews.length > 25 ? reviews[24].id : grants?.next
  function reload() {
    if (pages.length) {
      setReviews(undefined)
      setGrants(undefined)
    }
    setPages([])
    refresh(n => n + 1)
  }
  function navigate(next: number[]) {
    setReviews(undefined)
    setGrants(undefined)
    setPages(next)
  }
  useEffect(() => {
    let active = true
    setError(false)
    const request = admin
      ? api.reviews(cursor).then(items => {
          if (active) setReviews(items)
        })
      : api.grants(cursor).then(items => {
          if (active) setGrants(items)
        })
    request.catch(() => {
      if (active) setError(true)
    })
    return () => {
      active = false
    }
  }, [admin, revision, cursor, changes])

  async function change(action: () => Promise<unknown>) {
    setBusy(true)
    try {
      await action()
      setRevoke(undefined)
      refresh(n => n + 1)
    } catch {
      setError(true)
    } finally {
      setBusy(false)
    }
  }
  return (
    <section className="space-y-3 rounded-lg border border-border bg-surface p-4 text-sm">
      <div className="flex items-center justify-between gap-2">
        <h4 className="font-medium">{t(admin ? 'delegation.admin' : 'delegation.grants')}</h4>
        <Button
          variant="ghost"
          className="min-h-11"
          data-testid="oauth-refresh"
          onClick={() => reload()}
        >
          {t('delegation.refresh')}
        </Button>
      </div>
      {!admin && <p className="text-text-secondary">{t('delegation.userGuide')}</p>}
      {error && (
        <p role="alert" className="text-destructive">
          {t('delegation.failed')}
        </p>
      )}
      {!error && !reviews && !grants && <p>{t('delegation.loading')}</p>}
      {grants?.items.length === 0 && (
        <p>{t(next || pages.length ? 'delegation.empty_page' : 'delegation.empty')}</p>
      )}
      {grants?.items.map(grant => (
        <div
          key={grant.id}
          className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3"
        >
          <div className="break-all">
            <strong>{grant.name}</strong> · {grant.developer}
            <p className="mt-1 text-text-secondary">{t('delegation.scopes')}</p>
            <p className="text-text-muted">
              {grant.expires
                ? t('delegation.until', { date: new Date(grant.expires).toLocaleString() })
                : t('delegation.indefinite')}
            </p>
          </div>
          <div className="flex gap-2">
            <Button
              variant="ghost"
              className="min-h-11"
              data-testid={`oauth-history-${grant.id}`}
              aria-expanded={history === grant.id}
              onClick={() => setHistory(history === grant.id ? undefined : grant.id)}
            >
              {t('delegation.history')}
            </Button>
            <Button
              variant="outline"
              className="min-h-11"
              disabled={busy}
              data-testid={`oauth-revoke-${grant.id}`}
              onClick={() => setRevoke(grant)}
            >
              {t('delegation.revoke')}
            </Button>
          </div>
          {history === grant.id && <OAuthUsage id={grant.id} key={grant.id} />}
        </div>
      ))}
      <AlertDialog
        open={!!revoke}
        onOpenChange={open => {
          if (!open) setRevoke(undefined)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t('delegation.revokeTitle', { name: revoke?.name })}
            </AlertDialogTitle>
            <AlertDialogDescription>{t('delegation.revokeHint')}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="min-h-11" data-testid="oauth-revoke-cancel">
              {t('common:actions.cancel')}
            </AlertDialogCancel>
            <AlertDialogAction
              data-testid="oauth-revoke-confirm"
              className="min-h-11"
              onClick={() => {
                if (revoke) void change(() => api.revoke(revoke.id))
              }}
            >
              {t('delegation.revoke')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      {admin && reviews?.length === 0 && <p>{t('delegation.empty')}</p>}
      {reviews?.slice(0, admin ? 25 : undefined).map(item => (
        <div
          className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-3"
          key={item.version}
        >
          <div className="min-w-0 break-all">
            <strong>
              {item.owner} ·{' '}
              {item.client_kind_id === 0
                ? t('delegation.developer')
                : t('delegation.invoke', { name: item.name })}
            </strong>
            <span className="ml-2 rounded bg-muted px-2 py-1 text-xs">
              {t(`delegation.${item.status}`)}
            </span>
            <p className="mt-2 text-text-secondary">{item.purpose}</p>
            {item.client_kind_id !== 0 && (
              <p>{t(item.long_lived ? 'oauth_clients.long' : 'oauth_clients.short')}</p>
            )}
          </div>
          {admin && (item.status === 'pending' || item.status === 'approved') && (
            <div className="flex gap-2">
              {item.status === 'pending' && (
                <Button
                  variant="primary"
                  className="min-h-11"
                  disabled={busy}
                  data-testid={`oauth-approve-${item.version}`}
                  onClick={() => void change(() => api.decide(item.version, true))}
                >
                  {t('delegation.approve')}
                </Button>
              )}
              <Button
                variant="outline"
                className="min-h-11"
                disabled={busy}
                data-testid={`oauth-reject-${item.version}`}
                onClick={() => void change(() => api.decide(item.version, false))}
              >
                {t(item.status === 'approved' ? 'delegation.revoke' : 'delegation.reject')}
              </Button>
            </div>
          )}
        </div>
      ))}
      {(pages.length > 0 || next != null) && (
        <div className="flex justify-end gap-2">
          <Button
            variant="outline"
            className="min-h-11"
            disabled={busy || !pages.length}
            data-testid="oauth-page-previous"
            onClick={() => navigate(pages.slice(0, -1))}
          >
            {t('delegation.previous')}
          </Button>
          {next != null && (
            <Button
              variant="outline"
              className="min-h-11"
              disabled={busy}
              data-testid="oauth-page-next"
              onClick={() => navigate([...pages, next])}
            >
              {t('delegation.more')}
            </Button>
          )}
        </div>
      )}
    </section>
  )
}
