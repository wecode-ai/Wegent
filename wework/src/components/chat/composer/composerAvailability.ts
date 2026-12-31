import { createContext, useImperativeHandle, useState, useSyncExternalStore } from 'react'

// Observe only the decisions made by the mounted editor and toolbar. Text
// changes that leave an action available do not invalidate the workbench.
function createAvailability<T>() {
  let value: T | null = null
  const listeners = new Set<() => void>()
  return {
    report(next: T | null) {
      if (next === value) return
      value = next
      listeners.forEach(listener => listener())
    },
    read: () => value,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

export function useAvailability<T>(value: ReturnType<typeof createAvailability<T>>) {
  return useSyncExternalStore(value.subscribe, value.read, value.read)
}

// Keep requests on the mounted picker. Replacing a tool or a draft must not
// reopen a menu from the previous editor.
export function useMenuRequest<T>(
  menu?: ReturnType<typeof createAvailability<(anchor: T) => void>>
) {
  const [request, setRequest] = useState<{ signal: number; anchor: T }>()
  useImperativeHandle(
    menu?.report,
    () => (anchor: T) => setRequest(previous => ({ signal: (previous?.signal ?? 0) + 1, anchor })),
    []
  )
  return request
}

export function createComposerAvailability() {
  return {
    editor: createAvailability<'ordinary' | 'specialized' | 'permission' | 'configured'>(),
    canSend: createAvailability<boolean>(),
    models: createAvailability<() => void>(),
    tools: createAvailability<() => void>(),
    projects: createAvailability<(anchor: HTMLButtonElement) => void>(),
  }
}

export type ComposerAvailability = ReturnType<typeof createComposerAvailability>
export const ComposerAvailabilityContext = createContext<ComposerAvailability | null>(null)
