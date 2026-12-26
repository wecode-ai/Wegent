import { createContext, useContext, useSyncExternalStore } from 'react'
import type { WorkbenchPaneContextValue } from './workbenchContextTypes'
export type ProjectControlInput = Pick<
  WorkbenchPaneContextValue,
  | 'services'
  | 'createLocalRuntimeProject'
  | 'updateProjectName'
  | 'updateLocalRuntimeProject'
  | 'removeProject'
> & {
  experimental: boolean
  state: Pick<WorkbenchPaneContextValue['state'], 'devices' | 'user' | 'runtimeWork'>
}

// One account owns the request. Only the active surface supplies committed actions.
export function createProjectSource(ownershipKey: string) {
  let requested = false
  let input: ProjectControlInput | undefined
  let wake: (() => void) | undefined
  const listeners = new Set<() => void>()
  function current() {
    if (!input) throw new Error('Project inventory unavailable')
    return input
  }
  function ready() {
    return Boolean(input?.state.runtimeWork && input.state.devices.length)
  }
  function changed() {
    for (const listener of listeners) listener()
  }
  return {
    ownershipKey,
    current,
    async run<T>(operation: () => Promise<T>) {
      if (requested) throw new Error('Project service busy')
      requested = true
      changed()
      try {
        return await operation()
      } finally {
        requested = false
        changed()
      }
    },
    attach(next: ProjectControlInput) {
      input = next
      if (ready()) wake?.()
      return () => {
        if (input === next) input = undefined
      }
    },
    requested: () => requested,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    async prepare(expiresAt: number) {
      if (ready()) return
      if (wake) throw new Error('Project service busy')
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => {
            wake = undefined
            reject(new Error('Project inventory unavailable'))
          },
          Math.min(7500, expiresAt - Date.now())
        )
        wake = () => {
          clearTimeout(timer)
          wake = undefined
          resolve()
        }
      })
    },
  }
}
export const ProjectSource = createContext<ReturnType<typeof createProjectSource> | null>(null)
export const idle = () => false
const ignore = () => () => {}
export function useProjectProviderRequested(activeIframe: boolean) {
  const source = useContext(ProjectSource)
  return useSyncExternalStore(
    activeIframe && source ? source.subscribe : ignore,
    activeIframe && source ? source.requested : idle
  )
}
