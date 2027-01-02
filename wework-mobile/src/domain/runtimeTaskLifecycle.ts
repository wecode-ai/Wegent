import {
  hasRuntimeGuidanceTarget,
  isOtherRuntimeTurn,
  runtimeSnapshotTurnPhase,
} from '../../../packages/chat-core/src/conversation-queue'
import { RuntimeTaskSnapshotIndex } from '../../../wework/src/features/workbench/runtimeTaskLifecycle/RuntimeTaskSnapshotIndex'
import { isPhoneLocalDeviceId } from './phoneDeviceId'
import {
  hasCompleteInventory,
  listedTaskStatuses,
  type ListedTaskVisitor,
} from './runtimeWorkAdapter'
import type { ReminderCategory, ReminderGoal } from './taskReminder'
import type {
  RuntimeDeviceWorkspace,
  RuntimeTaskAddress,
  RuntimeTaskSummary,
  RuntimeWorkListResponse,
} from '@/types/runtime'

const RUNNING_RUNTIME_EVENTS = new Set([
  'response.created',
  'response.in_progress',
  'runtime.task.started',
  'runtime.task.status',
])
const TERMINAL_RUNTIME_EVENTS = new Set([
  'response.completed',
  'response.failed',
  'response.incomplete',
  'error',
  'cancelled',
  'canceled',
  'runtime.task.completed',
  'runtime.task.failed',
  'runtime.task.cancelled',
  'runtime_task.completed',
  'runtime_task.failed',
  'runtime_task.cancelled',
  'runtime.tasks.completed',
  'runtime.tasks.failed',
  'runtime.tasks.cancelled',
])

export interface RuntimeSendTransition {
  key: string
  address: RuntimeTaskAddress
  revision: number
  hadPreviousRunning: boolean
  previousRunning: boolean | undefined
}

type TaskIdentity = Pick<RuntimeTaskAddress, 'deviceId' | 'taskId'>
interface ListedGoalObservation {
  observed: Set<string>
  pending?: Map<string | undefined, ReminderGoal>
}
type ListedGoals = Map<string, ListedGoalObservation>

export interface RuntimeTranscriptObservation extends TaskIdentity {
  key: string
  requestId: number
}

interface ActiveTurn {
  id?: string
  persistent?: boolean
  reminderCategory?: ReminderCategory
  goal?: ReminderGoal
}

interface WorkCursor {
  next?: {
    taskId: string
    confirmation?: { key: string; version: number; running?: boolean }
    cursor: WorkCursor
  }
}

type ListedObserver = {
  listed: (taskId: string) => boolean
  complete: () => void
  accept: (task: RuntimeTaskSummary) => void
  retain: (candidates: ReadonlySet<string>) => void
}
type ListedListener = (deviceId: string) => ListedObserver | undefined

export interface WorkRead {
  cursor: WorkCursor
  confirmations: Map<string, { version: number; running?: boolean }>
  deviceId: string
  version: number
  candidates: Set<string>
  observers: ListedObserver[]
  onListed?: ListedTaskVisitor
}

type RunningListener = (
  key: string,
  running: boolean | undefined,
  address: TaskIdentity,
  previousDeviceVersion: number
) => void

class DeviceTurns {
  readonly settled = new Map<string, Set<string>>()
  readonly active = new Map<string, ActiveTurn>()
  // A listing can discover a running task after response.created.
  // Its goal observations do not authorize guidance.
  listed: ListedGoals = new Map()
}

// A backend account can reuse exactly the same device and task IDs. Keep
// outstanding observations with their device, including reads without a turn.
class DeviceLifecycle {
  turns?: DeviceTurns
  workRead?: WorkCursor
  readonly tracked = new Set<string>()
  readonly revisions = new Map<string, number>()
  readonly transcripts = new Map<string, number>()
  readonly stops = new Map<string, number>()
  readonly pendingSends = new Map<string, number>()
  readonly statusReads = new Map<string, { token: symbol; version: number }>()
  phoneSnapshot?: RuntimeTaskSnapshotIndex<boolean>

  constructor(
    readonly since: number,
    public runningVersion: number
  ) {}
}

// Keep the mobile ReadonlyMap contract over the desktop's persistent index.
class RunningSnapshot implements ReadonlyMap<string, boolean> {
  constructor(private readonly index: RuntimeTaskSnapshotIndex<boolean>) {}
  get size() {
    return this.index.size
  }
  get(key: string) {
    return this.index.get(key)
  }
  has(key: string) {
    return this.index.has(key)
  }
  *keys(): MapIterator<string> {
    yield* this.index.keys()
    return undefined
  }
  *values(): MapIterator<boolean> {
    yield* this.index.values()
    return undefined
  }
  *entries(): MapIterator<[string, boolean]> {
    yield* this.index.entries()
    return undefined
  }
  [Symbol.iterator]() {
    return this.entries()
  }
  forEach(
    callback: (value: boolean, key: string, map: ReadonlyMap<string, boolean>) => void,
    thisArg?: unknown
  ) {
    this.index.forEach((value, key) => callback.call(thisArg, value, key, this))
  }
}

export class RuntimeTaskLifecycleProjection {
  private devices = new Map<string, DeviceLifecycle>()
  private lastReset = 0
  private resetVersion = 0
  private runningByTask = new RuntimeTaskSnapshotIndex<boolean>()
  private runningOverrides = new Map<string, Set<string>>()
  private readonly listedListeners = new Set<ListedListener>()
  private readonly runningListeners = new Set<RunningListener>()
  private clock = 0

  private device(deviceId: string) {
    let state = this.devices.get(deviceId)
    if (!state) {
      state = new DeviceLifecycle(this.lastReset, this.resetVersion)
      this.devices.set(deviceId, state)
    }
    return state
  }

  private currentRead({ deviceId, version }: WorkRead) {
    return version > (this.devices.get(deviceId)?.since ?? this.lastReset)
  }

  // A read owns only changes after its start. Keep just the empty tail here:
  // abandoned reads and their receipts need no cleanup or replay by later reads.
  private noteWorkChange(
    address: TaskIdentity,
    confirmation?: { key: string; version: number; running?: boolean }
  ) {
    const device = this.devices.get(address.deviceId)
    if (!device?.workRead) return
    const cursor = {}
    device.workRead.next = { taskId: address.taskId, confirmation, cursor }
    device.workRead = cursor
  }

  private finishWorkRead(read: WorkRead) {
    while (read.cursor.next) {
      const { taskId, confirmation, cursor } = read.cursor.next
      read.candidates.add(taskId)
      if (confirmation) read.confirmations.set(confirmation.key, confirmation)
      read.cursor = cursor
    }
    const device = this.devices.get(read.deviceId)
    if (device?.workRead === read.cursor) device.workRead = undefined
  }

  // A question or deferred result can change without a running-state transition.
  readonly receiptChanged = (deviceId: string, taskId: string) => {
    this.noteWorkChange({ deviceId, taskId })
  }

  workVersion(deviceId: string): WorkRead {
    const device = this.device(deviceId)
    const cursor = (device.workRead ??= {})
    // Collect matches during decoding, before the response can be published.
    // An older transcript or status may also settle after decoding.
    const { tracked } = device
    const goals = device.turns?.listed
    const candidates = new Set<string>()
    const observers: ListedObserver[] = []
    for (const listen of this.listedListeners) {
      const observer = listen(deviceId)
      if (observer) observers.push(observer)
    }
    const onListed: ListedTaskVisitor = taskId => {
      if (observers.length) {
        // One task can be listed in multiple workspaces.
        if (candidates.has(taskId)) return
        for (const observer of observers) if (observer.listed(taskId)) candidates.add(taskId)
      }
      if (tracked.has(taskId) || goals?.has(taskId)) candidates.add(taskId)
    }
    if (observers.length)
      onListed.complete = () => {
        for (const observer of observers) observer.complete()
      }
    return {
      deviceId,
      version: ++this.clock,
      cursor,
      confirmations: new Map(),
      candidates,
      observers,
      onListed: tracked.size || goals?.size || observers.length ? onListed : undefined,
    }
  }

  constructor(
    private readonly currentWork?: (deviceId: string) => RuntimeWorkListResponse | undefined
  ) {}

  private readonly workStatuses = new WeakMap<
    RuntimeWorkListResponse,
    {
      version: number
      running: ReadonlyMap<
        string,
        Pick<RuntimeTaskSummary, 'running' | 'status' | 'executionState'>
      >
    }
  >()

  recordWork(work: RuntimeWorkListResponse, read: WorkRead) {
    if (!this.currentRead(read)) return
    const running = listedTaskStatuses(work)
    if (running) this.workStatuses.set(work, { version: read.version, running })
    this.finishWorkRead(read)
    if (hasCompleteInventory(work))
      for (const observer of read.observers) observer.retain(read.candidates)
    const turns = this.devices.get(read.deviceId)?.turns
    if (!turns?.listed.size || !running) return
    // A single observed goal must not scan unrelated notification candidates.
    if (turns.listed.size <= read.candidates.size) {
      for (const id of turns.listed.keys())
        if (!read.candidates.has(id) || !running.has(id)) turns.listed.delete(id)
      return
    }
    // Only carry matches collected during decoding. A missing terminal
    // must not retain goals after the task disappears from the inventory.
    const next: ListedGoals = new Map()
    for (const id of read.candidates) {
      const goals = turns.listed.get(id)
      if (goals && running.has(id)) next.set(id, goals)
    }
    turns.listed = next
  }

  private deviceTurns(deviceId: string) {
    return (this.device(deviceId).turns ??= new DeviceTurns())
  }

  revokeTurns(deviceId: string) {
    // A revoked device can still have a pending send that must roll back.
    const device = this.devices.get(deviceId)
    if (device) device.turns = undefined
  }

  resetRemoteDevices(phoneId?: string | null) {
    // Replace the account as a unit. In particular, do not publish thousands
    // of fake per-task transitions to subscribers of the departing account.
    // A cached phone inventory can already be subscribed before the first live read.
    const phone = phoneId ? this.device(phoneId) : undefined
    const active = phoneId ? this.runningOverrides.get(phoneId) : undefined
    this.devices = new Map()
    this.runningOverrides = new Map()
    if (phoneId && phone) {
      this.devices.set(phoneId, phone)
      if (active) this.runningOverrides.set(phoneId, active)
    }
    this.lastReset = ++this.clock
    this.resetVersion = ++this.runningVersion
    this.runningByTask = phone?.phoneSnapshot ?? new RuntimeTaskSnapshotIndex()
    this.runningSnapshot = undefined
  }

  // A disk snapshot has no read version. Keep only its open running task
  // across sidebar switches, without making it supersede a live observation.
  rememberCachedReply(address: RuntimeTaskAddress) {
    const work = this.currentWork?.(address.deviceId)
    if (!work || this.workStatuses.get(work)?.version) return
    this.workStatuses.set(work, {
      version: 0,
      running: new Map([[address.taskId, { running: true }]]),
    })
  }

  copyWorkVersion(previous: RuntimeWorkListResponse, next: RuntimeWorkListResponse) {
    const read = this.workStatuses.get(previous)
    if (read) this.workStatuses.set(next, read)
  }

  newerListedStatus(address: RuntimeTaskAddress, version: number) {
    const work = this.currentWork?.(address.deviceId)
    const read = work && this.workStatuses.get(work)
    return read && read.version > version ? read.running.get(address.taskId)?.running : undefined
  }

  stopRequested({ deviceId, taskId }: TaskIdentity) {
    const version = ++this.clock
    this.device(deviceId).stops.set(taskId, version)
    return version
  }

  pendingStop({ deviceId, taskId }: TaskIdentity) {
    return this.devices.get(deviceId)?.stops.get(taskId)
  }

  clearStop({ deviceId, taskId }: TaskIdentity) {
    return this.devices.get(deviceId)?.stops.delete(taskId)
  }

  // A stop may finish via a list alone when the terminal event was missed.
  // Only a read started after this request may settle it.
  confirmStop(address: RuntimeTaskAddress, read: WorkRead) {
    const device = this.devices.get(address.deviceId)
    const version = device?.stops.get(address.taskId)
    if (!device || version === undefined || read.deviceId !== address.deviceId) return false
    const key = runtimeTaskKey(address)
    const work = this.currentWork?.(address.deviceId)
    const listed = work && this.workStatuses.get(work)
    const task = listed?.running.get(address.taskId)
    if (
      listed?.version !== read.version ||
      read.version <= version ||
      task?.running !== false ||
      (device.revisions.get(address.taskId) ?? 0) > read.version ||
      device.pendingSends.has(address.taskId)
    )
      return false
    const confirmed = read.confirmations.get(key)
    if (confirmed && confirmed.version > read.version && confirmed.running !== false) {
      if (confirmed.running) this.setRunning(address, key, true)
      return false
    }
    this.settleFromSnapshot(address)
    device.revisions.set(address.taskId, read.version)
    this.setRunning(address, key, undefined)
    return task
  }

  finishSend(transition: RuntimeSendTransition) {
    const { key, revision, address } = transition
    const device = this.devices.get(address.deviceId)
    if (device?.pendingSends.get(address.taskId) !== revision) return
    device.pendingSends.delete(address.taskId)
    // A list started before acceptance may still describe the previous idle turn.
    if (device.revisions.get(address.taskId) === revision) this.advanceRevision(address)
    else {
      // History or an event already settled the projection. Fence only the older
      // directory reads, leaving that state and any scheduled status checks intact.
      this.noteWorkChange(transition.address, { key, version: ++this.clock })
    }
  }

  statusVersion({ deviceId, taskId }: TaskIdentity) {
    return this.devices.get(deviceId)?.revisions.get(taskId)
  }

  observeStatus(address: RuntimeTaskAddress, token = Symbol()) {
    const key = runtimeTaskKey(address)
    const { deviceId, taskId } = address
    const source = this.device(deviceId)
    const version = ++this.clock
    const pending = source.pendingSends.has(taskId)
    source.statusReads.set(taskId, { token, version })
    return (running: boolean, previous?: boolean) => {
      const device = this.devices.get(deviceId)
      if (
        device?.statusReads.get(taskId)?.token !== token ||
        version <= device.since ||
        pending ||
        this.newerListedStatus(address, version) !== undefined ||
        (device.revisions.get(taskId) ?? 0) > version
      )
        return false
      this.invalidateOlderTranscript(device, taskId, version)
      this.noteWorkChange(address, previous === running ? { key, version, running } : undefined)
      if (previous === running) return false
      if (!running) this.settleFromSnapshot(address)
      device.revisions.set(taskId, version)
      return this.setRunning(address, key, running)
    }
  }

  finishStatus({ deviceId, taskId }: TaskIdentity, token: symbol) {
    const reads = this.devices.get(deviceId)?.statusReads
    if (reads?.get(taskId)?.token === token) reads.delete(taskId)
  }

  private runningSnapshot?: RunningSnapshot

  snapshot(): ReadonlyMap<string, boolean> {
    return (this.runningSnapshot ??= new RunningSnapshot(this.runningByTask))
  }

  readonly subscribeRunning = (listener: RunningListener) => {
    this.runningListeners.add(listener)
    return () => {
      this.runningListeners.delete(listener)
    }
  }

  readonly subscribeListed = (listener: ListedListener) => {
    this.listedListeners.add(listener)
    return () => {
      this.listedListeners.delete(listener)
    }
  }

  private setRunning(address: TaskIdentity, key: string, running: boolean | undefined) {
    const { deviceId, taskId } = address
    const device = this.device(deviceId)
    if (running !== undefined || device.turns?.active.has(taskId)) device.tracked.add(taskId)
    else device.tracked.delete(taskId)
    if (this.runningByTask.get(key) === running) return false
    this.runningSnapshot = undefined
    const previous = this.runningByTask
    const update = (index: RuntimeTaskSnapshotIndex<boolean>) =>
      running === undefined ? index.remove(key) : index.set(key, running)
    this.runningByTask = update(previous)
    if (isPhoneLocalDeviceId(deviceId)) {
      // Remember an immutable phone-only root so account changes need no filtering.
      const local = device.phoneSnapshot
      device.phoneSnapshot =
        local === previous || (!local && !previous.size)
          ? this.runningByTask
          : update(local ?? new RuntimeTaskSnapshotIndex())
    }
    const active = this.runningOverrides.get(deviceId)
    if (running) {
      if (active) active.add(key)
      else this.runningOverrides.set(deviceId, new Set([key]))
    } else if (active?.delete(key) && !active.size) this.runningOverrides.delete(deviceId)
    const previousDeviceVersion = device.runningVersion
    device.runningVersion = ++this.runningVersion
    for (const listener of this.runningListeners)
      listener(key, running, address, previousDeviceVersion)
    return true
  }

  private runningVersion = 0

  runningVersionFor(deviceId?: string) {
    return deviceId === undefined
      ? this.runningVersion
      : (this.devices.get(deviceId)?.runningVersion ?? this.resetVersion)
  }

  private readonly runningIndexes = new WeakMap<
    ReadonlyMap<string, unknown>,
    { version: number; deviceId?: string; active: Set<string> }
  >()

  // Keep the visible inventory current by delta. Reuse it on reconnect if no
  // events arrived while hidden. A missed delta invalidates that inventory.
  runningKeys(
    snapshot: ReadonlySet<string>,
    tasks: ReadonlyMap<string, unknown>,
    deviceId?: string
  ) {
    const cached = this.runningIndexes.get(tasks)
    const version = this.runningVersionFor(deviceId)
    if (cached && cached.deviceId === deviceId && cached.version === version) return cached.active
    const active = new Set<string>()
    for (const key of snapshot) if (this.runningByTask.get(key) !== false) active.add(key)
    const overrides =
      deviceId === undefined
        ? this.runningOverrides.values()
        : [this.runningOverrides.get(deviceId)]
    for (const keys of overrides) {
      if (keys) for (const key of keys) if (tasks.has(key)) active.add(key)
    }
    this.runningIndexes.set(tasks, { version, deviceId, active })
    return active
  }

  trackRunningKeys(
    snapshot: ReadonlySet<string>,
    tasks: ReadonlyMap<string, unknown>,
    deviceId?: string
  ) {
    this.runningKeys(snapshot, tasks, deviceId)
    return this.subscribeRunning((key, running, address, previousDeviceVersion) => {
      if (deviceId !== undefined && deviceId !== address.deviceId) return
      // A remote reset advances the global version, but cannot skip a phone delta.
      const index = this.runningIndexes.get(tasks)
      const previous = deviceId === undefined ? this.runningVersion - 1 : previousDeviceVersion
      if (!index || index.deviceId !== deviceId || index.version !== previous) return
      index.version = this.runningVersion
      if (!tasks.has(key)) return
      if (running ?? snapshot.has(key)) index.active.add(key)
      else index.active.delete(key)
    })
  }

  runningOverride(key: string) {
    return this.runningByTask.get(key)
  }

  isRunning(key: string, task?: RuntimeTaskSummary, open?: RuntimeTaskAddress | null) {
    const projected = this.runningByTask.get(key)
    if (task || projected !== undefined || !open || runtimeTaskKey(open) !== key)
      return projectedRuntimeTaskRunning(task, projected)
    // The active conversation may outlive its sidebar selection.
    const work = this.currentWork?.(open.deviceId)
    return !!work && this.workStatuses.get(work)?.running.get(open.taskId)?.running === true
  }

  // An asynchronous answer can finish before its acceptance arrives.
  captureTurnStart(address: RuntimeTaskAddress) {
    const version = ++this.clock
    const revision = this.device(address.deviceId).revisions.get(address.taskId)
    return () => {
      const device = this.devices.get(address.deviceId)
      return (
        device !== undefined &&
        version > device.since &&
        device.revisions.get(address.taskId) === revision &&
        this.executorStarted(address)
      )
    }
  }

  canGuideTurn(address: TaskIdentity, running: boolean, task?: RuntimeTaskSummary): boolean {
    const execution = task?.executionState
    const active =
      this.activeTurn(address) != null ||
      (execution != null && runtimeSnapshotTurnPhase(execution) !== 'idle')
    return (
      running &&
      hasRuntimeGuidanceTarget({
        turn: { active },
        execution: { running },
        task: { executionState: execution, running },
        goalStatus: task?.goalStatus,
      })
    )
  }

  activeTurn({ deviceId, taskId }: TaskIdentity): Readonly<ActiveTurn> | undefined {
    return this.devices.get(deviceId)?.turns?.active.get(taskId)
  }

  turnGoal({ deviceId, taskId }: TaskIdentity, subtaskId?: string) {
    const turns = this.devices.get(deviceId)?.turns
    const active = turns?.active.get(taskId)
    if (active) return active.goal
    const goals = turns?.listed.get(taskId)?.pending
    if (!goals) return
    if (!subtaskId && goals.size === 1) return goals.values().next().value
    return goals.get(subtaskId) ?? goals.get(undefined)
  }

  observeTurnGoal(address: TaskIdentity, goal: ReminderGoal, subtaskId?: string) {
    const { deviceId, taskId } = address
    const turns = this.deviceTurns(deviceId)
    const turn = turns.active.get(taskId)
    if (turn) {
      turns.active.set(taskId, { ...turn, goal })
      return
    }
    let goals = turns.listed.get(taskId)
    if (!goals) {
      goals = { observed: new Set() }
      turns.listed.set(taskId, goals)
      this.noteWorkChange(address)
    }
    if (subtaskId) goals.observed.add(subtaskId)
    goals.pending ??= new Map()
    goals.pending.set(subtaskId, goal)
  }

  activeSubtaskId(address: RuntimeTaskAddress) {
    return this.activeTurn(address)?.id
  }

  private settleFromSnapshot(address: TaskIdentity) {
    const { deviceId, taskId } = address
    const turns = this.devices.get(deviceId)?.turns
    if (!turns) return
    const id = turns.active.get(taskId)?.id
    if (id) this.rememberSettledTurn(address, id)
    // Keep late-event guards with the inventory that observed the IDs.
    // Retiring the pending group settles all its requests in one step.
    const goals = turns.listed.get(taskId)
    if (goals?.observed.size) goals.pending = undefined
    else turns.listed.delete(taskId)
    turns.active.delete(taskId)
  }

  private rememberSettledTurn({ deviceId, taskId }: TaskIdentity, id: string) {
    const { settled } = this.deviceTurns(deviceId)
    const known = settled.get(taskId)
    if (known) known.add(id)
    else settled.set(taskId, new Set([id]))
  }

  isOtherTurn(address: RuntimeTaskAddress, turnId?: string): boolean {
    const turns = this.devices.get(address.deviceId)?.turns
    const active = turns?.active.get(address.taskId)?.id
    if (active || !turnId) return isOtherRuntimeTurn(active, turnId)
    // An idle snapshot can release the next prompt before the previous
    // completion arrives. Still accept that completion for a closed idle queue.
    const goals = turns?.listed.get(address.taskId)
    const settled =
      turns?.settled.get(address.taskId)?.has(turnId) ||
      (goals?.observed.has(turnId) && !goals.pending?.has(turnId))
    return Boolean(settled) && this.isRunning(runtimeTaskKey(address), undefined, address)
  }

  executorStarted(address: RuntimeTaskAddress, turn: ActiveTurn | null = {}): boolean {
    const key = runtimeTaskKey(address)
    if (turn) {
      const turns = this.deviceTurns(address.deviceId)
      const previous = turns.active.get(address.taskId)
      const id = turn.id ?? previous?.id
      const same = previous?.id === id ? previous : undefined
      const persistent = turn.persistent ?? same?.persistent
      const reminderCategory = turn.reminderCategory ?? same?.reminderCategory
      if (!same || same.persistent !== persistent || same.reminderCategory !== reminderCategory) {
        const goal = same?.goal ?? turns.listed.get(address.taskId)?.pending?.get(id)
        turns.listed.delete(address.taskId)
        turns.active.set(address.taskId, { id, persistent, reminderCategory, goal })
      }
    }
    this.advanceRevision(address)
    return this.setRunning(address, key, true)
  }

  executorStopped(address: RuntimeTaskAddress): boolean {
    const key = runtimeTaskKey(address)
    const turns = this.devices.get(address.deviceId)?.turns
    turns?.listed.delete(address.taskId)
    turns?.active.delete(address.taskId)
    this.advanceRevision(address)
    return this.setRunning(address, key, false)
  }

  sendRequested(address: RuntimeTaskAddress): RuntimeSendTransition {
    const key = runtimeTaskKey(address)
    // A conversation opened mid-turn may have missed response.created.
    // Read the executor's last completed identity only for the task being sent.
    const work = this.currentWork?.(address.deviceId)
    const task = work && this.workStatuses.get(work)?.running.get(address.taskId)
    const execution = task?.executionState
    if (task?.running === false && execution?.phase === 'idle' && execution.latestTurnId)
      this.rememberSettledTurn(address, execution.latestTurnId)
    const transition = {
      key,
      address,
      revision: this.advanceRevision(address),
      hadPreviousRunning: this.runningByTask.has(key),
      previousRunning: this.runningByTask.get(key),
    }
    this.device(address.deviceId).pendingSends.set(address.taskId, transition.revision)
    this.setRunning(address, key, true)
    return transition
  }

  sendRejected(transition: RuntimeSendTransition): boolean {
    if (this.statusVersion(transition.address) !== transition.revision) return false
    this.advanceRevision(transition.address)
    this.setRunning(transition.address, transition.key, transition.previousRunning)
    return true
  }

  renameSend(
    transition: RuntimeSendTransition,
    address: RuntimeTaskAddress
  ): RuntimeSendTransition {
    const nextKey = runtimeTaskKey(address)
    if (nextKey === transition.key) return transition

    const source = this.devices.get(transition.address.deviceId)
    if (!source || transition.revision <= source.since) return transition
    const currentRevision = source.revisions.get(transition.address.taskId) ?? 0
    const canRollback = currentRevision === transition.revision
    const currentRunning = this.runningByTask.get(transition.key)
    const previous = source.turns
    const previousId = transition.address.taskId
    const turn = previous?.active.get(previousId)
    if (previous && turn) {
      previous.active.delete(previousId)
      this.deviceTurns(address.deviceId).active.set(address.taskId, turn)
    }
    const settled = previous?.settled.get(previousId)
    if (previous && settled) {
      previous.settled.delete(previousId)
      const next = this.deviceTurns(address.deviceId).settled
      const known = next.get(address.taskId)
      if (known) for (const id of settled) known.add(id)
      else next.set(address.taskId, settled)
    }
    this.setRunning(transition.address, transition.key, undefined)
    this.finishSend(transition)
    source.revisions.delete(previousId)
    source.transcripts.delete(previousId)

    const nextRevision = this.advanceRevision(address)
    if (currentRunning !== undefined || turn) this.setRunning(address, nextKey, currentRunning)
    return {
      ...transition,
      key: nextKey,
      address,
      revision: canRollback ? nextRevision : -1,
    }
  }

  // Invalidate only the history status, without cancelling a queued recovery read.
  private invalidateOlderTranscript(device: DeviceLifecycle, taskId: string, version: number) {
    const transcript = device.transcripts.get(taskId)
    if (transcript !== undefined && transcript < version) device.transcripts.delete(taskId)
  }

  transcriptRequested(address: RuntimeTaskAddress): RuntimeTranscriptObservation {
    const key = runtimeTaskKey(address)
    const requestId = ++this.clock
    this.device(address.deviceId).transcripts.set(address.taskId, requestId)
    return {
      key,
      deviceId: address.deviceId,
      taskId: address.taskId,
      requestId,
    }
  }

  transcriptReceived(observation: RuntimeTranscriptObservation, running: boolean): boolean {
    const device = this.devices.get(observation.deviceId)
    const { taskId, requestId } = observation
    if (
      device?.transcripts.get(taskId) !== requestId ||
      (device.revisions.get(taskId) ?? 0) > requestId
    )
      return false

    this.noteWorkChange(observation)
    if (!running) this.settleFromSnapshot(observation)
    device.revisions.set(taskId, requestId)
    return this.setRunning(observation, observation.key, running)
  }

  syncWork(work: RuntimeWorkListResponse, read?: WorkRead): boolean {
    if (read && !this.currentRead(read)) return false
    if (read) this.finishWorkRead(read)
    let changed = false
    for (const project of work.projects) {
      for (const workspace of project.deviceWorkspaces) {
        changed = this.syncWorkspace(workspace, read) || changed
      }
    }
    for (const workspace of work.chats) changed = this.syncWorkspace(workspace, read) || changed
    return changed
  }

  syncHiddenWork(work: RuntimeWorkListResponse, read: WorkRead) {
    if (!this.currentRead(read)) return
    const listed = listedTaskStatuses(work)
    if (!listed?.size) return
    const { deviceId, candidates } = read
    for (const taskId of candidates) {
      const task = listed.get(taskId)
      if (task) this.syncTask({ deviceId, taskId }, task, read)
    }
  }

  private syncWorkspace(workspace: RuntimeDeviceWorkspace, read?: WorkRead): boolean {
    let changed = false
    for (const task of workspace.tasks) {
      if (typeof task.running !== 'boolean') continue
      const address = { deviceId: workspace.deviceId, taskId: task.taskId }
      changed = this.syncTask(address, task, read) || changed
    }
    return changed
  }

  private syncTask(address: TaskIdentity, task: RuntimeTaskSummary, read?: WorkRead): boolean {
    const { running } = task
    if (typeof running !== 'boolean') return false
    const key = runtimeTaskKey(address)
    const device = this.device(address.deviceId)
    const { taskId } = address
    if (read) {
      const { version, confirmations } = read
      if ((device.revisions.get(taskId) ?? 0) > version || device.pendingSends.has(taskId))
        return false
      this.invalidateOlderTranscript(device, taskId, version)
      const status = device.statusReads.get(taskId)
      if (status && status.version < version) device.statusReads.delete(taskId)
      const confirmed = confirmations.get(key)
      if (confirmed && confirmed.version > version) {
        if (confirmed.running === undefined) return false
        // Confirmation alone must not cancel a queued recovery for a later event.
        return this.setRunning(
          address,
          key,
          confirmed.running === running ? undefined : confirmed.running
        )
      }
      // A list-only task can settle without changing a running override.
      if (read.observers.length && read.deviceId === address.deviceId)
        for (const observer of read.observers) observer.accept(task)
    }
    const override = this.runningByTask.get(key)
    if (override !== undefined && override !== running) {
      if (!read) return false
      device.revisions.set(taskId, read.version)
    }
    if (override === undefined && running) return false
    if (!running) {
      if (
        override === undefined &&
        !this.activeTurn(address) &&
        !device.turns?.listed.get(taskId)?.pending
      )
        return false
      this.settleFromSnapshot(address)
    }
    return this.setRunning(address, key, undefined)
  }

  private advanceRevision({ deviceId, taskId }: TaskIdentity): number {
    const revision = ++this.clock
    this.device(deviceId).revisions.set(taskId, revision)
    return revision
  }
}

export function runtimeTaskKey(address: TaskIdentity): string {
  return JSON.stringify([address.deviceId, address.taskId])
}

// One execution has one turn lifecycle, but its grants must not share reads or drafts.
export function runtimeTranscriptKey(address: RuntimeTaskAddress): string {
  const { projectSession, issueExecution } = address
  if (!projectSession && !issueExecution) return runtimeTaskKey(address)
  return JSON.stringify([
    address.deviceId,
    address.taskId,
    projectSession?.projectId,
    projectSession?.issueId,
    issueExecution?.projectId,
    issueExecution?.issueId,
  ])
}

export function isRunningRuntimeEvent(name: string): boolean {
  return RUNNING_RUNTIME_EVENTS.has(name)
}

export function isTerminalRuntimeEvent(name: string): boolean {
  return TERMINAL_RUNTIME_EVENTS.has(name)
}

export function projectedRuntimeTaskRunning(
  task: RuntimeTaskSummary | undefined,
  projected: boolean | undefined
): boolean {
  return typeof projected === 'boolean' ? projected : task?.running === true
}
