import { createElement, type ComponentType } from 'react'
import {
  resolveRuntimeProviderExtension,
  type ManagedProviderKind,
  type ProviderAccountLoginSnapshot,
  type ProviderAccountSession,
} from '@/providers'
import { AntigravityLoginStatus } from './antigravity/AntigravityLoginStatus'

export { ProviderAccountButton } from './ProviderAccountButton'

export type ProviderKind = ManagedProviderKind

interface ProviderAccountStatusProps {
  kind?: ManagedProviderKind
  status: ProviderAccountLoginSnapshot
  session: ProviderAccountSession
}

const ACCOUNT_STATUS_COMPONENTS = new Map<
  string,
  ComponentType<{ status: ProviderAccountLoginSnapshot; session: ProviderAccountSession }>
>([['antigravity', AntigravityLoginStatus]])

export function ProviderAccountStatus({ kind, status, session }: ProviderAccountStatusProps) {
  const Component = kind
    ? ACCOUNT_STATUS_COMPONENTS.get(kind.toLowerCase())
    : ACCOUNT_STATUS_COMPONENTS.values().next().value
  return Component ? createElement(Component, { status, session }) : null
}

export function getProviderInstanceManager(runtime?: string | null) {
  return resolveRuntimeProviderExtension('instanceManagement', runtime)
}

export function createProviderAccountSession(kind?: ManagedProviderKind, runtime?: string | null) {
  return resolveRuntimeProviderExtension('accountAuth', runtime).createAccountSession(kind)
}
