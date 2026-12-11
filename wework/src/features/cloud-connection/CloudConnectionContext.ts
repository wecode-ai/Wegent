import { createContext } from 'react'
import type { User } from '@/types/api'
import type { CloudConnectionSnapshot } from './cloudConnectionStorage'

export interface CloudAuthorizationHandle {
  closed?: Promise<void>
  close?: () => Promise<void> | void
}

export type OpenCloudAuthorizationUrl = (
  url: string
) => Promise<CloudAuthorizationHandle | void> | CloudAuthorizationHandle | void

export interface CloudConnectionContextValue extends CloudConnectionSnapshot {
  isConnected: boolean
  /** Native restoration can still be pending after an error is reported. */
  readonly desktopRestorePending?: boolean
  serviceKey: string
  getTokenForAccount?: (apiBaseUrl: string | undefined, userId: number | undefined) => string | null
  connectWithAuthorization: (
    backendUrl: string,
    openAuthorizationUrl?: OpenCloudAuthorizationUrl,
    socketBaseUrlOverride?: string
  ) => Promise<User>
  refreshUser: () => Promise<User | null>
  disconnect: () => Promise<boolean>
}

export const DISCONNECTED_STATE: CloudConnectionSnapshot = {
  status: 'disconnected',
  credentialMode: null,
  token: null,
  tokenExpiresAt: null,
  user: null,
  connectedAt: null,
  error: null,
}

export const CloudConnectionContext = createContext<CloudConnectionContextValue | null>(null)
