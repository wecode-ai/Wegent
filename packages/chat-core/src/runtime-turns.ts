import { findTurnItem, replaceTurnItem } from './runtime-turn-item-index'
import { completeRuntimeTurnTiming } from "./runtime-turn-helpers";
import { commandExecutionPayload } from "./command-execution";
import type { RuntimePaneMessageAction } from "./runtime-conversation";

import type {
  ProcessingBlock,
  RuntimeConversationItem,
  RuntimeConversationTurn,
  WorkbenchMessage,
} from "./runtime-conversation";
import {
  mergeRuntimeConversationTurn,
  mergeRuntimeConversationItem,
  orderRuntimeConversationTurns,
  isTerminalProcessingBlockStatus,
  isUnsettledTurnStatus,
} from "./runtime-turn-merge";
import {
  seedRuntimeConversationTurns,
  appendOptimisticUser,
  updateStartedTurn,
  bindAssistantTurn,
  updateTurn,
  updateFailedTurn,
  upsertAssistantText,
  applyCompletedAssistantContent,
  upsertReasoningChunk,
  upsertBlocks,
  upsertRuntimeBlock,
  replaceAssistantTextWithBlock,
  resolveRuntimeStreamingThinkingContent,
  latestRuntimeThinkingContent,
  boundVisibleRuntimeProcessingBlocks,
  settleProcessingBlocks,
  settleRuntimeReconnectingBlocks,
  hasAssistantChunkProgress,
  isRuntimeReconnectingBlock,
  mergeProcessingBlockUpdate,
  replaceAt,
} from "./runtime-turn-updates";
import { retainProjectionForPrepend, retainProjectionForTailItem } from './runtime-turn-projection'
import { prependHistory } from './runtime-history-pages'
import {
  haveConflictingUserMessageIds,
  indexRuntimeHistorySnapshot,
  independentHistoryTail,
  retainHistoryForPrepend,
  type TurnAliasChanges,
  runtimeConversationTurnAssistantKeys,
  runtimeConversationTurnClientUserMessageIds,
} from './runtime-history-index'
export { projectRuntimeConversationTurns } from "./runtime-turn-projection";
import { insertMissingOrderedEntries } from "./ordered-conversation-entries";

/** Materialize in-flight deltas against their observed base, then atomically publish native order.
 * Applying append-only deltas directly to history would duplicate output already persisted there.
 */
export function hydrateRuntimeConversationTurns(
  local: RuntimeConversationTurn[],
  snapshot: RuntimeConversationTurn[],
  actions: RuntimePaneMessageAction[],
  actionsAlreadyApplied = false,
  supersededTurnIds: readonly string[] = [],
  onPrepend?: (changed: RuntimeConversationTurn[]) => void
): RuntimeConversationTurn[] {
  if (snapshot.length && actions.length === 0 && supersededTurnIds.length === 0) {
    const tail = independentHistoryTail(local, snapshot)
    if (tail) {
      // The page may end inside the first loaded turn. Use the same
      // reconciliation for that boundary, including native item ordering.
      const prefix = reconcileTurns([local[0]], snapshot, [], true, [])
      const next = prependHistory(prefix, local, 1)
      retainHistoryForPrepend(local, next, prefix, tail)
      retainProjectionForPrepend(local, next, prefix)
      onPrepend?.(prefix)
      return next
    }
  }
  const turns = reconcileTurns(local, snapshot, actions, actionsAlreadyApplied, supersededTurnIds)
  indexRuntimeHistorySnapshot(turns, local)
  return turns
}

export function excludeSupersededTurns(
  turns: RuntimeConversationTurn[],
  superseded: ReadonlySet<string> | undefined
): RuntimeConversationTurn[] {
  return superseded?.size ? turns.filter(turn => !turn.id || !superseded.has(turn.id)) : turns
}

function reconcileTurns(
  local: RuntimeConversationTurn[],
  snapshot: RuntimeConversationTurn[],
  actions: RuntimePaneMessageAction[],
  actionsAlreadyApplied: boolean,
  supersededTurnIds: readonly string[]
): RuntimeConversationTurn[] {
  const superseded = new Set(supersededTurnIds);
  if (superseded.size) {
    local = excludeSupersededTurns(local, superseded)
    snapshot = excludeSupersededTurns(snapshot, superseded)
    actions = actions.filter(action =>
      action.type === 'reset' || !action.subtaskId || !superseded.has(action.subtaskId)
    )
  }
  const discardedItemsByTurn = new Map<string, Set<string>>();
  for (const action of actions) {
    if (action.type !== "assistant_items_discarded") continue;
    const discarded =
      discardedItemsByTurn.get(action.subtaskId) ?? new Set<string>();
    for (const id of action.itemIds) discarded.add(id);
    discardedItemsByTurn.set(action.subtaskId, discarded);
  }
  if (discardedItemsByTurn.size > 0) {
    // This read may have started before the retry discarded its provisional text.
    snapshot = snapshot.map((turn) => {
      const discarded = turn.id && discardedItemsByTurn.get(turn.id);
      if (!discarded) return turn;
      const items = turn.items.filter((item) => !discarded.has(item.id));
      return items.length === turn.items.length ? turn : { ...turn, items };
    });
  }
  const localIds = new Set<string | null>();
  const localUserIds = new Set<string>();
  const boundUserIds = new Set<string>();
  for (const turn of local) {
    localIds.add(turn.id)
    for (const id of runtimeConversationTurnClientUserMessageIds(turn)) {
      localUserIds.add(id);
      if (turn.id !== null) boundUserIds.add(id);
    }
  }
  // A viewer can attach after turn/start. Native history supplies that turn's prerequisites.
  const recoveredStreamingTurnIds = new Set<string>();
  const newSnapshotTurns = snapshot.filter((turn) => {
    if (localIds.has(turn.id)) return false;
    const userIds = runtimeConversationTurnClientUserMessageIds(turn);
    if (
      actionsAlreadyApplied &&
      actions.length > 0 &&
      turn.id &&
      isUnsettledTurnStatus(turn.status) &&
      !userIds.some((id) => boundUserIds.has(id))
    ) {
      recoveredStreamingTurnIds.add(turn.id);
      // A matching optimistic user has no native turn ID yet. Join it
      // before applying events addressed to the newly recovered turn.
      return true;
    }
    return !userIds.some((id) => localUserIds.has(id));
  });
  let observed = mergeRuntimeConversationTurns(local, newSnapshotTurns);
  const recoveredById = new Map<
    string,
    { turn: RuntimeConversationTurn; snapshotOutputIds: Set<string> }
  >();
  if (recoveredStreamingTurnIds.size > 0) {
    for (const turn of observed) {
      if (turn.id && recoveredStreamingTurnIds.has(turn.id)) {
        const snapshotOutputIds = new Set<string>();
        for (const item of turn.items) {
          if (
            item.type === "block" &&
            item.block.type === "tool" &&
            item.block.toolOutput != null &&
            item.block.toolOutput !== ""
          ) {
            snapshotOutputIds.add(item.id);
          }
        }
        recoveredById.set(turn.id, { turn, snapshotOutputIds });
      }
    }
  }
  const updatedTextIds = new Set<string>();
  const recoveringTurnIds = new Set<string>();
  for (const action of actions) {
    // Events delivered before a missing start is restored could not attach
    // to the local turn. Replay them in order on the active turn from history.
    if (!actionsAlreadyApplied) {
      observed = reduceRuntimeConversationTurns(observed, action);
    } else if (
      (action.type === "block_created" ||
        action.type === "block_updated" ||
        action.type === "assistant_items_discarded") &&
      action.subtaskId
    ) {
      const recovered = recoveredById.get(action.subtaskId);
      if (recovered) {
        // An unpositioned delta cannot be appended to output from a snapshot
        // that may already include it. Cumulative output updates still apply.
        const replay =
          action.type === "block_updated" &&
          action.updates.toolOutputDelta !== undefined &&
          recovered.snapshotOutputIds.has(action.blockId)
            ? { ...action, updates: { ...action.updates, toolOutputDelta: undefined } }
            : action;
        [recovered.turn] = reduceRuntimeConversationTurns([recovered.turn], replay);
      }
    }
    if (
      (action.type === "assistant_chunk" || action.type === "assistant_done") &&
      action.itemId
    ) {
      updatedTextIds.add(action.itemId);
    }
    if (
      action.type === "block_created" &&
      action.subtaskId &&
      isRuntimeReconnectingBlock(action.block)
    ) {
      recoveringTurnIds.add(action.subtaskId);
    }
  }
  if (recoveredById.size > 0) {
    observed = observed.map((turn) => (turn.id && recoveredById.get(turn.id)?.turn) || turn);
  }
  const observedByTurn = new Map(observed.map((turn) => [turn.id, turn]));
  const classifiedSnapshot = preserveLiveClassifications(
    snapshot,
    observedByTurn,
    actions,
  );
  const reconciledSnapshot =
    recoveringTurnIds.size === 0
      ? classifiedSnapshot
      : classifiedSnapshot.map((turn) =>
          preserveLiveRecovery(
            turn,
            observedByTurn.get(turn.id),
            recoveringTurnIds,
          ),
        );
  const ordered = mergeRuntimeConversationTurns(observed, reconciledSnapshot)
  if (!updatedTextIds.size) return ordered
  return ordered.map(turn => {
    const latest = observedByTurn.get(turn.id)
    if (!latest) return turn
    const latestItems = new Map(latest.items.map(item => [item.id, item]))
    return {
      ...turn,
      items: turn.items.map(item => {
        const live = latestItems.get(item.id)
        if (
          item.type !== 'assistant_text' ||
          live?.type !== 'assistant_text' ||
          !updatedTextIds.has(item.id)
        )
          return item
        // Text deltas are append-only. A native snapshot may already include a received delta,
        // or even a suffix whose notification has not arrived; keep that complete prefix.
        return item.content.startsWith(live.content)
          ? item
          : {
              ...item,
              content: live.content,
              streamTextOffset: live.streamTextOffset,
            }
      }),
    }
  })
}

function preserveLiveClassifications(
  snapshot: RuntimeConversationTurn[],
  observedByTurn: ReadonlyMap<string | null, RuntimeConversationTurn>,
  actions: RuntimePaneMessageAction[],
): RuntimeConversationTurn[] {
  const replacements = actions.filter(
    (
      action,
    ): action is Extract<RuntimePaneMessageAction, { type: "block_created" }> =>
      action.type === "block_created" &&
      Boolean(action.replaceAssistantTextItemId),
  );
  if (replacements.length === 0) return snapshot;
  return snapshot.map((turn) => {
    let items = turn.items;
    for (const action of replacements) {
      if (action.subtaskId !== turn.id) continue;
      const previousId = action.replaceAssistantTextItemId;
      const live = observedByTurn
        .get(turn.id)
        ?.items.find((item) => item.id === action.block.id);
      if (
        live?.type !== "block" ||
        !items.some(
          (item) => item.type === "assistant_text" && item.id === previousId,
        )
      )
        continue;
      // The explicit native classification arrived during this historical read.
      // Use its latest observed block, including any subsequent live updates.
      items =
        live.id !== previousId && items.some((item) => item.id === live.id)
          ? items.filter((item) => item.id !== previousId)
          : replaceAssistantTextWithBlock(items, previousId, live.block)
    }
    return items === turn.items ? turn : { ...turn, items };
  });
}

function preserveLiveRecovery(
  snapshot: RuntimeConversationTurn,
  latest: RuntimeConversationTurn | undefined,
  recoveringTurnIds: ReadonlySet<string>,
): RuntimeConversationTurn {
  if (
    snapshot.status !== "failed" ||
    !snapshot.id ||
    !recoveringTurnIds.has(snapshot.id) ||
    !latest
  )
    return snapshot;
  // Recovery observed during this read supersedes its older failure snapshot.
  // A later live terminal event remains authoritative, including its real error.
  return {
    ...snapshot,
    status: latest.status,
    error: latest.error,
    errorType: latest.errorType,
    errorInfo: latest.errorInfo,
    completedAt: latest.completedAt,
    durationMs: latest.durationMs,
    stoppedNotice: latest.stoppedNotice,
  };
}

export function mergeRuntimeConversationTurns(
  localTurns: RuntimeConversationTurn[],
  snapshotTurns: RuntimeConversationTurn[],
): RuntimeConversationTurn[] {
  if (snapshotTurns.length === 0) return localTurns;
  if (!localTurns.length) return orderRuntimeConversationTurns(snapshotTurns)
  const localIndexByTurnId = new Map<string, number>()
  const localIndexByClientUserMessageId = new Map<string, number>()
  const boundary = snapshotTurns[0]
  const taskPage =
    boundary.runtimeMessageIndex !== undefined &&
    boundary.position === boundary.runtimeMessageIndex &&
    boundary.sessionOffset === undefined
  const localOrder = localTurns.map((turn, index) => {
    if (turn.id !== null) localIndexByTurnId.set(turn.id, index)
    for (const id of runtimeConversationTurnClientUserMessageIds(turn))
      localIndexByClientUserMessageId.set(id, index)
    // On return to a cached provider only the native suffix loses its
    // session-local positions. Keep the indexed history and its projections.
    if (
      taskPage &&
      turn.runtimeMessageIndex === undefined &&
      turn.sessionOffset === undefined &&
      turn.position !== undefined
    ) {
      return { ...turn, position: undefined }
    }
    return turn
  })
  const emittedLocalIndexes = new Set<number>();
  const retainedLocalIndexes = new Set<number>();
  const canonicalLocalTurnIds = new Map<number, string | null>();
  const snapshotUserMessageIds = new Set(
    snapshotTurns.flatMap(runtimeConversationTurnClientUserMessageIds),
  );
  const snapshotIndexByAssistantItemId =
    uniqueSnapshotIndexByAssistantItemId(snapshotTurns);
  const snapshotIds = new Set<string | null>()
  const merged = snapshotTurns.map((snapshotTurn) => {
    snapshotIds.add(snapshotTurn.id)
    const localIndex =
      (snapshotTurn.id === null
        ? undefined
        : localIndexByTurnId.get(snapshotTurn.id)) ??
      runtimeConversationTurnClientUserMessageIds(snapshotTurn)
        .map((id) => localIndexByClientUserMessageId.get(id))
        .find((index): index is number => index !== undefined);
    if (localIndex === undefined) return snapshotTurn;
    emittedLocalIndexes.add(localIndex);
    canonicalLocalTurnIds.set(localIndex, snapshotTurn.id);
    return mergeRuntimeConversationTurn(localOrder[localIndex], snapshotTurn);
  });

  localOrder.forEach((turn, index) => {
    if (emittedLocalIndexes.has(index)) return;
    const aliasSnapshotIndexes = new Set<number>();
    for (const id of runtimeConversationTurnAssistantKeys(turn)) {
      const snapshotIndex = snapshotIndexByAssistantItemId.get(id);
      if (
        snapshotIndex !== undefined &&
        !aliasSnapshotIndexes.has(snapshotIndex) &&
        // A provider can reuse an item ID across sessions. Two persisted
        // turn identities stay distinct even when a page omits the user row.
        (turn.runtimeMessageIndex === undefined ||
          merged[snapshotIndex].runtimeMessageIndex === undefined ||
          turn.id === merged[snapshotIndex].id) &&
        !haveConflictingUserMessageIds(turn, merged[snapshotIndex])
      ) {
        aliasSnapshotIndexes.add(snapshotIndex);
        if (aliasSnapshotIndexes.size > 1) break;
      }
    }
    if (aliasSnapshotIndexes.size === 1) {
      const snapshotIndex = aliasSnapshotIndexes.values().next().value;
      if (snapshotIndex !== undefined) {
        canonicalLocalTurnIds.set(index, merged[snapshotIndex].id);
        merged[snapshotIndex] = mergeRuntimeConversationTurn(
          turn,
          merged[snapshotIndex],
        );
        return;
      }
    }
    if (
      runtimeConversationTurnClientUserMessageIds(turn).some((id) =>
        snapshotUserMessageIds.has(id),
      )
    ) {
      return;
    }
    if (turn.id === null || !snapshotIds.has(turn.id)) {
      retainedLocalIndexes.add(index);
    }
  });
  for (const [index, id] of canonicalLocalTurnIds) {
    const turn = localOrder[index]
    if (id !== turn.id) localOrder[index] = { ...turn, id }
  }
  // A page may contain the live overlay but omit already loaded Goal turns.
  // Insert those turns beside their observed neighbors instead of appending
  // them after the page's live tail. Null-id optimistic users remain at the end.
  const ordered = insertMissingOrderedEntries(
    merged.filter(
      (turn): turn is RuntimeConversationTurn & { id: string } =>
        turn.id !== null,
    ),
    localOrder.filter(
      (turn, index): turn is RuntimeConversationTurn & { id: string } =>
        turn.id !== null &&
        (canonicalLocalTurnIds.has(index) || retainedLocalIndexes.has(index)),
    ),
  );
  const pending = [
    ...merged.filter((turn) => turn.id === null),
    ...localTurns.filter(
      (turn, index) => turn.id === null && retainedLocalIndexes.has(index),
    ),
  ];
  return orderRuntimeConversationTurns(
    [...ordered, ...pending],
    [localOrder, snapshotTurns],
  );
}

export function uniqueSnapshotIndexByAssistantItemId(
  turns: RuntimeConversationTurn[],
): Map<string, number> {
  const indexes = new Map<string, number>();
  const duplicates = new Set<string>();
  turns.forEach((turn, index) => {
    runtimeConversationTurnAssistantKeys(turn).forEach((id) => {
      const existing = indexes.get(id);
      if (existing === undefined) {
        indexes.set(id, index);
      } else if (existing !== index) {
        duplicates.add(id);
      }
    });
  });
  duplicates.forEach((id) => indexes.delete(id));
  return indexes;
}

function applyRuntimeBlockSnapshot(
  turn: RuntimeConversationTurn,
  block: ProcessingBlock,
  edits: TurnAliasChanges,
  replaceAssistantTextItemId?: string,
): RuntimeConversationTurn {
  const currentItems = isRuntimeReconnectingBlock(block)
    ? turn.items
    : settleRuntimeReconnectingBlocks(turn.items);
  const items = upsertRuntimeBlock(
    currentItems,
    replaceAssistantTextItemId,
    block,
    turn.status,
    edits,
  );
  return {
    ...turn,
    ...boundVisibleRuntimeProcessingBlocks(turn, items, edits),
    ...(!block.parentToolUseId &&
      !(block.type === "subagent" && block.agentThreadId) &&
      !isTerminalProcessingBlockStatus(block.status) && {
        status: "streaming" as const,
        completedAt: undefined,
        error: undefined,
        errorType: undefined,
        errorInfo: undefined,
        stoppedNotice: undefined,
      }),
    streamingThinkingContent:
      block.type === "thinking" || block.type === "tool"
        ? latestRuntimeThinkingContent(items)
        : block.type === "text" || block.type === "plan"
          ? undefined
          : turn.streamingThinkingContent,
  }
}

export function reduceRuntimeConversationTurns(
  turns: RuntimeConversationTurn[],
  action: RuntimePaneMessageAction,
): RuntimeConversationTurn[] {
  switch (action.type) {
    case "reset":
      return seedRuntimeConversationTurns(action.messages, turns);
    case "user_added":
      if (action.subtaskId) {
        return bindAssistantTurn(
          turns,
          { subtaskId: action.subtaskId, clientUserMessageId: action.message.id },
          action.message,
        );
      }
      return appendOptimisticUser(turns, action.message);
    case "assistant_started":
      return updateStartedTurn(turns, action);
    case "assistant_bound":
      return bindAssistantTurn(turns, action);
    case "assistant_chunk":
      return updateTurn(turns, action.subtaskId, (turn, edits) => {
        const settledItems = hasAssistantChunkProgress(action)
          ? settleRuntimeReconnectingBlocks(turn.items)
          : turn.items;
        const reasoning = upsertReasoningChunk(
          settledItems,
          action.subtaskId,
          action.reasoningChunk,
          edits,
        );
        let items = action.blocks?.length
          ? upsertBlocks(reasoning, action.blocks, edits)
          : reasoning
        const previousTail = turn.items.at(-1);
        const replacesTailText =
          items === turn.items &&
          previousTail?.type === "assistant_text" &&
          previousTail.id === action.itemId;
        const replacesTailReasoning =
          settledItems === turn.items &&
          !action.content &&
          !action.blocks?.length &&
          previousTail?.type === "block" &&
          previousTail.block.type === "thinking";
        if (action.content) {
          if (action.itemId) {
            items = upsertAssistantText(
              items,
              action.itemId,
              action.content,
              action.contentMode,
              action.offset,
              edits,
            );
          } else {
            console.warn(
              "[Wework] Dropped runtime assistant text without Codex item identity",
              {
                subtaskId: action.subtaskId,
              },
            );
          }
        }
        const next: RuntimeConversationTurn = {
          ...turn,
          ...boundVisibleRuntimeProcessingBlocks(turn, items, edits),
          status: isUnsettledTurnStatus(turn.status)
            ? "streaming"
            : turn.status,
          streamingThinkingContent: resolveRuntimeStreamingThinkingContent(
            turn,
            action,
            items,
          ),
        };
        if (
          (replacesTailText || replacesTailReasoning) &&
          next.items.at(-1) !== previousTail &&
          next.items.length === turn.items.length &&
          next.status === turn.status &&
          next.contentTruncated === turn.contentTruncated &&
          (replacesTailReasoning ||
            next.streamingThinkingContent === turn.streamingThinkingContent)
        ) {
          retainProjectionForTailItem(turn, next);
        }
        return next
      });
    case "assistant_items_discarded": {
      const discarded = new Set(action.itemIds);
      return updateTurn(
        turns,
        action.subtaskId,
        (turn, edits) => {
          const items = turn.items.filter(item => {
            if (!discarded.has(item.id)) return true
            edits.record(item)
            return false
          })
          return items.length === turn.items.length ? turn : { ...turn, items };
        },
        true,
      );
    }
    case "assistant_done":
      return updateTurn(turns, action.subtaskId, (turn, edits) => {
        const settled = settleRuntimeReconnectingBlocks(turn.items)
        const blocks = action.blocks?.length
          ? upsertBlocks(settled, action.blocks, edits)
          : settled
        const items = applyCompletedAssistantContent(
          settleProcessingBlocks(blocks),
          turn.id,
          action.itemId,
          action.content,
          edits,
        );
        return {
          ...turn,
          ...boundVisibleRuntimeProcessingBlocks(turn, items, edits),
          connectorAuth: action.connectorAuth,
          status: "done",
          streamingThinkingContent: undefined,
          ...completeRuntimeTurnTiming(turn, action),
          fileChanges: action.fileChanges ?? turn.fileChanges,
          error: undefined,
          errorType: undefined,
          errorInfo: undefined,
        }
      });
    case "assistant_cancelled":
      return updateTurn(turns, action.subtaskId, (turn) => {
        return {
          ...turn,
          items: settleRuntimeReconnectingBlocks(turn.items),
          status: "cancelled",
          streamingThinkingContent: undefined,
          ...completeRuntimeTurnTiming(turn, action),
          stoppedNotice: true,
        };
      });
    case "assistant_error":
      return updateFailedTurn(turns, action.subtaskId, (turn) => {
        return {
          ...turn,
          items: settleRuntimeReconnectingBlocks(turn.items),
          status: "failed",
          streamingThinkingContent: undefined,
          ...completeRuntimeTurnTiming(turn, action),
          connectorAuth: action.connectorAuth,
          error: action.error,
          errorType: action.errorType,
          errorInfo: action.errorInfo,
        };
      });
    case "file_changes_updated":
      return updateTurn(turns, action.subtaskId, (turn) => ({
        ...turn,
        fileChanges: action.fileChanges,
      }));
    case "block_created":
      return updateTurn(turns, action.subtaskId, (turn, edits) =>
        applyRuntimeBlockSnapshot(turn, action.block, edits, action.replaceAssistantTextItemId),
      );
    case "block_updated": {
      const update = (previous: RuntimeConversationTurn, edits: TurnAliasChanges) => {
        const snapshot =
          previous.status === "cancelled" ? undefined : action.snapshotBlock;
        const turn = snapshot ? applyRuntimeBlockSnapshot(previous, snapshot, edits) : previous
        const blockIndex = findTurnItem(turn.items, action.blockId, true);
        const previousBlock = turn.items[blockIndex];
        const command =
          previousBlock?.type === "block" &&
          commandExecutionPayload(previousBlock.block);
        const status = action.updates.status;
        const isTerminal =
          status !== undefined && isTerminalProcessingBlockStatus(status);
        // A command can exit after the turn has already been cancelled.
        if (turn.status === "cancelled" && (!command || !isTerminal))
          return turn;
        const currentItems =
          turn.status === "cancelled" ||
          (snapshot && !isRuntimeReconnectingBlock(snapshot)) ||
          (previousBlock?.type === "block" &&
            isRuntimeReconnectingBlock(previousBlock.block))
            ? turn.items
            : settleRuntimeReconnectingBlocks(turn.items);
        let items = currentItems;
        // Settlement preserves positions. Start at the block already found for
        // the state transition, including any duplicate IDs in loaded history.
        for (let index = blockIndex; index >= 0 && index < items.length; index++) {
          const item = items[index];
          if (item.type !== "block" || item.id !== action.blockId) continue;
          const nextItem = mergeRuntimeConversationItem(
            item,
            {
              ...item,
              block: mergeProcessingBlockUpdate(item.block, action.updates),
            },
            false,
          );
          if (items === currentItems) {
            items = replaceTurnItem(items, index, nextItem)
          } else {
            items[index] = nextItem
          }
          edits.record(item, nextItem);
        }
        const next: RuntimeConversationTurn = {
          ...turn,
          items,
          ...(status !== undefined &&
            !(
              previousBlock?.type === "block" &&
              (command ||
                previousBlock.block.parentToolUseId ||
                (previousBlock.block.type === "subagent" &&
                  previousBlock.block.agentThreadId))
            ) &&
            !isTerminal && {
              status: "streaming" as const,
              completedAt: undefined,
              error: undefined,
              errorType: undefined,
              errorInfo: undefined,
              stoppedNotice: undefined,
            }),
          streamingThinkingContent:
            previousBlock?.type === "block" &&
            previousBlock.block.type === "thinking"
              ? latestRuntimeThinkingContent(items)
              : previousBlock?.type === "block" &&
                  (previousBlock.block.type === "text" ||
                    previousBlock.block.type === "plan")
                ? undefined
                : turn.streamingThinkingContent,
        };
        if (
          !snapshot &&
          action.updates.parentToolUseId === undefined &&
          previousBlock?.type === "block" &&
          (previousBlock.block.type === "thinking" || previousBlock.block.type === "text") &&
          blockIndex === turn.items.length - 1 &&
          currentItems === turn.items &&
          next.status === turn.status &&
          next.completedAt === turn.completedAt &&
          next.error === turn.error &&
          next.errorType === turn.errorType &&
          next.errorInfo === turn.errorInfo &&
          next.stoppedNotice === turn.stoppedNotice
        ) {
          retainProjectionForTailItem(turn, next);
        }
        return next;
      };
      return updateTurn(turns, action.subtaskId, update, true);
    }
  }
}

function matchesGuidanceMessage(item: RuntimeConversationItem, messageId: string): boolean {
  return (
    item.type === 'user_message' &&
    (item.id === messageId || item.message.id === messageId)
  )
}

function removeGuidanceFromOtherTurns(
  turns: RuntimeConversationTurn[],
  turnId: string,
  messageId: string
): RuntimeConversationTurn[] {
  const matches = (item: RuntimeConversationItem) => matchesGuidanceMessage(item, messageId)
  return turns
    .filter(turn =>
      turn.id !== null || turn.clientUserMessageId !== messageId || !turn.items.every(matches)
    )
    .map(turn => {
      if (turn.id === turnId || !turn.items.some(matches)) return turn
      return { ...turn, items: turn.items.filter(item => !matches(item)) }
    })
}

export function appendRuntimeConversationGuidance(
  turns: RuntimeConversationTurn[],
  turnId: string | undefined,
  guidance: WorkbenchMessage & { role: 'user'; runtimeGuidance: true },
  source: 'steer' | 'reconcile' = 'reconcile'
): RuntimeConversationTurn[] {
  if (!turnId) return turns
  // A delayed receipt must not reopen a pending item on a previous turn.
  // The native applied event remains authoritative even after a turn changes.
  if (source === 'steer' && turns.at(-1)?.id !== turnId) return turns
  // Both desktop and temporary chats project the receipt into the target turn.
  // A matching applied event can settle that item without scanning older turns.
  let sameTurn = source === 'steer'
  const updated = updateTurn(turns, turnId, (turn, edits) => {
    const index = turn.items.findIndex(item => matchesGuidanceMessage(item, guidance.id))
    const existing = turn.items[index]
    if (existing?.type === 'user_message') {
      // Native delivery can precede the steer receipt.
      if (source === 'steer' && guidance.status === 'pending') return turn
      sameTurn =
        existing.message.runtimeGuidance === true &&
        existing.message.status === 'pending' &&
        guidance.status === 'done'
    }
    const item: RuntimeConversationItem = {
      id: existing?.type === 'user_message' ? existing.id : guidance.id,
      ...(existing?.position !== undefined ? { position: existing.position } : {}),
      type: 'user_message',
      message: {
        ...(existing?.type === 'user_message' ? existing.message : undefined),
        ...guidance,
        subtaskId: turnId,
        turnId,
      },
    }
    edits.record(existing, item)
    return {
      ...turn,
      items: index < 0 ? [...turn.items, item] : replaceAt(turn.items, index, item),
    }
  })
  return sameTurn ? updated : removeGuidanceFromOtherTurns(updated, turnId, guidance.id)
}
