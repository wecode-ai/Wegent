import { useSyncExternalStore } from 'react'
import type { LocalWorkspaceOpenerId } from './local-workspace-openers'

const storageKey = 'wework.workspace-opener-preferences'
const changedEvent = 'wework:workspace-opener-preferences-changed'
let cachedDisplayRaw: string | null | undefined
let cachedDisplayPreferences: WorkspaceOpenerDisplayPreferences = {
  displayOrder: [],
  hidden: [],
}
interface OpenerPreferences {
  global?: LocalWorkspaceOpenerId
  perPath?: Record<string, LocalWorkspaceOpenerId>
  displayOrder?: string[]
  hidden?: string[]
}

export interface WorkspaceOpenerDisplayPreferences {
  displayOrder: string[]
  hidden: string[]
}

function readPreferences(): OpenerPreferences {
  try {
    return JSON.parse(localStorage.getItem(storageKey) ?? '{}') ?? {}
  } catch {
    return {}
  }
}

export function getPreferredWorkspaceOpener(path?: string): LocalWorkspaceOpenerId | null {
  const preferences = readPreferences()
  const opener = preferences.perPath?.[path?.trim() ?? ''] ?? preferences.global
  return typeof opener === 'string' && opener.trim() ? opener : null
}

export function setPreferredWorkspaceOpener(path: string, opener: LocalWorkspaceOpenerId): void {
  const preferences = readPreferences()
  writePreferences({
    ...preferences,
    global: opener,
    perPath: { ...preferences.perPath, [path.trim()]: opener },
  })
}

export function getWorkspaceOpenerDisplayPreferences(): WorkspaceOpenerDisplayPreferences {
  let raw: string | null
  try {
    raw = localStorage.getItem(storageKey)
  } catch {
    return cachedDisplayPreferences
  }
  if (raw === cachedDisplayRaw) return cachedDisplayPreferences
  let preferences: OpenerPreferences = {}
  if (raw !== null) {
    try {
      const parsed: unknown = JSON.parse(raw)
      if (parsed && typeof parsed === 'object') preferences = parsed as OpenerPreferences
    } catch {
      preferences = {}
    }
  }
  cachedDisplayRaw = raw
  cachedDisplayPreferences = {
    displayOrder: stringArray(preferences.displayOrder),
    hidden: stringArray(preferences.hidden),
  }
  return cachedDisplayPreferences
}

export function setWorkspaceOpenerDisplayPreferences(
  preferences: WorkspaceOpenerDisplayPreferences
): boolean {
  return writePreferences({
    ...readPreferences(),
    displayOrder: stringArray(preferences.displayOrder),
    hidden: stringArray(preferences.hidden),
  })
}

export function resetWorkspaceOpenerDisplayPreferences(): boolean {
  const current = readPreferences()
  delete current.displayOrder
  delete current.hidden
  return writePreferences(current)
}

export function orderWorkspaceOpeners<T extends { id: string }>(
  openers: readonly T[],
  preferences: WorkspaceOpenerDisplayPreferences
): T[] {
  const available = new Map(openers.map(opener => [opener.id, opener]))
  const ordered = preferences.displayOrder.flatMap(id => {
    const opener = available.get(id)
    if (!opener) return []
    available.delete(id)
    return [opener]
  })
  return [...ordered, ...available.values()]
}

export function preserveUnavailableWorkspaceOpenerOrder(
  savedOrder: readonly string[],
  detectedOrder: readonly string[]
): string[] {
  const detected = new Set(detectedOrder)
  let detectedIndex = 0
  const nextOrder = savedOrder.map(id => {
    if (!detected.has(id)) return id
    return detectedOrder[detectedIndex++] ?? id
  })
  return [...nextOrder, ...detectedOrder.slice(detectedIndex)]
}

export function visibleWorkspaceOpeners<T extends { id: string }>(
  openers: readonly T[],
  preferences: WorkspaceOpenerDisplayPreferences
): T[] {
  const hidden = new Set(preferences.hidden)
  return orderWorkspaceOpeners(openers, preferences).filter(opener => !hidden.has(opener.id))
}

export function resolveWorkspaceOpener(
  available: readonly LocalWorkspaceOpenerId[],
  preferred: LocalWorkspaceOpenerId | null
): LocalWorkspaceOpenerId | null {
  return preferred && available.includes(preferred) ? preferred : (available[0] ?? null)
}

function subscribe(listener: () => void): () => void {
  window.addEventListener(changedEvent, listener)
  window.addEventListener('storage', listener)
  return () => {
    window.removeEventListener(changedEvent, listener)
    window.removeEventListener('storage', listener)
  }
}

export function usePreferredWorkspaceOpener(path?: string): LocalWorkspaceOpenerId | null {
  return useSyncExternalStore(
    subscribe,
    () => getPreferredWorkspaceOpener(path),
    () => null
  )
}

export function useWorkspaceOpenerDisplayPreferences(): WorkspaceOpenerDisplayPreferences {
  return useSyncExternalStore(subscribe, getWorkspaceOpenerDisplayPreferences, () => ({
    displayOrder: [],
    hidden: [],
  }))
}

function writePreferences(preferences: OpenerPreferences): boolean {
  try {
    localStorage.setItem(storageKey, JSON.stringify(preferences))
  } catch (error) {
    console.warn('Failed to save workspace opener preferences', error)
    return false
  }
  cachedDisplayRaw = undefined
  window.dispatchEvent(new Event(changedEvent))
  return true
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? [...new Set(value.filter((item): item is string => typeof item === 'string'))]
    : []
}
