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
  mergePendingProjects,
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
type Batch = { rows: PendingEntry[]; raw?: PendingEntry[]; errors: unknown[] }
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
  const projectBatches = new Map<Store, Batch>()
  const revoked = new Set<string>()
  let devices = new Map<string, DeviceInfo>()
  let current: PendingRuntime
  let snapshot: Snapshot = { pending: [], history: [], busy: false, errors: [], loading: true }
  let byId = new Map<string, PendingEntry>()
  let lifetime: AbortController
  let loading: Promise<void> | undefined
  let ready: Promise<void>
  let alarm: ReturnType<typeof setTimeout> | undefined
  const activity = pendingIssueActivity()
  let history = new Map<string, PendingEntry>()
  const projectItems = new Set<string>()
  const changedActivity = new Set<string>()
  const notifications = new Map<string, PendingIssue>()
  let notifyTimer: ReturnType<typeof setTimeout> | undefined
  let partialTimer: ReturnType<typeof setTimeout> | undefined
  const conversations = new Map<string, ConversationItem>()
  const changedTasks = new Map<string, ConversationItem>()
  const stale = new Set<string>()
  let sending: { controller: AbortController; device?: string } | undefined
  let stopProjects: (() => void) | undefined
  let subscriptionError: unknown
  let initialized = false
  let reading = false
  let visible = false
  const dirty = new Set<string>()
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
  function project() {
    const runtime = [...runtimeBatches.values()].flatMap(b => b.rows)
    const projects = [...projectBatches.values()].flatMap(b => b.rows)
    projectItems.clear()
    changedActivity.clear()
    for (const row of projects)
      if (row.issue && row.projectItem && !row.hasPendingIssueInput)
        projectItems.add(projectIssueKey(row.issue))
    conversations.clear()
    for (const row of runtime) {
      if (row.conversation && !row.cached && row.answeredAt == null)
        conversations.set(runtimeTaskKey(row.conversation.address), row.conversation)
    }
    const all = mergePendingProjects(runtime, projects, service.userId, activity.running)
    const settled = all.filter(r => r.answeredAt != null)
    if (settled.length) {
      for (const a of archives) a.archive(settled.filter(row => owner(row) === a))
      void save()
    }
    byId = new Map()
    let next = Infinity
    for (const row of all) {
      const a = owner(row)
      if (!a || row.answeredAt != null || expired(row) || a.handled.has(reminderKey(row))) continue
      a.reconcile(row)
      byId.set(row.id, row)
      const deadline = row.block?.renderPayload.expiresAtUnixMs
      if (deadline) next = Math.min(next, deadline)
    }
    clearTimeout(alarm)
    if (Number.isFinite(next))
      alarm = setTimeout(project, Math.min(2147483647, Math.max(1, next - Date.now())))
    history = new Map<string, PendingEntry>()
    for (const a of archives) {
      for (const row of a.history) if (!byId.has(row.id)) history.set(row.id, row)
      for (const [id, { row }] of a.drafts)
        if (!byId.has(id) && !history.has(id) && row.answeredAt != null) history.set(id, row)
    }
    const errors = [...runtimeBatches.values(), ...projectBatches.values()].flatMap(b => b.errors)
    if (subscriptionError) errors.push(subscriptionError)
    publish({
      pending: [...byId.values()].sort((a, b) => b.timestamp - a.timestamp),
      history: [...history.values()].sort((a, b) => b.answeredAt! - a.answeredAt!),
      errors,
      loading: reading,
    })
  }
  function rememberCache() {
    const rows = [...runtimeBatches.values()].flatMap(b => b.rows)
    for (const a of archives) a.updateCache(rows.filter(row => owner(row) === a))
  }
  function allowed(device: string) {
    const d = devices.get(device)
    return (
      !!d &&
      !revoked.has(device) &&
      d.status !== 'offline' &&
      (isPhoneLocalDeviceId(device) ? phone?.ownsDevice(device) : current.cloudConnected)
    )
  }
  async function readDevice(id: string, signal: AbortSignal, force: boolean) {
    const batch = runtimeBatches.get(id)
    const previous = batch?.raw ?? batch?.rows ?? []
    const errors: unknown[] = []
    const onError = (error: unknown) => {
      errors.push(error)
    }
    try {
      const rows = await readPendingRuntime(current.api, id, signal, {
        previous,
        force,
        onError,
        deviceName: devices.get(id)?.name,
        viewerIds: [0, service.userId],
      })
      if (signal.aborted || !allowed(id)) return
      const enriched = await enrichPendingRuntime(service, rows, signal, onError)
      if (!signal.aborted && allowed(id))
        runtimeBatches.set(id, { rows: enriched, raw: rows, errors })
    } catch (error) {
      if (!signal.aborted && allowed(id))
        runtimeBatches.set(id, { rows: (batch?.rows ?? previous).map(cached), errors: [error] })
    }
  }
  async function readTasks(id: string, items: ConversationItem[], signal: AbortSignal) {
    const batch = runtimeBatches.get(id)
    if (!batch) return
    const ids = new Set(items.map(item => item.address.taskId))
    const keep = (row: PendingEntry) =>
      !row.conversation || !ids.has(row.conversation.address.taskId)
    const raw = (batch.raw ?? batch.rows).filter(keep)
    const rows = batch.rows.filter(keep)
    const errors = [...batch.errors]
    const failed = new Set<string>()
    for (const item of items) {
      if (signal.aborted || !allowed(id)) return
      try {
        const entries = await readPendingConversation(current.api, item, signal)
        const enriched = await enrichPendingRuntime(service, entries, signal, e => errors.push(e))
        raw.push(...entries)
        rows.push(...enriched)
      } catch (error) {
        if (signal.aborted || !allowed(id)) return
        errors.push(error)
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
    if (!signal.aborted && allowed(id) && runtimeBatches.get(id) === batch)
      runtimeBatches.set(id, { raw, rows, errors })
  }
  async function readStore(
    store: Store,
    signal: AbortSignal,
    changes?: ReadonlyMap<string, PendingIssue>
  ) {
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
      if (!signal.aborted) projectBatches.set(store, { rows, errors })
    } catch (error) {
      if (!signal.aborted)
        projectBatches.set(store, { rows: previous.map(cached), errors: [error] })
    }
  }
  function retryFailed() {
    for (const [id, b] of runtimeBatches) if (b.errors.length) dirty.add(id)
    for (const [store, b] of projectBatches) if (b.errors.length) invalidateProjects.add(store)
    if (subscriptionError) {
      subscribeProjects()
      project()
    }
    refresh(false)
  }
  function refresh(force = true) {
    if (lifetime.signal.aborted) return
    if (force) {
      for (const k of devices.keys()) dirty.add(k)
      if (local) invalidateProjects.add('local')
      if (cloud) invalidateProjects.add('backend')
    }
    if (
      loading ||
      snapshot.busy ||
      (!dirty.size &&
        !invalidateProjects.size &&
        !changedTasks.size &&
        (!notifications.size || notifyTimer != null))
    )
      return
    const signal = lifetime.signal
    const targets = new Map<string, ConversationItem[]>()
    for (const item of changedTasks.values()) {
      const { deviceId } = item.address
      if (dirty.has(deviceId) || !allowed(deviceId)) continue
      let list = targets.get(deviceId)
      if (!list) targets.set(deviceId, (list = []))
      list.push(item)
    }
    changedTasks.clear()
    const ids = [...dirty, ...targets.keys()].filter(allowed)
    for (const id of ids) stale.delete(id)
    const stores = [...invalidateProjects]
    const backend = projectBatches.get('backend')
    const changes =
      !force &&
      !invalidateProjects.has('backend') &&
      backend &&
      !backend.errors.length &&
      notifications.size
        ? new Map(notifications)
        : undefined
    if (notifications.size && !invalidateProjects.has('backend')) stores.push('backend')
    notifications.clear()
    clearTimeout(notifyTimer)
    notifyTimer = undefined
    dirty.clear()
    invalidateProjects.clear()
    reading = true
    publish({ loading: true })
    loading = ready
      .then(async () => {
        if (signal.aborted) return
        let index = 0
        let published = false
        function showReady(batch?: Batch) {
          if (signal.aborted || ids.length + stores.length < 2 || !batch?.rows.length) return
          if (!published) {
            published = true
            project()
          } else if (!partialTimer) {
            partialTimer = setTimeout(() => {
              partialTimer = undefined
              if (!signal.aborted) project()
            }, 50)
          }
        }
        const read = async () => {
          while (index < ids.length && !signal.aborted) {
            const id = ids[index++]!
            if (!allowed(id)) continue
            const items = targets.get(id)
            if (items) await readTasks(id, items, signal)
            else await readDevice(id, signal, force)
            showReady(runtimeBatches.get(id))
          }
        }
        await Promise.all([
          ...stores.map(async store => {
            await readStore(store, signal, store === 'backend' ? changes : undefined)
            showReady(projectBatches.get(store))
          }),
          ...Array.from({ length: Math.min(ids.length, 4) }, read),
        ])
        if (signal.aborted) return
        if (ids.length) rememberCache()
        if (
          !changes &&
          !targets.size &&
          ids.length === devices.size &&
          stores.length === archives.length &&
          [...runtimeBatches.values(), ...projectBatches.values()].every(b => !b.errors.length)
        ) {
          const live = new Set<string>()
          for (const b of [...runtimeBatches.values(), ...projectBatches.values()]) {
            for (const row of b.rows) live.add(reminderKey(row))
          }
          for (const a of archives) a.prune(live)
        }
      })
      .finally(() => {
        if (signal.aborted) return
        clearTimeout(partialTimer)
        partialTimer = undefined
        loading = undefined
        reading = false
        project()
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
    if (!initialized || old.cloudConnected !== runtime.cloudConnected) subscribeProjects()
    if (
      !initialized ||
      old.devices !== runtime.devices ||
      old.cloudConnected !== runtime.cloudConnected
    ) {
      const previous = devices
      devices = new Map(runtime.devices.map(d => [d.device_id, d]))
      for (const [id, batch] of runtimeBatches) {
        if (allowed(id)) continue
        if (!devices.has(id) && current.cloudConnected) runtimeBatches.delete(id)
        else runtimeBatches.set(id, { rows: batch.rows.map(cached), errors: [] })
        changed = true
      }
      for (const [id, d] of devices) {
        if (
          (!initialized ||
            !previous.has(id) ||
            previous.get(id)?.status !== d.status ||
            (!old.cloudConnected && runtime.cloudConnected && !isPhoneLocalDeviceId(id))) &&
          d.status !== 'offline'
        ) {
          revoked.delete(id)
          dirty.add(id)
        }
      }
    }
    if (sending?.device && !allowed(sending.device)) sending.controller.abort()
    if (active || opened) {
      if (activity.sync(runtime.issueTasks, runtime.taskRunningByKey) || changedActivity.size)
        changed = true
    }
    if (changed) project()
    if (!initialized) {
      initialized = true
      if (local) invalidateProjects.add('local')
      if (cloud) invalidateProjects.add('backend')
    }
    if (opened || entering) {
      for (const id of stale) dirty.add(id)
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
    ready = Promise.all(
      archives.map(async a => {
        try {
          await a.load()
        } catch (error) {
          if (!signal.aborted) report(error, '未能读取待办记录')
        }
        if (signal.aborted) return
        for (const row of a.cache) {
          const id = row.conversation?.address.deviceId
          if (!id || !devices.has(id) || revoked.has(id) || owner(row) !== a) continue
          let batch = runtimeBatches.get(id)
          if (!batch) runtimeBatches.set(id, (batch = { rows: [], errors: [] }))
          batch.rows.push(row)
        }
      })
    ).then(() => {
      if (!signal.aborted) project()
    })
    // Apply accepted changes by key, then publish once when configure receives the snapshot.
    const stopRunning = runtime.pendingSignals.subscribeRunning((key, running) => {
      const affected = activity.update(key, running)
      if (!affected || !projectItems.has(affected)) return
      // Each transition flips visibility. Pairs cancel before the next render (e.g. rejected sends).
      if (!changedActivity.delete(affected)) changedActivity.add(affected)
    })
    const off = runtime.pendingSignals.subscribe((address, event, id) => {
      const device = address.deviceId
      if (!devices.has(device) || revoked.has(device)) return
      const key = runtimeTaskKey(address)
      const item = conversations.get(key)
      if (item) changedTasks.set(key, item)
      else if (event === 'question') dirty.add(device)
      else if (event === 'changed') stale.add(device)
      const accepted = id && byId.get(id)
      if (accepted && !accepted.sharedRequest) {
        owner(accepted)?.archive([accepted])
        project()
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
        if (sending?.device === id) sending.controller.abort()
        revoked.add(id)
        runtimeBatches.delete(id)
      }
      rememberCache()
      project()
    })
    return () => {
      lifetime.abort()
      sending?.controller.abort()
      stopProjects?.()
      stopIssues()
      stopRunning()
      off()
      stop()
      clearTimeout(alarm)
      clearTimeout(partialTimer)
      clearTimeout(notifyTimer)
      notifyTimer = undefined
      partialTimer = undefined
      loading = undefined
      void save()
    }
  }
  const updateIssue = (store: Store) => {
    invalidateProjects.add(store)
    refresh(false)
  }
  async function dismiss(rows: PendingEntry[]) {
    if (lifetime.signal.aborted || snapshot.busy) return false
    const targets = rows.filter(row => byId.get(row.id) === row)
    if (!targets.length) return false
    for (const a of archives)
      a.archive(
        targets.filter(row => owner(row) === a),
        true
      )
    project()
    void save()
    return true
  }
  async function assign(row: PendingEntry, person: { id: number; name: string }) {
    const { issue, sharedRequest: request } = row
    const session = lifetime
    if (
      session.signal.aborted ||
      snapshot.busy ||
      !issue ||
      !request ||
      row.cached ||
      request.status !== 'pending' ||
      request.can_assign === false ||
      byId.get(row.id) !== row
    )
      return false
    const release = current.pendingSignals.acquire(row.id)
    if (!release) return false
    publish({ busy: true })
    try {
      const page = await service.pending.list(issue, session.signal)
      throwIfAborted(session.signal)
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
      await service.assignPending(issue, latest, person, session.signal)
      if (session.signal.aborted) return false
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
      if (!session.signal.aborted) report(error, '未能指派问题')
      return false
    } finally {
      release()
      if (!session.signal.aborted) {
        publish({ busy: false })
        updateIssue(issue.store)
      }
    }
  }
  async function reply(row: PendingEntry, value: string | RequestUserInputResponse) {
    const session = lifetime
    if (
      session.signal.aborted ||
      snapshot.busy ||
      row.cached ||
      !row.replyTarget ||
      byId.get(row.id) !== row ||
      expired(row)
    )
      return false
    const address = row.conversation?.address
    const release = current.pendingSignals.acquire(row.id)
    if (!release) return false
    const controller = new AbortController()
    const { signal } = controller
    sending = { controller, device: row.replyTarget === 'shared' ? undefined : address?.deviceId }
    publish({ busy: true })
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
      if (address && row.conversation) changedTasks.set(runtimeTaskKey(address), row.conversation)
      project()
      void save()
      return true
    } catch (error) {
      if (!signal.aborted) {
        if (error instanceof PendingCommentPersistedError) {
          if (typeof value === 'string' && !getDraft(row)) owner(row)?.draft(row, value)
          report(error, '已发到讨论，AI 尚未接收')
        } else report(error, getDraft(row) ? '回复未确认，已保留草稿' : '回复未确认')
        if (address && row.conversation) changedTasks.set(runtimeTaskKey(address), row.conversation)
        if (row.issue) invalidateProjects.add(row.issue.store)
      }
      return false
    } finally {
      release()
      if (sending?.controller === controller) sending = undefined
      if (!session.signal.aborted) {
        publish({ busy: false })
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
    retryFailed,
    find(id: string, past: boolean) {
      return (!past ? byId.get(id) : undefined) ?? history.get(id)
    },
    hasDraft(id: string) {
      const row = byId.get(id) ?? history.get(id)
      return !!row && !!getDraft(row)
    },
    setDraft(row: PendingEntry, text: string) {
      if (lifetime.signal.aborted) return
      const live = byId.get(row.id) ?? history.get(row.id)
      if (!live || draftRecipient(live) !== draftRecipient(row) || (text && !live.replyTarget))
        return
      const a = owner(row)
      const changed = !!getDraft(row) !== !!text
      a?.draft(row, text)
      if (changed && row.answeredAt != null) project()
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
