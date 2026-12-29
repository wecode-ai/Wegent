// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { useState, useEffect } from 'react'
import { modelDelegationApis as api, type AppUsage, type GrantCall } from '@/apis/oauthProvider'
import { useTranslation } from '@/hooks/useTranslation'
import { Button } from '@/components/ui/button'

export function OAuthUsage({ id, owner = false }: { id: number; owner?: boolean }) {
  const { t } = useTranslation('settings')
  const [data, setData] = useState<AppUsage | GrantCall[]>()
  const [error, setError] = useState(false)
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    let active = true
    setError(false)
    const request = owner ? api.appUsage(id) : api.history(id)
    request
      .then(value => {
        if (active) setData(value)
      })
      .catch(() => {
        if (active) setError(true)
      })
    return () => {
      active = false
    }
  }, [owner, id, revision])
  return (
    <section className="w-full space-y-2 rounded-lg border border-border bg-surface p-4 text-sm">
      <div className="flex items-center justify-between">
        <h4 className="font-semibold">{t('delegation.recent')}</h4>
        <Button
          variant="ghost"
          className="min-h-11"
          data-testid="oauth-usage-refresh"
          onClick={() => setRevision(n => n + 1)}
        >
          {t('delegation.refresh')}
        </Button>
      </div>
      {error && <p role="alert">{t('delegation.failed')}</p>}
      {!error && !data && <p>{t('delegation.loading')}</p>}
      {data &&
        (Array.isArray(data) ? (
          data.length === 0 ? (
            <p>{t('delegation.empty')}</p>
          ) : (
            <ol>
              {data.map((row, index) => (
                <li
                  className="flex flex-wrap justify-between gap-2 border-t border-border py-2"
                  key={index}
                >
                  <time dateTime={row.completed_at}>
                    {new Date(row.completed_at).toLocaleString()}
                  </time>
                  <span className="tabular-nums">
                    {row.tokens === null
                      ? t('delegation.unknown')
                      : row.tokens.toLocaleString() + ' tokens'}
                  </span>
                </li>
              ))}
            </ol>
          )
        ) : (
          <div className="flex flex-wrap gap-x-12 gap-y-3">
            <div>
              {t('delegation.calls')}
              <p className="text-2xl font-semibold">{data.calls}</p>
            </div>
            <div>
              {t('delegation.reported', { count: data.reported })}
              <p className="text-2xl font-semibold">
                {data.reported ? data.tokens.toLocaleString() : '—'}
              </p>
            </div>
          </div>
        ))}
    </section>
  )
}
