import * as WebBrowser from 'expo-web-browser'
import { AppState } from 'react-native'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import {
  createAuthorizationSession,
  fetchCurrentUser,
  jwtExpiry,
  type WegentUser,
} from './authClient'
import {
  clearAuthSession,
  loadAuthSession,
  saveAuthSession,
  type CachedAuthSession,
} from './authSessionStore'
import { DeviceCredentialService } from './deviceCredentials'
import {
  checkBackendHealth,
  configuredBackendUrl,
  resolveBackendConfig,
  type BackendConfig,
  type RuntimeSessionConfig,
} from '@/services/backendConfig'
import { loadBackendAddress, saveBackendAddress } from '@/services/backendAddressStore'
import { beginMobileDiagnostic } from '@/services/mobileDiagnostics'

export type AuthStatus =
  'initializing' | 'unauthenticated' | 'authorizing' | 'authenticated' | 'error'

export interface WegentAuthState {
  status: AuthStatus
  config: RuntimeSessionConfig | null
  backend: BackendConfig | null
  backendUrl: string
  user: WegentUser | null
  error: string | null
  setBackendUrl: (value: string) => void
  login: () => Promise<void>
  cancelLogin: () => void
  logout: () => Promise<void>
  refresh: () => Promise<boolean>
}

const ACCESS_TOKEN_REFRESH_LEAD_MS = 5 * 60 * 1000
const MIN_REFRESH_DELAY_MS = 1000
const credentials = new DeviceCredentialService()

export function useWegentAuth(): WegentAuthState {
  const [backendInput, setBackendInput] = useState('')
  const [status, setStatus] = useState<AuthStatus>('initializing')
  const [backend, setBackend] = useState<BackendConfig | null>(null)
  const [accessToken, setAccessToken] = useState<string | null>(null)
  const [accessTokenExpiresAt, setAccessTokenExpiresAt] = useState<number | null>(null)
  const [user, setUser] = useState<WegentUser | null>(null)
  const [error, setError] = useState<string | null>(null)
  const loginPromise = useRef<Promise<void> | null>(null)
  const activeGeneration = useRef(0)
  const cancelLogin = useCallback(() => {
    if (!loginPromise.current) return
    activeGeneration.current += 1
    loginPromise.current = null
    WebBrowser.dismissBrowser()
    setStatus(current => (current === 'authenticated' ? current : 'unauthenticated'))
  }, [])

  const applyToken = useCallback(
    async (
      config: BackendConfig,
      token: string,
      generation: number,
      explicitExpiry?: number
    ): Promise<boolean> => {
      const currentUser = await fetchCurrentUser(config, token)
      if (activeGeneration.current !== generation) return false
      const session: CachedAuthSession = {
        backend: config,
        accessToken: token,
        accessTokenExpiresAt: explicitExpiry ?? jwtExpiry(token),
        user: currentUser,
      }
      await saveAuthSession(session)
      if (activeGeneration.current !== generation) return false
      setBackend(config)
      setAccessToken(token)
      setAccessTokenExpiresAt(session.accessTokenExpiresAt)
      setUser(currentUser)
      setError(null)
      setStatus('authenticated')
      return true
    },
    []
  )

  const refresh = useCallback(async (): Promise<boolean> => {
    if (!backend) return false
    const generation = activeGeneration.current
    try {
      const result = await credentials.refreshAccessToken(backend.apiBaseUrl)
      if (activeGeneration.current !== generation) return false
      return await applyToken(
        backend,
        result.accessToken,
        generation,
        result.expiresIn > 0 ? Date.now() + result.expiresIn * 1000 : undefined
      )
    } catch (cause) {
      if (activeGeneration.current !== generation) return false
      setError(messageFrom(cause))
      if (!accessToken || !user) {
        setAccessToken(null)
        setAccessTokenExpiresAt(null)
        setUser(null)
        setStatus('unauthenticated')
      }
      return false
    }
  }, [accessToken, applyToken, backend, user])

  useEffect(() => {
    const generation = activeGeneration.current
    const diagnostic = beginMobileDiagnostic('auth-restore', 'cloud')
    void (async () => {
      let cachedSession: CachedAuthSession | null = null
      try {
        diagnostic.step('read-backend-address-and-session')
        const [storedBackendUrl, storedSession] = await Promise.all([
          loadBackendAddress(),
          loadAuthSession(),
        ])
        const backendUrl =
          storedBackendUrl ?? configuredBackendUrl() ?? storedSession?.backend.backendUrl
        if (activeGeneration.current !== generation) return
        setBackendInput(backendUrl ?? '')
        if (!backendUrl) {
          setStatus('unauthenticated')
          diagnostic.complete()
          return
        }
        cachedSession =
          storedSession?.backend.backendUrl === backendUrl.replace(/\/+$/, '')
            ? storedSession
            : null
        if (cachedSession) {
          diagnostic.step('restore-cached-session')
          setBackend(cachedSession.backend)
          setAccessToken(cachedSession.accessToken)
          setAccessTokenExpiresAt(cachedSession.accessTokenExpiresAt)
          setUser(cachedSession.user)
          setStatus('authenticated')
        }
        diagnostic.step('resolve-backend-config')
        const config = await resolveBackendConfig(backendUrl)
        diagnostic.step('check-backend-health')
        await checkBackendHealth(config)
        if (activeGeneration.current !== generation) return
        setBackend(config)
        diagnostic.step('read-refresh-credential')
        if (!(await credentials.hasRefreshCredential(config.apiBaseUrl))) {
          if (!cachedSession) setStatus('unauthenticated')
          diagnostic.complete()
          return
        }
        diagnostic.step('refresh-session')
        const result = await credentials.refreshAccessToken(config.apiBaseUrl)
        if (activeGeneration.current !== generation) return
        diagnostic.step('fetch-user-and-persist-session')
        await applyToken(
          config,
          result.accessToken,
          generation,
          result.expiresIn > 0 ? Date.now() + result.expiresIn * 1000 : undefined
        )
        diagnostic.complete()
      } catch (cause) {
        diagnostic.fail(cause)
        if (activeGeneration.current !== generation) return
        setError(messageFrom(cause))
        if (!cachedSession) setStatus('error')
      } finally {
        diagnostic.cancel()
      }
    })()
    return () => diagnostic.cancel()
  }, [applyToken])

  const setBackendUrl = useCallback((value: string): void => {
    activeGeneration.current += 1
    setBackendInput(value)
    setBackend(null)
    setError(null)
    setStatus('unauthenticated')
  }, [])

  const login = useCallback((): Promise<void> => {
    if (loginPromise.current) return loginPromise.current
    const generation = activeGeneration.current + 1
    activeGeneration.current = generation
    const operation = (async () => {
      setStatus('authorizing')
      setError(null)
      const requestedBackend = backendInput.trim()
      if (!requestedBackend) throw new Error('请输入 Backend 地址')
      const config = await resolveBackendConfig(requestedBackend)
      if (activeGeneration.current !== generation) return
      await checkBackendHealth(config)
      if (activeGeneration.current !== generation) return
      await saveBackendAddress(config.backendUrl)
      if (activeGeneration.current !== generation) return
      setBackendInput(config.backendUrl)
      setBackend(config)
      const publicKey = await credentials.publicKey()
      if (activeGeneration.current !== generation) return
      const session = await createAuthorizationSession(config, publicKey)
      if (activeGeneration.current !== generation) return
      let browserError: unknown
      void WebBrowser.openBrowserAsync(session.authorize_url, {
        presentationStyle: WebBrowser.WebBrowserPresentationStyle.FULL_SCREEN,
        controlsColor: '#181818',
      }).catch(cause => {
        browserError = cause
      })

      const pollDelay = Math.max(500, session.poll_interval_seconds * 1000 || 2000)
      while (Date.now() < session.expires_at * 1000) {
        await delay(pollDelay)
        if (activeGeneration.current !== generation) return
        if (browserError != null) throw browserError
        const result = await credentials.claimAuthorization(
          {
            apiBaseUrl: config.apiBaseUrl,
            sessionId: session.session_id,
            pollToken: session.poll_token,
          },
          () => activeGeneration.current === generation
        )
        if (result.status === 'pending') continue
        if (result.status === 'declined') throw new Error('授权已取消')
        if (result.status === 'failed') throw new Error(result.error || '授权失败')
        if (!result.accessToken) throw new Error('授权没有返回 access token')
        if (activeGeneration.current !== generation) return
        WebBrowser.dismissBrowser()
        await applyToken(config, result.accessToken, generation)
        return
      }
      throw new Error('授权已超时，请重新登录')
    })()
      .catch(cause => {
        if (activeGeneration.current !== generation) return
        setStatus('error')
        setError(messageFrom(cause))
        throw cause
      })
      .finally(() => {
        if (loginPromise.current === operation) loginPromise.current = null
      })
    loginPromise.current = operation
    return operation
  }, [applyToken, backendInput])

  const logout = useCallback(async (): Promise<void> => {
    activeGeneration.current += 1
    WebBrowser.dismissBrowser()
    await Promise.all([credentials.clear(), clearAuthSession()])
    setAccessToken(null)
    setAccessTokenExpiresAt(null)
    setUser(null)
    setError(null)
    setStatus('unauthenticated')
  }, [])

  useEffect(() => {
    if (status !== 'authenticated' || !accessTokenExpiresAt) return
    const delayMs = Math.max(
      MIN_REFRESH_DELAY_MS,
      accessTokenExpiresAt - Date.now() - ACCESS_TOKEN_REFRESH_LEAD_MS
    )
    const timer = setTimeout(() => void refresh(), delayMs)
    return () => clearTimeout(timer)
  }, [accessTokenExpiresAt, refresh, status])

  useEffect(() => {
    const subscription = AppState.addEventListener('change', nextState => {
      if (
        nextState === 'active' &&
        status === 'authenticated' &&
        accessTokenExpiresAt !== null &&
        accessTokenExpiresAt - Date.now() <= ACCESS_TOKEN_REFRESH_LEAD_MS
      ) {
        void refresh()
      }
    })
    return () => subscription.remove()
  }, [accessTokenExpiresAt, refresh, status])

  const config = useMemo(
    () => (backend && accessToken ? { ...backend, accessToken } : null),
    [
      backend?.backendUrl,
      backend?.apiBaseUrl,
      backend?.socketBaseUrl,
      backend?.socketPath,
      backend?.webUrl,
      accessToken,
    ]
  )

  return {
    status,
    backend,
    backendUrl: backendInput,
    config,
    user,
    error,
    setBackendUrl,
    login,
    cancelLogin,
    logout,
    refresh,
  }
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function messageFrom(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}
