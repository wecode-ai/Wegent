import {
  hasRuntimeGuidanceTarget,
  isOtherRuntimeTurn,
  runtimeSnapshotTurnPhase,
} from '../../../packages/chat-core/src/conversation-queue'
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

export interface RuntimeTranscriptObservation {
  key: string
  lifecycleRevision: number
  requestId: number
}

interface ActiveTurn {
  id?: string
  persistent?: boolean
}

export class RuntimeTaskLifecycleProjection {
  private readonly activeTurns = new Map<string, ActiveTurn>()
  private readonly runningByTask = new Map<string, boolean>()
  private readonly revisionByTask = new Map<string, number>()
  private readonly transcriptRequestByTask = new Map<string, number>()

  snapshot(): ReadonlyMap<string, boolean> {
    return new Map(this.runningByTask)
  }

  isRunning(key: string, task?: RuntimeTaskSummary) {
    return projectedRuntimeTaskRunning(task, this.runningByTask.get(key))
  }

  // An asynchronous answer can finish before its acceptance arrives.
  captureTurnStart(address: RuntimeTaskAddress) {
    const key = runtimeTaskKey(address)
    const revision = this.revisionByTask.get(key)
    return () => this.revisionByTask.get(key) === revision && this.executorStarted(address)
  }

  canGuideTurn(key: string, running: boolean, task?: RuntimeTaskSummary): boolean {
    const execution = task?.executionState
    const active =
      this.activeTurns.has(key) ||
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

  activeTurn(key: string): Readonly<ActiveTurn> | undefined {
    return this.activeTurns.get(key)
  }

  activeSubtaskId(address: RuntimeTaskAddress) {
    return this.activeTurn(runtimeTaskKey(address))?.id
  }

  isOtherTurn(address: RuntimeTaskAddress, turnId?: string): boolean {
    return isOtherRuntimeTurn(this.activeSubtaskId(address), turnId)
  }

  executorStarted(address: RuntimeTaskAddress, turn: ActiveTurn | null = {}): boolean {
    const key = runtimeTaskKey(address)
    if (turn) {
      const previous = this.activeTurns.get(key)
      const id = turn.id ?? previous?.id
      const persistent = turn.persistent ?? (previous?.id === id ? previous?.persistent : undefined)
      if (!previous || previous.id !== id || previous.persistent !== persistent)
        this.activeTurns.set(key, { id, persistent })
    }
    const changed = this.runningByTask.get(key) !== true
    this.advanceRevision(key)
    this.runningByTask.set(key, true)
    return changed
  }

  executorStopped(address: RuntimeTaskAddress): boolean {
    const key = runtimeTaskKey(address)
    this.activeTurns.delete(key)
    const changed = this.runningByTask.get(key) !== false
    this.advanceRevision(key)
    this.runningByTask.set(key, false)
    return changed
  }

  sendRequested(address: RuntimeTaskAddress): RuntimeSendTransition {
    const key = runtimeTaskKey(address)
    const transition = {
      key,
      address,
      revision: this.advanceRevision(key),
      hadPreviousRunning: this.runningByTask.has(key),
      previousRunning: this.runningByTask.get(key),
    }
    this.runningByTask.set(key, true)
    return transition
  }

  sendRejected(transition: RuntimeSendTransition): boolean {
    if (this.revisionByTask.get(transition.key) !== transition.revision) return false
    this.advanceRevision(transition.key)
    if (transition.hadPreviousRunning) {
      this.runningByTask.set(transition.key, transition.previousRunning ?? false)
    } else {
      this.runningByTask.delete(transition.key)
    }
    return true
  }

  renameSend(
    transition: RuntimeSendTransition,
    address: RuntimeTaskAddress
  ): RuntimeSendTransition {
    const nextKey = runtimeTaskKey(address)
    if (nextKey === transition.key) return transition

    const currentRevision = this.revisionByTask.get(transition.key) ?? 0
    const canRollback = currentRevision === transition.revision
    const currentRunning = this.runningByTask.get(transition.key)
    const hasCurrentRunning = this.runningByTask.has(transition.key)
    this.runningByTask.delete(transition.key)
    const turn = this.activeTurns.get(transition.key)
    if (turn) {
      this.activeTurns.delete(transition.key)
      this.activeTurns.set(nextKey, turn)
    }
    this.revisionByTask.delete(transition.key)
    this.transcriptRequestByTask.delete(transition.key)

    const nextRevision = this.advanceRevision(nextKey)
    if (hasCurrentRunning) this.runningByTask.set(nextKey, currentRunning ?? false)
    return {
      ...transition,
      key: nextKey,
      address,
      revision: canRollback ? nextRevision : -1,
    }
  }

  transcriptRequested(address: RuntimeTaskAddress): RuntimeTranscriptObservation {
    const key = runtimeTaskKey(address)
    const requestId = (this.transcriptRequestByTask.get(key) ?? 0) + 1
    this.transcriptRequestByTask.set(key, requestId)
    return {
      key,
      lifecycleRevision: this.revisionByTask.get(key) ?? 0,
      requestId,
    }
  }

  transcriptReceived(observation: RuntimeTranscriptObservation, running: boolean): boolean {
    if ((this.revisionByTask.get(observation.key) ?? 0) !== observation.lifecycleRevision) {
      return false
    }
    if (this.transcriptRequestByTask.get(observation.key) !== observation.requestId) return false

    const changed = this.runningByTask.get(observation.key) !== running
    if (!running) this.activeTurns.delete(observation.key)
    this.runningByTask.set(observation.key, running)
    this.advanceRevision(observation.key)
    return changed
  }

  syncWork(work: RuntimeWorkListResponse): boolean {
    let changed = false
    for (const project of work.projects) {
      for (const workspace of project.deviceWorkspaces) {
        changed = this.syncWorkspace(workspace) || changed
      }
    }
    for (const workspace of work.chats) changed = this.syncWorkspace(workspace) || changed
    return changed
  }

  private syncWorkspace(workspace: RuntimeDeviceWorkspace): boolean {
    let changed = false
    for (const task of workspace.tasks) {
      if (typeof task.running !== 'boolean') continue
      const key = runtimeTaskKey({ deviceId: workspace.deviceId, taskId: task.taskId })
      if (task.running === false && this.runningByTask.get(key) !== true)
        this.activeTurns.delete(key)
      if (this.runningByTask.get(key) !== task.running) continue
      changed = this.runningByTask.delete(key) || changed
    }
    return changed
  }

  private advanceRevision(key: string): number {
    const revision = (this.revisionByTask.get(key) ?? 0) + 1
    this.revisionByTask.set(key, revision)
    return revision
  }
}

export function runtimeTaskKey(address: Pick<RuntimeTaskAddress, 'deviceId' | 'taskId'>): string {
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
