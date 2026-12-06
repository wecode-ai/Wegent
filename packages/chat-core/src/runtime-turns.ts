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
  retainSettledReconnects,
  hasAssistantChunkProgress,
  isRuntimeReconnectingBlock,
  mergeProcessingBlockUpdate,
  replaceAt,
} from "./runtime-turn-updates";
import { retainProjectionForTailItem } from "./runtime-turn-projection";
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
): RuntimeConversationTurn[] {
  const superseded = new Set(supersededTurnIds);
  local = local.filter((turn) => !turn.id || !superseded.has(turn.id));
  const localIds = new Set(local.map((turn) => turn.id));
  const localUserIds = new Set(
    local.flatMap(runtimeConversationTurnClientUserMessageIds),
  );
  // A viewer can attach after turn/start. Native history supplies that turn's prerequisites.
  let observed = mergeRuntimeConversationTurns(
    local,
    snapshot.filter(
      (turn) =>
        !localIds.has(turn.id) &&
        !runtimeConversationTurnClientUserMessageIds(turn).some((id) =>
          localUserIds.has(id),
        ),
    ),
  );
  const updatedTextIds = new Set<string>();
  const recoveringTurnIds = new Set<string>();
  for (const action of actions) {
    if (!actionsAlreadyApplied)
      observed = reduceRuntimeConversationTurns(observed, action);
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
  return mergeRuntimeConversationTurns(observed, reconciledSnapshot)
    .filter((turn) => !turn.id || !superseded.has(turn.id))
    .map((turn) => {
      const latest = observedByTurn.get(turn.id);
      if (!latest || updatedTextIds.size === 0) return turn;
      const latestItems = new Map(latest.items.map((item) => [item.id, item]));
      return {
        ...turn,
        items: turn.items.map((item) => {
          const live = latestItems.get(item.id);
          if (
            item.type !== "assistant_text" ||
            live?.type !== "assistant_text" ||
            !updatedTextIds.has(item.id)
          )
            return item;
          // Text deltas are append-only. A native snapshot may already include a received delta,
          // or even a suffix whose notification has not arrived; keep that complete prefix.
          return item.content.startsWith(live.content)
            ? item
            : {
                ...item,
                content: live.content,
                streamTextOffset: live.streamTextOffset,
              };
        }),
      };
    });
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
          : replaceAssistantTextWithBlock(items, previousId, live.block);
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
  const localIndexByTurnId = new Map(
    localTurns.flatMap((turn, index) =>
      turn.id === null ? [] : [[turn.id, index] as const],
    ),
  );
  const localIndexByClientUserMessageId = new Map(
    localTurns.flatMap((turn, index) =>
      runtimeConversationTurnClientUserMessageIds(turn).map(
        (id) => [id, index] as const,
      ),
    ),
  );
  const emittedLocalIndexes = new Set<number>();
  const retainedLocalIndexes = new Set<number>();
  const canonicalLocalTurnIds = new Map<number, string | null>();
  const snapshotTurnIds = new Set(snapshotTurns.map((turn) => turn.id));
  const snapshotUserMessageIds = new Set(
    snapshotTurns.flatMap(runtimeConversationTurnClientUserMessageIds),
  );
  const snapshotIndexByAssistantItemId =
    uniqueSnapshotIndexByAssistantItemId(snapshotTurns);
  const merged = snapshotTurns.map((snapshotTurn) => {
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
    return mergeRuntimeConversationTurn(localTurns[localIndex], snapshotTurn);
  });

  localTurns.forEach((turn, index) => {
    if (emittedLocalIndexes.has(index)) return;
    const aliasSnapshotIndexes = new Set(
      runtimeConversationTurnAssistantItemIds(turn)
        .map((id) => snapshotIndexByAssistantItemId.get(id))
        .filter(
          (snapshotIndex): snapshotIndex is number =>
            snapshotIndex !== undefined,
        ),
    );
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
    if (turn.id === null || !snapshotTurnIds.has(turn.id)) {
      retainedLocalIndexes.add(index);
    }
  });
  const localOrder = localTurns.map((turn, index) => {
    const id = canonicalLocalTurnIds.get(index);
    return id === undefined ? turn : { ...turn, id };
  });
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
    runtimeConversationTurnAssistantItemIds(turn).forEach((id) => {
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

export function runtimeConversationTurnClientUserMessageIds(
  turn: RuntimeConversationTurn,
): string[] {
  return Array.from(
    new Set([
      ...(turn.clientUserMessageId ? [turn.clientUserMessageId] : []),
      ...turn.items.flatMap((item) =>
        item.type === "user_message" ? [item.id, item.message.id] : [],
      ),
    ]),
  );
}

export function runtimeConversationTurnAssistantItemIds(
  turn: RuntimeConversationTurn,
): string[] {
  // Interaction ids are turn-scoped; child agents can be resumed across turns.
  // Neither identity establishes that two native/runtime turns are aliases.
  return turn.items.flatMap((item) =>
    item.type === "user_message" ||
    (item.type === "block" &&
      (item.block.type === "subagent" ||
        (item.block.type === "tool" &&
          item.block.toolName === "request_user_input")))
      ? []
      : [item.id],
  );
}

function applyRuntimeBlockSnapshot(
  turn: RuntimeConversationTurn,
  block: ProcessingBlock,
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
  );
  return {
    ...turn,
    ...boundVisibleRuntimeProcessingBlocks(turn, items),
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
  };
}

// An update replaces block values without changing their positions. Consecutive
// deltas for the same block can reuse its positions, including duplicates.
const updatedBlockPositions = new WeakMap<
  RuntimeConversationItem[],
  { blockId: string; positions: number[] }
>();

function positionsForBlock(items: RuntimeConversationItem[], blockId: string) {
  const cached = updatedBlockPositions.get(items);
  if (cached?.blockId === blockId) return cached;
  const positions: number[] = [];
  for (let index = 0; index < items.length; index++) {
    const item = items[index];
    if (item.type === "block" && item.id === blockId) positions.push(index);
  }
  return { blockId, positions };
}

export function reduceRuntimeConversationTurns(
  turns: RuntimeConversationTurn[],
  action: RuntimePaneMessageAction,
): RuntimeConversationTurn[] {
  switch (action.type) {
    case "reset":
      return seedRuntimeConversationTurns(action.messages, turns);
    case "user_added":
      return appendOptimisticUser(turns, action.message);
    case "assistant_started":
      return updateStartedTurn(turns, action);
    case "assistant_bound":
      return bindAssistantTurn(turns, action);
    case "assistant_chunk":
      return updateTurn(turns, action.subtaskId, (turn) => {
        const settledItems = hasAssistantChunkProgress(action)
          ? settleRuntimeReconnectingBlocks(turn.items)
          : turn.items;
        let items = upsertReasoningChunk(
          settledItems,
          action.subtaskId,
          action.reasoningChunk,
        );
        items = upsertBlocks(items, action.blocks);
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
          ...boundVisibleRuntimeProcessingBlocks(turn, items),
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
        return next;
      });
    case "assistant_done":
      return updateTurn(turns, action.subtaskId, (turn) => {
        const items = applyCompletedAssistantContent(
          settleProcessingBlocks(
            upsertBlocks(
              settleRuntimeReconnectingBlocks(turn.items),
              action.blocks,
            ),
          ),
          turn.id,
          action.itemId,
          action.content,
        );
        return {
          ...turn,
          ...boundVisibleRuntimeProcessingBlocks(turn, items),
          status: "done",
          streamingThinkingContent: undefined,
          ...completeRuntimeTurnTiming(turn, action),
          fileChanges: action.fileChanges ?? turn.fileChanges,
          error: undefined,
          errorType: undefined,
          errorInfo: undefined,
        };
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
      return updateTurn(turns, action.subtaskId, (turn) =>
        applyRuntimeBlockSnapshot(turn, action.block, action.replaceAssistantTextItemId),
      );
    case "block_updated": {
      const update = (previous: RuntimeConversationTurn) => {
        const snapshot =
          previous.status === "cancelled" ? undefined : action.snapshotBlock;
        const turn = snapshot ? applyRuntimeBlockSnapshot(previous, snapshot) : previous;
        const status = action.updates.status;
        const isTerminal =
          status !== undefined && isTerminalProcessingBlockStatus(status);
        if (turn.status === "cancelled" && !isTerminal) return turn;
        const matching = positionsForBlock(turn.items, action.blockId);
        const blockIndex = matching.positions[0] ?? -1;
        const previousBlock = turn.items[blockIndex];
        const command =
          previousBlock?.type === "block" &&
          commandExecutionPayload(previousBlock.block);
        // A command can exit after the turn has already been cancelled.
        if (turn.status === "cancelled" && !command) return turn;
        const currentItems =
          turn.status === "cancelled" ||
          (snapshot && !isRuntimeReconnectingBlock(snapshot)) ||
          (previousBlock?.type === "block" &&
            isRuntimeReconnectingBlock(previousBlock.block))
            ? turn.items
            : settleRuntimeReconnectingBlocks(turn.items);
        const items = blockIndex < 0 ? currentItems : currentItems.slice();
        // Settlement can replace reconnect blocks, but preserves positions and IDs.
        let changedReconnect = false;
        for (const index of matching.positions) {
          const item = items[index];
          if (item.type !== "block") continue;
          const updated = mergeRuntimeConversationItem(
            item,
            {
              ...item,
              block: mergeProcessingBlockUpdate(item.block, action.updates),
            },
            false,
          );
          items[index] = updated;
          changedReconnect ||= isRuntimeReconnectingBlock(updated.block);
        }
        if (!changedReconnect) retainSettledReconnects(currentItems, items);
        updatedBlockPositions.set(items, matching);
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
          previousBlock.block.type === "thinking" &&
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

export function appendRuntimeConversationGuidance(
  turns: RuntimeConversationTurn[],
  turnId: string | undefined,
  guidance: WorkbenchMessage & { role: "user"; runtimeGuidance: true },
): RuntimeConversationTurn[] {
  if (!turnId) return turns;
  const withoutOptimisticDuplicate = turns
    .filter(
      (turn) =>
        !(
          turn.id === null &&
          turn.clientUserMessageId === guidance.id &&
          turn.items.every(
            (item) => item.type === "user_message" && item.id === guidance.id,
          )
        ),
    )
    .map((turn) =>
      turn.id !== turnId
        ? {
            ...turn,
            items: turn.items.filter(
              (item) => item.type !== "user_message" || item.id !== guidance.id,
            ),
          }
        : turn,
    );
  return updateTurn(withoutOptimisticDuplicate, turnId, (turn) => {
    const existingIndex = turn.items.findIndex(
      (item) => item.type === "user_message" && item.id === guidance.id,
    );
    if (existingIndex >= 0) {
      return {
        ...turn,
        items: replaceAt(turn.items, existingIndex, {
          id: guidance.id,
          type: "user_message",
          message: { ...guidance, subtaskId: turnId, turnId },
        }),
      };
    }
    const userItem: RuntimeConversationItem = {
      id: guidance.id,
      type: "user_message",
      message: { ...guidance, subtaskId: turnId, turnId },
    };
    return {
      ...turn,
      items: [...turn.items, userItem],
    };
  });
}
