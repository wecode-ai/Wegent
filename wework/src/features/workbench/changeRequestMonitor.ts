import { dequal } from 'dequal'
import { supportsConnectionEvents } from '@/lib/device-capabilities'
import { useCallback, useSyncExternalStore } from 'react'
import {
  linkedChangeRequestTarget,
  observedChangeRequest,
  type TaskChangeRequestSnapshot,
  type TaskChangeRequestTarget,
} from '@/api/changeRequests'
import {
  outputAsRecord,
  parseGitRemote,
  resolveGitPushRemoteUrl,
  type DeviceCommandApi,
} from '@/api/environment'
import type {
  RuntimeDeviceWorkspace,
  DeviceInfo,
  RuntimeTaskSummary,
  RuntimeWorkListResponse,
} from '@/types/api'
import {
  changeRequestObservations,
  type ChangeRequestObservation,
} from './changeRequestObservations'
import {
  connectionObservationHealth,
  observationErrorCode,
  observationFailureState,
} from './resourceObservation'
import type { ChangeRequest } from '@/types/environment'
import {
  connectionEventSubscriptions,
  type ConnectionEventSubscription,
} from '@/lib/runtime-connection-events'
import { changeRequestObserverKey, ChangeRequestUiObserver } from './changeRequestUiObserver'
import { getLocalRuntimeSourceIdentity } from '@/lib/local-runtime-sidebar-identity'
import {
  getUnambiguousWorkbenchDeviceAliases,
  LOCAL_WORKBENCH_DEVICE_ALIAS,
} from '@/lib/workbench-device'

const CACHE_KEY = 'wework:change-request-snapshots:v3'
const OBSERVER_LEASE_RENEWAL_MS = 30_000
const MAX_CACHE_AGE_MS = 7 * 24 * 60 * 60 * 1000

interface BranchRemote {
  deviceId: string
  remoteUrl: string | null
  available: boolean
}

type ObservationRefreshResult =
  | { subscription: ConnectionEventSubscription; appliedToWatch?: boolean }
  | { error: string; lastCollectedAt: number }

type ObservationRefreshes = Map<string, Promise<ObservationRefreshResult>>
type ObserverReads = Map<
  string,
  { activation: object | undefined; pending: Promise<TaskChangeRequestSnapshot | null> }
>

interface LoadedSnapshot {
  snapshot: TaskChangeRequestSnapshot
  activation: object
}

interface CachedSnapshots {
  snapshots: Record<string, TaskChangeRequestSnapshot>
}

function targetKey(target: TaskChangeRequestTarget): string {
  return `${target.deviceId}\0${target.taskId}\0${target.workspacePath}\0${target.remoteUrl}\0${target.changeRequestUrl ?? target.branch}`
}

function gitInfoString(task: RuntimeTaskSummary, keys: string[]): string | null {
  if (!task.gitInfo || typeof task.gitInfo !== 'object') return null
  for (const key of keys) {
    const value = task.gitInfo[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return null
}

export function runtimeTaskChangeRequestTarget(
  workspace: RuntimeDeviceWorkspace,
  task: RuntimeTaskSummary
): TaskChangeRequestTarget | null {
  const branch = gitInfoString(task, [
    'currentBranch',
    'current_branch',
    'branch',
    'branchName',
    'branch_name',
  ])
  const remoteUrl =
    workspace.repoUrl || gitInfoString(task, ['originUrl', 'origin_url', 'repoUrl', 'repo_url'])
  const workspacePath = task.workspacePath || workspace.workspacePath
  if (!branch || !remoteUrl || !workspacePath) return null
  return {
    deviceId: workspace.deviceId,
    taskId: task.taskId,
    workspacePath,
    remoteUrl,
    branch,
  }
}

const ACTIVE_OBSERVATION_STATUSES = new Set(['preparing', 'armed', 'pending'])

interface ObservationIndex {
  byUrl: Map<string, ChangeRequestObservation[]>
  byGithubBranch: Map<string, ChangeRequestObservation[]>
}

const EMPTY_OBSERVATION_INDEX: ObservationIndex = {
  byUrl: new Map(),
  byGithubBranch: new Map(),
}

function buildObservationIndex(
  observations: readonly ChangeRequestObservation[],
  resolveDeviceId: (deviceId: string) => string
): ObservationIndex {
  if (!observations.length) return EMPTY_OBSERVATION_INDEX
  const byUrl = new Map<string, ChangeRequestObservation[]>()
  const byGithubBranch = new Map<string, ChangeRequestObservation[]>()
  for (const watch of observations) {
    if (!ACTIVE_OBSERVATION_STATUSES.has(watch.subscription.status)) continue
    const deviceId = resolveDeviceId(watch.deviceId)
    const urlKey = `${deviceId}\0${watch.url}`
    const urlBucket = byUrl.get(urlKey)
    if (urlBucket) urlBucket.push(watch)
    else byUrl.set(urlKey, [watch])

    const linked = linkedChangeRequestTarget(watch.deviceId, watch.url)
    const observedRemote = linked && parseGitRemote(linked.remoteUrl)
    if (!observedRemote || !Array.isArray(watch.subscription.resource_states)) continue
    const seenBranches = new Set<string>()
    for (const state of watch.subscription.resource_states) {
      if (
        state.kind !== 'change_request' ||
        state.topicId !== watch.url ||
        state.provider !== 'github'
      )
        continue
      const head = outputAsRecord(outputAsRecord(state.data)?.headRepository)
      if (typeof head?.nameWithOwner !== 'string') continue
      const headBranch = observedChangeRequest(state.provider, state.data, watch.url)?.headBranch
      if (!headBranch) continue
      const branchKey = `${deviceId}\0${observedRemote.host}\0${head.nameWithOwner.toLowerCase()}\0${headBranch}`
      if (seenBranches.has(branchKey)) continue
      seenBranches.add(branchKey)
      const branchBucket = byGithubBranch.get(branchKey)
      if (branchBucket) branchBucket.push(watch)
      else byGithubBranch.set(branchKey, [watch])
    }
  }
  return { byUrl, byGithubBranch }
}

function readCache(): Map<string, TaskChangeRequestSnapshot> {
  if (typeof window === 'undefined') return new Map()
  try {
    const parsed = JSON.parse(
      window.localStorage.getItem(CACHE_KEY) ?? 'null'
    ) as CachedSnapshots | null
    const now = Date.now()
    return new Map(
      Object.entries(parsed?.snapshots ?? {}).filter(([, snapshot]) => {
        const fetchedAt = Date.parse(snapshot.fetchedAt)
        return (
          Boolean(snapshot.sourceDeviceId) &&
          Number.isFinite(fetchedAt) &&
          now - fetchedAt <= MAX_CACHE_AGE_MS
        )
      })
    )
  } catch {
    return new Map()
  }
}

function writeCache(snapshots: Map<string, TaskChangeRequestSnapshot>): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(
      CACHE_KEY,
      JSON.stringify({ snapshots: Object.fromEntries(snapshots) } satisfies CachedSnapshots)
    )
  } catch (error) {
    console.warn('[Wework change requests] Failed to persist status cache', error)
  }
}

export class ChangeRequestMonitor {
  private readonly api: DeviceCommandApi
  private readonly snapshots = readCache()
  private readonly targets = new Map<
    string,
    { target: TaskChangeRequestTarget; references: number }
  >()
  private readonly branchRemotes = new Map<string, BranchRemote>()
  private readonly listeners = new Set<() => void>()
  private readonly targetListeners = new Map<string, Set<() => void>>()
  private changedSnapshots = new Set<string>()
  private publishRevision = 0
  private cacheDirty = false
  private readonly refreshes = new Map<
    boolean,
    { revision: number; complete: boolean; promise: Promise<void> }
  >()
  private readonly latestObservationRefreshes: ObservationRefreshes = new Map()
  private activeRefreshes = 0
  private leaseRenewalTimer: number | null = null
  private pendingTargets = new Set<string>()
  private targetRevision = 0
  private visibilityListener: (() => void) | null = null
  private connectionObservations: ChangeRequestObservation[] = []
  private observationIndex: ObservationIndex = EMPTY_OBSERVATION_INDEX
  private deviceAliases = new Map<string, string>()
  private eventProtocols = new Map<string, boolean>()
  private readonly uiObservers: ChangeRequestUiObserver

  constructor(api: DeviceCommandApi) {
    this.api = api
    this.uiObservers = new ChangeRequestUiObserver(api)
  }

  register(target: TaskChangeRequestTarget): () => void {
    const key = targetKey(target)
    const current = this.targets.get(key)
    this.targets.set(key, {
      target: current?.target ?? target,
      references: (current?.references ?? 0) + 1,
    })
    this.startLeaseRenewal()
    if (!current) {
      this.updateUiObserverDemand([target])
      this.targetRevision++
      this.scheduleRefresh(key)
    }
    return () => {
      const registered = this.targets.get(key)
      if (!registered) return
      if (registered.references > 1) {
        this.targets.set(key, { ...registered, references: registered.references - 1 })
      } else {
        this.targets.delete(key)
        this.pendingTargets.delete(key)
        this.branchRemotes.delete(key)
        this.uiObservers.updateDemand([[key, null]], deviceId =>
          this.supportsEventProtocol(deviceId)
        )
      }
      if (this.targets.size === 0) this.stopLeaseRenewal()
    }
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  subscribeTarget(target: TaskChangeRequestTarget, listener: () => void): () => void {
    const key = targetKey(target)
    const listeners = this.targetListeners.get(key) ?? new Set()
    this.targetListeners.set(key, listeners)
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
      if (!listeners.size) this.targetListeners.delete(key)
    }
  }

  private setSnapshot(key: string, snapshot: TaskChangeRequestSnapshot): void {
    if (dequal(this.snapshots.get(key), snapshot)) return
    this.snapshots.set(key, snapshot)
    this.cacheDirty = true
    this.changedSnapshots.add(key)
  }

  private deleteSnapshot(key: string): void {
    if (this.snapshots.delete(key)) {
      this.cacheDirty = true
      this.changedSnapshots.add(key)
    }
  }

  private publishSnapshots(): void {
    const changed = this.changedSnapshots
    if (!changed.size) return
    this.changedSnapshots = new Set()
    this.publishRevision++
    for (const key of changed) this.targetListeners.get(key)?.forEach(listener => listener())
    this.listeners.forEach(listener => listener())
  }

  private persistCache(): void {
    if (!this.cacheDirty) return
    writeCache(this.snapshots)
    this.cacheDirty = false
  }

  getSnapshot(target: TaskChangeRequestTarget): TaskChangeRequestSnapshot | null {
    const key = targetKey(target)
    const snapshot = this.snapshots.get(key)
    if (!snapshot) return null
    const resolvedDeviceId = this.resolvedDeviceId(target.deviceId)
    if (snapshot.sourceDeviceId !== resolvedDeviceId) return null
    if (target.changeRequestUrl) return snapshot
    const remote = this.branchRemotes.get(key)
    if (!remote) return snapshot.sourceRemoteUrl ? snapshot : null
    return remote.deviceId === resolvedDeviceId &&
      snapshot.sourceRemoteUrl === (remote.remoteUrl ?? undefined)
      ? snapshot
      : null
  }

  hasConfirmedTargetSnapshot(target: TaskChangeRequestTarget): boolean {
    const key = targetKey(target)
    const snapshot = this.snapshots.get(key)
    if (!snapshot) return false
    const resolvedDeviceId = this.resolvedDeviceId(target.deviceId)
    if (snapshot.sourceDeviceId !== resolvedDeviceId) return false
    if (target.changeRequestUrl) return true
    const remote = this.branchRemotes.get(key)
    return Boolean(
      remote?.available &&
      remote.deviceId === resolvedDeviceId &&
      snapshot.sourceRemoteUrl === (remote.remoteUrl ?? undefined)
    )
  }

  syncConnectionObservations(
    work: RuntimeWorkListResponse | null | undefined,
    devices: DeviceInfo[] = [],
    options: { preserveObservations?: boolean } = {}
  ): void {
    const aliases = getUnambiguousWorkbenchDeviceAliases(devices)
    const nativeDevices = devices.filter(device => {
      const identity = getLocalRuntimeSourceIdentity(device)
      return (
        device.device_type === 'local' &&
        identity?.provenance === 'local-ipc' &&
        Boolean(identity.runtimeInstanceId) &&
        device.device_id === identity.deviceId &&
        device.runtime_instance_id === identity.runtimeInstanceId
      )
    })
    if (nativeDevices.length === 1)
      aliases.set(LOCAL_WORKBENCH_DEVICE_ALIAS, nativeDevices[0].device_id)
    const protocols = new Map(
      devices.map(device => [device.device_id, supportsConnectionEvents(device)])
    )
    const protocolChanged = !dequal(protocols, this.eventProtocols)
    const aliasesChanged = !dequal(aliases, this.deviceAliases)
    const previous = this.connectionObservations
    const observationsChanged = !options.preserveObservations
    const next = observationsChanged ? changeRequestObservations(work) : previous
    if (!protocolChanged && !aliasesChanged && (!observationsChanged || dequal(next, previous)))
      return
    if (aliasesChanged) {
      for (const key of this.targetListeners.keys()) {
        const deviceId = key.slice(0, key.indexOf('\0'))
        if ((aliases.get(deviceId) ?? deviceId) !== this.resolvedDeviceId(deviceId))
          this.changedSnapshots.add(key)
      }
    }
    const changed = new Set<string>()
    for (const [key, { target }] of this.targets) {
      const nextDeviceId = aliases.get(target.deviceId) ?? target.deviceId
      if (this.resolvedDeviceId(target.deviceId) !== nextDeviceId) {
        this.branchRemotes.delete(key)
        if (
          nextDeviceId !== LOCAL_WORKBENCH_DEVICE_ALIAS &&
          this.snapshots.get(key)?.sourceDeviceId !== nextDeviceId
        ) {
          this.deleteSnapshot(key)
        }
        changed.add(key)
        this.targetRevision++
      }
    }
    const previousIndex = this.observationIndex
    if (observationsChanged) this.connectionObservations = structuredClone(next)
    this.deviceAliases = aliases
    this.eventProtocols = protocols
    this.observationIndex = buildObservationIndex(this.connectionObservations, deviceId =>
      this.resolvedDeviceId(deviceId)
    )
    const priorIndex = aliasesChanged
      ? buildObservationIndex(previous, deviceId => this.resolvedDeviceId(deviceId))
      : previousIndex
    this.synchronizeUiObservers()
    for (const { target } of this.targets.values()) {
      const watch = this.observationFor(target)
      const prior = this.observationFor(target, priorIndex)
      const snapshot = this.getSnapshot(target)
      const shared = this.sharedSnapshot(target, watch)
      if (shared) {
        this.setSnapshot(targetKey(target), shared)
      } else if (watch && snapshot) {
        this.setSnapshot(targetKey(target), {
          ...snapshot,
          observation: connectionObservationHealth(watch.subscription),
          resourceEvents: this.resourceEventsFor(target, watch.url, watch),
          stale: Boolean(watch.subscription.error_code) || snapshot.stale,
        })
      }
      if (
        (!shared &&
          watch &&
          watch.subscription.observed_events !== prior?.subscription.observed_events &&
          (watch.subscription.observed_events ?? 0) > 0) ||
        (!watch && prior) ||
        (!shared && watch && prior?.subscription.error_code && !watch.subscription.error_code)
      )
        changed.add(targetKey(target))
    }
    this.publishSnapshots()
    if (protocolChanged) void this.refresh()
    else if (changed.size) void this.refresh({ changed })
  }

  private observationFor(
    target: TaskChangeRequestTarget,
    index = this.observationIndex
  ): ChangeRequestObservation | undefined {
    if (!this.supportsEventProtocol(target.deviceId)) return undefined
    const resolved = this.observerTarget(target)
    if (!resolved) return undefined
    let candidates: ChangeRequestObservation[] | undefined
    if (target.changeRequestUrl) {
      candidates = index.byUrl.get(`${resolved.deviceId}\0${target.changeRequestUrl}`)
    } else {
      const remote = parseGitRemote(resolved.remoteUrl)
      if (!remote) return undefined
      candidates = index.byGithubBranch.get(
        `${resolved.deviceId}\0${remote.host}\0${remote.repoPath.toLowerCase()}\0${resolved.branch}`
      )
    }
    if (!candidates?.length) return undefined
    const own = candidates.filter(watch => watch.taskId === target.taskId)
    const selected = own.length ? own : candidates
    const profile = selected[0].subscription.source.profile
    for (let i = 1; i < selected.length; i++) {
      if (selected[i].subscription.source.profile !== profile) return undefined
    }
    let latest = selected[0]
    for (let i = 1; i < selected.length; i++) {
      if (
        (selected[i].subscription.last_collected_at ?? 0) >
        (latest.subscription.last_collected_at ?? 0)
      ) {
        latest = selected[i]
      }
    }
    return latest
  }

  private resolvedDeviceId(deviceId: string): string {
    return this.deviceAliases.get(deviceId) ?? deviceId
  }

  private sameDevice(left: string, right: string): boolean {
    return this.resolvedDeviceId(left) === this.resolvedDeviceId(right)
  }

  private resourceEventsFor(
    target: TaskChangeRequestTarget,
    url?: string,
    watch = this.observationFor(target)
  ) {
    return watch?.taskId === target.taskId
      ? watch.subscription.resource_events?.filter(event => event.topicId === url)
      : undefined
  }

  private sharedSnapshot(
    target: TaskChangeRequestTarget,
    watch = this.observationFor(target)
  ): TaskChangeRequestSnapshot | null {
    const states = watch?.subscription.resource_states
    if (!watch || !Array.isArray(states)) return null
    const provider =
      watch.subscription.source.providerId === '@wegent/dsh-connection-git/github'
        ? 'github'
        : 'gitlab'
    const state = states.find(
      state =>
        state?.kind === 'change_request' &&
        state.provider === provider &&
        state.topicId === watch.url &&
        Number.isFinite(Date.parse(state.observedAt))
    )
    if (!state) return null
    const changeRequest = observedChangeRequest(provider, state.data, watch.url)
    if (!changeRequest) return null
    return {
      target,
      sourceRemoteUrl: this.branchRemotes.get(targetKey(target))?.remoteUrl ?? undefined,
      sourceDeviceId: this.resolvedDeviceId(target.deviceId),
      changeRequest,
      provider,
      lookupState: 'found',
      fetchedAt: state.observedAt,
      stale: Boolean(watch.subscription.error_code || state.errorCode),
      error: watch.subscription.error_code ?? state.errorCode,
      observation: connectionObservationHealth(watch.subscription, state.errorCode ?? null),
      resourceEvents: this.resourceEventsFor(target, watch.url, watch),
    }
  }

  hasHandledChange(target: TaskChangeRequestTarget, request: ChangeRequest): boolean {
    if (!request.headSha || request.checks !== 'failure') return false
    return this.connectionObservations.some(
      watch =>
        watch.taskId === target.taskId &&
        this.sameDevice(watch.deviceId, target.deviceId) &&
        watch.url === request.url &&
        ['pending', 'resuming_goal', 'delivered'].includes(watch.subscription.status) &&
        watch.subscription.handled_events?.some(
          event =>
            event.topicId === request.url &&
            event.external?.headSha === request.headSha &&
            ['change_request_state', 'checks', 'check_run', 'pipeline'].includes(
              event.external?.objectKind ?? ''
            ) &&
            ['failure', 'failed', 'cancelled', 'timed_out', 'action_required'].includes(
              event.external?.conclusion ?? event.external?.status ?? ''
            )
        ) === true
    )
  }

  private async refreshObservations(
    targets: TaskChangeRequestTarget[],
    refreshed: ObservationRefreshes
  ): Promise<void> {
    if (!targets.length) return
    const groups = new Map<
      string,
      { watch: ChangeRequestObservation; targets: TaskChangeRequestTarget[] }
    >()
    for (const target of targets) {
      const watch = this.observationFor(target)
      if (!watch) continue
      const key = `${this.resolvedDeviceId(watch.deviceId)}\0${watch.subscription.observation_id ?? `${watch.taskId}/${watch.subscription.subscription_key}`}`
      const group = groups.get(key) ?? { watch, targets: [] }
      group.targets.push(target)
      groups.set(key, group)
    }
    await Promise.all(
      [...groups.entries()].map(async ([key, { watch, targets }]) => {
        const deviceId = this.resolvedDeviceId(watch.deviceId)
        let pending = refreshed.get(key)
        if (!pending) {
          pending = this.collectObservation(watch, deviceId)
          refreshed.set(key, pending)
          this.latestObservationRefreshes.set(key, pending)
        }
        let result = await pending
        // A branch may join a settled request after another refresh has started.
        // Project the latest result for this watch rather than replaying old health.
        while (this.latestObservationRefreshes.get(key) !== pending) {
          const latest = this.latestObservationRefreshes.get(key)
          if (!latest) return
          pending = latest
          result = await pending
        }
        if (this.resolvedDeviceId(watch.deviceId) !== deviceId) return
        if ('subscription' in result && !result.appliedToWatch) {
          result.appliedToWatch = true
          const subscription = result.subscription
          let updatedWatch = false
          for (const entry of this.connectionObservations) {
            if (!this.sameObservation(entry, watch)) continue
            if (
              (entry.subscription.last_collected_at ?? -1) > (subscription.last_collected_at ?? -1)
            )
              continue
            entry.subscription = {
              ...entry.subscription,
              resource_states: subscription.resource_states,
              last_collected_at: subscription.last_collected_at,
              error_code: subscription.error_code,
              refresh_pending: subscription.refresh_pending,
            }
            updatedWatch = true
          }
          if (updatedWatch) {
            this.observationIndex = buildObservationIndex(this.connectionObservations, id =>
              this.resolvedDeviceId(id)
            )
          }
        }
        for (const target of targets) {
          if (this.targets.get(targetKey(target))?.target !== target) continue
          const current = this.observationFor(target)
          if (!current || !this.sameObservation(current, watch)) continue
          const snapshot = this.sharedSnapshot(target, current) ?? this.getSnapshot(target)
          if (!snapshot) continue
          const error =
            'error' in result &&
            (current.subscription.last_collected_at ?? -1) <= result.lastCollectedAt
              ? result.error
              : null
          this.setSnapshot(
            targetKey(target),
            error
              ? {
                  ...snapshot,
                  stale: true,
                  error,
                  observation: {
                    state: observationFailureState(error),
                    transport: 'connection',
                    lastSuccessAt: snapshot.observation?.lastSuccessAt ?? null,
                    stale: true,
                    error,
                  },
                }
              : { ...snapshot, observation: connectionObservationHealth(current.subscription) }
          )
        }
      })
    )
    this.publishSnapshots()
  }

  private async collectObservation(
    watch: ChangeRequestObservation,
    deviceId: string
  ): Promise<ObservationRefreshResult> {
    const lastCollectedAt = watch.subscription.last_collected_at ?? -1
    try {
      const result = await this.api.executeCommand(deviceId, {
        command_key: 'connection_observation_refresh',
        args: [watch.taskId, watch.subscription.subscription_key],
      })
      const output = outputAsRecord(result.stdout)
      const subscription = connectionEventSubscriptions([output?.subscription])[0]
      if (
        !result.success ||
        !subscription ||
        subscription.subscription_key !== watch.subscription.subscription_key ||
        ['providerId', 'profile', 'kind', 'name'].some(
          field =>
            subscription.source[field as keyof typeof subscription.source] !==
            watch.subscription.source[field as keyof typeof watch.subscription.source]
        ) ||
        (watch.subscription.observation_id &&
          subscription.observation_id !== watch.subscription.observation_id)
      )
        throw new Error(result.error || 'connection_refresh_failed')
      return { subscription }
    } catch (failure) {
      return { error: observationErrorCode(failure), lastCollectedAt }
    }
  }

  private sameObservation(
    left: ChangeRequestObservation,
    right: ChangeRequestObservation
  ): boolean {
    return (
      this.sameDevice(left.deviceId, right.deviceId) &&
      (left.subscription.observation_id && right.subscription.observation_id
        ? left.subscription.observation_id === right.subscription.observation_id
        : left.taskId === right.taskId &&
          left.subscription.subscription_key === right.subscription.subscription_key)
    )
  }

  private observerTarget(target: TaskChangeRequestTarget): TaskChangeRequestTarget | null {
    const deviceId = this.resolvedDeviceId(target.deviceId)
    const remote = this.branchRemotes.get(targetKey(target))
    const remoteUrl = target.changeRequestUrl
      ? target.remoteUrl
      : remote?.deviceId === deviceId && remote.available
        ? remote.remoteUrl
        : null
    return remoteUrl ? { ...target, remoteUrl, deviceId } : null
  }

  private async refreshBranches(
    targets: TaskChangeRequestTarget[],
    options: { shareInflight?: boolean },
    refreshed: ObservationRefreshes
  ): Promise<void> {
    const groups = new Map<string, TaskChangeRequestTarget[]>()
    for (const target of targets) {
      const deviceId = this.deviceAliases.get(target.deviceId) ?? target.deviceId
      const key = JSON.stringify([deviceId, target.workspacePath, target.branch])
      const group = groups.get(key) ?? []
      group.push(target)
      groups.set(key, group)
    }
    const remaining = groups.values()
    const reads: ObserverReads = new Map()
    await Promise.all(
      Array.from({ length: Math.min(4, groups.size) }, async () => {
        for (const group of remaining) {
          let changed = false
          let remoteConfirmed = false
          const first = group[0]
          const deviceId = this.deviceAliases.get(first.deviceId) ?? first.deviceId
          let remoteUrl: string | null = null
          try {
            remoteUrl = await resolveGitPushRemoteUrl(
              this.api,
              deviceId,
              first.workspacePath,
              first.branch
            )
          } catch {
            // A failed local Git lookup must not query the configured clone origin.
          }
          for (const target of group) {
            const key = targetKey(target)
            if (
              this.targets.get(key)?.target !== target ||
              (this.deviceAliases.get(target.deviceId) ?? target.deviceId) !== deviceId
            )
              continue
            const previous = this.branchRemotes.get(key)
            const cached = this.snapshots.get(key)
            const sameDeviceSnapshot = cached?.sourceDeviceId === deviceId ? cached : undefined
            const lastRemote = sameDeviceSnapshot?.sourceRemoteUrl ?? previous?.remoteUrl ?? null
            const resolved = {
              deviceId,
              remoteUrl: remoteUrl ?? lastRemote,
              available: remoteUrl !== null,
            }
            if (
              previous?.deviceId === deviceId &&
              previous.remoteUrl === resolved.remoteUrl &&
              previous.available === resolved.available
            )
              continue
            const previousSnapshot = this.getSnapshot(target)
            this.branchRemotes.set(key, resolved)
            if (remoteUrl) {
              if (!sameDeviceSnapshot || sameDeviceSnapshot.sourceRemoteUrl !== remoteUrl)
                this.deleteSnapshot(key)
              else if (!previous?.available) remoteConfirmed = true
            } else {
              const host = parseGitRemote(lastRemote ?? target.remoteUrl)?.host ?? ''
              const provider = host.includes('github')
                ? 'github'
                : host.includes('gitlab')
                  ? 'gitlab'
                  : undefined
              const error = 'git_push_remote_unavailable'
              this.setSnapshot(key, {
                target,
                changeRequest: null,
                fetchedAt: new Date(0).toISOString(),
                ...sameDeviceSnapshot,
                sourceDeviceId: deviceId,
                sourceRemoteUrl: lastRemote ?? undefined,
                provider: sameDeviceSnapshot?.provider ?? provider,
                lookupState: 'error',
                stale: true,
                error,
                observation: {
                  state: 'error',
                  transport: 'connection',
                  lastSuccessAt: sameDeviceSnapshot?.observation?.lastSuccessAt ?? null,
                  stale: true,
                  error,
                },
              })
            }
            if (this.getSnapshot(target) !== previousSnapshot) {
              this.changedSnapshots.add(key)
              changed = true
            }
          }
          if (changed) this.publishSnapshots()
          const publishBeforeResolved = this.publishRevision
          await this.refreshResolved(group, options, refreshed, reads)
          if (remoteConfirmed && this.publishRevision === publishBeforeResolved) {
            this.listeners.forEach(listener => listener())
          }
        }
      })
    )
  }

  private supportsEventProtocol(deviceId: string): boolean {
    return (
      this.eventProtocols.get(deviceId) ??
      this.eventProtocols.get(this.deviceAliases.get(deviceId) ?? deviceId) ??
      false
    )
  }

  private desiredUiObserver(target: TaskChangeRequestTarget): TaskChangeRequestTarget | null {
    return this.supportsEventProtocol(target.deviceId) && !this.observationFor(target)
      ? this.observerTarget(target)
      : null
  }

  private updateUiObserverDemand(targets: TaskChangeRequestTarget[]): void {
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') {
      this.synchronizeUiObservers()
      return
    }
    this.uiObservers.updateDemand(
      targets.map(target => [targetKey(target), this.desiredUiObserver(target)] as const),
      deviceId => this.supportsEventProtocol(deviceId)
    )
  }

  private synchronizeUiObservers(): void {
    const visible = typeof document === 'undefined' || document.visibilityState === 'visible'
    const desired = new Map<string, TaskChangeRequestTarget>()
    if (visible) {
      for (const [key, { target }] of this.targets) {
        const resolved = this.desiredUiObserver(target)
        if (resolved) desired.set(key, resolved)
      }
    }
    this.uiObservers.synchronize(desired, deviceId => this.supportsEventProtocol(deviceId))
  }

  private async loadVisibleTargets(
    targets: TaskChangeRequestTarget[],
    force: boolean,
    reads: ObserverReads
  ): Promise<LoadedSnapshot[]> {
    const grouped = new Map<string, TaskChangeRequestTarget[]>()
    for (const target of targets) {
      if (!this.supportsEventProtocol(target.deviceId)) continue
      const resolved = this.observerTarget(target)
      if (!resolved) continue
      const key = changeRequestObserverKey(resolved)
      const group = grouped.get(key) ?? []
      group.push(target)
      grouped.set(key, group)
    }
    const groups = [...grouped.values()]
    const results: LoadedSnapshot[] = []
    for (let offset = 0; offset < groups.length; offset += 4) {
      const batch = await Promise.all(
        groups.slice(offset, offset + 4).map(async group => {
          const resolved = this.observerTarget(group[0])
          if (!resolved) return []
          const key = changeRequestObserverKey(resolved)
          const activation = this.uiObservers.activationIdentity(resolved)
          let read = reads.get(key)
          if (!read || !activation || read.activation !== activation) {
            const pending = this.uiObservers.read(resolved, force)
            read = { activation: this.uiObservers.activationIdentity(resolved), pending }
            reads.set(key, read)
          }
          const result = await read.pending
          const activationAtRead = read.activation
          return result &&
            activationAtRead &&
            activationAtRead === this.uiObservers.activationIdentity(resolved)
            ? group.map(target => ({
                activation: activationAtRead,
                snapshot: {
                  ...result,
                  target,
                  sourceRemoteUrl: target.changeRequestUrl ? undefined : resolved.remoteUrl,
                  sourceDeviceId: resolved.deviceId,
                },
              }))
            : []
        })
      )
      results.push(...batch.flat())
    }
    return results
  }

  async refresh(options: { shareInflight?: boolean; changed?: Set<string> } = {}): Promise<void> {
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') {
      this.synchronizeUiObservers()
      return
    }
    if (!this.targets.size) return
    if (!options.changed) this.pendingTargets.clear()
    const refreshed: ObservationRefreshes = new Map()
    this.activeRefreshes++
    try {
      await Promise.all([
        this.refreshLane(true, options, refreshed),
        this.refreshLane(false, options, refreshed),
      ])
    } finally {
      if (--this.activeRefreshes === 0) this.latestObservationRefreshes.clear()
    }
  }

  private async refreshLane(
    linked: boolean,
    options: { shareInflight?: boolean; changed?: Set<string> },
    refreshed: ObservationRefreshes
  ): Promise<void> {
    let pending = this.refreshes.get(linked)
    while (pending) {
      if (
        options.shareInflight !== false &&
        !options.changed &&
        pending.complete &&
        pending.revision === this.targetRevision
      )
        return pending.promise
      await pending.promise
      pending = this.refreshes.get(linked)
    }
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
    const records = options.changed
      ? Array.from(options.changed, key => this.targets.get(key))
      : Array.from(this.targets.values())
    const targets = records.flatMap(record =>
      record && Boolean(record.target.changeRequestUrl) === linked ? [record.target] : []
    )
    if (!targets.length) return
    const revision = this.targetRevision
    const run = linked
      ? this.refreshResolved(targets, options, refreshed)
      : this.refreshBranches(
          targets.filter(target => this.supportsEventProtocol(target.deviceId)),
          options,
          refreshed
        )
    if (!run) {
      this.persistCache()
      return
    }
    const promise = run.finally(() => {
      this.persistCache()
      this.refreshes.delete(linked)
    })
    this.refreshes.set(linked, { revision, complete: !options.changed, promise })
    return promise
  }

  private refreshResolved(
    capturedTargets: TaskChangeRequestTarget[],
    options: { shareInflight?: boolean },
    refreshed: ObservationRefreshes,
    reads: ObserverReads = new Map()
  ): Promise<void> | undefined {
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') {
      this.synchronizeUiObservers()
      return
    }
    const currentTargets = capturedTargets.filter(
      target => this.targets.get(targetKey(target))?.target === target
    )
    this.updateUiObserverDemand(currentTargets)
    let projected = false
    const targets: TaskChangeRequestTarget[] = []
    const watchedTargets: TaskChangeRequestTarget[] = []
    for (const target of currentTargets) {
      const watch = this.observationFor(target)
      if (watch) {
        if (options.shareInflight === false) watchedTargets.push(target)
      } else {
        targets.push(target)
      }
      const shared = this.sharedSnapshot(target, watch)
      if (shared && !dequal(shared, this.getSnapshot(target))) {
        this.setSnapshot(targetKey(target), shared)
        projected = true
      }
      const knownResource =
        this.supportsEventProtocol(target.deviceId) && Boolean(target.changeRequestUrl)
      if ((watch || knownResource) && !this.getSnapshot(target)) {
        this.setSnapshot(targetKey(target), {
          target,
          sourceRemoteUrl: this.branchRemotes.get(targetKey(target))?.remoteUrl ?? undefined,
          sourceDeviceId: this.resolvedDeviceId(target.deviceId),
          changeRequest: null,
          fetchedAt: new Date(0).toISOString(),
          observation: watch
            ? connectionObservationHealth(watch.subscription)
            : {
                state: 'refreshing',
                transport: 'connection',
                lastSuccessAt: null,
                stale: false,
              },
        })
        projected = true
      }
      if ((watch || knownResource) && options.shareInflight === false) {
        const current = this.getSnapshot(target)!
        this.setSnapshot(targetKey(target), {
          ...current,
          observation: {
            state: 'refreshing',
            transport: 'connection',
            lastSuccessAt: current.observation?.lastSuccessAt ?? null,
            stale: Boolean(current.stale),
          },
        })
        projected = true
      }
    }
    if (projected) this.publishSnapshots()
    if (targets.length === 0 && watchedTargets.length === 0) return
    return Promise.all([
      this.refreshObservations(watchedTargets, refreshed),
      this.loadVisibleTargets(targets, options.shareInflight === false, reads),
    ]).then(([, results]) => {
      let changed = false
      for (const { snapshot: result, activation } of results) {
        const key = targetKey(result.target)
        const resolved = this.observerTarget(result.target)
        if (
          this.targets.get(key)?.target !== result.target ||
          !resolved ||
          resolved.deviceId !== result.sourceDeviceId ||
          (!result.target.changeRequestUrl && resolved.remoteUrl !== result.sourceRemoteUrl)
        )
          continue
        const watch = this.observationFor(result.target)
        if (watch) {
          const shared = this.sharedSnapshot(result.target, watch)
          if (shared) {
            this.setSnapshot(key, shared)
            changed = true
          }
          continue
        }
        if (this.uiObservers.activationIdentity(resolved) !== activation) continue
        const previous = this.getSnapshot(result.target)
        if (!result.changeRequest && result.observation?.state === 'refreshing' && previous) {
          this.setSnapshot(key, {
            ...previous,
            observation: {
              ...result.observation,
              lastSuccessAt: previous.observation?.lastSuccessAt ?? null,
            },
          })
          changed = true
          continue
        }
        if (result.error && previous) {
          this.setSnapshot(key, {
            ...previous,
            target: result.target,
            fetchedAt: result.observation ? previous.fetchedAt : result.fetchedAt,
            provider: result.provider,
            lookupState: result.lookupState,
            stale: true,
            error: result.error,
            observation: {
              state:
                result.lookupState === 'unauthenticated'
                  ? 'auth_required'
                  : observationFailureState(result.error),
              transport: result.observation?.transport ?? 'connection',
              lastSuccessAt: previous.observation?.lastSuccessAt ?? previous.fetchedAt,
              stale: true,
              error: result.error,
            },
          })
          changed = true
          continue
        }
        this.setSnapshot(key, {
          ...result,
          resourceEvents: this.resourceEventsFor(result.target, result.changeRequest?.url, watch),
          observation: result.observation ?? {
            state: result.error ? observationFailureState(result.error) : 'observing',
            transport: 'connection',
            lastSuccessAt: result.error ? null : result.fetchedAt,
            stale: Boolean(result.error),
            error: result.error,
          },
        })
        changed = true
      }
      if (changed) this.publishSnapshots()
    })
  }

  private scheduleRefresh(key: string): void {
    if (this.pendingTargets.add(key).size !== 1) return
    queueMicrotask(() => {
      if (!this.pendingTargets.size) return
      const changed = this.pendingTargets
      this.pendingTargets = new Set()
      void this.refresh({ changed })
    })
  }

  private startLeaseRenewal(): void {
    if (this.leaseRenewalTimer !== null || typeof window === 'undefined') return
    this.leaseRenewalTimer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void this.refresh()
    }, OBSERVER_LEASE_RENEWAL_MS)
    this.visibilityListener = () => {
      this.synchronizeUiObservers()
      if (document.visibilityState === 'visible') void this.refresh()
    }
    document.addEventListener('visibilitychange', this.visibilityListener)
  }

  private stopLeaseRenewal(): void {
    if (this.leaseRenewalTimer === null || typeof window === 'undefined') return
    window.clearInterval(this.leaseRenewalTimer)
    this.leaseRenewalTimer = null
    if (this.visibilityListener) {
      document.removeEventListener('visibilitychange', this.visibilityListener)
      this.visibilityListener = null
    }
  }
}

const monitors = new WeakMap<DeviceCommandApi, ChangeRequestMonitor>()

export function getChangeRequestMonitor(api: DeviceCommandApi): ChangeRequestMonitor {
  let monitor = monitors.get(api)
  if (!monitor) {
    monitor = new ChangeRequestMonitor(api)
    monitors.set(api, monitor)
  }
  return monitor
}

export function useTaskChangeRequest(
  monitor: ChangeRequestMonitor | null,
  target: TaskChangeRequestTarget | null
): TaskChangeRequestSnapshot | null {
  const deviceId = target?.deviceId ?? null
  const taskId = target?.taskId ?? null
  const workspacePath = target?.workspacePath ?? null
  const remoteUrl = target?.remoteUrl ?? null
  const branch = target?.branch ?? null
  const changeRequestUrl = target?.changeRequestUrl

  const subscribe = useCallback(
    (listener: () => void) => {
      if (!monitor || !deviceId || !remoteUrl || !(changeRequestUrl || (workspacePath && branch)))
        return () => undefined
      const address: TaskChangeRequestTarget = {
        deviceId,
        taskId: taskId ?? '',
        workspacePath: workspacePath ?? '',
        remoteUrl,
        branch: branch ?? '',
        ...(changeRequestUrl ? { changeRequestUrl } : {}),
      }
      const unsubscribe = monitor.subscribeTarget(address, listener)
      const unregister = monitor.register(address)
      return () => {
        unsubscribe()
        unregister()
      }
    },
    [branch, changeRequestUrl, deviceId, monitor, remoteUrl, taskId, workspacePath]
  )

  return useSyncExternalStore(
    subscribe,
    () => (monitor && target ? monitor.getSnapshot(target) : null),
    () => null
  )
}
