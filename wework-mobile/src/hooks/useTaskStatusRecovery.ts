import { useEffect, useMemo, useRef } from 'react'
import { AppState } from 'react-native'
import type { IndexedConversation } from '@/domain/work'
import { runtimeTaskKey, type RuntimeTaskLifecycleProjection } from '@/domain/runtimeTaskLifecycle'
import { isPhoneLocalDeviceId } from '@/domain/phoneDeviceId'
import { recordMobileDiagnostic, recordMobileDiagnosticFailure } from '@/services/mobileDiagnostics'
import type { RuntimeApi } from '@/services/runtimeApi'
import type { RuntimeTaskAddress } from '@/types/runtime'

export function useTaskStatusRecovery(options: {
  watching: string | null
  lastActivity: React.RefObject<number>
  refreshGranted: (address: RuntimeTaskAddress) => Promise<unknown>
  inventoryDeviceId?: string
  runningKeys: ReadonlySet<string>
  tasks: ReadonlyMap<string, IndexedConversation>
  lifecycle: RuntimeTaskLifecycleProjection
  api: RuntimeApi
  identity: string | null
  currentAddress: React.RefObject<RuntimeTaskAddress | null>
  connected: () => boolean
  publish: () => void
  idle: (address: RuntimeTaskAddress) => void
  refresh: (address: RuntimeTaskAddress) => Promise<unknown>
}) {
  const { tasks, lifecycle, api, identity } = options
  const latest = useRef(options)
  latest.current = options
  const { runningKeys, inventoryDeviceId } = options
  const recovery = useMemo(() => {
    const waiting = new Set<string>()
    const reading = new Set<string>()
    const changed = new Set<string>()
    const trailing = new Set<string>()
    const deferred = new Map<string, ReturnType<typeof setTimeout>>()
    function cancelDeferred(key: string) {
      clearTimeout(deferred.get(key))
      deferred.delete(key)
    }
    let priority: (() => void) | undefined
    let controller = new AbortController()
    let dirty = false
    let publication: ReturnType<typeof setTimeout> | undefined
    async function check(
      address: RuntimeTaskAddress,
      key: string,
      silent: boolean,
      token: symbol,
      applied: () => void
    ) {
      const { signal } = controller
      const { currentAddress, connected } = latest.current
      const selected = currentAddress.current
      const visible = selected === address
      if (!isPhoneLocalDeviceId(address.deviceId) && !connected()) return
      const granted = address.projectSession || address.issueExecution
      if (granted && !silent) {
        if (visible) await latest.current.refreshGranted(selected)
        return
      }
      const apply = lifecycle.observeStatus(address, token)
      // Bound sessions must use their authorized transcript path, never the owner lookup.
      const task = granted
        ? await api.getTranscript(address, { limit: 1 })
        : await api.collaborationTask(address.deviceId, address.taskId, signal)
      if (
        signal.aborted ||
        (granted && selected !== currentAddress.current) ||
        task?.taskId !== address.taskId ||
        typeof task.running !== 'boolean' ||
        (!latest.current.tasks.has(key) && !(visible && selected === currentAddress.current))
      )
        return
      const wasRunning = lifecycle.isRunning(
        key,
        latest.current.tasks.get(key)?.task,
        latest.current.currentAddress.current
      )
      if (!apply(task.running, wasRunning)) return
      applied()
      recordMobileDiagnostic('[MobileRuntime] Task status corrected', () => ({
        running: task.running,
        visible: Boolean(visible),
        local: isPhoneLocalDeviceId(address.deviceId),
      }))
      dirty = true
      if (visible) flush()
      else if (publication === undefined) publication = setTimeout(flush, 0)
      if (!task.running) {
        if (selected && selected === currentAddress.current && visible)
          void latest.current.refresh(selected).catch(() => {})
        latest.current.idle(address)
      }
    }
    function flush() {
      clearTimeout(publication)
      publication = undefined
      if (!dirty || controller.signal.aborted) return
      dirty = false
      latest.current.publish()
    }
    function read(key: string, silent = false) {
      cancelDeferred(key)
      const repeated = trailing.delete(key)
      const selected = latest.current.currentAddress.current
      const address =
        selected && runtimeTaskKey(selected) === key
          ? selected
          : latest.current.tasks.get(key)?.item.address
      if (!address) return
      reading.add(key)
      let version = lifecycle.statusVersion(address)
      const token = Symbol()
      void check(address, key, silent, token, () => {
        version = lifecycle.statusVersion(address)
      })
        .catch(error => recordMobileDiagnosticFailure('Task status recovery failed', error))
        .finally(() => {
          lifecycle.finishStatus(address, token)
          reading.delete(key)
          if (
            changed.delete(key) &&
            !controller.signal.aborted &&
            version === lifecycle.statusVersion(address) &&
            lifecycle.isRunning(
              key,
              latest.current.tasks.get(key)?.task,
              latest.current.currentAddress.current
            )
          ) {
            trailing.add(key)
            if (!repeated) waiting.add(key)
            else
              deferred.set(
                key,
                setTimeout(() => {
                  deferred.delete(key)
                  if (version === lifecycle.statusVersion(address)) schedule(key)
                  if (!waiting.has(key)) trailing.delete(key)
                }, 1000)
              )
          }
          drain()
          if (!reading.size) flush()
        })
    }
    function drain() {
      if (controller.signal.aborted) return
      if (priority && reading.size < 2) {
        const next = priority
        priority = undefined
        next()
      }
      for (const key of waiting) {
        if (reading.size >= 2) break
        waiting.delete(key)
        read(key)
      }
    }
    function schedule(key: string) {
      const selected = latest.current.currentAddress.current
      if (
        controller.signal.aborted ||
        (!latest.current.tasks.has(key) && (!selected || runtimeTaskKey(selected) !== key))
      )
        return
      if (reading.has(key)) return
      waiting.add(key)
      drain()
    }
    return {
      start() {
        if (controller.signal.aborted) controller = new AbortController()
        const unsubscribe = lifecycle.subscribeRunning((key, running) => {
          if (running === false && trailing.delete(key)) {
            cancelDeferred(key)
            waiting.delete(key)
          }
        })
        return () => {
          unsubscribe()
          for (const key of deferred.keys()) cancelDeferred(key)
          trailing.clear()
          controller.abort()
          clearTimeout(publication)
          publication = undefined
          priority = undefined
          waiting.clear()
          changed.clear()
          dirty = false
        }
      },

      silent(key: string, resume: () => void) {
        if (reading.has(key) || waiting.has(key)) return
        if (reading.size < 2) read(key, true)
        else {
          priority = resume
          return true
        }
      },
      cancelSilent() {
        priority = undefined
      },
      notify(key: string) {
        if (deferred.has(key)) return
        if (reading.has(key)) changed.add(key)
        else schedule(key)
      },
      schedule,
    }
  }, [api, lifecycle, identity])
  useEffect(() => recovery.start(), [recovery])
  useEffect(
    () => lifecycle.trackRunningKeys(runningKeys, tasks, inventoryDeviceId),
    [lifecycle, inventoryDeviceId, runningKeys, tasks]
  )
  const reconcile = useMemo(
    () => (local?: boolean) => {
      const current = latest.current.currentAddress.current
      const selected = current && runtimeTaskKey(current)
      if (
        current &&
        selected &&
        (local === undefined || local === isPhoneLocalDeviceId(current.deviceId))
      )
        recovery.schedule(selected)
      for (const key of lifecycle.runningKeys(runningKeys, tasks, inventoryDeviceId)) {
        if (key === selected) continue
        const address = tasks.get(key)?.item.address
        if (address && (local === undefined || local === isPhoneLocalDeviceId(address.deviceId)))
          recovery.schedule(key)
      }
    },
    [lifecycle, inventoryDeviceId, runningKeys, tasks, recovery]
  )
  useEffect(() => {
    let previous = AppState.currentState
    const subscription = AppState.addEventListener('change', state => {
      if (state === 'active' && previous !== 'active') reconcile()
      previous = state
    })
    return () => subscription.remove()
  }, [reconcile])
  const { watching, lastActivity } = options
  useEffect(() => {
    if (!watching) return
    const initial = 30_000
    let interval = initial
    let timer: ReturnType<typeof setTimeout> | undefined
    let baseline = Date.now()
    function checkSilence() {
      timer = undefined
      if (!watching || latest.current.watching !== watching) return
      if (lastActivity.current > baseline) {
        baseline = lastActivity.current
        interval = initial
      }
      const remaining = baseline + interval - Date.now()
      if (remaining > 0) {
        timer = setTimeout(checkSilence, remaining)
        return
      }
      if (
        lifecycle.isRunning(
          watching,
          latest.current.tasks.get(watching)?.task,
          latest.current.currentAddress.current
        ) &&
        recovery.silent(watching, checkSilence)
      )
        return
      baseline = Date.now()
      interval = Math.min(interval * 2, 120_000)
      timer = setTimeout(checkSilence, interval)
    }
    function update(state: string) {
      clearTimeout(timer)
      recovery.cancelSilent()
      if (state !== 'active') return
      baseline = Date.now()
      interval = initial
      timer = setTimeout(checkSilence, initial)
    }
    update(AppState.currentState)
    const subscription = AppState.addEventListener('change', update)
    return () => {
      clearTimeout(timer)
      recovery.cancelSilent()
      subscription.remove()
    }
  }, [watching, recovery, lifecycle, lastActivity])
  return { reconcile, schedule: recovery.notify }
}
