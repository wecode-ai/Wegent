import type {
  RuntimeTaskAddress,
  RuntimeTranscriptRequest,
  RuntimeTranscriptResponse,
} from '@/types/api'
import {
  projectRuntimePaneTranscript,
  supersededTurnReconciliationOptions,
  transcriptRangeFromPage,
} from '@wegent/chat-core/runtime-transcript-page'
import type { RuntimePaneTranscript } from '@/types/workbench'
import { isStandInIdentityTask } from '@/lib/runtime-task-visibility'
import { logRuntimeTaskCreateStage } from '@/lib/runtime-create-diagnostics'
import {
  abortableRuntimeRead,
  cancelledRuntimeRead,
  subscribeRuntimeRead,
  type RuntimeReadOptions,
  type SharedRuntimeRead,
} from './runtimeConversationReadCancellation'
import {
  abortRuntimeConversationHydration,
  adoptRuntimeConversationThread,
  beginRuntimeConversationHydration,
  beginRuntimeConversationOperation,
  completeRuntimeConversationHydration,
  getRuntimeConversationTurns,
  getRuntimeConversationHandoffSegments,
  runtimeConversationKey,
} from './runtimeConversationCache'

import {
  hydrationByConversation,
  recordRuntimeTranscriptAuthority,
  threadIdsByConversation,
} from './runtimeConversationCacheStore'

type Reader = (
  request: RuntimeTranscriptRequest,
  options?: RuntimeReadOptions
) => Promise<RuntimeTranscriptResponse>
type ReadOptions = Omit<RuntimeTranscriptRequest, keyof RuntimeTaskAddress>
type SynchronizationOptions = ReadOptions &
  RuntimeReadOptions & { isolated?: boolean; authorityScope?: string; refreshAfterTurnId?: string }
interface Writer {
  threadId?: string | null
  generation: number
  navigationRevision: number
  pending?: Promise<void>
  controllers: Set<AbortController>
}
const requests = new Map<string, SharedRuntimeRead<RuntimePaneTranscript>>()
const conversations = new Map<string, Writer>()
export class SupersededConversationRead extends Error {}

function navigationScope(address: RuntimeTaskAddress, writer: Writer) {
  const key = runtimeConversationKey(address)
  const active = getRuntimeConversationHandoffSegments(address).active
  return JSON.stringify([
    key,
    threadIdsByConversation.get(key) ?? writer.threadId,
    active?.segmentId,
    active?.nativeSessionId,
    active?.firstTurnId,
    writer.navigationRevision,
  ])
}

/** Canonical page projection is shared by snapshot writers and isolated viewers. */
async function readRuntimeConversation(
  read: Reader,
  address: RuntimeTaskAddress,
  options: ReadOptions,
  signal?: AbortSignal
): Promise<RuntimePaneTranscript> {
  if (signal?.aborted) throw cancelledRuntimeRead()
  const response = await (signal
    ? abortableRuntimeRead(read({ ...address, ...options }, { signal }), signal)
    : read({ ...address, ...options }))
  if (signal?.aborted) throw cancelledRuntimeRead()
  if (!Array.isArray(response.turns))
    throw new Error('Runtime transcript response is missing canonical turns')
  return projectRuntimePaneTranscript(response)
}

/** All viewers and recovery triggers share one serial snapshot writer per conversation. */
export function synchronizeRuntimeConversation(
  read: Reader,
  address: RuntimeTaskAddress,
  { isolated, signal, authorityScope, refreshAfterTurnId, ...options }: SynchronizationOptions = {}
): Promise<RuntimePaneTranscript> {
  if (signal?.aborted) return Promise.reject(cancelledRuntimeRead())
  if (isolated) return readRuntimeConversation(read, address, options, signal)
  const conversationKey = runtimeConversationKey(address)
  const writer: Writer = conversations.get(conversationKey) ?? {
    generation: 0,
    navigationRevision: 0,
    controllers: new Set(),
  }
  // An assistant's native thread can rotate while its viewers still hold the
  // previous address. Only the transcript identifies its current thread.
  const threadId = isStandInIdentityTask(address) ? undefined : address.threadId
  if (threadId && writer.threadId && threadId !== writer.threadId) {
    writer.generation += 1
    for (const controller of writer.controllers) controller.abort()
    writer.pending = undefined
  }
  if (threadId) writer.threadId = threadId
  conversations.set(conversationKey, writer)
  const generation = writer.generation
  const navigation = options.navigationOnly ? navigationScope(address, writer) : undefined
  const requestKey = JSON.stringify([
    conversationKey,
    authorityScope,
    address.threadId ?? writer.threadId,
    generation,
    address.projectSession?.projectId ?? null,
    address.projectSession?.issueId ?? null,
    options.limit ?? null,
    options.refresh ?? false,
    options.beforeCursor ?? null,
    options.afterCursor ?? null,
    options.includeFullContent ?? false,
    options.conversationContextOnly ?? false,
    navigation,
    options.reconcileClientUserMessageIds?.slice().sort() ?? null,
    refreshAfterTurnId ?? null,
  ])
  const existing = requests.get(requestKey)
  if (existing && !existing.controller.signal.aborted) {
    diagnoseRead('join', address, options)
    return subscribeRuntimeRead(existing, signal)
  }
  const controller = new AbortController()
  writer.controllers.add(controller)
  const previous = writer.pending
  const operation = beginRuntimeConversationOperation(address)
  const pending = (async () => {
    await Promise.resolve()
    if (previous)
      await abortableRuntimeRead(
        previous.catch(() => undefined),
        controller.signal
      )
    if (controller.signal.aborted) throw cancelledRuntimeRead()
    if (writer.generation !== generation) throw new SupersededConversationRead()
    const last = getRuntimeConversationHandoffSegments(address).activeWithFinalizedHistory
    const session = last?.runtime === 'claude_code' ? last.nativeSessionId : undefined
    const complete =
      last?.executionState === 'completed' && (last.runtime !== 'claude_code' || !!session)
    const pageOptions = options.navigationOnly
      ? options
      : {
          ...options,
          ...(complete ? { knownCompletedHandoffSegmentId: last.segmentId } : {}),
          ...(complete && session ? { knownCompletedHandoffSessionId: session } : {}),
          ...supersededTurnReconciliationOptions(
            address,
            options,
            getRuntimeConversationTurns(address)
          ),
        }
    if (!options.navigationOnly) adoptRuntimeConversationThread(address, threadId)
    const token = options.navigationOnly ? null : beginRuntimeConversationHydration(address)
    try {
      diagnoseRead('start', address, options)
      const transcript = await abortableRuntimeRead(
        readRuntimeConversation(read, address, pageOptions, controller.signal),
        controller.signal
      )
      diagnoseRead('resolved', address, options)
      if (writer.generation !== generation) throw new SupersededConversationRead()
      // Only a page carrying replacement markers supersedes a concurrent preload.
      // An empty page navigation list leaves the pane's existing markers intact.
      if (
        navigation !== undefined &&
        (!operation.isCurrent() || navigation !== navigationScope(address, writer))
      ) {
        return { ...transcript, turnNavigation: undefined }
      }
      if (
        token &&
        operation.isCurrent() &&
        hydrationByConversation.get(runtimeConversationKey(address))?.token === token
      ) {
        if (transcript.turnNavigation?.length) writer.navigationRevision += 1
        const authorityThread =
          transcript.threadId ||
          threadIdsByConversation.get(runtimeConversationKey(address)) ||
          null
        completeRuntimeConversationHydration(
          address,
          token,
          transcript.turns,
          transcript.threadId,
          transcript.supersededTurnIds,
          transcriptRangeFromPage(transcript),
          transcript.handoffSegments
        )
        if (operation.isCurrent() && !controller.signal.aborted)
          recordRuntimeTranscriptAuthority(
            address,
            transcript.turns,
            authorityScope,
            authorityThread
          )
      } else if (token) {
        abortRuntimeConversationHydration(address, token)
      }
      return transcript
    } catch (error) {
      diagnoseRead('rejected', address, options)
      if (token) abortRuntimeConversationHydration(address, token)
      throw error
    }
  })()
    .catch(error => {
      if (writer.generation !== generation) throw new SupersededConversationRead()
      throw error
    })
    .finally(() => {
      operation.dispose()
      if (requests.get(requestKey)?.promise === pending) requests.delete(requestKey)
      writer.controllers.delete(controller)
      if (writer.controllers.size === 0) conversations.delete(conversationKey)
    })
  // Navigation reads wait for earlier snapshots but never hold up the next page.
  // A cancelled queued writer must still preserve its predecessor's barrier.
  if (!options.navigationOnly) {
    writer.pending = Promise.allSettled([previous, pending]).then(() => undefined)
  }
  const shared = { promise: pending, controller, consumers: 0 }
  requests.set(requestKey, shared)
  return subscribeRuntimeRead(shared, signal)
}

function diagnoseRead(action: string, address: RuntimeTaskAddress, options: ReadOptions): void {
  if (import.meta.env.VITE_WEWORK_E2E !== 'true') return
  logRuntimeTaskCreateStage('conversation-read', {
    action,
    taskId: address.taskId,
    projectSession: Boolean(address.projectSession),
    limit: options.limit ?? null,
    navigationOnly: options.navigationOnly === true,
  })
}

/** Viewing a child thread does not adopt it as the task's current conversation. */
export async function readRuntimeThreadConversation(
  read: Reader,
  address: RuntimeTaskAddress,
  { signal, ...options }: ReadOptions & RuntimeReadOptions = {}
): Promise<RuntimePaneTranscript> {
  if (!address.threadId) throw new Error('A thread view requires an explicit thread identity')
  const transcript = await readRuntimeConversation(read, address, options, signal)
  if (transcript.threadId !== address.threadId)
    throw new Error('Runtime returned a different thread for the requested view')
  return transcript
}
