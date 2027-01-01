import { PendingReadBatch, sourceWork } from './pendingReads'
import { LinkedPending, restoreFailedLinks } from './linkedPending'
import { PendingProjection, createTimeMerge } from './pendingProjection'
import type { PendingEntry } from '@/domain/pendingWork'
import { requestUserInputResponseText } from '../../../packages/chat-core/src/runtime-user-input'
import { isPhoneLocalDeviceId } from '@/domain/phoneDeviceId'
import { runtimeTaskKey } from '@/domain/runtimeTaskLifecycle'
import { isTerminalIssueStatus } from '../../../packages/collaboration/src/issueParticipation'
import { indexQuestions, projectIssueKey, type PendingIssue } from '@/domain/pendingProjects'
import { pendingIssueActivity } from '@/domain/pendingIssueActivity'
import { canQuickReply } from '@/domain/pendingRuntime'
import { userInputResponse } from '@/domain/requestUserInput'
import type { MobileRuntimeState } from '@/hooks/mobileRuntimeTypes'
import type { ConversationItem, DeviceInfo, RequestUserInputResponse } from '@/types/runtime'
import type { Collaboration } from './collaboration'
import type { LocalRuntime } from './localRuntime'
import { draftRecipient, PendingArchive, phoneOwned, reminderKey } from './pendingArchive'
import {
  answerPendingRuntime,
  readPendingRuntime,
  readPendingConversation,
  revalidatePendingRuntime,
} from './pendingRuntime'
import {
  PendingCommentPersistedError,
  answerPendingProject,
  enrichPendingRuntime,
  readPendingProjects,
  revalidatePendingProject,
} from './pendingProjects'
import { throwIfAborted } from './mobileAbort'

export type PendingRuntime = Pick<
  MobileRuntimeState,
  | 'api'
  | 'devices'
  | 'cloudConnected'
  | 'captureReceipt'
  | 'subscribeRevocations'
  | 'pendingSignals'
  | 'taskRunningByKey'
  | 'issueTasks'
>
type Store = 'local' | 'backend'
type Params = {
  service: Collaboration
  phone: LocalRuntime | null
  backendScope: string
  report: (cause: unknown, title: string) => void
}
type Snapshot = {
  pending: PendingEntry[]
  history: PendingEntry[]
  busy: boolean
  errors: unknown[]
  loading: boolean
}
type TaskFailures = Map<string, { item: ConversationItem; error: unknown }>
function failureCauses(failures: TaskFailures) {
  return [...new Set(Array.from(failures.values(), failure => failure.error))]
}
type Batch = {
  taskErrors?: TaskFailures
  rows: PendingEntry[]
  raw?: PendingEntry[]
  errors: unknown[]
}
const cached = (row: PendingEntry): PendingEntry => ({
  ...row,
  cached: true,
  replyTarget: undefined,
})
const expired = (row: PendingEntry) => {
  const time = row.block?.renderPayload.expiresAtUnixMs
  return !!time && time <= Date.now()
}

export function createPendingQueue({ service, phone, backendScope, report }: Params) {
  const storageError = (cause: unknown) => report(cause, '未能保存待办记录')
  const local = phone && new PendingArchive('phone/' + phone.accountScope, storageError)
  const cloud = service.personal && new PendingArchive('backend/' + backendScope, storageError)
  const archives = [local, cloud].filter((x): x is PendingArchive => !!x)
  const owner = (row: PendingEntry) => (phoneOwned(row) ? local : cloud)
  const listeners = new Set<() => void>()
  const runtimeBatches = new Map<string, Batch>()
  const mergePending = createTimeMerge()
  const mergeHistory = createTimeMerge(true)
  const recheck = new Set<string>()
  const loaded = new Set<Store>()
  const deferredCache = new Set<Store>()
  const linked = new Map<string, Batch>()
  const checking = new Map<string, LinkedPending>()
  const hasChecks = () => Array.from(checking.values()).some(check => check.busy)
  const projectBatches = new Map<Store, Batch>()
  const revoked = new Set<string>()
  let devices = new Map<string, DeviceInfo>()
  let current: PendingRuntime
  let localReady = false
  const available = (store: Store) => (store === 'local' ? localReady : current.cloudConnected)
  let snapshot: Snapshot = { pending: [], history: [], busy: false, errors: [], loading: true }
  const phoneView = new PendingProjection('local', local, service.userId)
  const cloudView = new PendingProjection('backend', cloud, service.userId)
  const pendingById = (id: string) => phoneView.byId.get(id) ?? cloudView.byId.get(id)
  const pastById = (id: string) => phoneView.history.get(id) ?? cloudView.history.get(id)
  let lifetime: AbortController
  const reading = new Map<Store, PendingReadBatch>()
  const ready = new Map<Store, Promise<void>>()
  const rowStore = (row: PendingEntry): Store => (phoneOwned(row) ? 'local' : 'backend')
  const deviceStore = (id: string): Store => (isPhoneLocalDeviceId(id) ? 'local' : 'backend')
  let alarm: ReturnType<typeof setTimeout> | undefined
  const activity = pendingIssueActivity()

  const changedActivity = new Set<string>()
  const notifications = new Map<string, PendingIssue>()
  let notifyTimer: ReturnType<typeof setTimeout> | undefined

  const work = { local: sourceWork(), backend: sourceWork() }
  const markDirty = (id: string, force = false) => {
    const dirty = work[deviceStore(id)].dirty
    if (force || !dirty.has(id)) dirty.set(id, force)
  }
  const markChanged = (item: ConversationItem) =>
    work[deviceStore(item.address.deviceId)].changedTasks.set(runtimeTaskKey(item.address), item)
  const stale = new Set<string>()
  const sending = new Map<Store, { controller: AbortController; device?: string }>()
  const isBusy = (row: PendingEntry) => sending.has(rowStore(row))
  function beginOperation(row: PendingEntry, device?: string) {
    const controller = new AbortController()
    sending.set(rowStore(row), { controller, device })
    publish({ busy: true })
    return controller
  }
  function endOperation(row: PendingEntry, controller: AbortController) {
    if (sending.get(rowStore(row))?.controller !== controller) return
    sending.delete(rowStore(row))
    publish({ busy: sending.size > 0 })
  }
  let stopProjects: (() => void) | undefined
  let subscriptionError: unknown
  let initialized = false

  let visible = false

  const invalidateProjects = new Set<Store>()
  const publish = (diff: Partial<Snapshot>) => {
    snapshot = { ...snapshot, ...diff }
    listeners.forEach(fn => fn())
  }
  const save = () =>
    Promise.all(archives.map(a => a.flush())).catch(error => {
      if (!lifetime.signal.aborted) storageError(error)
    })
  const getDraft = (row: PendingEntry) => owner(row)?.getDraft(row) ?? ''
  let pruneCloud = false
  function finishCloudDiscovery() {
    if (!pruneCloud || !cloud || hasChecks() || reading.size) return
    pruneCloud = false
    if (!current.cloudConnected || projectBatches.get('backend')?.errors.length) return
    if (phone && (!localReady || ![...devices.keys()].some(isPhoneLocalDeviceId))) return
    for (const id of devices.keys()) {
      if (
        !allowed(id) ||
        !runtimeBatches.get(id)?.raw ||
        runtimeBatches.get(id)?.errors.length ||
        linked.get(id)?.errors.length
      )
        return
    }
    const live = new Set<string>()
    for (const b of [projectBatches.get('backend'), ...runtimeBatches.values(), ...linked.values()])
      for (const row of b?.rows ?? []) if (owner(row) === cloud) live.add(reminderKey(row))
    return cloud.prune(live)
  }
  function project(force?: Store | 'both') {
    const archived = finishCloudDiscovery()
    let phoneChanged = force === 'both' || force === 'local'
    let cloudChanged = archived || force === 'both' || force === 'backend'
    for (const key of changedActivity) {
      phoneChanged ||= phoneView.items.has(key)
      cloudChanged ||= cloudView.items.has(key)
    }
    changedActivity.clear()
    const savedPhone = phoneView.update(
      runtimeBatches.values(),
      projectBatches.get('local')?.rows,
      activity.running,
      phoneChanged
    )
    const savedCloud = cloudView.update(
      runtimeBatches.values(),
      projectBatches.get('backend')?.rows,
      activity.running,
      cloudChanged,
      linked.values()
    )
    if (savedPhone || savedCloud) void save()
    const next = Math.min(phoneView.deadline, cloudView.deadline)
    clearTimeout(alarm)
    if (Number.isFinite(next))
      alarm = setTimeout(() => project(), Math.min(2147483647, Math.max(1, next - Date.now())))
    const errors = [
      ...runtimeBatches.values(),
      ...linked.values(),
      ...projectBatches.values(),
    ].flatMap(b => b.errors)
    if (subscriptionError) errors.push(subscriptionError)
    publish({
      pending: mergePending(phoneView.pending, cloudView.pending),
      history: mergeHistory(phoneView.past, cloudView.past),
      errors,
      loading: reading.size > 0 || hasChecks(),
    })
  }
  function restoreDevice(id: string) {
    const phoneId = isPhoneLocalDeviceId(id)
    const rows = (phoneId ? local : cloud)?.takeDevice(id)
    const issues = phoneId ? cloud?.takeDevice(id) : undefined
    if (rows && !runtimeBatches.has(id)) runtimeBatches.set(id, { rows, errors: [] })
    const batch = runtimeBatches.get(id)
    if (issues && batch?.raw) {
      if (restoreFailedLinks(batch, issues)) {
        rememberCache('local')
        checkLinked(id, batch.raw)
      }
      if (!linked.has(id)) deferredCache.add('backend')
    } else if (issues && !linked.has(id)) {
      linked.set(id, { rows: issues, errors: [] })
    }
    return !!(rows || issues)
  }
  function rememberCache(store: Store) {
    const archive = store === 'local' ? local : cloud
    if (!archive) return
    if (!loaded.has(store)) {
      deferredCache.add(store)
      return
    }
    const rows: PendingEntry[] = []
    for (const [id, batch] of runtimeBatches) {
      if (deviceStore(id) !== store) continue
      for (const row of batch.rows) if (owner(row) === archive) rows.push(row)
    }
    if (store === 'backend') for (const batch of linked.values()) rows.push(...batch.rows)
    archive.updateCache(rows)
  }
  function allowed(device: string) {
    const d = devices.get(device)
    return (
      !!d &&
      !revoked.has(device) &&
      d.status !== 'offline' &&
      (isPhoneLocalDeviceId(device)
        ? localReady && phone?.ownsDevice(device)
        : current.cloudConnected)
    )
  }
  function stopCheck(id: string) {
    checking.get(id)?.stop()
    checking.delete(id)
  }
  // A cloud issue executed on the phone must never hold the phone reader open.
  function checkLinked(id: string, raw: PendingEntry[], changed?: Set<string>) {
    if (!cloud || !isPhoneLocalDeviceId(id)) return
    const rows = raw.filter(row => !phoneOwned(row))
    if (!rows.length && !linked.has(id)) return
    let checks = checking.get(id)
    if (!checks) {
      let cachedRows: PendingEntry[] | undefined
      const source = new LinkedPending(service, () => {
        const previous = linked.get(id)?.rows
        const batch = source.snapshot()
        linked.set(id, { rows: batch.rows, errors: batch.errors })
        if (previous && batch.slots) cloudView.unlock(previous, batch.rows, batch.slots)
        if (!batch.slots || cachedRows !== previous) rememberCache('backend')
        cachedRows = batch.rows
        project()
      })
      checking.set(id, source)
      checks = source
    }
    if (checks.update(rows, ready.get('backend'), current.cloudConnected, changed)) {
      if (checks.empty) {
        stopCheck(id)
        linked.delete(id)
        recheck.delete(id)
      } else linked.set(id, checks.snapshot())
      if (changed || !checks.busy) rememberCache('backend')
    }
  }
  function deviceRows(id: string, rows: PendingEntry[]) {
    return isPhoneLocalDeviceId(id) ? rows.filter(phoneOwned) : rows
  }
  async function readDevice(id: string, signal: AbortSignal, force: boolean) {
    const batch = runtimeBatches.get(id)
    const previous = batch?.raw ?? [...(batch?.rows ?? []), ...(linked.get(id)?.rows ?? [])]
    const taskErrors: TaskFailures = new Map()
    try {
      const rows = await readPendingRuntime(current.api, id, signal, {
        previous,
        force,
        onError: (error, item) => taskErrors.set(item.address.taskId, { item, error }),
        deviceName: devices.get(id)?.name,
        viewerIds: [0, service.userId],
      })
      if (signal.aborted || !allowed(id)) return
      const enriched = await enrichPendingRuntime(
        service,
        deviceRows(id, rows),
        signal,
        (error, failed) => {
          for (const row of failed ?? [])
            if (row.conversation)
              taskErrors.set(row.conversation.address.taskId, { item: row.conversation, error })
        }
      )
      if (!signal.aborted && allowed(id)) {
        const next = { rows: enriched, raw: rows, errors: failureCauses(taskErrors), taskErrors }
        if (isPhoneLocalDeviceId(id)) restoreFailedLinks(next, linked.get(id)?.rows)
        runtimeBatches.set(id, next)
        checkLinked(id, next.raw)
      }
    } catch (error) {
      if (!signal.aborted && allowed(id)) {
        stopCheck(id)
        const prior = linked.get(id)
        if (prior) linked.set(id, { rows: prior.rows.map(cached), errors: [] })
        runtimeBatches.set(id, {
          rows: (batch?.rows ?? []).map(cached),
          raw: batch?.raw?.map(cached),
          errors: [error],
        })
      }
    }
  }
  async function readTasks(id: string, items: ConversationItem[], signal: AbortSignal) {
    const batch = runtimeBatches.get(id)
    if (!batch?.raw || !batch.taskErrors) return readDevice(id, signal, false)
    const ids = new Set(items.map(item => item.address.taskId))
    function merge(current: PendingEntry[], updates: PendingEntry[]) {
      const next = current.filter(
        row => !row.conversation || !ids.has(row.conversation.address.taskId)
      )
      for (const row of updates) next.push(row)
      return next
    }
    const raw: PendingEntry[] = []
    const rows: PendingEntry[] = []
    const taskErrors = new Map(batch.taskErrors)
    for (const key of ids) taskErrors.delete(key)
    const failed = new Set<string>()
    for (const item of items) {
      if (signal.aborted || !allowed(id)) return
      try {
        const entries = await readPendingConversation(current.api, item, signal)
        const enriched = await enrichPendingRuntime(service, deviceRows(id, entries), signal, e =>
          taskErrors.set(item.address.taskId, { item, error: e })
        )
        raw.push(...entries)
        rows.push(...enriched)
      } catch (error) {
        if (signal.aborted || !allowed(id)) return
        taskErrors.set(item.address.taskId, { item, error })
        failed.add(item.address.taskId)
      }
    }
    if (failed.size)
      for (const row of batch.rows) {
        if (row.conversation && failed.has(row.conversation.address.taskId)) {
          const summary = cached(row)
          rows.push(summary)
          raw.push(summary)
        }
      }
    if (!signal.aborted && allowed(id) && runtimeBatches.get(id) === batch) {
      // Another task's cached question can be restored while these reads are in flight.
      if (failed.size && isPhoneLocalDeviceId(id))
        for (const row of batch.raw)
          if (!phoneOwned(row) && row.conversation && failed.has(row.conversation.address.taskId))
            raw.push(cached(row))
      runtimeBatches.set(id, {
        raw: merge(batch.raw, raw),
        rows: merge(batch.rows, rows),
        taskErrors,
        errors: failureCauses(taskErrors),
      })
      checkLinked(id, raw, ids)
    }
  }
  async function readStore(
    store: Store,
    signal: AbortSignal,
    changes?: ReadonlyMap<string, PendingIssue>
  ) {
    if (signal.aborted || !available(store)) return
    const previous = projectBatches.get(store)?.rows ?? []
    const errors: unknown[] = []
    try {
      const rows = await readPendingProjects(
        service,
        store,
        signal,
        previous,
        e => {
          errors.push(e)
        },
        changes
      )
      if (!signal.aborted && available(store)) projectBatches.set(store, { rows, errors })
    } catch (error) {
      if (!signal.aborted && available(store))
        projectBatches.set(store, { rows: previous.map(cached), errors: [error] })
    }
  }
  function retryFailed() {
    let started = false
    for (const [id, batch] of runtimeBatches) {
      if (!batch.errors.length) continue
      if (!batch.taskErrors?.size || !batch.raw) {
        markDirty(id)
        continue
      }
      for (const { item } of batch.taskErrors.values()) markChanged(item)
    }
    if (current.cloudConnected) {
      for (const [id, batch] of linked) {
        if (
          batch.errors.length &&
          allowed(id) &&
          !work.local.dirty.has(id) &&
          checking.get(id)?.retryFailed()
        ) {
          batch.errors = []
          started = true
        }
      }
    }
    for (const [store, b] of projectBatches) if (b.errors.length) invalidateProjects.add(store)
    if (subscriptionError) {
      subscribeProjects()
      started = true
    }
    if (started) project()
    refresh(false)
  }
  function refresh(force = true) {
    if (lifetime.signal.aborted) return
    if (force) {
      for (const k of devices.keys()) markDirty(k, true)
      if (local) invalidateProjects.add('local')
      if (cloud) invalidateProjects.add('backend')
    }
    for (const id of recheck) {
      const batch = runtimeBatches.get(id)
      if (
        allowed(id) &&
        current.cloudConnected &&
        batch?.raw &&
        batch.taskErrors &&
        !work.local.dirty.has(id)
      )
        checkLinked(id, batch.raw)
    }
    recheck.clear()
    if (local) refreshSource('local', local)
    if (cloud) refreshSource('backend', cloud)
  }
  function refreshSource(store: Store, archive: PendingArchive) {
    if (reading.has(store) || sending.has(store)) return
    const source = work[store]
    const { dirty, changedTasks } = source
    if (
      !dirty.size &&
      !changedTasks.size &&
      !invalidateProjects.has(store) &&
      (store === 'local' || !notifications.size || notifyTimer != null)
    )
      return
    const targets = new Map<string, ConversationItem[]>()
    for (const [key, item] of changedTasks) {
      const { deviceId } = item.address
      changedTasks.delete(key)
      if (dirty.has(deviceId) || !allowed(deviceId)) continue
      let list = targets.get(deviceId)
      if (!list) targets.set(deviceId, (list = []))
      list.push(item)
    }
    const ids = [...targets.keys()]
    if (dirty.size) source.dirty = new Map()
    for (const id of dirty.keys()) if (allowed(id)) ids.push(id)
    for (const id of ids) stale.delete(id)
    const full = invalidateProjects.delete(store)
    const notified = store === 'backend' && notifications.size > 0 && (full || notifyTimer == null)
    const stores = (full || notified) && available(store) ? [store] : []
    const backend = projectBatches.get('backend')
    const changes =
      notified && !full && backend && !backend.errors.length ? new Map(notifications) : undefined
    if (notified) {
      notifications.clear()
      clearTimeout(notifyTimer)
      notifyTimer = undefined
    }
    if (!ids.length && !stores.length) return
    const controller = new PendingReadBatch()
    const { signal } = controller
    let archived = false
    reading.set(store, controller)
    publish({ loading: true })
    void (ready.get(store) ?? Promise.resolve())
      .then(async () => {
        if (signal.aborted) return
        let published = false
        function showReady(batch?: Batch) {
          if (signal.aborted || ids.length + stores.length < 2 || !batch?.rows.length) return
          if (!published) {
            published = true
            project()
          } else if (!source.partialTimer) {
            source.partialTimer = setTimeout(() => {
              source.partialTimer = undefined
              if (!signal.aborted) project()
            }, 50)
          }
        }
        await Promise.all([
          ...stores.map(async store => {
            await readStore(store, controller.projects.signal, changes)
            if (!controller.projects.signal.aborted) showReady(projectBatches.get(store))
          }),
          controller.read(ids, async (id, deviceSignal) => {
            if (!allowed(id)) return
            const items = targets.get(id)
            if (items) await readTasks(id, items, deviceSignal)
            else await readDevice(id, deviceSignal, dirty.get(id) === true)
            if (!deviceSignal.aborted) showReady(runtimeBatches.get(id))
          }),
        ])
        if (signal.aborted) return
        if (ids.length) rememberCache(store)
        if (
          controller.complete &&
          !changes &&
          !targets.size &&
          stores.length &&
          available(store) &&
          ids.length === [...devices.keys()].filter(id => deviceStore(id) === store).length &&
          !projectBatches.get(store)?.errors.length &&
          ids.every(id => !runtimeBatches.get(id)?.errors.length)
        ) {
          if (store === 'backend') pruneCloud = true
          else {
            const live = new Set<string>()
            for (const b of [projectBatches.get(store), ...ids.map(id => runtimeBatches.get(id))])
              for (const row of b?.rows ?? [])
                if (owner(row) === archive) live.add(reminderKey(row))
            archived = archive.prune(live)
          }
        }
      })
      .finally(() => {
        if (signal.aborted) return
        clearTimeout(source.partialTimer)
        source.partialTimer = undefined
        reading.delete(store)
        project(archived ? store : undefined)
        if (visible) refresh(false)
      })
  }
  function projectChanged(store: Store, projectId?: string, itemId?: string) {
    if (store === 'local') {
      invalidateProjects.add(store)
    } else if (!invalidateProjects.has(store)) {
      if (projectId && itemId) {
        const issue = { store, projectId: String(projectId), issueId: String(itemId) }
        notifications.set(projectIssueKey(issue), issue)
      }
      if (!projectId || !itemId || notifications.size > 4) {
        notifications.clear()
        invalidateProjects.add(store)
      }
    }
    // The next drawer open consumes changes made from a report while the queue is hidden.
    if (!visible) return
    clearTimeout(notifyTimer)
    notifyTimer = setTimeout(() => {
      notifyTimer = undefined
      if (visible) refresh(false)
    }, 200)
  }
  function subscribeProjects() {
    stopProjects?.()
    stopProjects = undefined
    subscriptionError = undefined
    if (!cloud || !current.cloudConnected) return
    stopProjects = service.pending.subscribe(
      'backend',
      (store, event) => projectChanged(store, event?.projectId, event?.itemId),
      error => {
        subscriptionError = error
        if (!lifetime.signal.aborted) project()
      }
    )
  }
  function configure(runtime: PendingRuntime, active: boolean, opened: boolean) {
    const old = current
    current = runtime
    const entering = active && !visible
    visible = active
    let changed = false
    const wasReady = localReady
    localReady = phone?.status.state === 'running'
    if (!initialized || old.cloudConnected !== runtime.cloudConnected) subscribeProjects()
    for (const store of ['local', 'backend'] as const) {
      if (store === 'local' ? !local : !cloud) continue
      if (
        initialized &&
        (store === 'local'
          ? wasReady === localReady
          : old.cloudConnected === runtime.cloudConnected)
      )
        continue
      if (available(store)) invalidateProjects.add(store)
      else {
        clearTimeout(work[store].partialTimer)
        work[store].partialTimer = undefined
        reading.get(store)?.abort()
        if (reading.delete(store)) changed = true
        const batch = projectBatches.get(store)
        if (batch) {
          projectBatches.set(store, { rows: batch.rows.map(cached), errors: [] })
          changed = true
        }
      }
    }
    if (
      !initialized ||
      wasReady !== localReady ||
      old.devices !== runtime.devices ||
      old.cloudConnected !== runtime.cloudConnected
    ) {
      const previous = devices
      devices = new Map(runtime.devices.map(d => [d.device_id, d]))
      for (const [id, batch] of linked) {
        if (allowed(id) && current.cloudConnected) {
          if (!old.cloudConnected) recheck.add(id)
          continue
        }
        if (allowed(id)) checking.get(id)?.pause()
        else stopCheck(id)
        if (!devices.has(id)) {
          cloud?.hideDevice(id, batch.rows)
          linked.delete(id)
        } else linked.set(id, { rows: batch.rows.map(cached), errors: [] })
        changed = true
      }
      for (const [id, batch] of runtimeBatches) {
        if (allowed(id)) continue
        if (!devices.has(id)) {
          const archive = isPhoneLocalDeviceId(id) ? local : cloud
          archive?.hideDevice(id, batch.rows)
          runtimeBatches.delete(id)
        } else runtimeBatches.set(id, { rows: batch.rows.map(cached), errors: [] })
        changed = true
      }
      for (const [id, d] of devices) {
        if (d.status === 'offline' && previous.get(id)?.status !== 'offline')
          reading.get(deviceStore(id))?.revoke(id)
        if (!previous.has(id) && !revoked.has(id) && restoreDevice(id)) changed = true
        if (
          (!initialized ||
            (!wasReady && localReady && isPhoneLocalDeviceId(id)) ||
            !previous.has(id) ||
            previous.get(id)?.status !== d.status ||
            (!old.cloudConnected && runtime.cloudConnected && !isPhoneLocalDeviceId(id))) &&
          d.status !== 'offline'
        ) {
          revoked.delete(id)
          markDirty(id)
        }
      }
    }
    for (const [store, operation] of sending) {
      if (!available(store) || (operation.device && !allowed(operation.device)))
        operation.controller.abort()
    }
    const reindexed =
      (active || opened) && activity.sync(runtime.issueTasks, runtime.taskRunningByKey)
    if (changed || reindexed || ((active || opened) && changedActivity.size))
      project(reindexed ? 'both' : undefined)
    initialized = true
    if (opened || entering) {
      for (const id of stale) markDirty(id)
      clearTimeout(notifyTimer)
      notifyTimer = undefined
    }
    if (active || opened) refresh(false)
  }
  function connect(runtime: PendingRuntime) {
    initialized = false
    lifetime = new AbortController()
    const signal = lifetime.signal
    devices = new Map(runtime.devices.map(d => [d.device_id, d]))
    if (!archives.length) project()
    for (const a of archives) {
      const store = a === local ? 'local' : 'backend'
      ready.set(
        store,
        (async () => {
          try {
            await a.load()
          } catch (error) {
            if (!signal.aborted) report(error, '未能读取待办记录')
          }
          if (signal.aborted) return
          a.stageDevices(row => owner(row) === a, revoked)
          for (const id of devices.keys()) restoreDevice(id)
          loaded.add(store)
          if (deferredCache.delete(store)) rememberCache(store)
        })().then(() => {
          if (!signal.aborted) project(store)
        })
      )
    }
    // Apply accepted changes by key, then publish once when configure receives the snapshot.
    const stopRunning = runtime.pendingSignals.subscribeRunning((key, running) => {
      const affected = activity.update(key, running)
      if (!affected || (!phoneView.items.has(affected) && !cloudView.items.has(affected))) return
      // Each transition flips visibility. Pairs cancel before the next render (e.g. rejected sends).
      if (!changedActivity.delete(affected)) changedActivity.add(affected)
    })
    const off = runtime.pendingSignals.subscribe((address, event, id) => {
      if (event === 'continuation') return
      const device = address.deviceId
      if (!devices.has(device) || revoked.has(device)) return
      const key = runtimeTaskKey(address)
      const item =
        phoneView.conversations.get(key) ??
        cloudView.conversations.get(key) ??
        checking.get(device)?.conversations.get(key)
      if (item) markChanged(item)
      else if (event === 'question') markDirty(device)
      else if (event === 'changed') stale.add(device)
      const accepted = id && pendingById(id)
      if (accepted && !accepted.sharedRequest) {
        owner(accepted)?.archive([accepted])
        project(rowStore(accepted))
        void save()
      }
      if (visible && (item || event === 'question')) refresh(false)
    })
    const stopIssues = service.onChange(({ project, projectId, id }) =>
      projectChanged(
        project?.project_store === 'local' ? 'local' : 'backend',
        project?.id ?? projectId,
        id
      )
    )
    const stop = runtime.subscribeRevocations(ids => {
      for (const id of ids) {
        for (const operation of sending.values())
          if (operation.device === id) operation.controller.abort()
        reading.get(deviceStore(id))?.revoke(id)
        revoked.add(id)
        for (const a of archives) a.takeDevice(id)
        recheck.delete(id)
        stopCheck(id)
        linked.delete(id)
        runtimeBatches.delete(id)
      }
      const stores = new Set(Array.from(ids, deviceStore))
      if (stores.has('local')) stores.add('backend')
      for (const store of stores) rememberCache(store)
      project()
    })
    return () => {
      lifetime.abort()
      pruneCloud = false
      for (const id of checking.keys()) stopCheck(id)
      for (const operation of sending.values()) operation.controller.abort()
      sending.clear()
      for (const controller of reading.values()) controller.abort()
      stopProjects?.()
      stopIssues()
      stopRunning()
      off()
      stop()
      clearTimeout(alarm)
      for (const source of Object.values(work)) {
        clearTimeout(source.partialTimer)
        source.partialTimer = undefined
        source.changedTasks.clear()
        source.dirty.clear()
      }
      clearTimeout(notifyTimer)
      notifyTimer = undefined
      reading.clear()
      ready.clear()
      loaded.clear()
      recheck.clear()
      void save()
    }
  }
  const updateIssue = (store: Store) => {
    invalidateProjects.add(store)
    refresh(false)
  }
  async function dismiss(rows: PendingEntry[]) {
    if (lifetime.signal.aborted || rows.some(isBusy)) return false
    const targets = rows.filter(row => pendingById(row.id) === row)
    if (!targets.length) return false
    for (const a of archives)
      a.archive(
        targets.filter(row => owner(row) === a),
        true
      )
    project(targets.length === 1 ? rowStore(targets[0]) : 'both')
    void save()
    return true
  }
  async function assign(row: PendingEntry, person: { id: number; name: string }) {
    const { issue, sharedRequest: request } = row
    const session = lifetime
    if (
      session.signal.aborted ||
      isBusy(row) ||
      !issue ||
      !request ||
      row.cached ||
      request.status !== 'pending' ||
      request.can_assign === false ||
      pendingById(row.id) !== row
    )
      return false
    const release = current.pendingSignals.acquire(row.id)
    if (!release) return false
    const controller = beginOperation(row)
    const { signal } = controller
    try {
      const page = await service.pending.list(issue, signal)
      throwIfAborted(signal)
      const latest = indexQuestions(issue, page)(row)
      if (
        isTerminalIssueStatus(page.issue?.status) ||
        !latest ||
        latest.id !== request.id ||
        latest.version !== request.version ||
        latest.status !== 'pending' ||
        latest.root_comment_id !== issue.rootCommentId ||
        latest.can_assign === false ||
        latest.recipient_user_id !== request.recipient_user_id
      )
        throw new Error('问题已处理或发生变化，请重新选择')
      await service.assignPending(issue, latest, person, signal)
      if (signal.aborted) return false
      reading.get(issue.store)?.projects.abort()
      if (person.id !== service.userId)
        owner(row)?.reconcile({
          ...row,
          replyTarget: undefined,
          sharedRequest: { ...request, recipient_user_id: person.id },
        })
      const batch = projectBatches.get(issue.store)
      if (batch) batch.rows = batch.rows.filter(item => item.id !== row.id)
      project()
      return true
    } catch (error) {
      if (!signal.aborted) report(error, '未能指派问题')
      return false
    } finally {
      release()
      if (!session.signal.aborted) {
        endOperation(row, controller)
        updateIssue(issue.store)
      }
    }
  }
  async function reply(row: PendingEntry, value: string | RequestUserInputResponse) {
    const session = lifetime
    if (
      session.signal.aborted ||
      isBusy(row) ||
      row.cached ||
      !row.replyTarget ||
      pendingById(row.id) !== row ||
      expired(row)
    )
      return false
    const address = row.conversation?.address
    const release = current.pendingSignals.acquire(row.id)
    if (!release) return false
    const controller = beginOperation(
      row,
      row.replyTarget === 'shared' ? undefined : address?.deviceId
    )
    const { signal } = controller
    try {
      const { api } = current
      const a = owner(row)!
      const shared = row.replyTarget === 'shared'
      if (!shared && (!address || !allowed(address.deviceId))) throw new Error('当前设备不可用')
      if (row.replyTarget === 'thread' || shared) {
        if (typeof value !== 'string' || !value.trim()) return false
        if (!shared) await revalidatePendingRuntime(api, row, signal)
        throwIfAborted(signal)
        await answerPendingProject(service, row, value, signal)
      } else {
        const payload = row.block?.renderPayload
        if (!payload || !address) return false
        const questionId = payload.questions?.[0]?.id
        if (typeof value === 'string' && (!canQuickReply(payload) || !questionId || !value.trim()))
          return false
        const response =
          typeof value === 'string' ? userInputResponse(payload, { [questionId!]: value }) : value
        const apply = current.captureReceipt(address)
        if (row.replyTarget === 'owner') await revalidatePendingProject(service, row, signal)
        throwIfAborted(signal)
        await answerPendingRuntime(api, row, response, signal, session)
        if (!signal.aborted) apply({ type: 'user-input-response', response })
      }
      if (signal.aborted) return false
      if (row.issue) reading.get(row.issue.store)?.projects.abort()
      a.draft(row, '')
      if (shared && row.sharedRequest && row.issue) {
        const batch = projectBatches.get(row.issue.store)
        if (batch)
          batch.rows = batch.rows.map(r =>
            r.id !== row.id
              ? r
              : {
                  ...r,
                  replyTarget: undefined,
                  sharedRequest: { ...row.sharedRequest!, status: 'answering' },
                }
          )
      } else {
        const answer = typeof value === 'string' ? value : requestUserInputResponseText(value)
        a.archive([{ ...row, answer }])
      }
      if (row.issue) invalidateProjects.add(row.issue.store)
      if (address && row.conversation) markChanged(row.conversation)
      project(rowStore(row))
      void save()
      return true
    } catch (error) {
      if (!signal.aborted) {
        if (error instanceof PendingCommentPersistedError) {
          if (typeof value === 'string' && !getDraft(row)) owner(row)?.draft(row, value)
          report(error, '已发到讨论，AI 尚未接收')
        } else report(error, getDraft(row) ? '回复未确认，已保留草稿' : '回复未确认')
        if (address && row.conversation) markChanged(row.conversation)
        if (row.issue) invalidateProjects.add(row.issue.store)
      }
      return false
    } finally {
      release()
      if (!session.signal.aborted) {
        endOperation(row, controller)
        refresh(false)
      }
    }
  }
  return {
    connect,
    configure,
    refresh,
    updateIssue,
    assign,
    reply,
    dismiss,
    getDraft,
    isBusy,
    retryFailed,
    find(id: string, past: boolean) {
      return (!past ? pendingById(id) : undefined) ?? pastById(id)
    },
    hasDraft(id: string) {
      const row = pendingById(id) ?? pastById(id)
      return !!row && !!getDraft(row)
    },
    setDraft(row: PendingEntry, text: string) {
      if (lifetime.signal.aborted) return
      const live = pendingById(row.id) ?? pastById(row.id)
      if (!live || draftRecipient(live) !== draftRecipient(row) || (text && !live.replyTarget))
        return
      const a = owner(row)
      const changed = !!getDraft(row) !== !!text
      a?.draft(row, text)
      if (changed && row.answeredAt != null) project(rowStore(row))
      else if (changed) publish({})
    },
    subscribe(fn: () => void) {
      listeners.add(fn)
      return () => {
        listeners.delete(fn)
      }
    },
    save,
    getSnapshot: () => snapshot,
  }
}
export type PendingQueue = ReturnType<typeof createPendingQueue>
