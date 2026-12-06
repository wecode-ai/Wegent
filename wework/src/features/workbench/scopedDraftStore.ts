import { useCallback, useSyncExternalStore } from 'react'

interface DraftSnapshot {
  value: string
  revision: number
  replacement: number
}

const emptyDraft: DraftSnapshot = { value: '', revision: 0, replacement: 0 }
const DRAFT_STORAGE_PREFIX = 'wework.composerDrafts.v1'
const DRAFT_PERSIST_DELAY_MS = 250

type Listener = () => void

export interface ScopedDraftStoreOptions {
  storageScope?: string
}

function draftStorageKey(storageScope?: string): string | undefined {
  return storageScope ? `${DRAFT_STORAGE_PREFIX}:${encodeURIComponent(storageScope)}` : undefined
}

function readPersistedDrafts(key: string | undefined): Map<string, string> {
  if (!key) return new Map()
  try {
    const raw = localStorage.getItem(key)
    if (!raw) return new Map()
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return new Map()
    return new Map(
      Object.entries(parsed).filter(
        (entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1] !== ''
      )
    )
  } catch (error) {
    console.warn('[Wework] Ignoring unreadable composer draft storage:', error)
    return new Map()
  }
}

function persistDrafts(key: string | undefined, drafts: Map<string, string>): void {
  if (!key) return
  try {
    if (drafts.size === 0) localStorage.removeItem(key)
    else localStorage.setItem(key, JSON.stringify(Object.fromEntries(drafts)))
  } catch (error) {
    console.error('[Wework] Failed to persist composer drafts:', error)
  }
}

export function createScopedDraftStore(options: ScopedDraftStoreOptions = {}) {
  const storageKey = draftStorageKey(options.storageScope)
  const persistedDrafts = readPersistedDrafts(storageKey)
  const drafts = new Map(
    Array.from(persistedDrafts, ([scope, value]) => [scope, { value, revision: 0, replacement: 0 }])
  )
  const listenersByScope = new Map<string, Set<Listener>>()
  let persistTimeout: ReturnType<typeof setTimeout> | undefined
  const read = (scope: string) => drafts.get(scope) ?? emptyDraft
  const persistNow = () => {
    if (persistTimeout !== undefined) {
      clearTimeout(persistTimeout)
      persistTimeout = undefined
    }
    persistDrafts(storageKey, persistedDrafts)
  }
  const schedulePersist = (immediate = false) => {
    if (!storageKey) return
    if (persistTimeout !== undefined) clearTimeout(persistTimeout)
    if (immediate) {
      persistNow()
      return
    }
    persistTimeout = setTimeout(persistNow, DRAFT_PERSIST_DELAY_MS)
  }
  const setPersistedDraft = (scope: string, value: string) => {
    if (value) persistedDrafts.set(scope, value)
    else persistedDrafts.delete(scope)
  }
  const publish = (scope: string) => listenersByScope.get(scope)?.forEach(listener => listener())
  const pruneIfUnsubscribedEmpty = (scope: string) => {
    const current = drafts.get(scope)
    if (current && current.value === '' && !listenersByScope.has(scope)) {
      drafts.delete(scope)
    }
  }
  const recordDraft = (scope: string, value: string, replace: boolean, deferPersist = false) => {
    const previous = read(scope)
    if (value === previous.value && !replace) return false
    const alreadyScheduled = (persistedDrafts.get(scope) ?? '') === value
    if (value === '' && !listenersByScope.has(scope)) {
      drafts.delete(scope)
    } else {
      drafts.set(scope, {
        value,
        revision: previous.revision + 1,
        replacement: previous.replacement + Number(replace),
      })
    }
    setPersistedDraft(scope, value)
    if (!deferPersist && !alreadyScheduled) schedulePersist(value === '')
    return true
  }
  const update = (scope: string, value: string, replace: boolean, deferPersist = false) => {
    const changed = recordDraft(scope, value, replace, deferPersist)
    if (changed) publish(scope)
    return changed
  }
  return {
    read,
    write(scope: string, value: string) {
      update(scope, value, false)
    },
    replace(scope: string, value: string) {
      const changed = recordDraft(scope, value, true, true)
      schedulePersist(true)
      if (changed) publish(scope)
    },
    persistDraft(scope: string, value: string) {
      // The composer already renders the local edit. Record it for authoritative clears
      // without rerendering every subscriber before the coalesced update.
      recordDraft(scope, value, false)
    },
    flush() {
      persistNow()
    },
    restore(values: Record<string, string>) {
      const incoming = new Map(Object.entries(values))
      const scopes = new Set([...drafts.keys(), ...incoming.keys(), ...listenersByScope.keys()])
      // Make the entire handoff visible and flush once before notifying any composer.
      for (const scope of scopes) recordDraft(scope, incoming.get(scope) ?? '', true, true)
      persistNow()
      for (const scope of scopes) publish(scope)
    },
    exportInputs() {
      return Object.fromEntries(persistedDrafts)
    },
    subscribe(scope: string, listener: Listener) {
      const listeners = listenersByScope.get(scope) ?? new Set<Listener>()
      listenersByScope.set(scope, listeners)
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
        if (!listeners.size) {
          listenersByScope.delete(scope)
          pruneIfUnsubscribedEmpty(scope)
        }
      }
    },
  }
}

export type ScopedDraftStore = ReturnType<typeof createScopedDraftStore>

export function useScopedDraft(store: ScopedDraftStore, scope: string) {
  const subscribe = useCallback(
    (listener: Listener) => store.subscribe(scope, listener),
    [store, scope]
  )
  const read = useCallback(() => store.read(scope), [store, scope])
  return useSyncExternalStore(subscribe, read, read)
}
