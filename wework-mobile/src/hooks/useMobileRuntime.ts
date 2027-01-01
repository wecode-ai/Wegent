import { useTaskStatusRecovery } from './useTaskStatusRecovery'
import { isCloudModelType } from '../../../packages/chat-core/src/local-runtime-model'
import { createPendingSignals } from '@/domain/pendingSignals'
import { useMobileFollowUp } from './mobileFollowUp'
import { useProjectActions } from './useProjectActions'
import { worktreeWorkspaceDeviceId } from '../../../packages/chat-core/src/worktree-availability'
import { recordMobileDiagnosticFailure } from '@/services/mobileDiagnostics'
import * as Crypto from 'expo-crypto'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'

import { useComposerResources } from './useComposerResources'
import { predictionTurn } from '@/domain/replyPrediction'
import { withPhoneLocalDevice } from '@/domain/withPhoneLocalDevice'
import {
  mobileCreatableDevices,
  mobileOperableDevices,
  runtimeDeviceIndex,
  selectedOnlineDeviceId,
} from '@/domain/deviceOrdering'
import { attachmentFallbackMessage } from '@/domain/runtimeUserMessage'
import { isPhoneLocalDeviceId } from '@/domain/phoneDeviceId'
import { resolveMobileWorkspaceFileTarget } from '@/domain/mobileFileTarget'
import {
  RuntimeTaskLifecycleProjection,
  runtimeTaskKey,
  runtimeTranscriptKey,
  type RuntimeSendTransition,
  type WorkRead,
} from '@/domain/runtimeTaskLifecycle'
import { createConversationWorkspace } from '@/domain/runtimeConversationWorkspace'
import { conversationPinTarget } from '@/domain/conversationActions'
import {
  indexConversations,
  mergeRuntimeWorkForDevices,
  projectConversationStatus,
  projectWorkspaceKey,
  resolveWorkspaceSelection,
  runtimeWorkForDevices,
  type WorkspaceSelection,
} from '@/domain/work'
import type { RuntimeSessionConfig } from '@/services/backendConfig'
import { isReceiptDisconnect, isUndispatchedSend } from '@/services/mobileAbort'
import { userMessageIndices } from '@/domain/editableGuidance'
import type { RuntimeCacheSnapshot } from '@/services/runtimeCache'
import { useMobileRuntimeSession, type MobileLocalRuntimeOptions } from './useMobileRuntimeSession'
import { useMobileProjectCreation } from './useMobileProjectCreation'
import { useRuntimePermissionPreference } from './useRuntimePermissionPreference'
import { useMobileTranscript, type TranscriptRevocation } from './useMobileTranscript'
import { mobileModelTarget, useMobileModels } from './useMobileModels'
import { useRuntimeLifecycleEvents } from './useRuntimeLifecycleEvents'
import { useRuntimeDeviceRefresh } from './useRuntimeDeviceRefresh'
import { useListDiagnostics, useRuntimeWorkLists } from './useRuntimeWorkLists'
import { useRuntimeCloudConnection } from './useRuntimeCloudConnection'
import { useRuntimeCacheHydration } from './useRuntimeCacheHydration'
import { useRuntimeFailures } from './useRuntimeFailures'
import { useMobileUserInput } from './useMobileUserInput'
import { recordMobileTaskAddressRename } from '@/telemetry/taskIdentity'
import { clearMobileTaskOutcome, recordMobileTaskOutcome } from '@/telemetry/taskOutcome'
import { useConversationActions } from './useConversationActions'
import {
  runtimeTaskRunning,
  sameRuntimeAddress,
  createRuntimeTaskId,
  titleFrom,
  messageFrom,
} from './mobileRuntimeHelpers'
import type { MobileRuntimeState, NewConversationOptions } from './mobileRuntimeTypes'
export type { MobileRuntimeState, NewConversationOptions } from './mobileRuntimeTypes'
import type {
  ConversationItem,
  DeviceInfo,
  RuntimeDeviceWorkspace,
  RuntimeProjectRef,
  RuntimeTaskAddress,
  RuntimeWorkListResponse,
  UnifiedModel,
  RuntimeTranscriptResponse,
} from '@/types/runtime'

const EMPTY_WORK: RuntimeWorkListResponse = { projects: [], chats: [], totalTasks: 0 }
const DEVICE_UNAVAILABLE = '设备已不可用，请刷新设备列表'
type SubscriptionOwner = { revoked?: 'remote' | 'cache'; provisional?: boolean }

function selectionDeviceId(selection: WorkspaceSelection | null) {
  return selection && 'conversation' in selection
    ? selection.conversation.address.deviceId
    : worktreeWorkspaceDeviceId(selection?.workspace)
}

// Failed reads retain their own retry, shared by the conversation and the sidebar.
const readFailureRecorded = () => {}
export function useMobileRuntime(
  config: RuntimeSessionConfig | null,
  userId: number,
  localOptions?: MobileLocalRuntimeOptions,
  followUpPreference: 'queue' | 'guide' = 'queue'
): MobileRuntimeState {
  const deviceInventoryRef = useRef<DeviceInfo[]>([])
  const { api, stream, cache, local, cloudConnection, predictions } = useMobileRuntimeSession(
    config,
    userId,
    localOptions,
    deviceInventoryRef
  )
  const { failures, reportFailure, clearFailure, clearRemoteFailures, retryFailure } =
    useRuntimeFailures()
  const cloudConnectedRef = useRef(cloudConnection.connected)
  cloudConnectedRef.current = cloudConnection.connected
  const [hydratedCache, setHydratedCache] = useState<typeof cache | null>(null)
  const backendIdentity = config ? `${config.apiBaseUrl}\0${userId}` : null
  const cacheHydration = useMemo(() => ({ cache, ready: false }), [cache])
  const activeCache = useRef(cacheHydration)
  activeCache.current = cacheHydration
  const workByDeviceRef = useRef<Record<string, RuntimeWorkListResponse>>({})
  const lifecycle = useMemo(
    () => new RuntimeTaskLifecycleProjection(id => workByDeviceRef.current[id]),
    [api]
  )
  const [work, setWork] = useState(EMPTY_WORK)
  const workRef = useRef<RuntimeWorkListResponse>(EMPTY_WORK)
  const readRunning = useCallback(
    () => ({
      lifecycle,
      version: lifecycle.runningVersionFor(),
      byKey: lifecycle.snapshot(),
    }),
    [lifecycle]
  )
  const [published, setPublished] = useState(readRunning)
  const [devices, setDevices] = useState<DeviceInfo[]>([])
  const visibleDevices = useMemo(
    () =>
      cloudConnection.connected
        ? devices
        : devices.filter(device => local?.ownsDevice(device.device_id)),
    [devices, cloudConnection.connected, local, local?.status.deviceId, local?.status.accountScope]
  )
  // Hidden devices settle by key. Pick up their changes when a new inventory
  // becomes visible, without invalidating the unrelated sidebar's telemetry.
  const running = useMemo(
    () =>
      published.lifecycle === lifecycle && published.version === lifecycle.runningVersionFor()
        ? published
        : readRunning(),
    [work, visibleDevices, published, lifecycle, readRunning]
  )
  const taskRunningByKey = running.byKey
  const [currentAddress, setCurrentAddress] = useState<RuntimeTaskAddress | null>(null)
  const [currentTitle, setCurrentTitle] = useState('新会话')
  const {
    tasks,
    items,
    issueTasks,
    runningKeys,
    deviceId: inventoryDeviceId,
  } = indexConversations(work)
  const [workspaceSource, setWorkspaceSelection] = useState<WorkspaceSelection | null>(null)
  const verifiedSnapshots = useRef(new Map<string, number>())
  const [waitingFor, setWaitingFor] = useState<number>()
  const openRead = useRef<{
    source: { conversation: ConversationItem }
    checked: boolean
    directoryReads?: WeakMap<ConversationItem, () => 'superseded' | undefined>
  } | null>(null)
  const opened =
    workspaceSource && 'conversation' in workspaceSource ? workspaceSource.conversation : null
  // A matching task and project key alone cannot validate the project's current roots.
  const needsSnapshot =
    !!opened?.inventorySnapshot &&
    !opened.unlistedInboxTask &&
    waitingFor === opened.inventorySnapshot
  const workspaceSelection = useMemo(
    () => (needsSnapshot ? null : resolveWorkspaceSelection(workspaceSource, tasks)),
    [workspaceSource, tasks, needsSnapshot]
  )
  const workspaceChoice = workspaceSelection?.workspace ?? null
  const [selectedDeviceId, setSelectedDeviceId] = useState<string | null>(null)
  // Temporary list selection on disconnect must not retarget a project draft.
  const workspaceOwner = currentAddress?.deviceId ?? selectedDeviceId
  const selectedWorkspace =
    worktreeWorkspaceDeviceId(workspaceChoice) === workspaceOwner ||
    (currentAddress && workspaceChoice?.deviceId === currentAddress.deviceId)
      ? workspaceChoice
      : null
  const selectedProject = selectedWorkspace ? (workspaceSelection?.project ?? null) : null
  const [allDevicesSelected, setAllDevicesSelected] = useState(false)
  const [cloudModels, setCloudModels] = useState<UnifiedModel[]>([])
  const { onlineById, onlineDevices } = runtimeDeviceIndex(visibleDevices)
  const target = useMemo(
    () =>
      mobileModelTarget({
        address: currentAddress,
        devices: visibleDevices,
        selectedWorkspace,
        selectedDeviceId,
      }),
    [currentAddress, visibleDevices, selectedWorkspace, selectedDeviceId]
  )
  const permissionScope = useMemo(
    () =>
      target.permissionDeviceId
        ? JSON.stringify([
            // Keep the existing signed-out phone key across Backend account changes.
            target.isPhoneLocal ? null : backendIdentity,
            target.isPhoneLocal ? 'phone' : 'remote',
            target.permissionDeviceId,
          ])
        : null,
    [backendIdentity, target.permissionDeviceId, target.isPhoneLocal]
  )
  const permissionPreference = useRuntimePermissionPreference(permissionScope)
  const pendingSignals = useMemo(() => createPendingSignals(lifecycle), [cache, lifecycle])
  // A disconnect can temporarily switch from the preferred device to local work.
  const projectedLists = useMemo(
    () => new WeakMap<ConversationItem[], { version: number; rows: ConversationItem[] }>(),
    [lifecycle]
  )
  const conversations = useMemo(() => {
    const version = lifecycle.runningVersionFor(inventoryDeviceId)
    const cached = projectedLists.get(items)
    if (cached && cached.version >= version && cached.version <= running.version) return cached.rows
    const rows = projectConversationStatus(items, taskRunningByKey)
    if (running.version >= version) projectedLists.set(items, { version: running.version, rows })
    return rows
  }, [projectedLists, lifecycle, inventoryDeviceId, items, taskRunningByKey, running.version])
  const currentEntry = currentAddress ? tasks.get(runtimeTaskKey(currentAddress)) : undefined
  const currentTask = currentEntry?.task
  const deviceModels = useMobileModels(
    {
      api,
      devices,
      address: currentAddress,
      task: currentTask,
      selectedDeviceId,
      selectedWorkspace,
      cloudModels: cloudConnection.connected ? cloudModels : [],
      backendIdentity,
      local,
      permissionMode: permissionPreference.permissionMode,
      commandApproval: permissionPreference.commandApproval,
    },
    target
  )
  const { models, selectedModel, selectedModelOptions, loadLocalModels } = deviceModels
  const offlineModel =
    target.isPhoneLocal &&
    !cloudConnection.connected &&
    isCloudModelType(deviceModels.modelSelection?.modelType ?? deviceModels.explicitModelType)
  const modelSelection = offlineModel ? null : deviceModels.modelSelection
  const offlineHint = offlineModel ? '云端模型暂不可用，请切换到本机模型或等待云端恢复连接' : null
  const modelConnection = offlineModel ? failures.find(f => f.id === 'cloud-connection') : undefined
  const [loading, setLoading] = useState(true)
  const [sending, setSending] = useState(false)
  const [stoppingTaskKey, setStoppingTaskKey] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const connectionError = failures[0]?.error ?? null
  const unsubscribeRef = useRef<(() => void) | null>(null)
  const activeSubscription = useRef<SubscriptionOwner | null>(null)
  const currentAddressRef = useRef<RuntimeTaskAddress | null>(null)
  const workRequestRevisionRef = useRef(new Map<string, number>())
  const devicesRef = useRef<DeviceInfo[]>([])
  const modelsRef = useRef<UnifiedModel[]>([])
  const selectedDeviceIdRef = useRef<string | null>(null)
  // Automatic selections must not overwrite the user's preferred device.
  const preferredDeviceIdRef = useRef<string | null>(null)
  const selectionRevisionRef = useRef(0)
  const allDevicesSelectedRef = useRef(false)
  const stopRequestsRef = useRef(
    new Map<string, ReturnType<RuntimeTaskLifecycleProjection['observeStop']>>()
  )

  const tasksRef = useRef(tasks)
  tasksRef.current = tasks
  const transcriptRetry = useRef<(address: RuntimeTaskAddress) => Promise<unknown>>(async () => {})
  const revokeFollowUp = useRef<ReturnType<typeof useMobileFollowUp>['revoke'] | null>(null)
  const reportTranscriptFailure = useCallback(
    (
      error: string,
      address: RuntimeTaskAddress,
      page?: 'older' | 'revoked',
      retry?: () => Promise<unknown>
    ) => {
      const key = runtimeTranscriptKey(address)
      if (page === 'revoked') {
        revokeFollowUp.current?.(address)
        clearFailure(`transcript-older:${key}`)
      }
      const older = page === 'older'
      const phoneOwned = local?.ownsDevice(address.deviceId) ?? false
      const item = tasksRef.current.get(runtimeTaskKey(address))?.item
      const title =
        page !== 'revoked' && item && runtimeTranscriptKey(item.address) === key
          ? item.title
          : '历史消息'
      const id = `transcript${older ? '-older' : ''}:${key}`
      reportFailure({
        id,
        label: `${phoneOwned ? '本机' : '云设备'}会话 · ${title}${older ? ' · 更早消息' : ''}`,
        error,
        phoneOwned,
        ...(page === 'revoked' && { accessRevoked: true }),
        retry: retry ?? (() => transcriptRetry.current(address)),
      })
      if (retry) return () => clearFailure(id, retry)
    },
    [clearFailure, local, reportFailure]
  )

  const revokeSubscription = useCallback(
    (active: RuntimeTaskAddress, source: TranscriptRevocation) => {
      const owner = activeSubscription.current
      if (!owner || owner.revoked) return
      owner.revoked = source === 'remote' ? 'remote' : 'cache'
      unsubscribeRef.current?.()
      unsubscribeRef.current = null
      // A denied read records its own retry. A sibling read or a child RPC
      // can also clear the visible page, which needs a separate subscription.
      if (owner.provisional || source === 'removed') return
      if (source === 'remote' || runtimeTranscriptKey(active) !== runtimeTranscriptKey(source))
        reportTranscriptFailure(DEVICE_UNAVAILABLE, active, 'revoked')
    },
    [reportTranscriptFailure]
  )
  useLayoutEffect(() => {
    if (currentAddress && currentTask?.running) lifecycle.rememberCachedReply(currentAddress)
  }, [currentAddress, currentTask, lifecycle])
  const currentTaskRunning = currentAddress
    ? runtimeTaskRunning(currentAddress, tasks, lifecycle)
    : false
  const currentTaskStopping = currentAddress
    ? stoppingTaskKey === runtimeTaskKey(currentAddress)
    : false

  const publishTaskLifecycle = useCallback(() => {
    setPublished(readRunning())
  }, [readRunning])

  const clearStoppingTask = useCallback((address: RuntimeTaskAddress) => {
    const key = runtimeTaskKey(address)
    stopRequestsRef.current.delete(key)
    setStoppingTaskKey(current => (current === key ? null : current))
  }, [])

  const confirmListedStop = useCallback(
    (read: WorkRead, stopped?: RuntimeTaskAddress) => {
      if (!stopRequestsRef.current.size) return
      const current = currentAddressRef.current
      const confirm = (address: RuntimeTaskAddress) => {
        const key = runtimeTaskKey(address)
        const task = stopRequestsRef.current.get(key)?.(read)
        if (!task) return
        clearStoppingTask(address)
        if (!tasksRef.current.has(key)) pendingSignals.hiddenStop(address, task.status)
      }
      if (current?.deviceId === read.deviceId) confirm(current)
      if (stopped && !sameRuntimeAddress(current, stopped)) confirm(stopped)
    },
    [clearStoppingTask, pendingSignals]
  )

  const retryCatalog = useCallback(
    (address: RuntimeTaskAddress, commandExit = false) => {
      if (!local?.ownsDevice(address.deviceId)) return
      const stillNeeded = () =>
        local.status.state === 'running' &&
        !!localOptions?.models?.hasPendingCatalog(local, commandExit)
      if (stillNeeded()) void loadLocalModels(stillNeeded)
    },
    [local, localOptions?.models, loadLocalModels]
  )

  const observeTranscript = useCallback(
    (address: RuntimeTaskAddress, page?: 'older') => {
      const key = runtimeTranscriptKey(address)
      if (page === 'older') return () => clearFailure(`transcript-older:${key}`)
      const observation = lifecycle.transcriptRequested(address)
      return (transcript: RuntimeTranscriptResponse) => {
        clearFailure(`transcript:${key}`)
        // Keep the messages, but never turn an older history response into a status event.
        const current = currentAddressRef.current
        const running =
          lifecycle.newerListedStatus(address, observation.requestId) === undefined
            ? transcript.running
            : undefined
        const becameIdle =
          running === false &&
          lifecycle.isRunning(observation.key, tasksRef.current.get(observation.key)?.task, current)
        const projectionChanged =
          typeof running === 'boolean' && lifecycle.transcriptReceived(observation, running)
        if (running === true && projectionChanged) clearMobileTaskOutcome(address)
        if (projectionChanged) {
          publishTaskLifecycle()
          if (becameIdle) retryCatalog(address)
        }
        if (running === false && lifecycle.runningOverride(observation.key) === false)
          clearStoppingTask(address)
        if (transcript.title && current && runtimeTranscriptKey(current) === key)
          setCurrentTitle(transcript.title)
      }
    },
    [clearStoppingTask, lifecycle, publishTaskLifecycle, clearFailure, retryCatalog]
  )

  const {
    messages,
    loading: transcriptLoading,
    historyLoaded,
    beforeCursor,
    historyPrunedThrough,
    loadingMoreMessagesBefore,
    activate: activateTranscript,
    reset: resetTranscript,
    discardDraft,
    stageUserMessage,
    fail: failTranscript,
    rename: renameTranscript,
    dispatchMessages,
    dispatchToAddress,
    readEventScope,
    captureReceipt,
    readMessages,
    reloadTranscript,
    refreshConversation,
    refreshingConversation,
    loadMoreMessagesBefore,
    retainDevices: retainTranscriptDevices,
    revokeDevices,
    forget: forgetTranscript,
  } = useMobileTranscript(
    api,
    currentAddressRef,
    reportTranscriptFailure,
    observeTranscript,
    cache,
    revokeSubscription
  )

  const transcriptFailure = useMemo(() => {
    if (!currentAddress || !failures.length) return
    const id = `transcript:${runtimeTranscriptKey(currentAddress)}`
    return failures.find(item => item.id === id)
  }, [currentAddress, failures])

  const historyFailure = useMemo(() => {
    if (historyLoaded || messages.length || !transcriptFailure) return
    return {
      error: transcriptFailure.error,
      retrying: transcriptFailure.retrying,
      retry: () => retryFailure(transcriptFailure),
    }
  }, [transcriptFailure, historyLoaded, messages.length, retryFailure])

  useLayoutEffect(
    () => stream.subscribeAccessRevoked?.(id => revokeDevices(new Set([id]))),
    [stream, revokeDevices]
  )

  const confirmIdle = useCallback(
    async (address: RuntimeTaskAddress) => {
      const current = currentAddressRef.current
      if (
        !current ||
        runtimeTranscriptKey(current) !== runtimeTranscriptKey(address) ||
        activeSubscription.current?.revoked
      )
        return false
      const result = await reloadTranscript(address, 'manual')
      const key = runtimeTaskKey(address)
      return (
        result?.running === false &&
        !lifecycle.isRunning(key, tasksRef.current.get(key)?.task, currentAddressRef.current)
      )
    },
    [lifecycle, reloadTranscript]
  )
  const userInput = useMobileUserInput({
    pendingSignals,
    api,
    messages,
    currentAddress: currentAddressRef,
    readMessages,
    captureReceipt,
    confirmIdle,
    readTurn: address => {
      const key = runtimeTaskKey(address)
      return {
        running: lifecycle.isRunning(
          key,
          tasksRef.current.get(key)?.task,
          currentAddressRef.current
        ),
        subtaskId: lifecycle.activeSubtaskId(address),
      }
    },
    modelSelection,
    captureTurnStart: address => {
      const confirm = lifecycle.captureTurnStart(address)
      return () => {
        if (!confirm()) return
        clearMobileTaskOutcome(address)
        publishTaskLifecycle()
      }
    },
  })

  const persistCache = useCallback(() => {
    if (!activeCache.current.ready) return Promise.resolve()
    const snapshot: RuntimeCacheSnapshot = {
      allDevicesSelected: allDevicesSelectedRef.current,
      devices: deviceInventoryRef.current,
      models: modelsRef.current,
      selectedDeviceId: preferredDeviceIdRef.current,
      workByDevice: workByDeviceRef.current,
    }
    return activeCache.current.cache.write(snapshot)
  }, [])

  const publishSelectedDevice = useCallback(
    (deviceId: string | null, preferredDeviceId: string | null = deviceId) => {
      allDevicesSelectedRef.current = false
      setAllDevicesSelected(false)
      preferredDeviceIdRef.current = preferredDeviceId
      selectedDeviceIdRef.current = deviceId
      setSelectedDeviceId(deviceId)
      const nextWork = deviceId ? workByDeviceRef.current[deviceId] : undefined
      workRef.current = nextWork ?? EMPTY_WORK
      setWork(workRef.current)
      if (nextWork) setLoading(false)
      setWorkspaceSelection(current =>
        preferredDeviceId && selectionDeviceId(current) === preferredDeviceId ? current : null
      )
      void persistCache().catch(cause =>
        recordMobileDiagnosticFailure('Failed to cache selected device', cause)
      )
      return nextWork
    },
    [persistCache]
  )

  const publishAllDevices = useCallback(
    (retainConversation = false) => {
      preferredDeviceIdRef.current = null
      allDevicesSelectedRef.current = true
      setAllDevicesSelected(true)
      selectedDeviceIdRef.current = null
      setSelectedDeviceId(null)
      const nextWork = mergeRuntimeWorkForDevices(
        workByDeviceRef.current,
        devicesRef.current.map(device => device.device_id)
      )
      workRef.current = nextWork
      setWork(nextWork)
      setWorkspaceSelection(current =>
        retainConversation && current && 'conversation' in current ? current : null
      )
      void persistCache().catch(cause =>
        recordMobileDiagnosticFailure('Failed to cache all-device scope', cause)
      )
      return nextWork
    },
    [persistCache]
  )

  // Discovery or manual refresh can already be reading the requested inventory before
  // the selection effect runs. Only reads started after the open can satisfy it.
  const observeRead = useCallback((deviceId: string) => {
    const pending = openRead.current
    if (!pending) return
    const item = pending.source.conversation
    if (
      item.address.deviceId !== deviceId ||
      !sameRuntimeAddress(currentAddressRef.current, item.address)
    )
      return
    pending.checked = true
    return item.inventorySnapshot
  }, [])

  const confirmRead = useCallback((deviceId: string, snapshot: number) => {
    verifiedSnapshots.current.set(
      deviceId,
      Math.max(snapshot, verifiedSnapshots.current.get(deviceId) ?? 0)
    )
    if (openRead.current?.source.conversation.address.deviceId === deviceId)
      setWaitingFor(current => (current && current <= snapshot ? undefined : current))
  }, [])

  const { commitDeviceWork, captureDeviceWork, reloadWork, reloadAllWork, loadMissingWork } =
    useRuntimeWorkLists({
      currentAddressRef,
      local,
      stream,
      workByDeviceRef,
      workRef,
      allDevicesSelectedRef,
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
    })

  const lastActivity = useRef(0)
  const subscribe = useCallback(
    (address: RuntimeTaskAddress, waitForConnection = true, owner: SubscriptionOwner = {}) => {
      activeSubscription.current = owner
      const replaced = () => activeSubscription.current !== owner
      const accessRevoked = () => !replaced() && owner.revoked === 'remote'
      const current = () =>
        !owner.revoked && !replaced() && sameRuntimeAddress(currentAddressRef.current, address)
      const requireCurrent = () => {
        if (owner.revoked) throw new Error(DEVICE_UNAVAILABLE)
        if (!current()) throw new Error('会话已切换')
      }
      unsubscribeRef.current?.()
      unsubscribeRef.current = null
      const connection = stream.subscribe(
        address,
        event => {
          if (!current()) return
          lastActivity.current = Date.now()
          dispatchMessages({
            type: 'stream',
            event,
          })
        },
        () => current() && void reloadTranscript(address, 'reconnect').catch(readFailureRecorded),
        { waitForConnection }
      )
      const ready = connection.then(unsubscribe => {
        if (current()) unsubscribeRef.current = unsubscribe
        else unsubscribe()
      })
      return { ready, current, replaced, requireCurrent, accessRevoked }
    },
    [dispatchMessages, reloadTranscript, stream]
  )

  const subscribeAndRead = useCallback(
    async (
      address: RuntimeTaskAddress,
      waitForConnection = !stream.isAppDevice(address.deviceId)
    ) => {
      const { ready, current } = subscribe(address, waitForConnection)
      try {
        await ready
      } catch (cause) {
        if (current()) failTranscript(address, cause)
        return
      }
      if (current()) await reloadTranscript(address, 'subscribe').catch(readFailureRecorded)
    },
    [failTranscript, reloadTranscript, stream, subscribe]
  )

  transcriptRetry.current = async address => {
    const current = currentAddressRef.current
    if (
      current &&
      !unsubscribeRef.current &&
      runtimeTranscriptKey(current) === runtimeTranscriptKey(address)
    )
      return subscribeAndRead(current)
    await reloadTranscript(address)
  }

  const applyModels = useCallback((nextModels: UnifiedModel[]) => {
    modelsRef.current = nextModels
    setCloudModels(nextModels)
  }, [])

  const applyDevices = useCallback(
    (inventory: DeviceInfo[], accountChanged = false): string | null => {
      const currentInventory = withPhoneLocalDevice(inventory, local?.device())
      deviceInventoryRef.current = currentInventory
      api.clearPluginCatalogs()
      const operableDevices = mobileOperableDevices(currentInventory)
      const operableDeviceIds = operableDevices.map(device => device.device_id)
      const known = devicesRef.current.map(device => device.device_id)
      for (const device of currentInventory) {
        if (device.device_type === 'app' && device.execution_target_id)
          known.push(device.execution_target_id)
      }
      retainTranscriptDevices(operableDeviceIds, known, accountChanged)
      devicesRef.current = operableDevices
      workByDeviceRef.current = runtimeWorkForDevices(workByDeviceRef.current, operableDeviceIds)
      setDevices(operableDevices)
      const current = currentAddressRef.current
      if (current && !operableDeviceIds.includes(current.deviceId)) {
        unsubscribeRef.current?.()
        unsubscribeRef.current = null
        currentAddressRef.current = null
        setCurrentAddress(null)
        setWorkspaceSelection(null)
        resetTranscript()
      }
      if (allDevicesSelectedRef.current) {
        publishAllDevices(true)
        return null
      }
      const deviceId = selectedOnlineDeviceId(
        operableDevices.filter(
          device => cloudConnectedRef.current || local?.ownsDevice(device.device_id)
        ),
        preferredDeviceIdRef.current ?? selectedDeviceIdRef.current
      )
      if (deviceId !== selectedDeviceIdRef.current)
        publishSelectedDevice(deviceId, preferredDeviceIdRef.current)
      else
        void persistCache().catch(cause =>
          recordMobileDiagnosticFailure('Failed to cache devices', cause)
        )
      return deviceId
    },
    [
      api,
      local,
      persistCache,
      publishAllDevices,
      publishSelectedDevice,
      resetTranscript,
      retainTranscriptDevices,
    ]
  )

  const previousBackendIdentity = useRef(backendIdentity)
  useLayoutEffect(() => {
    if (previousBackendIdentity.current === backendIdentity) return
    previousBackendIdentity.current = backendIdentity
    if (!local?.ownsDevice(openRead.current?.source.conversation.address.deviceId))
      openRead.current = null
    if (!local?.ownsDevice(preferredDeviceIdRef.current ?? undefined))
      preferredDeviceIdRef.current = null
    setWorkspaceSelection(current =>
      local?.ownsDevice(selectionDeviceId(current) ?? undefined) ? current : null
    )
    clearRemoteFailures()
    const phoneId = local?.status.deviceId
    lifecycle.resetRemoteDevices(phoneId && local?.ownsDevice(phoneId) ? phoneId : undefined)
    for (const [deviceId, revision] of workRequestRevisionRef.current) {
      if (!local?.ownsDevice(deviceId)) {
        verifiedSnapshots.current.delete(deviceId)
        workRequestRevisionRef.current.set(deviceId, revision + 1)
      }
    }
    applyModels([])
    // Revoke the old account's remote view before paint, retaining phone-owned work.
    applyDevices([], true)
  }, [backendIdentity, applyModels, applyDevices, clearRemoteFailures, lifecycle, local])

  const onInitialCloudDevices = useCallback(
    (deviceId: string | null) => {
      if (allDevicesSelectedRef.current)
        void reloadAllWork(local?.status.deviceId ?? undefined).catch(readFailureRecorded)
      else if (deviceId && !local?.ownsDevice(deviceId))
        void reloadWork(deviceId).catch(readFailureRecorded)
    },
    [local, reloadAllWork, reloadWork]
  )
  const { refreshDevices: discover } = useRuntimeCloudConnection({
    api,
    stream,
    identity: backendIdentity,
    connection: cloudConnection,
    cacheReady: hydratedCache === cache,
    applyDevices,
    applyModels,
    onInitialDevices: onInitialCloudDevices,
    reportFailure,
    clearFailure,
  })
  const { refresh, refreshing, refreshDevices } = useRuntimeDeviceRefresh({
    discover,
    selectionRevision: selectionRevisionRef,
    connected: cloudConnection.connected,
    preferredDeviceId: preferredDeviceIdRef,
    publishSelectedDevice,
    setLoading,
    devices: devicesRef,
    local,
    backendIdentity,
    inventory: deviceInventoryRef,
    selectedDeviceId: selectedDeviceIdRef,
    allDevicesSelected: allDevicesSelectedRef,
    applyDevices,
    reloadWork,
    reloadAllWork,
  })

  useEffect(publishTaskLifecycle, [publishTaskLifecycle])

  const { followUp, onIdle, revoke, hasQueued } = useMobileFollowUp({
    confirmIdle,
    api,
    lifecycle,
    publish: publishTaskLifecycle,
    captureReceipt,
    address: currentAddress,
    current: currentAddressRef,
    task: currentTask,
    selection: modelSelection,
    preference: followUpPreference,
    running: currentTaskRunning,
    historyLoaded,
    accessRevoked: transcriptFailure?.accessRevoked,
    backendIdentity,
    ownsLocal: device => Boolean(local?.ownsDevice(device)),
    localScope: local?.accountScope,
    readMessages,
  })
  revokeFollowUp.current = revoke
  useLayoutEffect(
    () =>
      cache.subscribeRevocations(ids => {
        revoke(ids)
        for (const id of ids) lifecycle.revokeTurns(id)
      }),
    [cache, lifecycle, revoke]
  )

  const confirmedIdle = useCallback(
    (address: RuntimeTaskAddress) => {
      clearStoppingTask(address)
      onIdle(address)
      retryCatalog(address)
    },
    [clearStoppingTask, onIdle, retryCatalog]
  )

  const refreshAfterTurn = useCallback(
    (address: RuntimeTaskAddress) =>
      activeSubscription.current?.revoked
        ? Promise.resolve(null)
        : reloadTranscript(address, 'terminal'),
    [reloadTranscript]
  )

  const recovery = useTaskStatusRecovery({
    inventoryDeviceId,
    runningKeys,
    lastActivity,
    watching:
      currentAddress && currentTaskRunning && !transcriptFailure?.accessRevoked
        ? runtimeTaskKey(currentAddress)
        : null,
    tasks,
    lifecycle,
    api,
    identity: backendIdentity,
    currentAddress: currentAddressRef,
    connected: () => stream.getCloudConnection().connected,
    publish: publishTaskLifecycle,
    idle: confirmedIdle,
    refresh: refreshAfterTurn,
    refreshGranted: reloadTranscript,
  })
  useRuntimeLifecycleEvents({
    reconcile: recovery.reconcile,
    recoverTask: recovery.schedule,
    pendingSignals,
    hasQueued,
    onCommandExit: useCallback(
      (address: RuntimeTaskAddress) => retryCatalog(address, true),
      [retryCatalog]
    ),
    onIdle: confirmedIdle,
    readEventScope,
    stream,
    lifecycle,
    currentAddressRef,
    workByDeviceRef,
    setCurrentAddress,
    commitDeviceWork,
    publishTaskLifecycle,
    reloadTranscript: refreshAfterTurn,
  })

  const cacheRefs = useMemo(
    () => ({
      selectionRevisionRef,
      deviceInventoryRef,
      devicesRef,
      modelsRef,
      workByDeviceRef,
      selectedDeviceIdRef,
      currentAddressRef,
      workRef,
      allDevicesSelectedRef,
      cloudConnectedRef,
    }),
    []
  )
  useRuntimeCacheHydration({
    cache,
    cacheHydration,
    local,
    refs: cacheRefs,
    applyModels,
    setDevices,
    publishAllDevices,
    publishSelectedDevice,
    setError,
    setLoading,
    persistCache,
    lifecycle,
    publishTaskLifecycle,
    onHydrated: setHydratedCache,
  })

  useEffect(
    () => () => {
      unsubscribeRef.current?.()
      stream.dispose()
    },
    [stream]
  )

  const selectDevice = useCallback(
    (deviceId: string) => {
      selectionRevisionRef.current += 1
      if (
        !allDevicesSelectedRef.current &&
        deviceId === selectedDeviceIdRef.current &&
        deviceId === preferredDeviceIdRef.current
      )
        return
      publishSelectedDevice(deviceId)
      void reloadWork(deviceId).catch(readFailureRecorded)
    },
    [publishSelectedDevice, reloadWork]
  )

  const selectAllDevices = useCallback(() => {
    selectionRevisionRef.current += 1
    if (allDevicesSelectedRef.current) return
    const hasCachedWork = devicesRef.current.some(device =>
      Boolean(workByDeviceRef.current[device.device_id])
    )
    publishAllDevices()
    setLoading(!hasCachedWork)
    void reloadAllWork()
      .catch(readFailureRecorded)
      .finally(() => {
        if (allDevicesSelectedRef.current) setLoading(false)
      })
  }, [publishAllDevices, reloadAllWork])

  const selectConversationWorkspace = useCallback((item: ConversationItem) => {
    const { deviceId } = item.address
    // Resolve the row against the target inventory on render, after a device switch.
    const source = { conversation: item }
    openRead.current = { source, checked: false }
    const snapshot = item.inventorySnapshot
    setWaitingFor(
      snapshot && snapshot > (verifiedSnapshots.current.get(deviceId) ?? 0) ? snapshot : undefined
    )
    setWorkspaceSelection(source)
  }, [])

  const captureAssistantWork = useCallback<MobileRuntimeState['captureAssistantWork']>(
    deviceId => {
      const read = openRead.current
      const address = read?.source.conversation.address
      if (
        !read ||
        !address ||
        address.deviceId !== deviceId ||
        !sameRuntimeAddress(currentAddressRef.current, address)
      )
        return
      const captured = captureDeviceWork(deviceId)
      if (!captured) return
      const { publish, onListed } = captured
      return {
        taskId: address.taskId,
        onListed,
        record(item, work) {
          const snapshot = item.inventorySnapshot
          if (!snapshot || read !== openRead.current || !sameRuntimeAddress(address, item.address))
            return
          read.directoryReads ??= new WeakMap()
          read.directoryReads.set(item, () => publish(work, snapshot))
        },
      }
    },
    [captureDeviceWork]
  )

  // A new assistant directory observation can refer to the already subscribed task.
  const refreshActiveWorkspace = useCallback(
    (item: ConversationItem) => {
      const current = openRead.current?.source.conversation
      if (!item.inventorySnapshot || !sameRuntimeAddress(currentAddressRef.current, item.address))
        return
      if (
        current &&
        sameRuntimeAddress(current.address, item.address) &&
        (current.inventorySnapshot ?? 0) >= item.inventorySnapshot
      )
        return
      const result = openRead.current?.directoryReads?.get(item)?.()
      if (
        result === 'superseded' &&
        !resolveWorkspaceSelection({ conversation: item }, tasksRef.current)
      )
        return
      selectConversationWorkspace(item)
    },
    [selectConversationWorkspace]
  )

  const openConversation = useCallback(
    async (item: ConversationItem) => {
      selectionRevisionRef.current += 1
      setError(null)
      const current = currentAddressRef.current
      const resubscribing =
        !current || runtimeTranscriptKey(current) !== runtimeTranscriptKey(item.address)
      currentAddressRef.current = item.address
      setCurrentAddress(item.address)
      setCurrentTitle(activateTranscript(item.address, { resubscribing }) || item.title)
      const { deviceId } = item.address
      if (
        !allDevicesSelectedRef.current &&
        (deviceId !== selectedDeviceIdRef.current || deviceId !== preferredDeviceIdRef.current)
      ) {
        if (cloudConnectedRef.current || local?.ownsDevice(deviceId))
          publishSelectedDevice(deviceId)
        else preferredDeviceIdRef.current = deviceId
      }
      selectConversationWorkspace(item)
      await subscribeAndRead(item.address)
    },
    [
      activateTranscript,
      local,
      publishSelectedDevice,
      selectConversationWorkspace,
      subscribeAndRead,
    ]
  )

  // A report, pending item or linked task can be visible before the device list. Check once per open,
  // after the target device's index is visible, without delaying the subscription.
  useEffect(() => {
    const pending = openRead.current
    if (!opened || !pending || pending.source !== workspaceSource || pending.checked) return
    const { projectKey, inventorySnapshot, workspaceFromTask, address } = opened
    if (
      (!projectKey && !inventorySnapshot && !workspaceFromTask) ||
      !sameRuntimeAddress(currentAddressRef.current, address) ||
      !onlineById.has(address.deviceId)
    )
      return
    pending.checked = true
    if (!needsSnapshot && tasksRef.current.has(runtimeTaskKey(address))) return
    void loadMissingWork(opened)?.catch(readFailureRecorded)
  }, [workspaceSource, opened, needsSnapshot, onlineById, loadMissingWork])

  const startNewConversation = useCallback(
    (workspace?: RuntimeDeviceWorkspace, project?: RuntimeProjectRef) => {
      selectionRevisionRef.current += 1
      unsubscribeRef.current?.()
      unsubscribeRef.current = null
      currentAddressRef.current = null
      setCurrentAddress(null)
      setCurrentTitle(workspace?.label || '新会话')
      resetTranscript()
      setLoading(false)
      const deviceId =
        worktreeWorkspaceDeviceId(workspace) ??
        selectedOnlineDeviceId(
          mobileCreatableDevices(devicesRef.current),
          selectedDeviceIdRef.current
        )
      if (deviceId) {
        publishSelectedDevice(deviceId)
      }
      setWorkspaceSelection(workspace ? { workspace, project } : null)
    },
    [publishSelectedDevice, resetTranscript]
  )

  const usesPhoneCloudModel = target.isPhoneLocal && isCloudModelType(modelSelection?.modelType)
  const checkSendAccount = useMemo(
    () => (usesPhoneCloudModel ? api.captureBackendGuard() : undefined),
    [api, backendIdentity, usesPhoneCloudModel]
  )
  const send = useCallback(
    async (rawMessage: string, options?: NewConversationOptions): Promise<boolean> => {
      const trimmedMessage = rawMessage.trim()
      const hasAttachments = Boolean(options?.attachmentIds?.length || options?.attachments?.length)
      if (
        (!trimmedMessage && (!hasAttachments || options?.pursueGoal)) ||
        sending ||
        currentTaskRunning
      )
        return false
      if (offlineHint) {
        setError(offlineHint)
        return false
      }
      const message = trimmedMessage || attachmentFallbackMessage(options?.attachments)
      const displayTitle = titleFrom(
        trimmedMessage || options?.attachments?.[0]?.filename?.trim() || '图片消息'
      )
      const userMessageId = Crypto.randomUUID()
      let sendTransition: RuntimeSendTransition | null = null
      const selection = selectionRevisionRef.current
      const draftIsCurrent = () => {
        checkSendAccount?.()
        return selectionRevisionRef.current === selection && !currentAddressRef.current
      }
      let pendingCreation = !currentAddressRef.current
      let sendReceipt: ReturnType<typeof api.sendMessage> | undefined
      let provisionalAddress: RuntimeTaskAddress | null = null
      let subscription: ReturnType<typeof subscribe> | undefined
      const atDraftAddress = () =>
        provisionalAddress && sameRuntimeAddress(currentAddressRef.current, provisionalAddress)
      // Both send routes can lose the HTTP receipt after the subscription
      // already bound this exact prompt to a live or replayed native turn.
      const confirmedAfterDisconnect = (address: RuntimeTaskAddress, cause: unknown) => {
        if (!isReceiptDisconnect(cause) || !subscription?.current()) return false
        const rows = readMessages(address)
        const index = userMessageIndices.get(rows)?.position(userMessageId)
        const prompt = index === undefined ? undefined : rows[index]
        return prompt?.id === userMessageId && Boolean(prompt.turnId || prompt.subtaskId)
      }
      const delivery = stageUserMessage({
        type: 'optimistic-user',
        id: userMessageId,
        content: trimmedMessage,
        attachments: options?.attachments,
        createdAt: Date.now(),
      })
      setSending(true)
      setError(null)

      try {
        if (!selectedModel || !modelSelection) throw new Error('请选择可用模型')
        checkSendAccount?.()
        const initialGoal = options?.pursueGoal
          ? { objective: message, status: 'active' as const, tokenBudget: null }
          : undefined
        if (delivery) {
          const { address } = delivery
          if (address.deviceId !== deviceModels.deviceId)
            throw new Error('执行设备已切换，请重新发送')
          clearMobileTaskOutcome(address)
          sendTransition = lifecycle.sendRequested(address)
          publishTaskLifecycle()
          subscription = subscribe(address)
          await subscription.ready
          subscription.requireCurrent()
          checkSendAccount?.()
          sendReceipt = api.sendMessage(address, message, userMessageId, modelSelection, {
            attachmentIds: options?.attachmentIds,
            ...(isPhoneLocalDeviceId(address.deviceId)
              ? { localAttachments: options?.attachments }
              : {}),
            initialGoal,
          })
          try {
            const response = await sendReceipt
            if (response?.accepted === false) delivery.reject()
            if (!response?.accepted) throw new Error(response?.error || '发送未被执行器接受')
          } catch (cause) {
            if (!delivery.retained() || !confirmedAfterDisconnect(address, cause)) throw cause
          }
          delivery.accept()
          return true
        }

        const requestedDeviceId =
          worktreeWorkspaceDeviceId(selectedWorkspace) ??
          selectedOnlineDeviceId(mobileCreatableDevices(devicesRef.current), selectedDeviceId)
        if (!requestedDeviceId) throw new Error('没有可用的在线执行器')
        if (
          !mobileCreatableDevices(devicesRef.current).some(
            device => device.device_id === requestedDeviceId
          )
        ) {
          throw new Error('此设备当前不支持新建会话，请检查电脑端开关和版本')
        }
        if (requestedDeviceId !== deviceModels.deviceId)
          throw new Error('执行设备已切换，请重新发送')
        const deviceId = requestedDeviceId
        const taskId = createRuntimeTaskId()
        const standaloneChatWorkspace =
          !selectedWorkspace &&
          devicesRef.current.some(
            device => device.device_id === deviceId && device.device_type === 'app'
          )
        const workspacePath = selectedWorkspace
          ? selectedWorkspace.workspacePath
          : standaloneChatWorkspace
            ? undefined
            : await createConversationWorkspace(api, deviceId, message, taskId, draftIsCurrent)
        if (!draftIsCurrent()) return false
        provisionalAddress = {
          deviceId,
          taskId,
          runtime: 'codex',
          runtimeHandle: { modelSelection },
          workspacePath,
          workspaceKind:
            options?.executionMode === 'git_worktree'
              ? 'worktree'
              : (selectedWorkspace?.workspaceKind ?? 'chat'),
        }
        currentAddressRef.current = provisionalAddress
        setCurrentAddress(provisionalAddress)
        activateTranscript(provisionalAddress, { adoptDraft: true })
        setCurrentTitle(displayTitle)
        clearMobileTaskOutcome(provisionalAddress)
        sendTransition = lifecycle.sendRequested(provisionalAddress)
        publishTaskLifecycle()
        const draftOwner = { provisional: true }
        subscription = subscribe(provisionalAddress, true, draftOwner)
        await subscription.ready
        subscription.requireCurrent()

        // The executor checks the exact saved roots before writing the task.
        // Omit the name so this reference cannot update the project registry.
        const projectBinding =
          selectedProject?.source === 'local_project' &&
          selectedProject.key &&
          selectedWorkspace?.deviceId === deviceId &&
          selectedProject.roots?.[0]?.path === selectedWorkspace.workspacePath
            ? {
                runtimeProjectKey: selectedProject.key,
                runtimeWorkspaceRoots: selectedProject.roots.map(root => root.path),
              }
            : {}
        checkSendAccount?.()
        const creation = api.createConversation({
          schemaVersion: 2,
          deviceId,
          ...(workspacePath ? { workspacePath } : {}),
          ...projectBinding,
          ...(standaloneChatWorkspace ? { standaloneChatWorkspace: true } : {}),
          taskId,
          runtime: 'codex',
          message,
          clientUserMessageId: userMessageId,
          title: displayTitle,
          modelId: modelSelection.modelName,
          modelType: selectedModel.type,
          modelOptions: modelSelection.options ?? {},
          ...(options?.attachmentIds?.length ? { attachmentIds: options.attachmentIds } : {}),
          ...(isPhoneLocalDeviceId(deviceId) ? { localAttachments: options?.attachments } : {}),
          ...(initialGoal ? { initialGoal } : {}),
          ...(options?.executionMode === 'git_worktree'
            ? {
                execution: {
                  workspace: {
                    source: 'git_worktree',
                    ...(options.worktreeBranch?.trim()
                      ? { branch: options.worktreeBranch.trim() }
                      : {}),
                  },
                },
              }
            : {}),
        })
        let resolvedAddress = provisionalAddress
        try {
          const response = await creation
          if (!response?.accepted) throw new Error(response?.error || '新会话未被执行器接受')
          resolvedAddress = {
            ...provisionalAddress,
            taskId: response.taskId,
            workspacePath: response.workspacePath,
          }
        } catch (cause) {
          if (!confirmedAfterDisconnect(provisionalAddress, cause)) throw cause
        }
        pendingCreation = false
        draftOwner.provisional = false
        // Never restore revoked history or overwrite a reopened conversation with the same IDs.
        if (atDraftAddress() && !subscription.current()) return true
        if (resolvedAddress.taskId !== taskId) {
          renameTranscript(provisionalAddress, resolvedAddress)
          recordMobileTaskAddressRename(provisionalAddress, resolvedAddress)
          sendTransition = lifecycle.renameSend(sendTransition, resolvedAddress)
          publishTaskLifecycle()
        }
        // A completed history read can already be ready to save the accepted preview.
        dispatchToAddress(resolvedAddress, { type: 'user-delivered', id: userMessageId })
        if (subscription.current()) {
          currentAddressRef.current = resolvedAddress
          setCurrentAddress(resolvedAddress)
          activateTranscript(resolvedAddress, { createdFrom: provisionalAddress })
          if (resolvedAddress.taskId !== taskId) await subscribeAndRead(resolvedAddress, true)
        }
        lifecycle.finishSend(sendTransition)
        void reloadWork(resolvedAddress.deviceId).catch(readFailureRecorded)
        return true
      } catch (cause) {
        // Preserve uncertain deliveries until history or a stream event confirms them.
        if (!sendReceipt || isUndispatchedSend(cause)) delivery?.reject()
        if (pendingCreation && atDraftAddress() && subscription?.replaced()) return false
        if (!sendTransition && selectionRevisionRef.current !== selection) return false
        if (sendTransition && lifecycle.sendRejected(sendTransition)) {
          if (sendTransition.previousRunning !== true) {
            recordMobileTaskOutcome(sendTransition.address, 'runtime.task.failed')
            if (!sendTransition.hadPreviousRunning) {
              lifecycle.executorStopped(sendTransition.address)
            }
            publishTaskLifecycle()
          }
        }
        if (
          sendTransition &&
          (!currentAddressRef.current ||
            runtimeTranscriptKey(currentAddressRef.current) !==
              runtimeTranscriptKey(sendTransition.address))
        )
          return false
        if (delivery && (!delivery.retained() || (subscription && !subscription.current()))) {
          // Consent can be revoked before the send settles. Never recreate the cleared transcript.
          if (subscription?.accessRevoked()) setError(DEVICE_UNAVAILABLE)
          return false
        }
        if (pendingCreation && atDraftAddress()) {
          unsubscribeRef.current?.()
          unsubscribeRef.current = null
          currentAddressRef.current = null
          setCurrentAddress(null)
        }
        const messageText = messageFrom(cause)
        if (!pendingCreation)
          dispatchMessages({
            type: 'fail',
            id: `assistant-${currentAddressRef.current?.taskId ?? userMessageId}`,
            error: messageText,
          })
        setError(messageText)
        return false
      } finally {
        if (sendTransition) lifecycle.finishSend(sendTransition)
        if (pendingCreation) discardDraft(userMessageId, provisionalAddress)
        setSending(false)
      }
    },
    [
      api,
      checkSendAccount,
      activateTranscript,
      discardDraft,
      stageUserMessage,
      lifecycle,
      publishTaskLifecycle,
      subscribeAndRead,
      reloadWork,
      renameTranscript,
      selectedDeviceId,
      selectedModel,
      selectedModelOptions,
      offlineHint,
      modelSelection,
      deviceModels.deviceId,
      selectedWorkspace,
      selectedProject,
      sending,
      subscribe,
      stream,
      currentTaskRunning,
      readMessages,
      dispatchMessages,
      dispatchToAddress,
    ]
  )

  const stop = useCallback(async (): Promise<boolean> => {
    const address = currentAddressRef.current
    if (!address || !runtimeTaskRunning(address, tasksRef.current, lifecycle)) return false
    const key = runtimeTaskKey(address)
    if (stopRequestsRef.current.has(key)) return false

    const request = lifecycle.observeStop(address)
    stopRequestsRef.current.set(key, request)
    setStoppingTaskKey(key)
    setError(null)
    try {
      const response = await api.cancelTask(address)
      if (!response.accepted) throw new Error(response.error || '停止当前回复失败')
      if (stopRequestsRef.current.get(key) === request)
        void reloadWork(address.deviceId, undefined, address).catch(readFailureRecorded)
      return true
    } catch (cause) {
      if (stopRequestsRef.current.get(key) !== request) return false
      clearStoppingTask(address)
      setError(messageFrom(cause))
      return false
    }
  }, [api, clearStoppingTask, lifecycle, reloadWork])

  const resources = useComposerResources(
    api,
    local,
    currentAddress,
    selectedWorkspace,
    target.deviceId
  )

  const projectActions = useProjectActions({
    api,
    reloadWork,
    onRemoved: project => {
      const currentTasks = tasksRef.current
      setWorkspaceSelection(source => {
        const current = resolveWorkspaceSelection(source, currentTasks)
        if (!current?.project) return source
        const key = projectWorkspaceKey(current.project, current.workspace)
        return project.deviceWorkspaces.some(
          workspace => projectWorkspaceKey(project.project, workspace) === key
        )
          ? null
          : source
      })
    },
  })

  const createProject = useMobileProjectCreation({
    api,
    devices: devicesRef,
    selectedDeviceIdRef,
    selectionRevisionRef,
    workRef,
    publishSelectedDevice,
    reloadWork,
    startNewConversation,
    setLoading,
    setError,
  })

  const { device } = deviceModels
  const available =
    device &&
    device.status !== 'offline' &&
    (cloudConnection.connected || local?.ownsDevice(device.device_id))
  const turn =
    historyLoaded &&
    available &&
    !currentTaskRunning &&
    !sending &&
    !currentTaskStopping &&
    !currentTask?.interactionStatus
      ? predictionTurn(currentAddress, messages.at(-1))
      : null
  const replyPrediction = useMemo(
    () => (turn && currentAddress ? predictions(currentAddress, turn) : null),
    [turn, currentAddress, predictions]
  )
  const workByDevice = workByDeviceRef.current
  const listSnapshotReady = useMemo(() => {
    if (!allDevicesSelected) return Boolean(selectedDeviceId && workByDevice[selectedDeviceId])
    return (
      onlineDevices.length > 0 &&
      onlineDevices.every(device => Boolean(workByDevice[device.device_id]))
    )
  }, [allDevicesSelected, selectedDeviceId, onlineDevices, workByDevice])
  useListDiagnostics({
    cacheReady: hydratedCache === cache,
    phoneState: local?.status.state ?? 'unavailable',
    cloudConnected: cloudConnection.connected,
    hasSelection: Boolean(selectedDeviceId) || allDevicesSelected,
    snapshotReady: listSnapshotReady,
    loading,
    devices: visibleDevices.length,
    conversations: conversations.length,
    failures: failures.length,
  })
  const conversationActions = useConversationActions({
    api,
    tasks,
    currentAddress: currentAddressRef,
    reloadWork,
    setCurrentTitle,
    clearCurrentConversation: startNewConversation,
    forgetTranscript,
    setError,
    setConnectionError: readFailureRecorded,
  })
  const fileTarget = useMemo(
    () => resolveMobileWorkspaceFileTarget(currentAddress, work, selectedWorkspace),
    [currentAddress, work, selectedWorkspace]
  )

  return {
    ...conversationActions,
    api,
    pendingSignals,
    issueTasks,
    captureReceipt,
    subscribeRevocations: cache.subscribeRevocations,
    fileTarget,
    work,
    taskRunningByKey,
    devices: visibleDevices,
    cloudModels,
    listSnapshotReady,
    cloudConnected: cloudConnection.connected,
    failures,
    retryFailure,
    refreshDevices,
    conversations,
    currentPinTarget: conversationPinTarget(currentEntry?.item),
    messages,
    currentAddress,
    currentTitle,
    selectedWorkspace,
    selectedProject,
    workspacePending: needsSnapshot,
    refreshActiveWorkspace,
    captureAssistantWork,
    selectedDeviceId,
    allDevicesSelected,
    models,
    selectedModel,
    selectedModelOptions,
    ...permissionPreference,
    ...(target.isPhoneLocal
      ? { commandApproval: undefined, selectCommandApproval: undefined }
      : {}),
    loading,
    conversationLoading: transcriptLoading,
    historyLoaded,
    historyFailure,
    beforeCursor,
    historyPrunedThrough,
    loadingMoreMessagesBefore,
    refreshing,
    sending,
    running: currentTaskRunning,
    stopping: currentTaskStopping,
    error,
    connectionError,
    refresh,
    refreshConversation,
    refreshingConversation,
    loadMoreMessagesBefore,
    openConversation,
    startNewConversation,
    selectDevice,
    selectAllDevices,
    selectWorkspace: (workspace, project) => {
      selectionRevisionRef.current += 1
      const deviceId = worktreeWorkspaceDeviceId(workspace)
      if (
        deviceId &&
        (deviceId !== preferredDeviceIdRef.current || deviceId !== selectedDeviceIdRef.current)
      )
        publishSelectedDevice(deviceId)
      setWorkspaceSelection(workspace ? { workspace, project } : null)
    },
    selectModel: deviceModels.selectModel,
    loadModels: deviceModels.loadModels,
    loadLocalModels,
    modelsLoading: deviceModels.modelsLoading,
    modelsError: deviceModels.modelsError,
    modelConnectionIssue: offlineHint
      ? {
          error: offlineHint,
          retry: modelConnection ? () => retryFailure(modelConnection) : undefined,
        }
      : undefined,
    send,
    stop,
    respondToUserInput: userInput.respondToUserInput,
    skipUserInput: userInput.skipUserInput,
    ...resources,
    followUp,
    replyPrediction,
    createProject,
    ...projectActions,
    refreshWork: reloadWork,
    clearError: () => setError(null),
  }
}
