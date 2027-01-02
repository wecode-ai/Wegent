import { useCallback, useEffect, useReducer, useRef, type RefObject } from 'react'
import { runtimeDeviceIndex } from '@/domain/deviceOrdering'
import { mergeRuntimeWorkForDevices } from '@/domain/work'
import {
  runtimeTaskKey,
  type RuntimeTaskLifecycleProjection,
  type WorkRead,
} from '@/domain/runtimeTaskLifecycle'
import type { LocalRuntime } from '@/services/localRuntime'
import type { RuntimeStream } from '@/services/runtimeStream'
import {
  beginMobileDiagnostic,
  recordMobileDiagnostic,
  recordMobileDiagnosticFailure,
} from '@/services/mobileDiagnostics'
import type {
  ConversationItem,
  DeviceInfo,
  RuntimeTaskAddress,
  RuntimeWorkListResponse,
} from '@/types/runtime'
import type { RuntimeFailureAction } from './useRuntimeFailures'
import { messageFrom } from './mobileRuntimeHelpers'

interface RuntimeWorkListOptions {
  local?: LocalRuntime
  stream: RuntimeStream
  workByDeviceRef: RefObject<Record<string, RuntimeWorkListResponse>>
  workRef: RefObject<RuntimeWorkListResponse>
  allDevicesSelectedRef: RefObject<boolean>
  currentAddressRef: RefObject<RuntimeTaskAddress | null>
  selectedDeviceIdRef: RefObject<string | null>
  devicesRef: RefObject<DeviceInfo[]>
  cloudConnectedRef: RefObject<boolean>
  workRequestRevisionRef: RefObject<Map<string, number>>
  observeRead: (deviceId: string) => number | undefined
  confirmRead: (deviceId: string, snapshot: number) => void
  confirmListedStop: (read: WorkRead, stopped?: RuntimeTaskAddress) => void
  lifecycle: RuntimeTaskLifecycleProjection
  setWork: (work: RuntimeWorkListResponse) => void
  setLoading: (loading: boolean) => void
  persistCache: () => Promise<void>
  publishTaskLifecycle: () => void
  reportFailure: (failure: Omit<RuntimeFailureAction, 'retrying'>) => void
  clearFailure: (id: string) => void
  emptyWork: RuntimeWorkListResponse
}

/** Owns request revisions, publication and failures for device work lists. */
export function useRuntimeWorkLists({
  local,
  stream,
  workByDeviceRef,
  workRef,
  allDevicesSelectedRef,
  currentAddressRef,
  selectedDeviceIdRef,
  devicesRef,
  cloudConnectedRef,
  workRequestRevisionRef,
  observeRead,
  confirmRead,
  confirmListedStop,
  lifecycle,
  setWork,
  setLoading,
  persistCache,
  publishTaskLifecycle,
  reportFailure,
  clearFailure,
  emptyWork: EMPTY_WORK,
}: RuntimeWorkListOptions) {
  const [, refreshOpenTask] = useReducer((version: number) => version + 1, 0)
  const publishedReads = useRef(new WeakMap<RuntimeWorkListResponse, number>())
  const pendingReads = useRef(
    new Map<string, { observation?: string | number; revision: number }>()
  )
  const nextWorkRevision = useCallback((deviceId: string) => {
    const next = (workRequestRevisionRef.current.get(deviceId) ?? 0) + 1
    workRequestRevisionRef.current.set(deviceId, next)
    return next
  }, [])

  const commitDeviceWork = useCallback(
    async (
      deviceId: string,
      nextWork: RuntimeWorkListResponse,
      read?: WorkRead,
      stopped?: RuntimeTaskAddress
    ) => {
      const current = currentAddressRef.current
      const hidden = !allDevicesSelectedRef.current && selectedDeviceIdRef.current !== deviceId
      const open = hidden && current?.deviceId === deviceId ? current : null
      const running = open && lifecycle.isRunning(runtimeTaskKey(open), undefined, open)
      const previous = workByDeviceRef.current[deviceId]
      if (read) lifecycle.recordWork(nextWork, read)
      else if (previous) lifecycle.copyWorkVersion(previous, nextWork)
      workByDeviceRef.current = { ...workByDeviceRef.current, [deviceId]: nextWork }
      if (allDevicesSelectedRef.current) {
        const merged = mergeRuntimeWorkForDevices(
          workByDeviceRef.current,
          devicesRef.current.map(device => device.device_id)
        )
        workRef.current = merged
        setWork(merged)
        if (read && lifecycle.syncWork(nextWork, read)) publishTaskLifecycle()
        setLoading(false)
      } else if (selectedDeviceIdRef.current === deviceId) {
        workRef.current = nextWork
        setWork(nextWork)
        if (read && lifecycle.syncWork(nextWork, read)) publishTaskLifecycle()
      } else if (read) {
        lifecycle.syncHiddenWork(nextWork, read)
        // An open conversation can outlive its sidebar. Leave the visible inventory intact.
        if (open && running !== lifecycle.isRunning(runtimeTaskKey(open), undefined, open))
          refreshOpenTask()
      }
      if (read) confirmListedStop(read, stopped)
      void persistCache().catch(cause =>
        recordMobileDiagnosticFailure('Failed to cache device work', cause)
      )
    },
    [confirmListedStop, currentAddressRef, lifecycle, persistCache, publishTaskLifecycle]
  )

  // Assistant discovery reads the same runtime.tasks.list payload. Only share a read
  // that did not race a sidebar request, local mutation or device change.
  const captureDeviceWork = useCallback(
    (deviceId: string) => {
      if (pendingReads.current.has(deviceId)) return
      const revision = workRequestRevisionRef.current.get(deviceId)
      const read = lifecycle.workVersion(deviceId)
      const previous = workByDeviceRef.current[deviceId]
      const devices = devicesRef.current
      const connection = local?.ownsDevice(deviceId) ? null : stream.getCloudConnection()
      const publish = (work: RuntimeWorkListResponse, snapshot: number) => {
        if (
          devices !== devicesRef.current ||
          (connection && (!connection.connected || connection !== stream.getCloudConnection()))
        )
          return
        const current = workByDeviceRef.current[deviceId]
        const latest = workRequestRevisionRef.current.get(deviceId)
        if (revision !== latest) {
          // A successful sidebar read started later. A failed or pending one cannot
          // validate the directory, nor can an unrelated lifecycle update.
          if (latest && current && publishedReads.current.get(current) === latest) {
            confirmRead(deviceId, snapshot)
            return 'superseded' as const
          }
          return
        }
        if (previous !== current) return
        confirmRead(deviceId, snapshot)
        void commitDeviceWork(deviceId, work, read)
        clearFailure(`work:${deviceId}`)
      }
      return { publish, onListed: read.onListed }
    },
    [
      clearFailure,
      commitDeviceWork,
      lifecycle,
      confirmRead,
      devicesRef,
      local,
      stream,
      workByDeviceRef,
      workRequestRevisionRef,
    ]
  )

  const reloadWork = useCallback(
    async function loadWork(
      requestedDeviceId?: string | null,
      observation?: string | number,
      stopped?: RuntimeTaskAddress
    ): Promise<RuntimeWorkListResponse> {
      const deviceId = requestedDeviceId ?? selectedDeviceIdRef.current
      if (!deviceId) return EMPTY_WORK
      const revision = nextWorkRevision(deviceId)
      const observed = observation ?? observeRead(deviceId)
      pendingReads.current.set(deviceId, { observation: observed, revision })
      const diagnostic = beginMobileDiagnostic(
        'work-publish',
        local?.ownsDevice(deviceId) ? 'phone' : 'cloud'
      )
      const deviceName = runtimeDeviceIndex(devicesRef.current).byId.get(deviceId)?.name
      if (selectedDeviceIdRef.current === deviceId) setLoading(!workByDeviceRef.current[deviceId])
      try {
        const read = lifecycle.workVersion(deviceId)
        const nextWork = read.onListed
          ? await stream.listWork(deviceId, deviceName, read.onListed)
          : await stream.listWork(deviceId, deviceName)
        if (
          workRequestRevisionRef.current.get(deviceId) !== revision ||
          !runtimeDeviceIndex(devicesRef.current).byId.has(deviceId)
        ) {
          diagnostic.cancel()
          return nextWork
        }
        diagnostic.step('commit-work-snapshot')
        publishedReads.current.set(nextWork, revision)
        if (typeof observed === 'number') confirmRead(deviceId, observed)
        await commitDeviceWork(deviceId, nextWork, read, stopped)
        clearFailure(`work:${deviceId}`)
        diagnostic.complete({ totalTasks: nextWork.totalTasks })
        return nextWork
      } catch (cause) {
        diagnostic.fail(cause)
        if (
          workRequestRevisionRef.current.get(deviceId) === revision &&
          runtimeDeviceIndex(devicesRef.current).byId.has(deviceId)
        ) {
          const phoneOwned = local?.ownsDevice(deviceId) ?? false
          reportFailure({
            id: `work:${deviceId}`,
            label: `${phoneOwned ? '本机' : (deviceName ?? '云设备')}会话列表`,
            phoneOwned,
            error: messageFrom(cause),
            retry: () => loadWork(deviceId),
          })
        }
        throw cause
      } finally {
        if (pendingReads.current.get(deviceId)?.revision === revision)
          pendingReads.current.delete(deviceId)
        if (
          workRequestRevisionRef.current.get(deviceId) === revision &&
          selectedDeviceIdRef.current === deviceId
        )
          setLoading(false)
      }
    },
    [
      commitDeviceWork,
      lifecycle,
      nextWorkRevision,
      stream,
      local,
      reportFailure,
      clearFailure,
      observeRead,
      confirmRead,
    ]
  )

  const reloadAllWork = useCallback(
    async (alreadyReadDeviceId?: string) => {
      const onlineDevices = devicesRef.current.filter(
        device =>
          device.status !== 'offline' &&
          device.device_id !== alreadyReadDeviceId &&
          (cloudConnectedRef.current || local?.ownsDevice(device.device_id))
      )
      const results = await Promise.allSettled(
        onlineDevices.map(device => reloadWork(device.device_id))
      )
      const failed = results.find(
        (result): result is PromiseRejectedResult => result.status === 'rejected'
      )
      if (failed) throw failed.reason
    },
    [reloadWork, local]
  )

  const loadMissingWork = useCallback(
    (item: ConversationItem) => {
      const { address, projectKey, inventorySnapshot, workspaceFromTask, unlistedInboxTask } = item
      const { deviceId } = address
      // Listed standalone tasks can also be newer than the sidebar.
      const confirmed =
        !!projectKey ||
        workspaceFromTask === 'lookup' ||
        (inventorySnapshot !== undefined && !unlistedInboxTask)
      // An inbox address or notification shares the device's first sidebar load.
      if (!confirmed && workByDeviceRef.current[deviceId]) return
      const observation = inventorySnapshot ?? address.taskId
      const pending = pendingReads.current.get(deviceId)
      if (
        pending &&
        (!confirmed ||
          pending.observation === observation ||
          (typeof pending.observation === 'number' &&
            typeof observation === 'number' &&
            pending.observation >= observation)) &&
        pending.revision === workRequestRevisionRef.current.get(deviceId)
      )
        return
      return reloadWork(deviceId, observation)
    },
    [reloadWork, workByDeviceRef, workRequestRevisionRef]
  )

  return { commitDeviceWork, captureDeviceWork, reloadWork, reloadAllWork, loadMissingWork }
}

export function useListDiagnostics(state: {
  cacheReady: boolean
  phoneState: string
  cloudConnected: boolean
  hasSelection: boolean
  snapshotReady: boolean
  loading: boolean
  devices: number
  conversations: number
  failures: number
}) {
  useEffect(() => {
    recordMobileDiagnostic('[MobileStartup] List prerequisites', state)
  }, [
    state.cacheReady,
    state.phoneState,
    state.cloudConnected,
    state.hasSelection,
    state.snapshotReady,
    state.loading,
    state.devices,
    state.conversations,
    state.failures,
  ])
}
