// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { useEffect, useState } from 'react'
import { ShieldCheck } from 'lucide-react'
import { modelDelegationApis as api, type OAuthReview } from '@/apis/oauthProvider'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { useTranslation } from '@/hooks/useTranslation'

export function useReview(id: number | undefined) {
  const [result, setResult] = useState<OAuthReview | null>()
  const [failed, setFailed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [revision, setRevision] = useState(0)
  function refresh() {
    setRevision(n => n + 1)
  }
  useEffect(() => {
    if (id === undefined) return
    let active = true
    setFailed(false)
    setBusy(true)
    api
      .review(id)
      .then(item => {
        if (active) setResult(item)
      })
      .catch(() => {
        if (active) setFailed(true)
      })
      .finally(() => {
        if (active) setBusy(false)
      })
    return () => {
      active = false
    }
  }, [id, revision])
  return { result, failed, busy, refresh }
}

type ReviewState = ReturnType<typeof useReview>

export function ReviewPanel({
  id,
  state,
  enabled = true,
}: {
  id: number
  state: ReviewState
  enabled?: boolean
}) {
  const { t } = useTranslation('settings')
  const { result, failed, busy, refresh } = state
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState(false)
  const [purpose, setPurpose] = useState('')
  const developer = id === 0
  const approved = result?.status === 'approved'
  const pending = result?.status === 'pending'
  async function submit() {
    setSaving(true)
    setError(false)
    try {
      await api.apply(id, purpose.trim())
      setPurpose('')
      refresh()
    } catch {
      setError(true)
    } finally {
      setSaving(false)
    }
  }
  return (
    <section className="space-y-3 rounded-xl border border-border bg-surface p-5 text-sm">
      <div className="flex flex-wrap items-center gap-3">
        <ShieldCheck className="h-5 w-5 text-primary" />
        <h3 className="font-semibold">
          {t(developer ? 'delegation.developer' : 'delegation.model')}
        </h3>
        {result && (
          <span
            className={
              approved
                ? 'rounded bg-primary/10 px-2 py-1 text-primary'
                : 'rounded bg-muted px-2 py-1 text-text-secondary'
            }
          >
            {t('delegation.' + result.status)}
          </span>
        )}
        <Button
          className="ml-auto min-h-11"
          variant="ghost"
          disabled={busy || saving}
          data-testid="oauth-refresh"
          onClick={() => {
            setError(false)
            refresh()
          }}
        >
          {t('delegation.refresh')}
        </Button>
      </div>
      {(failed || error) && (
        <p role="alert" className="text-destructive">
          {t('delegation.failed')}
        </p>
      )}
      {result === undefined && !failed && <p>{t('delegation.loading')}</p>}
      {result !== undefined && (
        <>
          <p className="text-text-secondary">
            {t(
              developer
                ? pending
                  ? 'delegation.wait'
                  : approved
                    ? 'delegation.next'
                    : 'delegation.guide'
                : 'delegation.modelGuide'
            )}
          </p>
          {result && !developer && <p className="break-words text-text-muted">{result.purpose}</p>}
          {!enabled && <p className="text-text-secondary">{t('delegation.disabled')}</p>}
          {enabled && !approved && !pending && (
            <div className="space-y-3">
              <Textarea
                aria-label={t(developer ? 'delegation.devPurpose' : 'delegation.purpose')}
                placeholder={t(developer ? 'delegation.devPurpose' : 'delegation.purpose')}
                maxLength={500}
                value={purpose}
                onChange={e => setPurpose(e.target.value)}
                data-testid="oauth-purpose"
              />
              <Button
                className="min-h-11"
                variant="primary"
                data-testid="oauth-apply"
                disabled={failed || busy || saving || !purpose.trim()}
                onClick={() => void submit()}
              >
                {t(developer ? 'delegation.apply' : 'delegation.apply_model')}
              </Button>
            </div>
          )}
        </>
      )}
    </section>
  )
}

export function AppPermissions({ id, enabled }: { id: number; enabled: boolean }) {
  const { t } = useTranslation('settings')
  const state = useReview(id)
  return (
    <div className="space-y-3">
      <div className="rounded-xl border border-border bg-surface p-5 text-sm">
        <h3 className="font-semibold">
          {t('delegation.login')}
          <span className="ml-3 font-normal text-primary">{t('delegation.basic')}</span>
        </h3>
        <p className="mt-2 text-text-secondary">{t('delegation.loginHint')}</p>
      </div>
      <ReviewPanel id={id} state={state} enabled={enabled} />
    </div>
  )
}
