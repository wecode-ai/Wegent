import { createContext } from 'react'
import type { SocketAccount } from '@wegent/chat-core'
import type { User } from '@/types/api'
import type { CloudConnectionSnapshot } from './cloudConnectionStorage'

export const CLOUD_AUTHORIZATION_EXPIRED = 'Authorization session expired or not found'

export interface CloudAuthorizationHandle {
  closed?: Promise<void>
  close?: () => Promise<void> | void
}

export type OpenCloudAuthorizationUrl = (
  url: string
) => Promise<CloudAuthorizationHandle | void> | CloudAuthorizationHandle | void

export interface ManagedPluginControls {
  items: { id: string; version: string; enabled: boolean }[]
  busy: boolean
  failed: boolean
  refresh: (change?: { id: string; enabled: boolean }) => void
}

export interface CloudConnectionContextValue extends CloudConnectionSnapshot {
  impersonate?: (userId: number) => Promise<void>
  impersonation?: { actorName: string; webSessionId: string; exit: () => void }
  managedPlugins?: ManagedPluginControls
  isConnected: boolean
  serviceKey: string
  accountSession?: SocketAccount
  getTokenForAccount?: (apiBaseUrl: string | undefined, userId: number | undefined) => string | null
  connectWithAuthorization: (
    backendUrl: string,
    openAuthorizationUrl?: OpenCloudAuthorizationUrl,
    socketBaseUrlOverride?: string
  ) => Promise<User>
  refreshUser: () => Promise<User | null>
  disconnect: () => void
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
