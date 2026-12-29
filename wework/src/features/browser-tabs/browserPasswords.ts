import { createAsyncResource } from '@wegent/chat-core/async-resource'
import { useSyncExternalStore } from 'react'
import type {
  AccountCursor,
  PasswordEvent,
  PasswordPrompt,
  PasswordReply,
  PasswordRequest,
} from '../../../electron/src/shared/browser-passwords'
export type {
  PasswordPrompt,
  PasswordRequest,
  PasswordReply,
  SavedAccount,
} from '../../../electron/src/shared/browser-passwords'

export const passwordPath = '/settings/browser/passwords'
declare global {
  interface Window {
    weworkBrowserPasswords?: {
      request: (request: PasswordRequest) => Promise<PasswordReply>
      subscribe: (listener: (event: PasswordEvent) => void) => () => void
    }
  }
}
export async function passwordRequest(request: PasswordRequest): Promise<PasswordReply> {
  try {
    return (await window.weworkBrowserPasswords?.request(request)) ?? { error: 'failed' }
  } catch {
    return { error: 'failed' }
  }
}

let search = ''
let after: AccountCursor | undefined
export function loadPasswords(term: string, next?: AccountCursor) {
  search = term.trim()
  after = next
  void vault.reload()
}
let requestSequence = 0
const resource = createAsyncResource(
  'browser/passwords',
  async signal => {
    const requestId = ++requestSequence
    const cancel = () => void passwordRequest({ action: 'cancel-search', requestId })
    signal.addEventListener('abort', cancel, { once: true })
    try {
      const { view } = await passwordRequest({ action: 'list', requestId, search, after })
      if (!view) throw new Error('Password manager unavailable')
      return view
    } finally {
      signal.removeEventListener('abort', cancel)
    }
  },
  { release: () => {}, refreshOnSubscribe: true }
)
export const vault = {
  ...resource,
  subscribe(listener: () => void) {
    if (!resource.hasSubscribers()) {
      search = ''
      after = undefined
      excludedAfter = undefined
    }
    return resource.subscribe(listener)
  },
}
let excludedAfter: string | undefined
export const exclusions = createAsyncResource(
  'browser/password-exclusions',
  async () => {
    const { excluded } = await passwordRequest({ action: 'excluded', after: excludedAfter })
    if (!excluded) throw new Error('Password exclusions unavailable')
    return excluded
  },
  { release: () => {} }
)
export function loadExclusions(cursor?: string) {
  excludedAfter = cursor
  void exclusions.reload()
}
const prompts = new Map<string, PasswordPrompt>()
const listeners = new Map<string, Set<() => void>>()
let unsubscribe: (() => void) | undefined
let epoch = 0
const changes = new Set<() => void>()

function connect() {
  unsubscribe ??= window.weworkBrowserPasswords?.subscribe(event => {
    if ('reset' in event) {
      epoch++
      prompts.clear()
      for (const group of listeners.values()) for (const listener of group) listener()
      search = ''
      after = undefined
      excludedAfter = undefined
      exclusions.update(() => undefined)
      vault.update(() => undefined)
      for (const listener of changes) listener()
      return
    }
    if ('exclusionsChanged' in event) {
      if (exclusions.hasSubscribers()) loadExclusions()
      return
    }
    if ('changed' in event) {
      if (event.preferences) vault.update(data => (data ? { ...data, ...event.preferences } : data))
      else if (vault.hasSubscribers()) loadPasswords(search)
      return
    }
    const label =
      'blocked' in event ? event.blocked : 'closed' in event ? event.closed : event.label
    if (!listeners.has(label)) return
    if ('closed' in event) prompts.delete(label)
    else if ('blocked' in event) prompts.set(label, { label, token: 'blocked', origin: '' })
    else prompts.set(label, event)
    for (const listener of listeners.get(label)!) listener()
  })
}
function disconnect() {
  if (listeners.size || changes.size) return
  unsubscribe?.()
  unsubscribe = undefined
}
function subscribeScope(callback: () => void) {
  changes.add(callback)
  connect()
  return () => {
    changes.delete(callback)
    disconnect()
  }
}
export function usePasswordScope() {
  return useSyncExternalStore(subscribeScope, () => epoch)
}
export function passwordChannel(label: string) {
  return {
    subscribe(callback: () => void) {
      let group = listeners.get(label)
      if (!group) {
        group = new Set()
        listeners.set(label, group)
      }
      group.add(callback)
      connect()
      return () => {
        group.delete(callback)
        if (!group.size) {
          listeners.delete(label)
          prompts.delete(label)
        }
        disconnect()
      }
    },
    snapshot: () => prompts.get(label),
  }
}
