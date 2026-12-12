import { invokeDesktopHost } from '@/api/dsh/desktopHost'
import type { ExecutorClient, RuntimeTaskForkTransport } from '@/api/executorAccess'
import {
  RuntimeTaskForkDispatchUnsupportedError,
  RuntimeTaskForkPreparationError,
  RuntimeTaskForkReplayUnsupportedError,
} from '@/api/runtimeWork'
import { isElectronRuntime } from '@/lib/runtime-environment'
import { getWorkbenchDeviceAliasIndex, isWorkbenchDeviceOnline } from '@/lib/workbench-device'
import type { DeviceInfo, RuntimeTaskForkRequest, RuntimeTaskForkResponse } from '@/types/api'
import { runtimeThreadId } from './useWorkbenchRuntimeMessaging'
import { isRecord } from './workbenchRuntimeHelpers'
import {
  listForkAckTickets,
  readForkAckTicket,
  removeForkAckTicket,
  writeForkAckTicket,
} from './runtimeTaskForkAckStorage'

type ForkRequest = RuntimeTaskForkTransport['forkRuntimeTask']
type ForkTransportResolver = Pick<ExecutorClient['runtime'], 'resolveRuntimeTaskForkTransport'>
type ResolveForkTransport = NonNullable<ForkTransportResolver['resolveRuntimeTaskForkTransport']>
export type RuntimeTaskForkOutcome = 'closed' | void
type ForkResponseConsumer = (
  request: RuntimeTaskForkRequest,
  response: RuntimeTaskForkResponse
) => Promise<void>
type ForkIntent = Pick<RuntimeTaskForkRequest, 'target' | 'title' | 'modelSelection'>
interface ForkAttempt extends ForkIntent {
  operationId: string
  receiptRequired?: true
  replayUnsupported?: true
}
type ForkAcknowledgement = ForkAttempt & ({ childId: string } | { abandoned: true })
interface ForkAckTicket {
  recordKey: string
  routeDeviceId: string
  runtimeInstanceId?: string | null
  source: Pick<RuntimeTaskForkRequest['source'], 'deviceId' | 'taskId' | 'threadId'>
  lastTurnId: string
  acknowledgement: ForkAcknowledgement
  standalone?: true
}
interface ForkRouting {
  aliases: readonly string[]
  runtimeInstanceId?: string | null
}
interface ForkAckRoute {
  deviceId: string
  runtimeInstanceId: string | null
}
interface ForkAckTicketLocation {
  owner: string
  key: string
  standalone?: true
  runtimeInstanceId?: string | null
}
interface ForkAckRetry {
  request: Pick<RuntimeTaskForkRequest, 'source' | 'target' | 'lastTurnId'>
  acknowledgement: ForkAcknowledgement
  ticket: ForkAckTicketLocation
}
interface ForkState {
  pending: ForkAttempt | null
  acknowledgements: ForkAcknowledgement[]
}
interface StoredForkState {
  raw: string
  revision: string
}

const REPAIR_TOKEN_PREFIX = 'local-pending-repair:'
const CLOSE_TOKEN_PREFIX = 'local-pending-close:'
const acknowledging = new Map<string, Promise<void>>()
const failedForkAcks = new Map<string, ForkAckRetry>()

function failedForkAckKey(key: string, runtimeInstanceId?: string | null): string {
  return `${key}:${runtimeInstanceId ?? ''}`
}

function retryFailedForkAck(key: string, send: ForkRequest, runtimeInstanceId?: string | null) {
  const retry =
    failedForkAcks.get(failedForkAckKey(key, runtimeInstanceId)) ??
    failedForkAcks.get(failedForkAckKey(key))
  if (retry)
    void retryAcknowledgement(key, retry.request, retry.acknowledgement, send, retry.ticket)
}

function validAcknowledgement(entry: unknown): entry is ForkAcknowledgement {
  return (
    validAttempt(entry) &&
    (('childId' in entry && typeof entry.childId === 'string') ||
      ('abandoned' in entry && entry.abandoned === true))
  )
}

export function isLocalPendingForkRepairToken(token: string): boolean {
  return token.startsWith(REPAIR_TOKEN_PREFIX)
}

export function isLocalPendingForkCloseToken(token: string | undefined): boolean {
  return token?.startsWith(CLOSE_TOKEN_PREFIX) === true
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
  deviceId: string,
  sourceId: string,
  turnId: string | undefined
) {
  return digest(JSON.stringify([ownershipKey, deviceId, sourceId, turnId]))
}

function forkStorageKey(key: string): string {
  return `wework.runtime-fork.pending.${key}`
}

function newAttempt(request: RuntimeTaskForkRequest, receiptRequired: boolean): ForkAttempt {
  const { target, title, modelSelection } = request
  // ModelSelectionConfig is the persisted UI selection (including provider
  // references). Materialized provider credentials and runtime handles are
  // separate execution fields and are never stored here.
  return {
    operationId: crypto.randomUUID(),
    ...(receiptRequired ? { receiptRequired: true } : {}),
    target: { deviceId: target.deviceId, workspacePath: target.workspacePath },
    title,
    modelSelection,
  }
}

function validAttempt(value: unknown): value is ForkAttempt {
  if (!isRecord(value)) return false
  const { operationId, target, title, modelSelection, receiptRequired, replayUnsupported } = value
  return (
    typeof operationId === 'string' &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(operationId) &&
    isRecord(target) &&
    typeof target.deviceId === 'string' &&
    typeof target.workspacePath === 'string' &&
    (title === undefined || typeof title === 'string') &&
    (receiptRequired === undefined || receiptRequired === true) &&
    (replayUnsupported === undefined || replayUnsupported === true) &&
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
      state.acknowledgements.every(validAcknowledgement)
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
  request: RuntimeTaskForkRequest,
  acknowledgement: ForkAcknowledgement,
  send: ForkRequest,
  ticket?: ForkAckTicketLocation
): Promise<void> {
  const current = acknowledging.get(acknowledgement.operationId)
  if (current) return current
  const storageKey = forkStorageKey(key)
  const retryKey = ticket?.standalone ? failedForkAckKey(key, ticket.runtimeInstanceId) : undefined
  // Ack-only requests avoid model materialization and never create a child.
  const operation = applyAttempt(request, acknowledgement)
  const source = { ...operation.source }
  delete source.runtimeHandle
  const threadId = runtimeThreadId(operation.source)
  if (threadId) source.threadId = threadId
  const pending = send({
    ...operation,
    source,
    forkRecoveryToken: undefined,
    forkRecoveryAbandon: undefined,
    ...('childId' in acknowledgement
      ? { forkReceiptAckChildId: acknowledgement.childId }
      : { forkReceiptAckAbandoned: true }),
  })
    .then(async ack => {
      if (!ack.accepted) throw new Error(ack.error || 'Fork receipt acknowledgement failed')
      if (!ticket?.standalone) {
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
      }
      if (ticket) await removeForkAckTicket(ticket.owner, ticket.key)
      if (
        retryKey &&
        failedForkAcks.get(retryKey)?.acknowledgement.operationId === acknowledgement.operationId
      )
        failedForkAcks.delete(retryKey)
    })
    .catch(error => {
      // Remember one settled failure for the next click; the durable tickets
      // remain independently discoverable on startup and reconnect.
      if (retryKey && ticket && !failedForkAcks.has(retryKey))
        failedForkAcks.set(retryKey, {
          request: { source, target: acknowledgement.target, lastTurnId: operation.lastTurnId },
          acknowledgement,
          ticket,
        })
      console.warn('[Wework] Could not acknowledge accepted fork receipt', error)
    })
    .finally(() => acknowledging.delete(acknowledgement.operationId))
  acknowledging.set(acknowledgement.operationId, pending)
  return pending
}

function parseAckTicket(raw: string | null): ForkAckTicket | null {
  if (!raw) return null
  const value: unknown = JSON.parse(raw)
  if (
    !isRecord(value) ||
    !isRecord(value.source) ||
    typeof value.source.deviceId !== 'string' ||
    typeof value.source.taskId !== 'string' ||
    (value.source.threadId !== undefined && typeof value.source.threadId !== 'string') ||
    typeof value.recordKey !== 'string' ||
    !/^[a-f0-9]{64}$/.test(value.recordKey) ||
    typeof value.routeDeviceId !== 'string' ||
    typeof value.lastTurnId !== 'string' ||
    (value.runtimeInstanceId != null && typeof value.runtimeInstanceId !== 'string') ||
    (value.standalone !== undefined && value.standalone !== true) ||
    !validAcknowledgement(value.acknowledgement)
  )
    return null
  return {
    recordKey: value.recordKey,
    routeDeviceId: value.routeDeviceId,
    runtimeInstanceId: value.runtimeInstanceId,
    source: {
      deviceId: value.source.deviceId,
      taskId: value.source.taskId,
      threadId: value.source.threadId,
    },
    lastTurnId: value.lastTurnId,
    acknowledgement: value.acknowledgement,
    standalone: value.standalone,
  }
}

async function saveAckTicket(
  ownershipKey: string,
  recordKey: string,
  operation: RuntimeTaskForkRequest,
  acknowledgement: ForkAcknowledgement,
  routing: ForkRouting
) {
  const owner = await digest(ownershipKey)
  const key = await digest(acknowledgement.operationId)
  const { deviceId, taskId } = operation.source
  const ticket: ForkAckTicket = {
    recordKey,
    routeDeviceId: routing.aliases[0] ?? deviceId,
    runtimeInstanceId: routing.runtimeInstanceId,
    source: { deviceId, taskId, threadId: runtimeThreadId(operation.source) ?? undefined },
    lastTurnId: operation.lastTurnId!,
    acknowledgement,
    standalone: true,
  }
  try {
    if (!(await writeForkAckTicket(owner, key, JSON.stringify(ticket)))) return
  } catch (error) {
    // Retire the observed attempt with its acknowledgement in the pending record.
    console.warn('[Wework] Could not save standalone fork acknowledgement', error)
    return
  }
  return {
    owner,
    key,
    standalone: ticket.standalone,
    runtimeInstanceId: ticket.runtimeInstanceId,
  }
}

async function retrySavedForkAcknowledgement(
  owner: string,
  key: string,
  routes: ReadonlyMap<string, ForkAckRoute>,
  resolveTransport: ResolveForkTransport,
  isActive: () => boolean
) {
  const ticket = parseAckTicket(await readForkAckTicket(owner, key))
  if (!ticket || !isActive()) return
  const { recordKey, routeDeviceId, runtimeInstanceId, source, lastTurnId, acknowledgement } =
    ticket
  if ((await digest(acknowledgement.operationId)) !== key) return
  const route = routes.get(routeDeviceId)
  if (!route || (runtimeInstanceId && route.runtimeInstanceId !== runtimeInstanceId)) return

  const storageKey = forkStorageKey(recordKey)
  const ready = await navigator.locks.request(`${storageKey}.record`, async () => {
    const stored = await readForkState(recordKey, storageKey)
    const state = parseForkState(stored)
    if (!state || state.pending?.operationId === acknowledgement.operationId) return
    const embedded = state.acknowledgements.some(
      entry => entry.operationId === acknowledgement.operationId
    )
    if (ticket.standalone || embedded) {
      // Reconfirm durable retirement if the prior renderer stopped during the write.
      await writeForkState(recordKey, storageKey, stored, state)
    }
    // A rejected ticket write can leave both copies visible. Retire both after ACK.
    return { standalone: embedded ? undefined : ticket.standalone }
  })
  if (!ready || !isActive()) return
  const transport = await resolveTransport(route.deviceId)
  if (!transport?.supportsTurnReceipts || !isActive()) return
  const inFlight = acknowledging.get(acknowledgement.operationId)
  if (inFlight) {
    await inFlight
    if (!isActive() || !(await readForkAckTicket(owner, key))) return
  }
  if (!isActive()) return
  await retryAcknowledgement(
    recordKey,
    { source, target: acknowledgement.target, lastTurnId },
    acknowledgement,
    transport.replayRuntimeTaskFork ?? transport.forkRuntimeTask,
    { owner, key, standalone: ready.standalone, runtimeInstanceId }
  )
}

function onlineForkAckRoutes(devices: DeviceInfo[]): ReadonlyMap<string, ForkAckRoute> {
  const routes = new Map<string, ForkAckRoute>()
  const index = getWorkbenchDeviceAliasIndex(devices)
  for (const [alias, position] of index) {
    if (position == null) continue
    const device = devices[position]!
    if (!isWorkbenchDeviceOnline(device) || index.get(device.device_id) !== position) continue
    routes.set(alias, {
      deviceId: device.device_id,
      runtimeInstanceId: device.runtime_instance_id ?? null,
    })
  }
  return routes
}

function sameForkAckRoutes(
  previous: ReadonlyMap<string, ForkAckRoute>,
  next: ReadonlyMap<string, ForkAckRoute>
) {
  if (previous === next) return true
  if (previous.size !== next.size) return false
  for (const [alias, route] of next) {
    const old = previous.get(alias)
    if (old?.deviceId !== route.deviceId || old.runtimeInstanceId !== route.runtimeInstanceId)
      return false
  }
  return true
}

/** Drain only this owner's saved acknowledgements, one at a time off the startup path. */
export function createForkAcknowledgementDrain(ownershipKey: string) {
  let observation:
    | {
        devices: DeviceInfo[]
        routes: ReadonlyMap<string, ForkAckRoute>
        runtime: ForkTransportResolver
        cloud: boolean
      }
    | undefined
  let running = false
  let requested = false
  let generation = 0

  async function drain() {
    if (running) return
    running = true
    try {
      while (requested && observation) {
        requested = false
        const { routes, runtime } = observation
        const resolve = runtime.resolveRuntimeTaskForkTransport?.bind(runtime)
        if (!resolve || !routes.size) continue
        const transports = new Map<string, ReturnType<ResolveForkTransport>>()
        const resolveTransport: ResolveForkTransport = deviceId => {
          let transport = transports.get(deviceId)
          if (!transport) {
            transport = resolve(deviceId)
            transports.set(deviceId, transport)
          }
          return transport
        }
        const expected = generation
        const active = () => observation !== undefined && expected === generation
        const owner = await digest(ownershipKey)
        await navigator.locks.request(`wework.runtime-fork.acknowledgements.${owner}`, async () => {
          if (!active()) return
          for await (const key of listForkAckTickets(owner)) {
            if (!active()) break
            try {
              await retrySavedForkAcknowledgement(owner, key, routes, resolveTransport, active)
            } catch (error) {
              console.warn('[Wework] Could not retry a saved fork acknowledgement', error)
            }
          }
        })
      }
    } catch (error) {
      console.warn('[Wework] Could not read saved fork acknowledgements', error)
    } finally {
      running = false
      if (requested && observation) void drain()
    }
  }
  return {
    observe(devices: DeviceInfo[], runtime: ForkTransportResolver, cloud: boolean) {
      const previous = observation
      if (previous?.devices === devices && previous.runtime === runtime && previous.cloud === cloud)
        return
      const routes = previous?.devices === devices ? previous.routes : onlineForkAckRoutes(devices)
      observation = { devices, routes, runtime, cloud }
      const woke =
        !previous ||
        previous.runtime !== runtime ||
        (!previous.cloud && cloud) ||
        !sameForkAckRoutes(previous.routes, routes)
      if (!woke) return
      generation += 1
      if (!routes.size || !navigator.locks || !globalThis.crypto?.subtle) return
      requested = true
      void drain()
    },
    suspend() {
      generation += 1
      observation = undefined
      requested = false
    },
  }
}

async function updatePendingFork(
  key: string,
  storageKey: string,
  attempt: ForkAttempt,
  update: (state: ForkState) => ForkState
): Promise<void> {
  await navigator.locks.request(`${storageKey}.record`, async () => {
    const stored = await readForkState(key, storageKey)
    const state = parseForkState(stored)
    if (state?.pending?.operationId !== attempt.operationId)
      throw new Error('The pending fork record has changed')
    await writeForkState(key, storageKey, stored, update(state))
  })
}

function completeForkAttempt(
  key: string,
  storageKey: string,
  attempt: ForkAttempt,
  acknowledgement: ForkAcknowledgement | null
): Promise<void> {
  return updatePendingFork(key, storageKey, attempt, state => ({
    pending: null,
    acknowledgements: acknowledgement
      ? [...state.acknowledgements, acknowledgement]
      : state.acknowledgements,
  }))
}

async function requestLocalForkClose(
  request: RuntimeTaskForkRequest,
  attempt: ForkAttempt,
  consume: ForkResponseConsumer
): Promise<void> {
  await consume(applyAttempt(request, attempt), {
    accepted: false,
    source: request.source,
    target: { ...attempt.target, taskId: request.source.taskId },
    runtime: request.source.runtime ?? 'codex',
    code: 'fork_recovery_turn_unavailable',
    forkOperationId: attempt.operationId,
    forkRecoveryToken: `${CLOSE_TOKEN_PREFIX}${attempt.operationId}`,
  })
}

async function runPendingFork(
  ownershipKey: string,
  key: string,
  request: RuntimeTaskForkRequest,
  transport: RuntimeTaskForkTransport,
  consume: ForkResponseConsumer,
  routing: ForkRouting
): Promise<RuntimeTaskForkOutcome> {
  const {
    forkRuntimeTask: send,
    forkRuntimeTaskWithReceipt: sendWithReceipt,
    replayRuntimeTaskFork: replay,
  } = transport
  const acknowledge = replay ?? send
  const storageKey = forkStorageKey(key)
  const prepared = await navigator.locks.request(`${storageKey}.record`, async () => {
    const stored = await readForkState(key, storageKey)
    let state = parseForkState(stored)
    const preserveDamaged = !state
    if (isLocalPendingForkCloseToken(request.forkRecoveryToken)) {
      const pending = state?.pending
      if (
        !state ||
        !pending?.replayUnsupported ||
        request.forkOperationId !== pending.operationId ||
        !request.forkRecoveryAbandon ||
        request.forkRecoveryToken !== `${CLOSE_TOKEN_PREFIX}${pending.operationId}`
      )
        throw new Error('This fork recovery is no longer pending')
      await writeForkState(key, storageKey, stored, { ...state, pending: null })
      return 'closed' as const
    }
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

    if (state.pending?.replayUnsupported) {
      await requestLocalForkClose(request, state.pending, consume)
      return null
    }
    const attempt = state.pending ?? newAttempt(request, Boolean(sendWithReceipt))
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
  if (prepared === 'closed') return prepared
  const { attempt, operation, oldAck } = prepared
  retryFailedForkAck(key, acknowledge, routing.runtimeInstanceId)
  if (oldAck) void retryAcknowledgement(key, request, oldAck, acknowledge)
  const releaseUndispatched = async () => {
    try {
      await completeForkAttempt(key, storageKey, attempt, null)
    } catch (error) {
      console.warn('[Wework] Could not release an undispatched fork operation', error)
    }
  }
  const requestClose = async () => {
    await updatePendingFork(key, storageKey, attempt, state => ({
      ...state,
      pending: { ...attempt, replayUnsupported: true },
    }))
    await requestLocalForkClose(request, attempt, consume)
  }
  let response: RuntimeTaskForkResponse
  try {
    if (prepared.newAttempt) {
      try {
        response = await (sendWithReceipt ?? send)(operation)
      } catch (error) {
        if (!(error instanceof RuntimeTaskForkDispatchUnsupportedError) || !sendWithReceipt)
          throw error
        // The dedicated method did not dispatch. Persist that the legacy
        // route cannot prove absence before sending through it.
        const legacyAttempt = { ...attempt, receiptRequired: undefined }
        await updatePendingFork(key, storageKey, attempt, state => ({
          ...state,
          pending: legacyAttempt,
        }))
        response = await send(operation)
      }
    } else if (replay) {
      response = await replay(operation, attempt.receiptRequired === true)
    } else if (attempt.receiptRequired && sendWithReceipt) {
      response = await sendWithReceipt(operation)
    } else {
      await requestClose()
      return
    }
  } catch (error) {
    // Only a fresh ID is known never to have been dispatched. Model
    // preparation can also fail when replaying a possibly committed fork.
    if (prepared.newAttempt && error instanceof RuntimeTaskForkPreparationError) {
      await releaseUndispatched()
    }
    if (
      !prepared.newAttempt &&
      (error instanceof RuntimeTaskForkReplayUnsupportedError ||
        error instanceof RuntimeTaskForkDispatchUnsupportedError)
    ) {
      await requestClose()
      return
    }
    throw error
  }
  if (
    !response.accepted &&
    response.code === 'fork_not_dispatched' &&
    response.forkOperationId === attempt.operationId
  ) {
    if (!prepared.newAttempt && !attempt.receiptRequired) {
      await requestClose()
      return
    }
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
    // A restart can discover this ticket even if it happens just after the
    // pending operation is retired. The drain checks retirement before sending.
    const ticket = acknowledgement
      ? await saveAckTicket(ownershipKey, key, operation, acknowledgement, routing)
      : undefined
    await completeForkAttempt(key, storageKey, attempt, ticket ? null : acknowledgement)
    if (acknowledgement)
      void retryAcknowledgement(key, request, acknowledgement, acknowledge, ticket)
  } catch (error) {
    // Retain the pending ID if local persistence failed to transition it.
    if (abandoned) throw error
    console.warn('[Wework] Could not retire pending fork operation', error)
  }
  if (abandoned) return 'closed'
  if (deleted) await consume(operation, response)
}

function withForkLocks(
  keys: string[],
  operation: () => Promise<RuntimeTaskForkOutcome>
): Promise<RuntimeTaskForkOutcome> {
  const ordered = [...new Set(keys)].sort()
  function acquire(index: number): Promise<RuntimeTaskForkOutcome> {
    const key = ordered[index]
    if (key === undefined) return operation()
    return navigator.locks.request(forkStorageKey(key), { ifAvailable: true }, async lock => {
      if (!lock) throw new Error('This fork is already in progress')
      return acquire(index + 1)
    })
  }
  return acquire(0)
}

/** Retain one durable operation ID until its result is observed. */
export async function runRuntimeTaskFork(
  ownershipKey: string,
  request: RuntimeTaskForkRequest,
  transport: RuntimeTaskForkTransport,
  consume: ForkResponseConsumer,
  routing?: ForkRouting
): Promise<RuntimeTaskForkOutcome> {
  const { forkRuntimeTask: send, supportsTurnReceipts } = transport
  const aliases = routing?.aliases.length ? routing.aliases : [request.source.deviceId]
  const route = { aliases, runtimeInstanceId: routing?.runtimeInstanceId }
  const canonical = aliases[0]!
  const sameDevice =
    request.source.deviceId === request.target.deviceId || aliases.includes(request.target.deviceId)
  const freshRequest = sameDevice
    ? {
        ...request,
        source: { ...request.source, deviceId: canonical },
        target: { ...request.target, deviceId: canonical },
      }
    : request
  const runUnkeyed = async () => {
    if (request.forkOperationId || request.forkRecoveryToken)
      throw new Error('This fork recovery is unavailable')
    await consume(request, await send(request))
  }
  if (!supportsForkReceipt(freshRequest)) return runUnkeyed()

  const taskId = request.source.taskId
  const threadId = runtimeThreadId(request.source) ?? taskId
  const sourceIds = taskId === threadId ? [taskId] : [taskId, threadId]
  const keys = await Promise.all(
    aliases.flatMap(deviceId =>
      sourceIds.map(async sourceId => ({
        deviceId,
        sourceId,
        key: await pendingForkStorageKey(ownershipKey, deviceId, sourceId, request.lastTurnId),
      }))
    )
  )
  const preferredKey = keys[sourceIds.length - 1]!.key

  // A discovery refresh may add a canonical device while the previous alias is
  // still writing its first record. Own every candidate before looking for it.
  return withForkLocks(
    keys.map(({ key }) => key),
    async () => {
      for (const { deviceId, sourceId, key } of keys) {
        if (key === preferredKey && aliases.length === 1 && supportsTurnReceipts) continue
        const storageKey = forkStorageKey(key)
        const record = await readForkState(key, storageKey)
        if (!record) {
          if (supportsTurnReceipts && key !== preferredKey)
            retryFailedForkAck(
              key,
              transport.replayRuntimeTaskFork ?? send,
              route.runtimeInstanceId
            )
          continue
        }
        // The UUID fingerprints the originally submitted source and device.
        const source = { ...request.source, deviceId }
        if (sourceId !== threadId) {
          delete source.threadId
          delete source.runtimeHandle
        }
        const savedRequest = { ...request, source, target: { ...request.target, deviceId } }
        const state = parseForkState(record)
        if (!state || state.pending) {
          if (
            !supportsTurnReceipts &&
            !state?.pending?.replayUnsupported &&
            !isLocalPendingForkCloseToken(request.forkRecoveryToken)
          )
            throw new RuntimeTaskForkReplayUnsupportedError()
          return runPendingFork(ownershipKey, key, savedRequest, transport, consume, route)
        }
        if (supportsTurnReceipts) {
          if (key !== preferredKey)
            retryFailedForkAck(
              key,
              transport.replayRuntimeTaskFork ?? send,
              route.runtimeInstanceId
            )
          const oldAck = state.acknowledgements.find(entry => !acknowledging.has(entry.operationId))
          if (oldAck)
            void retryAcknowledgement(
              key,
              savedRequest,
              oldAck,
              transport.replayRuntimeTaskFork ?? send
            )
        }
      }
      if (supportsTurnReceipts)
        return runPendingFork(ownershipKey, preferredKey, freshRequest, transport, consume, route)
      return runUnkeyed()
    }
  )
}
