// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

'use client'

import { useEffect, useMemo } from 'react'
import {
  exitImpersonation,
  getSessionTokenSnapshot,
  hasBrowserImpersonationActor,
  isImpersonationChange,
  reloadAccount,
  sessionClaims,
} from '@/apis/user'
import { Button } from '@/components/ui/button'
import { useWeworkEmbedded } from '@/features/layout/hooks/useWeworkEmbedded'
import { useSessionToken } from '@/hooks/useSessionToken'
import { useTranslation } from '@/hooks/useTranslation'

export default function ImpersonationStatus() {
  const { t } = useTranslation('common')
  const token = useSessionToken()
  const embedded = useWeworkEmbedded()
  const claims = useMemo(() => sessionClaims(token), [token])

  useEffect(() => {
    // Drop the entire previous React tree and socket subscriptions in all tabs,
    // including a document restored from the browser's back-forward cache.
    const onStorage = (event: StorageEvent) => {
      if (event.storageArea !== localStorage) return
      if (event.key === 'auth_token' && isImpersonationChange(event.oldValue, event.newValue)) {
        reloadAccount()
      } else if (event.key === null && claims?.act) {
        reloadAccount()
      }
    }
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted && isImpersonationChange(token, getSessionTokenSnapshot()))
        reloadAccount()
    }
    window.addEventListener('storage', onStorage)
    window.addEventListener('pageshow', onPageShow)
    const timeout = claims?.act
      ? window.setTimeout(
          () => exitImpersonation(token),
          Math.max(0, claims.exp * 1000 - Date.now())
        )
      : undefined
    return () => {
      window.removeEventListener('storage', onStorage)
      window.removeEventListener('pageshow', onPageShow)
      window.clearTimeout(timeout)
    }
  }, [claims, token])

  // A switch made in the browser still needs its own return action. Only
  // switches made in the desktop shell keep the actor outside the webview.
  if (!claims?.act || (embedded && !hasBrowserImpersonationActor())) return null
  return (
    <div
      data-impersonating
      data-testid="impersonation-banner"
      role="status"
      className="sticky top-0 z-40 flex h-11 items-center justify-center gap-3 bg-primary px-3 text-sm text-white"
    >
      <span className="truncate" title={claims.sub}>
        {t('impersonation.active', { name: claims.sub })}
      </span>
      <span className="hidden max-w-[35%] truncate text-white/80 md:block">
        {t('impersonation.actor', { name: claims.act.sub })}
      </span>
      <Button
        variant="ghost"
        className="h-11 shrink-0 px-2 text-white underline underline-offset-2 hover:bg-white/15"
        data-testid="impersonation-exit"
        onClick={() => exitImpersonation(token)}
      >
        {t('impersonation.exit')}
      </Button>
    </div>
  )
}
