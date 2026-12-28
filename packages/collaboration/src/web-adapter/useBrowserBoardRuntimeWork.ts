import { useCallback, useMemo, useSyncExternalStore } from 'react'
import type { BoardTask } from '@wegent/chat-core'
import type { SharedWorkspaceRuntimeApi, WorkspaceTaskBinding } from '../ports/SharedWorkspaceApi'

type Client = NonNullable<SharedWorkspaceRuntimeApi['boardTasks']>
type Address = Pick<WorkspaceTaskBinding, 'deviceId' | 'taskId'>
type Device = {
  id: string
  values: Map<string, BoardTask | undefined>
  pending: Set<string>
  controller: AbortController
  reading: boolean
  retry?: ReturnType<typeof setTimeout>
}
const batchLimit = 128

// One queue entry per device. Take the next batch only when a slot opens so a
// large or slow inventory cannot occupy every slot or fragment after edits.
export function createBoardReader(client: Client) {
  const devices = new Map<string, Device>()
  const queue = new Set<Device>()
  const observers = new Map<string, Set<() => void>>()
  const addressKey = (device: string, task: string) => JSON.stringify([device, task])
  const errors = new Map<Device, string>()
  let active = 0
  let listener: (() => void) | undefined
  let filterKeys = new Set<string>()
  let lifetime: AbortController | undefined
  let frame: number | undefined
  let revision = 0
  function publish() {
    if (frame !== undefined) return
    const flush = () => {
      frame = undefined
      revision++
      listener?.()
    }
    if (revision === 0 || typeof requestAnimationFrame === 'undefined') flush()
    else frame = requestAnimationFrame(flush)
  }

  function enqueue(device: Device) {
    if (!device.reading && device.retry === undefined && device.pending.size) queue.add(device)
  }

  function invalidate(address?: Address) {
    if (address) {
      const device = devices.get(address.deviceId)
      if (!device?.values.has(address.taskId)) return
      device.pending.add(address.taskId)
      enqueue(device)
    } else {
      for (const device of devices.values()) {
        device.pending = new Set(device.values.keys())
        enqueue(device)
      }
    }
    pump()
  }

  function pump() {
    while (active < 4 && queue.size) {
      const device = queue.values().next().value!
      queue.delete(device)
      const ids: string[] = []
      for (const id of device.pending) {
        device.pending.delete(id)
        ids.push(id)
        if (ids.length === batchLimit) break
      }
      device.reading = true
      active++
      void read(device, ids)
    }
  }

  async function read(device: Device, ids: string[]) {
    const { signal } = device.controller
    try {
      const result = await client.read(device.id, ids, signal)
      if (signal.aborted) return
      let changed = !device.pending.size && errors.delete(device)
      const next = new Map(result.map(task => [task.taskId, task]))
      for (const id of ids) {
        if (!device.values.has(id) || device.pending.has(id)) continue
        const task = next.get(id)
        const old = device.values.get(id)
        if (old?.running === task?.running && standIn(old) === standIn(task)) continue
        device.values.set(id, task)
        const key = addressKey(device.id, id)
        observers.get(key)?.forEach(notify => notify())
        if (filterKeys.has(key)) changed = true
      }
      if (changed) publish()
    } catch (error) {
      if (signal.aborted) return
      errors.set(device, error instanceof Error ? error.message : String(error))
      for (const id of ids) {
        if (device.values.has(id)) device.pending.add(id)
      }
      publish()
      device.retry = setTimeout(() => {
        device.retry = undefined
        enqueue(device)
        pump()
      }, 15000)
    } finally {
      active--
      device.reading = false
      if (!signal.aborted) enqueue(device)
      pump()
    }
  }

  function remove(device: Device) {
    clearTimeout(device.retry)
    device.controller.abort()
    devices.delete(device.id)
    queue.delete(device)
    errors.delete(device)
    revision++
  }

  function reconcile(bindings: WorkspaceTaskBinding[], owner: number | null | undefined) {
    const wanted = new Map<string, Set<string>>()
    for (const { taskUserId, deviceId, taskId } of bindings) {
      if (!deviceId || !taskId || (owner !== undefined && (!owner || taskUserId !== owner)))
        continue
      let ids = wanted.get(deviceId)
      if (!ids) wanted.set(deviceId, (ids = new Set()))
      ids.add(taskId)
    }
    for (const device of devices.values()) {
      const ids = wanted.get(device.id)
      if (!ids) {
        remove(device)
        continue
      }
      for (const id of device.values.keys()) {
        if (ids.delete(id)) continue
        device.values.delete(id)
        device.pending.delete(id)
        revision++
      }
      if (!device.pending.size) {
        queue.delete(device)
        if (!device.reading && errors.delete(device)) {
          clearTimeout(device.retry)
          device.retry = undefined
          revision++
        }
      }
    }
    for (const [id, ids] of wanted) {
      if (!ids.size) continue
      let device = devices.get(id)
      if (!device) {
        device = {
          id,
          values: new Map(),
          pending: new Set(),
          controller: new AbortController(),
          reading: false,
        }
        devices.set(id, device)
      }
      for (const task of ids) {
        device.values.set(task, undefined)
        device.pending.add(task)
      }
      enqueue(device)
    }
  }

  function connect(signal: AbortSignal, delay = 1000) {
    void client
      .subscribe(address => {
        if (!signal.aborted) invalidate(address)
      })
      .then(
        stop => {
          if (signal.aborted) return stop()
          signal.addEventListener('abort', stop, { once: true })
          if (delay > 1000) invalidate()
        },
        () => {
          if (signal.aborted) return
          const timer = setTimeout(() => connect(signal, Math.min(delay * 2, 30000)), delay)
          signal.onabort = () => clearTimeout(timer)
        }
      )
  }

  function release() {
    lifetime?.abort()
    lifetime = undefined
    if (frame !== undefined) cancelAnimationFrame(frame)
    frame = undefined
    for (const device of devices.values()) remove(device)
  }

  return {
    watch(bindings: WorkspaceTaskBinding[], notify: () => void) {
      const keys = bindings.map(binding => addressKey(binding.deviceId, binding.taskId))
      for (const key of keys) {
        let watchers = observers.get(key)
        if (!watchers) observers.set(key, (watchers = new Set()))
        watchers.add(notify)
      }
      return () => {
        for (const key of keys) {
          const watchers = observers.get(key)
          watchers?.delete(notify)
          if (!watchers?.size) observers.delete(key)
        }
      }
    },
    snapshot: () => revision,
    error: () => errors.values().next().value ?? null,
    get({ deviceId, taskId }: Address) {
      return devices.get(deviceId)?.values.get(taskId)
    },
    observe(
      bindings: WorkspaceTaskBinding[],
      owner: number | null | undefined,
      notify: () => void,
      filterIssues?: Set<string>
    ) {
      listener = notify
      filterKeys = new Set(
        bindings
          .filter(
            binding => !filterIssues || (binding.issueId && filterIssues.has(binding.issueId))
          )
          .map(binding => addressKey(binding.deviceId, binding.taskId))
      )
      reconcile(bindings, owner)
      if (devices.size && !lifetime) {
        lifetime = new AbortController()
        connect(lifetime.signal)
      } else if (!devices.size && lifetime) release()
      pump()
      return () => {
        listener = undefined
        queueMicrotask(() => {
          if (!listener) release()
        })
      }
    },
  }
}
function standIn(task?: BoardTask) {
  return (
    (task?.runtimeHandle?.origin as { initiatedBy?: string } | undefined)?.initiatedBy ===
    'stand_in'
  )
}

const idle = () => 0
const noTask = () => undefined
export function useBrowserBoardRuntimeWork(
  runtime: SharedWorkspaceRuntimeApi | undefined,
  bindings: WorkspaceTaskBinding[],
  projectId: string,
  owner: number | null | undefined,
  filterIssues: Set<string>
) {
  const client = runtime?.boardTasks
  const { reader } = useMemo(
    () => ({ projectId, owner, reader: client && createBoardReader(client) }),
    [client, projectId, owner]
  )
  const subscribe = useCallback(
    (listener: () => void) =>
      reader?.observe(bindings, owner, listener, filterIssues) ?? (() => {}),
    [reader, bindings, owner, filterIssues]
  )
  const revision = useSyncExternalStore(subscribe, reader?.snapshot ?? idle, idle)
  const getTask = reader?.get ?? noTask
  return { revision, getTask, watch: reader?.watch, error: reader?.error() }
}
