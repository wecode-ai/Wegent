import { invokeDesktopHost } from '@/api/dsh/desktopHost'
import { isElectronRuntime } from '@/lib/runtime-environment'
import type { RuntimeTaskForkRequest, RuntimeTaskForkResponse } from '@/types/api'
import { runtimeThreadId } from './useWorkbenchRuntimeMessaging'

type ForkRequest = (request: RuntimeTaskForkRequest) => Promise<RuntimeTaskForkResponse>
type ForkResponseConsumer = (
  request: RuntimeTaskForkRequest,
  response: RuntimeTaskForkResponse
) => Promise<void>

function supportsForkReceipt(request: RuntimeTaskForkRequest): boolean {
  const runtime = request.source.runtime ?? request.source.runtimeHandle?.runtime
  return Boolean(
    request.lastTurnId &&
    request.source.deviceId === request.target.deviceId &&
    (typeof runtime !== 'string' || runtime.toLowerCase() === 'codex')
  )
}

async function pendingForkStorageKey(ownershipKey: string, request: RuntimeTaskForkRequest) {
  const { source, target, lastTurnId, title, modelSelection } = request
  // Use the source task's durable identity, not optional address metadata or
  // materialized model credentials.
  const identity = JSON.stringify([
    ownershipKey,
    source.deviceId,
    runtimeThreadId(source) ?? source.taskId,
    target.deviceId,
    target.workspacePath,
    lastTurnId,
    title ?? null,
    modelSelection
      ? [
          modelSelection.modelName,
          modelSelection.modelType ?? null,
          Object.entries(modelSelection.options ?? {}).sort(),
        ]
      : null,
  ])
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(identity))
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
}

/** Retain one durable operation ID until its accepted child is observed. */
export async function runRuntimeTaskFork(
  ownershipKey: string,
  request: RuntimeTaskForkRequest,
  send: ForkRequest,
  consume: ForkResponseConsumer
): Promise<void> {
  if (!supportsForkReceipt(request)) {
    await consume(request, await send(request))
    return
  }
  const key = await pendingForkStorageKey(ownershipKey, request)
  const storageKey = `wework.runtime-fork.pending.${key}`
  const desktop = isElectronRuntime()
  await navigator.locks.request(storageKey, { ifAvailable: true }, async lock => {
    if (!lock) throw new Error('This fork is already in progress')
    const pendingId = desktop
      ? await invokeDesktopHost<string | null>('rendererStorage.readPendingForkOperation', { key })
      : localStorage.getItem(storageKey)
    // A recovery dialog from another, already completed attempt must never
    // dispatch a new fork with its obsolete operation ID.
    if (request.forkOperationId && request.forkOperationId !== pendingId) {
      throw new Error('This fork recovery is no longer pending')
    }
    const forkOperationId = pendingId ?? crypto.randomUUID()
    if (!pendingId) {
      if (desktop) {
        await invokeDesktopHost('rendererStorage.createPendingForkOperation', {
          key,
          operationId: forkOperationId,
        })
      } else {
        localStorage.setItem(storageKey, forkOperationId)
      }
    }
    const operation = { ...request, forkOperationId }
    const response = await send(operation)
    await consume(operation, response)
    if (!response.accepted) return
    if (response.forkOperationId && response.forkOperationId !== forkOperationId) return

    try {
      if (desktop) {
        await invokeDesktopHost('rendererStorage.retirePendingForkOperation', {
          key,
          operationId: forkOperationId,
        })
      } else {
        localStorage.removeItem(storageKey)
      }
    } catch (error) {
      // Keep the executor receipt recoverable if local retirement failed.
      console.warn('[Wework] Could not retire pending fork operation', error)
      return
    }
    // Older executors don't echo an operation ID and have no receipt to retire.
    if (response.forkOperationId === forkOperationId) {
      // The acknowledgement needs only the original task identity. Avoid
      // resolving model references in the source's runtime metadata again.
      const source = { ...operation.source }
      delete source.runtimeHandle
      const threadId = runtimeThreadId(operation.source)
      void send({
        ...operation,
        source: { ...source, ...(threadId ? { threadId } : {}) },
        forkReceiptAckChildId: response.target.threadId ?? response.target.taskId,
      })
        .then(ack => {
          if (!ack.accepted) throw new Error(ack.error || 'Fork receipt acknowledgement failed')
        })
        .catch(error => console.warn('[Wework] Could not acknowledge accepted fork receipt', error))
    }
  })
}
