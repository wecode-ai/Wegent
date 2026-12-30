// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

'use client'

import { useCallback, useLayoutEffect, useRef } from 'react'
import { apiClient } from '@/apis/client'
import { useUser } from '@/features/common/UserContext'
import { useSessionToken } from '@/hooks/useSessionToken'

export function useConnectorScope() {
  const { user } = useUser()
  // Subscribe to cross-tab changes, but keep the token out of React keys.
  useSessionToken()
  const scope = apiClient.getCacheScope()
  return { key: JSON.stringify([user?.id, scope]), scope }
}

export function useCurrentConnectorScope(scope: unknown) {
  const mounted = useRef(false)
  useLayoutEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  // OAuth polling can reuse the scope it just verified.
  return useCallback(
    (currentScope: unknown = apiClient.getCacheScope()) =>
      mounted.current && scope === currentScope,
    [scope]
  )
}
