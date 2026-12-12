import { invokeDesktopHost } from '@/api/dsh/desktopHost'
import type { RuntimeTaskForkTransport } from '@/api/executorAccess'
import { RuntimeTaskForkPreparationError } from '@/api/runtimeWork'
import { isElectronRuntime } from '@/lib/runtime-environment'
import type { RuntimeTaskForkRequest, RuntimeTaskForkResponse } from '@/types/api'
import { runtimeThreadId } from './useWorkbenchRuntimeMessaging'
import { isRecord } from './workbenchRuntimeHelpers'

type ForkRequest = RuntimeTaskForkTransport['forkRuntimeTask']
export type RuntimeTaskForkOutcome = 'closed' | void
type ForkResponseConsumer = (
  request: RuntimeTaskForkRequest,
  response: RuntimeTaskForkResponse
) => Promise<void>
type ForkIntent = Pick<RuntimeTaskForkRequest, 'target' | 'title' | 'modelSelection'>
interface ForkAttempt extends ForkIntent {
  operationId: string
}
type ForkAcknowledgement = ForkAttempt & ({ childId: string } | { abandoned: true })
interface ForkState {
  pending: ForkAttempt | null
  acknowledgements: ForkAcknowledgement[]
}
interface StoredForkState {
  raw: string
  revision: string
}

const REPAIR_TOKEN_PREFIX = 'local-pending-repair:'
const acknowledging = new Set<string>()

export function isLocalPendingForkRepairToken(token: string): boolean {
  return token.startsWith(REPAIR_TOKEN_PREFIX)
}

function supportsForkReceipt(request: RuntimeTaskForkRequest): boolean {
  const runtime = request.source.runtime ?? request.source.runtimeHandle?.runtime
  return Boolean(
    request.lastTurnId &&
    request.source.deviceId === request.target.deviceId &&
    (typeof runtime !== 'string' || runtime.toLowerCase() === 'codex')
  )
}

async function digest(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('')
}

function pendingForkStorageKey(
  ownershipKey: string,
  request: RuntimeTaskForkRequest,
  sourceId: string
) {
  return digest(
    JSON.stringify([ownershipKey, request.source.deviceId, sourceId, request.lastTurnId])
  )
}

function forkStorageKey(key: string): string {
  return `wework.runtime-fork.pending.${key}`
}

function newAttempt(request: RuntimeTaskForkRequest): ForkAttempt {
  const { target, title, modelSelection } = request
  // ModelSelectionConfig is the persisted UI selection (including provider
  // references). Materialized provider credentials and runtime handles are
  // separate execution fields and are never stored here.
  return {
    operationId: crypto.randomUUID(),
    target: { deviceId: target.deviceId, workspacePath: target.workspacePath },
    title,
    modelSelection,
  }
}

function validAttempt(value: unknown): value is ForkAttempt {
  if (!isRecord(value)) return false
  const { operationId, target, title, modelSelection } = value
  return (
    typeof operationId === 'string' &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(operationId) &&
    isRecord(target) &&
    typeof target.deviceId === 'string' &&
    typeof target.workspacePath === 'string' &&
    (title === undefined || typeof title === 'string') &&
    (modelSelection == null ||
      (isRecord(modelSelection) &&
        typeof modelSelection.modelName === 'string' &&
        (modelSelection.modelType == null ||
          ['public', 'user', 'group', 'runtime'].includes(String(modelSelection.modelType))) &&
        (modelSelection.options === undefined ||
          (isRecord(modelSelection.options) &&
            !Array.isArray(modelSelection.options) &&
            Object.values(modelSelection.options).every(option => typeof option === 'string')))))
  )
}

function parseForkState(stored: StoredForkState | null): ForkState | null {
  if (!stored) return { pending: null, acknowledgements: [] }
  try {
    const state: unknown = JSON.parse(stored.raw)
    if (
      isRecord(state) &&
      (state.pending === null || validAttempt(state.pending)) &&
      Array.isArray(state.acknowledgements) &&
      state.acknowledgements.every(
        entry =>
          validAttempt(entry) &&
          (('childId' in entry && typeof entry.childId === 'string') ||
            ('abandoned' in entry && entry.abandoned === true))
      )
    ) {
      return { pending: state.pending, acknowledgements: state.acknowledgements }
    }
  } catch {
    // Preserve malformed data until the user explicitly confirms repair.
  }
  return null
}

async function readForkState(key: string, storageKey: string): Promise<StoredForkState | null> {
  if (isElectronRuntime()) {
    return invokeDesktopHost<StoredForkState | null>('rendererStorage.readPendingForkOperation', {
      key,
    })
  }
  const raw = localStorage.getItem(storageKey)
  return raw === null ? null : { raw, revision: await digest(raw) }
}

async function writeForkState(
  key: string,
  storageKey: string,
  previous: StoredForkState | null,
  state: ForkState,
  preserveDamaged = false
): Promise<void> {
  const raw = state.pending || state.acknowledgements.length ? JSON.stringify(state) : null
  if (isElectronRuntime()) {
    await invokeDesktopHost('rendererStorage.writePendingForkOperation', {
      key,
      expected: previous?.revision ?? null,
      raw,
      preserveDamaged,
    })
  } else {
    if (localStorage.getItem(storageKey) !== (previous?.raw ?? null))
      throw new Error('The pending fork record has changed')
    if (preserveDamaged && previous) {
      localStorage.setItem(`${storageKey}.corrupt-${crypto.randomUUID()}`, previous.raw)
    }
    if (raw === null) localStorage.removeItem(storageKey)
    else localStorage.setItem(storageKey, raw)
  }
}

function applyAttempt(
  request: RuntimeTaskForkRequest,
  attempt: ForkAttempt
): RuntimeTaskForkRequest {
  // The current local task ID may have changed, but the owner's native source
  // and turn match the storage key. Preserve the originally submitted intent.
  return {
    ...request,
    target: attempt.target,
    title: attempt.title,
    modelSelection: attempt.modelSelection,
    forkOperationId: attempt.operationId,
  }
}

function retryAcknowledgement(
  key: string,
  storageKey: string,
  request: RuntimeTaskForkRequest,
  acknowledgement: ForkAcknowledgement,
  send: ForkRequest
): void {
  if (acknowledging.has(acknowledgement.operationId)) return
  acknowledging.add(acknowledgement.operationId)
  // Ack-only requests avoid model materialization and never create a child.
  const operation = applyAttempt(request, acknowledgement)
  const source = { ...operation.source }
  delete source.runtimeHandle
  const threadId = runtimeThreadId(operation.source)
  void send({
    ...operation,
    source: { ...source, ...(threadId ? { threadId } : {}) },
    forkRecoveryToken: undefined,
    forkRecoveryAbandon: undefined,
    ...('childId' in acknowledgement
      ? { forkReceiptAckChildId: acknowledgement.childId }
      : { forkReceiptAckAbandoned: true }),
  })
    .then(async ack => {
      if (!ack.accepted) throw new Error(ack.error || 'Fork receipt acknowledgement failed')
      await navigator.locks.request(`${storageKey}.record`, async () => {
        const stored = await readForkState(key, storageKey)
        const state = parseForkState(stored)
        if (!state) return
        const acknowledgements = state.acknowledgements.filter(
          entry => entry.operationId !== acknowledgement.operationId
        )
        if (acknowledgements.length !== state.acknowledgements.length)
          await writeForkState(key, storageKey, stored, { ...state, acknowledgements })
      })
    })
    .catch(error => console.warn('[Wework] Could not acknowledge accepted fork receipt', error))
    .finally(() => acknowledging.delete(acknowledgement.operationId))
}

async function completeForkAttempt(
  key: string,
  storageKey: string,
  attempt: ForkAttempt,
  acknowledgement: ForkAcknowledgement | null
): Promise<void> {
  await navigator.locks.request(`${storageKey}.record`, async () => {
    const stored = await readForkState(key, storageKey)
    const state = parseForkState(stored)
    if (state?.pending?.operationId !== attempt.operationId)
      throw new Error('The pending fork record has changed')
    await writeForkState(key, storageKey, stored, {
      pending: null,
      acknowledgements: acknowledgement
        ? [...state.acknowledgements, acknowledgement]
        : state.acknowledgements,
    })
  })
}

async function runPendingFork(
  key: string,
  request: RuntimeTaskForkRequest,
  transport: RuntimeTaskForkTransport,
  consume: ForkResponseConsumer
): Promise<RuntimeTaskForkOutcome> {
  const { forkRuntimeTask: send, replayRuntimeTaskFork: replay } = transport
  const storageKey = forkStorageKey(key)
  const prepared = await navigator.locks.request(`${storageKey}.record`, async () => {
    const stored = await readForkState(key, storageKey)
    let state = parseForkState(stored)
    const preserveDamaged = !state
    if (!state) {
      const repairToken = stored && `${REPAIR_TOKEN_PREFIX}${stored.revision}`
      if (request.forkRecoveryToken !== repairToken) {
        await consume(
          { ...request, forkOperationId: undefined },
          {
            accepted: false,
            source: request.source,
            target: { ...request.target, taskId: request.source.taskId },
            runtime: request.source.runtime ?? 'codex',
            code: 'fork_recovery_required',
            error: 'Pending fork record is damaged',
            forkRecoveryToken: repairToken!,
          }
        )
        return null
      }
      state = { pending: null, acknowledgements: [] }
      request = { ...request, forkRecoveryToken: undefined }
    } else if (
      request.forkRecoveryToken &&
      isLocalPendingForkRepairToken(request.forkRecoveryToken)
    ) {
      throw new Error('This fork repair is no longer pending')
    }
    // A dialog from an already completed attempt must never start another one.
    if (request.forkOperationId && request.forkOperationId !== state.pending?.operationId)
      throw new Error('This fork recovery is no longer pending')

    const attempt = state.pending ?? newAttempt(request)
    // Reconfirm durability before dispatch even for an existing pending record.
    await writeForkState(key, storageKey, stored, { ...state, pending: attempt }, preserveDamaged)
    return {
      attempt,
      newAttempt: !state.pending,
      operation: applyAttempt(request, attempt),
      oldAck: state.acknowledgements.find(entry => !acknowledging.has(entry.operationId)),
    }
  })
  if (!prepared) return
  const { attempt, operation, oldAck } = prepared
  if (oldAck) retryAcknowledgement(key, storageKey, request, oldAck, send)
  const releaseUndispatched = async () => {
    try {
      await completeForkAttempt(key, storageKey, attempt, null)
    } catch (error) {
      console.warn('[Wework] Could not release an undispatched fork operation', error)
    }
  }
  let response: RuntimeTaskForkResponse
  try {
    response = await (prepared.newAttempt ? send : (replay ?? send))(operation)
  } catch (error) {
    // Only a fresh ID is known never to have been dispatched. Model
    // preparation can also fail when replaying a possibly committed fork.
    if (prepared.newAttempt && error instanceof RuntimeTaskForkPreparationError) {
      await releaseUndispatched()
    }
    throw error
  }
  if (
    !response.accepted &&
    response.code === 'fork_not_dispatched' &&
    response.forkOperationId === attempt.operationId
  ) {
    await releaseUndispatched()
  }
  const matchesOperation = response.forkOperationId === attempt.operationId
  const deleted = matchesOperation && response.code === 'fork_child_deleted'
  const abandoned = matchesOperation && response.code === 'fork_recovery_abandoned'
  if (!deleted && !abandoned) await consume(operation, response)
  if (!deleted && !abandoned && !response.accepted) return
  if (response.forkOperationId && !matchesOperation) return

  const acknowledgement = !matchesOperation
    ? null
    : abandoned
      ? ({ ...attempt, abandoned: true } as const)
      : { ...attempt, childId: response.target.threadId ?? response.target.taskId }
  try {
    await completeForkAttempt(key, storageKey, attempt, acknowledgement)
    if (acknowledgement) retryAcknowledgement(key, storageKey, request, acknowledgement, send)
  } catch (error) {
    // Retain the pending ID if local persistence failed to transition it.
    if (abandoned) throw error
    console.warn('[Wework] Could not retire pending fork operation', error)
  }
  if (abandoned) return 'closed'
  if (deleted) await consume(operation, response)
}

function withForkLock(
  key: string,
  operation: () => Promise<RuntimeTaskForkOutcome>
): Promise<RuntimeTaskForkOutcome> {
  return navigator.locks.request(forkStorageKey(key), { ifAvailable: true }, async lock => {
    if (!lock) throw new Error('This fork is already in progress')
    return operation()
  })
}

/** Retain one durable operation ID until its result is observed. */
export async function runRuntimeTaskFork(
  ownershipKey: string,
  request: RuntimeTaskForkRequest,
  transport: RuntimeTaskForkTransport,
  consume: ForkResponseConsumer
): Promise<RuntimeTaskForkOutcome> {
  const { forkRuntimeTask: send, supportsTurnReceipts } = transport
  if (!supportsTurnReceipts || !supportsForkReceipt(request)) {
    await consume(request, await send(request))
    return
  }
  const taskId = request.source.taskId
  const threadId = runtimeThreadId(request.source)
  const taskKey = await pendingForkStorageKey(ownershipKey, request, taskId)
  const nativeKey =
    threadId && threadId !== taskId
      ? await pendingForkStorageKey(ownershipKey, request, threadId)
      : taskKey

  return withForkLock(taskKey, async () => {
    if (nativeKey === taskKey) return runPendingFork(taskKey, request, transport, consume)
    return withForkLock(nativeKey, async () => {
      const taskStorageKey = forkStorageKey(taskKey)
      const taskRecord = await readForkState(taskKey, taskStorageKey)
      if (taskRecord) {
        // A record made before the native ID arrived must continue sending
        // the task-only address. The executor binds the UUID to that intent.
        const source = { ...request.source }
        delete source.threadId
        delete source.runtimeHandle
        const taskRequest = { ...request, source }
        const taskState = parseForkState(taskRecord)
        if (!taskState || taskState.pending)
          return runPendingFork(taskKey, taskRequest, transport, consume)
        const oldAck = taskState.acknowledgements.find(
          entry => !acknowledging.has(entry.operationId)
        )
        if (oldAck) retryAcknowledgement(taskKey, taskStorageKey, taskRequest, oldAck, send)
      }
      return runPendingFork(nativeKey, request, transport, consume)
    })
  })
}
