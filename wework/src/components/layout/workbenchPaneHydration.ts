import { findRuntimeProvider } from '@/providers'
import { SupersededConversationRead } from '@/features/workbench/runtimeConversationSynchronization'

import { syncRuntimeGoal } from '@/features/workbench/runtimeTaskLifecycle/goalSynchronization'
import { transcriptRangeFromPage } from '@wegent/chat-core/runtime-transcript-page'

import { scheduleDeferredLoad } from '@/lib/scheduleDeferredLoad'
import { logRuntimeTaskCreateStage } from '@/lib/runtime-create-diagnostics'

import {
  beginRuntimeGoalSnapshot,
  getRuntimeConversationMessages,
  getRuntimeConversationSnapshot,
  getRuntimeConversationTurns,
  isRuntimeGoalSnapshotCurrent,
  runtimeConversationSnapshotSettlesLatestTurn,
} from '@/features/workbench/runtimeConversationCache'

import { committedRuntimeTranscriptSource } from '@/features/workbench/runtimeConversationCacheStore'
import type { PaneCommandContext } from './workbenchPaneCommandContext'
import { EMPTY_TRANSCRIPT_PAGE, type PaneTranscriptState } from './workbenchPaneSessionState'
import {
  runtimeTaskLoadAddressKey,
  runtimeTranscriptHasMoreBefore,
  isPendingGoalVisibleForRuntimeTarget,
  getRuntimePaneGoalSeed,
  resolveHydratedRuntimeGoal,
  runtimeAddressDebug,
  summarizeWorkbenchMessages,
  debugRuntimePaneMessageFlow,
} from './workbenchPaneSessionHelpers'
export function hydrateRuntimePaneGoal(context: PaneCommandContext, signal: AbortSignal) {
  const { getRuntimeGoal, lifecycleStore, runtimeTaskLoadTarget } = context.frame
  const { setPendingGoalState } = context.actions

  if (!runtimeTaskLoadTarget) return

  const seededGoal = getRuntimePaneGoalSeed(runtimeTaskLoadTarget.address, context.ownerKey)
  if (seededGoal) {
    lifecycleStore.goalStatusReceived(runtimeTaskLoadTarget.address, seededGoal.goal.status)
    setPendingGoalState(current =>
      current && isPendingGoalVisibleForRuntimeTarget(current, runtimeTaskLoadTarget.address)
        ? current
        : seededGoal
    )
  }

  if (context.frame.paneStatus.isCreatingTask) return

  const snapshotVersion = beginRuntimeGoalSnapshot(runtimeTaskLoadTarget.address)
  void getRuntimeGoal(runtimeTaskLoadTarget.address)
    .then(response => {
      if (
        !signal.aborted &&
        response.accepted &&
        isRuntimeGoalSnapshotCurrent(runtimeTaskLoadTarget.address, snapshotVersion)
      ) {
        const loadedGoal = response.goal ?? null
        const resolvedGoal = resolveHydratedRuntimeGoal(
          runtimeTaskLoadTarget.address,
          loadedGoal,
          seededGoal,
          context.ownerKey
        )
        if (import.meta.env.VITE_WEWORK_RUNTIME_DEBUG === '1') {
          console.info('[Wework] Runtime goal hydration resolved', {
            address: runtimeAddressDebug(runtimeTaskLoadTarget.address),
            accepted: response.accepted,
            goalStatus: loadedGoal?.status ?? null,
          })
        }
        syncRuntimeGoal(lifecycleStore, runtimeTaskLoadTarget.address, resolvedGoal)
        if (loadedGoal?.status === 'active') {
          void context.live.refreshWorkLists().catch(() => undefined)
        }
      }
    })
    .catch(error => {
      if (!signal.aborted) {
        console.error('[Wework] Runtime goal load failed', {
          address: runtimeAddressDebug(runtimeTaskLoadTarget.address),
          error,
        })
      }
    })
}
export function hydrateRuntimePaneTranscript(
  context: PaneCommandContext,
  signal: AbortSignal,
  publishTranscript: (changes: Partial<PaneTranscriptState>) => void
) {
  const {
    runtimeTranscriptPageSize,
    lifecycleStore,
    runtimeTaskLoadTarget,
    loadRuntimeTranscriptForPane,
    isTranscriptScopeCurrent,
  } = context.frame
  if (!runtimeTaskLoadTarget) return

  const { key: loadKey, address } = runtimeTaskLoadTarget
  const clearLoading = () =>
    context.actions.setTranscriptLoadingKey(current => (current === loadKey ? null : current))
  const loaded = context.live.loadedRuntimeTranscript
  if (
    loaded?.key === loadKey &&
    (!loaded.source || loaded.source === committedRuntimeTranscriptSource(address)) &&
    context.live.displayedTranscriptIdentity === runtimeTaskLoadTarget.identityKey
  ) {
    clearLoading()
    return
  }

  context.live.loadedRuntimeTranscript = null
  let cancelNavigationLoad = () => {}
  signal.addEventListener('abort', () => cancelNavigationLoad(), { once: true })
  // Mark the opened conversation as recently used while the read is in flight.
  const seededMessages = getRuntimeConversationMessages(address)
  const seededCount = seededMessages.length
  context.live.displayedTranscriptIdentity = runtimeTaskLoadTarget.identityKey
  debugRuntimePaneMessageFlow('transcript-load-start', () => ({
    address: runtimeAddressDebug(address),
    key: loadKey,
    seededCount,
    seededMessages: summarizeWorkbenchMessages(seededMessages),
  }))
  publishTranscript({
    ...EMPTY_TRANSCRIPT_PAGE,
    transcriptLoadingKey: loadKey,
    transcriptError: null,
    transcriptLoadingMoreBeforeKey: null,
  })
  const turnsAtLoadStart = getRuntimeConversationTurns(address)
  void Promise.resolve()
    .then(() =>
      loadRuntimeTranscriptForPane(address, {
        limit: runtimeTranscriptPageSize,
      })
    )
    .then(transcript => {
      logRuntimeTaskCreateStage('pane-transcript-received', {
        taskId: address.taskId,
        deviceId: address.deviceId,
        cancelled: signal.aborted,
        messageCount: transcript.messages.length,
        turnCount: transcript.turns.length,
      })
      if (!signal.aborted && isTranscriptScopeCurrent()) {
        const preserveActiveTurn =
          getRuntimeConversationTurns(address) !== turnsAtLoadStart &&
          (lifecycleStore.getTask(address)?.derived.isRunning ?? false) &&
          !runtimeConversationSnapshotSettlesLatestTurn(address, transcript.turns)
        lifecycleStore.syncTranscript(address, transcript, { preserveActiveTurn })
        if (signal.aborted || !isTranscriptScopeCurrent()) return
        const hasMoreBefore = runtimeTranscriptHasMoreBefore(transcript)
        // Reuse a complete read when the inventory catches up with its confirmed thread.
        // Partial pages still need a fresh cursor and navigation scope on address changes.
        const source = committedRuntimeTranscriptSource(address)
        context.live.loadedRuntimeTranscript =
          transcript.threadId &&
          !hasMoreBefore &&
          !transcript.hasMoreAfter &&
          !transcript.historyUnavailable &&
          transcript.runtime === address.runtime &&
          source?.deref() === transcript
            ? { key: runtimeTaskLoadAddressKey(address, transcript.threadId), source }
            : { key: loadKey }
        publishTranscript({
          transcriptLoadingKey: null,
          transcriptFullContent: transcript.fullContent === true,
          transcriptHasMoreBefore: hasMoreBefore,
          transcriptBeforeCursor: transcript.beforeCursor ?? null,
          loadedTranscriptRanges: transcriptRangeFromPage(transcript),
          turnNavigation: transcript.turnNavigation?.length
            ? transcript.turnNavigation
            : EMPTY_TRANSCRIPT_PAGE.turnNavigation,
        })
        debugRuntimePaneMessageFlow('transcript-load-resolved', () => {
          const nextMessages = getRuntimeConversationSnapshot(address).messages
          return {
            address: runtimeAddressDebug(address),
            key: loadKey,
            transcriptCount: transcript.messages.length,
            seededCount,
            resetSource: transcript.messages.length > 0 ? 'transcript' : 'seed',
            nextCount: nextMessages.length,
            hasThread: Boolean(transcript.threadId),
            runtimeMatches: transcript.runtime === address.runtime,
            partial: hasMoreBefore || Boolean(transcript.hasMoreAfter),
            historyUnavailable: Boolean(transcript.historyUnavailable),
            committed: source?.deref() === transcript,
            nextMessages: summarizeWorkbenchMessages(nextMessages),
          }
        })
        if (
          findRuntimeProvider(transcript.runtime)?.conversationPolicy
            .preloadTurnNavigationOnPartialTranscript &&
          transcript.fullContent !== true &&
          hasMoreBefore &&
          !signal.aborted &&
          (!transcript.turnNavigation || transcript.turnNavigation.length === 0)
        ) {
          cancelNavigationLoad = scheduleDeferredLoad(() => {
            void context.commands.loadTurnNavigation(signal)
          })
        }
      }
    })
    .catch(error => {
      if (!signal.aborted && isTranscriptScopeCurrent()) {
        if (error instanceof SupersededConversationRead) return clearLoading()
        context.live.loadedRuntimeTranscript = null
        publishTranscript({
          ...EMPTY_TRANSCRIPT_PAGE,
          transcriptLoadingKey: null,
          transcriptError: error,
        })
        console.error('[Wework] Runtime pane transcript load failed', {
          key: loadKey,
          address,
          error,
        })
      }
    })
    .finally(() => {
      debugRuntimePaneMessageFlow('transcript-load-settled', () => ({
        key: loadKey,
        cancelled: signal.aborted,
        activeKey: context.live.runtimeTaskLoadTarget?.key,
      }))
    })
}
