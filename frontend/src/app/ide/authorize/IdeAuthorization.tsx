// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

'use client'

import { useEffect, useRef, useState } from 'react'
import { useSearchParams } from 'next/navigation'
import { getToken } from '@/apis/user'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import { ideTarget, reopenIde } from '@/features/devices/utils/ide-authorization'
import { useTranslation } from '@/hooks/useTranslation'

export default function IdeAuthorization({ proxyOrigin }: { proxyOrigin: string }) {
  const { t } = useTranslation('devices')
  const search = useSearchParams().toString()
  const [error, setError] = useState<string>()
  const [retry, setRetry] = useState(0)
  const pending = useRef<{ key: string; token: string; result: Promise<string> } | null>(null)

  useEffect(() => {
    const target = ideTarget(search)
    if (!target) {
      setError('ide.invalid_link')
      return
    }
    const token = getToken()
    if (!token) return // AuthGuard handles login and the return URL.
    let active = true
    const key = JSON.stringify([search, retry, proxyOrigin])
    const restore = async () => {
      try {
        // The gateway confirms the cookie on the first request after redemption.
        if (!retry && new URLSearchParams(search).get('failed') === '1') {
          setError('ide.restore_loop')
          return
        }
        setError(undefined)
        if (pending.current?.key !== key || pending.current.token !== token) {
          pending.current = { key, token, result: reopenIde(target, proxyOrigin) }
        }
        const url = await pending.current.result
        if (!active) return
        if (getToken() !== token) {
          setError('ide.restore_failed')
          return
        }
        window.location.replace(url)
      } catch {
        if (active) setError('ide.restore_failed')
      }
    }
    void restore()
    return () => {
      active = false
    }
  }, [search, retry, proxyOrigin])

  return (
    <main className="flex min-h-screen items-center justify-center bg-base p-4">
      <section className="max-w-md space-y-4 rounded-xl border border-border bg-surface p-6 text-center">
        {!error && <Spinner size="lg" center />}
        <p role={error ? 'alert' : 'status'}>{t(error ?? 'ide.opening')}</p>
        {error && error !== 'ide.invalid_link' && (
          <Button
            className="min-h-11"
            data-testid="retry-ide-authorization"
            onClick={() => setRetry(value => value + 1)}
          >
            {t('common:actions.retry')}
          </Button>
        )}
      </section>
    </main>
  )
}
