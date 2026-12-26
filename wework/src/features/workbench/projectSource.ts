import { createContext, useContext, useSyncExternalStore } from 'react'
import { getLocalRuntimeStateDeviceId } from '@/lib/runtime-project-state'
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

const localDevices = new WeakMap<ProjectControlInput['state']['devices'], string | null>()
export function projectDeviceId(devices: ProjectControlInput['state']['devices']) {
  const cached = localDevices.get(devices)
  if (cached !== undefined) return cached
  const id = getLocalRuntimeStateDeviceId(devices)
  localDevices.set(devices, id)
  return id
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
  function ready(needsInventory: boolean) {
    return Boolean(
      input && (!needsInventory || input.state.runtimeWork) && projectDeviceId(input.state.devices)
    )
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
      wake?.()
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
    async prepare(expiresAt: number, needsInventory: boolean) {
      if (ready(needsInventory)) return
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
          if (!ready(needsInventory)) return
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
