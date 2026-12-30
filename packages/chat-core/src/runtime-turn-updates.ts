import {
  appendTurnItem,
  findTurnItem,
  mayHaveGuidance,
  mayHaveReconnect,
  replaceTurnSuffix,
  replaceTurnItem,
} from './runtime-turn-item-index'
import {
  isRuntimeRateLimitWaitBlock,
  RUNTIME_RECONNECTING_TOOL_NAME,
  MAX_VISIBLE_RUNTIME_PROCESSING_BLOCKS,
} from "./runtime-turn-helpers";
import {
  assistantTextRepresentationContent,
  mergeRuntimeConversationItem,
  mergeRuntimeConversationTurn,
} from "./runtime-turn-merge";
import type { RuntimePaneMessageAction } from "./runtime-conversation";
import { retainLivePrefix } from './runtime-turn-projection'
import {
  appendHistory,
  createLastHistoryIndex,
  copyHistory,
  lastHistoryIndex as findLastIndex,
  historyPrefix,
  replaceHistoryRow,
} from './runtime-history-pages'
import {
  isEvictableProcessingBlock,
  findClientUserTurn,
  findHistoryTurn,
  hasBoundHistory,
  hasHistoryUserMessage,
  hasRuntimeConversationUserIdentity,
  retainHistoryForAppend,
  retainHistoryForReplacement,
  retainHistoryForMerge,
  TurnAliasChanges,
} from './runtime-history-index'

import type { TurnFileChangesSummary } from "./runtime";
import {
  limitWorkbenchProcessingBlock,
  mergeProcessingBlockUpdate as mergeWorkbenchProcessingBlockUpdate,
  resolveStreamingThinkingContent,
  settleWorkbenchProcessingBlock,
} from "./workbench-message-reducer";

import type {
  ProcessingBlock,
  RuntimeAssistantDisplayItem,
  RuntimeConversationItem,
  RuntimeConversationTurn,
  WorkbenchMessage,
} from "./runtime-conversation";

export function seedRuntimeConversationTurns(
  messages: WorkbenchMessage[],
  currentTurns: RuntimeConversationTurn[],
): RuntimeConversationTurn[] {
  let turns = currentTurns;
  for (const message of messages) {
    if (message.role !== "user") continue;
    turns = appendOptimisticUser(turns, message);
  }
  return turns;
}

export function appendAcceptedRuntimeConversationUser(
  turns: RuntimeConversationTurn[],
  message: WorkbenchMessage,
  activeTurnId: string | null,
  turnIdsBeforeSend: ReadonlySet<string>,
): RuntimeConversationTurn[] {
  if (message.role !== "user") return appendOptimisticUser(turns, message);
  if (hasHistoryUserMessage(turns, message.id)) return turns;

  const activeTurnIndex =
    activeTurnId && !turnIdsBeforeSend.has(activeTurnId)
      ? turns.findIndex(
          (turn) =>
            turn.id === activeTurnId && !hasRuntimeConversationUser(turn),
        )
      : -1;
  const acceptedTurnIndex =
    activeTurnIndex >= 0
      ? activeTurnIndex
      : findLastIndex(
          turns,
          (turn) =>
            turn.id !== null &&
            !turnIdsBeforeSend.has(turn.id) &&
            !hasRuntimeConversationUser(turn),
        );
  if (acceptedTurnIndex < 0) return appendOptimisticUser(turns, message);

  const acceptedTurn = turns[acceptedTurnIndex];
  const acceptedTurnId = acceptedTurn.id;
  if (!acceptedTurnId) return appendOptimisticUser(turns, message);
  return replaceTurn(
    turns,
    acceptedTurnIndex,
    withBoundUser(acceptedTurn, acceptedTurnId, message),
  );
}

function withBoundUser(
  turn: RuntimeConversationTurn,
  turnId: string,
  message: WorkbenchMessage,
): RuntimeConversationTurn {
  return {
    ...turn,
    id: turnId,
    clientUserMessageId: message.id,
    items: [
      {
        id: message.id,
        type: "user_message",
        message: {
          ...message,
          role: "user",
          subtaskId: turnId,
          turnId,
        },
      },
      ...turn.items,
    ],
  };
}

export function hasRuntimeConversationUser(
  turn: RuntimeConversationTurn,
): boolean {
  return turn.items.some((item) => item.type === "user_message");
}

export function appendOptimisticUser(
  turns: RuntimeConversationTurn[],
  message: WorkbenchMessage,
): RuntimeConversationTurn[] {
  if (message.role !== "user") return turns;
  if (hasHistoryUserMessage(turns, message.id)) return turns;
  return appendTurn(turns, {
    id: null,
    clientUserMessageId: message.id,
    items: [
      {
        id: message.id,
        type: "user_message",
        message: { ...message, role: "user" },
      },
    ],
    status: "pending",
    startedAt: runtimeMessageTimestamp(message),
  });
}

export function bindAssistantTurn(
  turns: RuntimeConversationTurn[],
  action: Pick<
    Extract<RuntimePaneMessageAction, { type: "assistant_bound" }>,
    "subtaskId" | "clientUserMessageId"
  >,
  generatedUser?: WorkbenchMessage,
): RuntimeConversationTurn[] {
  if (!action.subtaskId || !action.clientUserMessageId) return turns;
  const recent = addressedTurnIndexes.get(turns);
  if (
    recent?.turnId === action.subtaskId &&
    recent.boundUserId === action.clientUserMessageId
  )
    return turns;
  const existingIndex = addressedTurnIndex(turns, action.subtaskId);
  const userIndex = findClientUserTurn(turns, action.clientUserMessageId);
  // A late binding must not move a previous native turn into the new turn.
  const userTurnId = userIndex < 0 ? null : turns[userIndex].id;
  const identityConflict = userTurnId !== null && userTurnId !== action.subtaskId;
  if (identityConflict && existingIndex >= 0) return turns;
  if (generatedUser && !identityConflict) {
    const current = turns[existingIndex];
    if (
      generatedUser.role !== "user" ||
      (current?.clientUserMessageId && current.clientUserMessageId !== generatedUser.id) ||
      (current && hasRuntimeConversationUserIdentity(current, generatedUser.id))
    )
      return turns;
    // A restored pending turn can have the client ID but no message item yet.
    const pending = turns[userIndex];
    if (!pending || !hasRuntimeConversationUserIdentity(pending, generatedUser.id)) {
      const bound = withBoundUser(
        pending ?? current ?? {
          id: action.subtaskId,
          items: [],
          status: "pending",
          startedAt: runtimeMessageTimestamp(generatedUser),
        },
        action.subtaskId,
        generatedUser,
      );
      return placeBoundTurn(turns, userIndex, existingIndex, bound, generatedUser.id);
    }
  }
  if (userIndex < 0 || identityConflict) {
    // The RPC identity can arrive before the native start. Keep the join without
    // claiming that execution or assistant content has started.
    return existingIndex < 0
      ? appendTurn(turns, {
          id: action.subtaskId,
          clientUserMessageId: identityConflict
            ? undefined
            : action.clientUserMessageId,
          items: [],
          status: "pending",
        })
      : replaceTurn(turns, existingIndex, {
          ...turns[existingIndex],
          clientUserMessageId: action.clientUserMessageId,
        });
  }
  const bound = {
    ...turns[userIndex],
    id: action.subtaskId,
    clientUserMessageId: action.clientUserMessageId,
    items: turns[userIndex].items.map((item) =>
      item.type === "user_message"
        ? {
            ...item,
            message: {
              ...item.message,
              subtaskId: action.subtaskId,
              turnId: action.subtaskId,
            },
          }
        : item,
    ),
  };
  return placeBoundTurn(turns, userIndex, existingIndex, bound);
}

function appendTurn(turns: RuntimeConversationTurn[], turn: RuntimeConversationTurn) {
  const next = turns.length > 1 ? appendHistory(turns, [turn]) : [...turns, turn]
  retainHistoryForAppend(turns, next, turn)
  retainLivePrefix(turns, next)
  if (turn.id) addressedTurnIndexes.set(next, { turnId: turn.id, index: turns.length })
  return next
}

function placeBoundTurn(
  turns: RuntimeConversationTurn[],
  userIndex: number,
  existingIndex: number,
  bound: RuntimeConversationTurn,
  boundUserId?: string,
): RuntimeConversationTurn[] {
  if (userIndex < 0 || existingIndex < 0 || userIndex === existingIndex) {
    const index = Math.max(userIndex, existingIndex);
    const next = index < 0 ? appendTurn(turns, bound) : replaceTurn(turns, index, bound);
    if (bound.id) {
      addressedTurnIndexes.set(next, {
        turnId: bound.id,
        index: index < 0 ? turns.length : index,
        boundUserId,
      });
    }
    return next;
  }
  const merged = mergeRuntimeConversationTurn(bound, turns[existingIndex]);
  const target = Math.min(userIndex, existingIndex);
  const removed = Math.max(userIndex, existingIndex)
  const changed = turns.slice(target)
  changed[0] = merged
  changed.splice(removed - target, 1)
  const next = appendHistory(historyPrefix(turns, target), changed)
  retainHistoryForMerge(turns, next, target, removed)
  retainLivePrefix(turns, next, target)
  return next
}

export function updateStartedTurn(
  turns: RuntimeConversationTurn[],
  action: Extract<RuntimePaneMessageAction, { type: "assistant_started" }>,
): RuntimeConversationTurn[] {
  if (!action.subtaskId) return turns;
  turns = bindAssistantTurn(turns, action);
  const existingIndex = addressedTurnIndex(turns, action.subtaskId);
  if (existingIndex >= 0) {
    if (turns[existingIndex].status === "cancelled") return turns;
    return replaceTurn(turns, existingIndex, {
      ...turns[existingIndex],
      status: "streaming",
      startedAt:
        turns[existingIndex].startedAt ?? action.startedAt ?? Date.now(),
      durationMs: undefined,
      completedAt: undefined,
      error: undefined,
      errorType: undefined,
      errorInfo: undefined,
      stoppedNotice: undefined,
    });
  }
  const optimisticIndex =
    action.clientUserMessageId === undefined && !hasBoundHistory(turns)
      ? findLastIndex(
          turns,
          (turn) =>
            turn.id === null &&
            (turn.status === "pending" ||
              turn.status === "streaming" ||
              turn.status === "cancelled"),
        )
      : -1;
  if (optimisticIndex >= 0) {
    const optimistic = turns[optimisticIndex];
    return replaceTurn(turns, optimisticIndex, {
      ...optimistic,
      id: action.subtaskId,
      status: optimistic.status === "cancelled" ? "cancelled" : "streaming",
      startedAt:
        optimistic.startedAt ??
        action.startedAt ??
        runtimeMessageTimestampFromTurn(optimistic),
      durationMs:
        optimistic.status === "cancelled" ? optimistic.durationMs : undefined,
      completedAt:
        optimistic.status === "cancelled" ? optimistic.completedAt : undefined,
      error: optimistic.status === "cancelled" ? optimistic.error : undefined,
      errorType:
        optimistic.status === "cancelled" ? optimistic.errorType : undefined,
      stoppedNotice:
        optimistic.status === "cancelled"
          ? optimistic.stoppedNotice
          : undefined,
      items: optimistic.items.map((item) =>
        item.type === "user_message"
          ? {
              ...item,
              message: {
                ...item.message,
                subtaskId: action.subtaskId,
                turnId: action.subtaskId,
              },
            }
          : item,
      ),
    });
  }
  return appendTurn(turns, {
    id: action.subtaskId,
    clientUserMessageId: action.clientUserMessageId ?? undefined,
    items: [],
    status: "streaming",
    startedAt: action.startedAt ?? Date.now(),
  });
}

function runtimeMessageTimestamp(
  message: WorkbenchMessage,
): number | undefined {
  const timestamp = Date.parse(message.createdAt ?? "");
  return Number.isFinite(timestamp) ? timestamp : undefined;
}

function runtimeMessageTimestampFromTurn(
  turn: RuntimeConversationTurn,
): number | undefined {
  const user = turn.items.find((item) => item.type === "user_message");
  return user?.type === "user_message"
    ? runtimeMessageTimestamp(user.message)
    : undefined;
}

const addressedTurnIndexes = new WeakMap<
  RuntimeConversationTurn[],
  { turnId: string; index: number; boundUserId?: string }
>();

function addressedTurnIndex(turns: RuntimeConversationTurn[], turnId: string) {
  const previous = addressedTurnIndexes.get(turns)
  return previous?.turnId === turnId
    ? previous.index
    : findHistoryTurn(turns, turnId)
}

export function updateTurn(
  turns: RuntimeConversationTurn[],
  turnId: string | undefined,
  update: (turn: RuntimeConversationTurn, edits: TurnAliasChanges) => RuntimeConversationTurn,
  allowCancelled = false,
): RuntimeConversationTurn[] {
  if (!turnId) return turns;
  const index = addressedTurnIndex(turns, turnId)
  if (index < 0) return turns;
  const turn = turns[index];
  if (turn.status === "cancelled" && !allowCancelled) return turns;
  const edits = new TurnAliasChanges(turn)
  const updated = update(turn, edits)
  if (turn === updated) return turns;
  const next = replaceTurn(turns, index, updated, edits)
  if (updated.id === turnId && !addressedTurnIndexes.has(next)) {
    // The same turn keeps its position across successive streaming revisions.
    addressedTurnIndexes.set(next, { turnId, index });
  }
  return next;
}

export function updateFailedTurn(
  turns: RuntimeConversationTurn[],
  turnId: string | undefined,
  update: (turn: RuntimeConversationTurn, edits?: TurnAliasChanges) => RuntimeConversationTurn,
): RuntimeConversationTurn[] {
  if (!turnId) return turns;
  const existingIndex = addressedTurnIndex(turns, turnId)
  if (existingIndex >= 0) {
    if (turns[existingIndex].status === "cancelled") return turns;
    const edits = new TurnAliasChanges(turns[existingIndex])
    return replaceTurn(turns, existingIndex, update(turns[existingIndex], edits), edits)
  }
  const optimisticIndex = findLastIndex(
    turns,
    (turn) =>
      turn.id === null &&
      (turn.status === "pending" || turn.status === "streaming"),
  );
  if (optimisticIndex >= 0) {
    const optimistic = turns[optimisticIndex];
    return replaceTurn(
      turns,
      optimisticIndex,
      update({
        ...optimistic,
        id: turnId,
        items: optimistic.items.map((item) =>
          item.type === "user_message"
            ? {
                ...item,
                message: {
                  ...item.message,
                  subtaskId: turnId,
                  turnId,
                },
              }
            : item,
        ),
      }),
    );
  }
  return [
    ...turns,
    update({
      id: turnId,
      items: [],
      status: "streaming",
    }),
  ];
}

const assistantTextItemIndexes = new WeakMap<
  RuntimeConversationItem[],
  { id: string; index: number }
>();

// Only track text inspected by a progress indicator. A coalesced notification
// may skip several intermediate items and carries no individual chunk.
const assistantTextVisibility = new WeakMap<RuntimeConversationItem, boolean>()

export function hasVisibleAssistantText(item: RuntimeConversationItem): boolean {
  const cached = assistantTextVisibility.get(item)
  if (cached !== undefined) return cached
  const text = assistantTextRepresentationContent(item)
  if (text === undefined) return false
  const visible = /\S/.test(text)
  if (!visible) assistantTextVisibility.set(item, false)
  return visible
}

const withoutActiveReconnect = new WeakSet<RuntimeConversationItem[]>();

// Both turns and their items share immutable history. Cache negative lookups
// at both levels, but always check the live tail for a newly settled wait.
const lastRateLimitBlock = createLastHistoryIndex<RuntimeConversationItem>(
  item => item.type === 'block' && isRuntimeRateLimitWaitBlock(item.block)
)

const lastRateLimitTurn = createLastHistoryIndex<RuntimeConversationTurn>(
  turn =>
    (turn.status === 'streaming' || turn.status === 'pending') &&
    !withoutActiveReconnect.has(turn.items) &&
    lastRateLimitBlock(turn.items) >= 0
)

export function hasRuntimeRateLimitWait(turns: RuntimeConversationTurn[]) {
  return lastRateLimitTurn(turns) >= 0
}

function retainSettledReconnects(
  before: RuntimeConversationItem[],
  after: RuntimeConversationItem[],
): RuntimeConversationItem[] {
  if (withoutActiveReconnect.has(before)) withoutActiveReconnect.add(after);
  return after;
}

// Share a token only along a linear append sequence. A branch from an older
// revision starts its own sequence. Tokens never retain items or their text.
const textAppends = new WeakMap<RuntimeConversationItem, { length: number }>()

export function isAssistantTextAppend(
  before: Extract<RuntimeConversationItem, { type: 'assistant_text' }>,
  after: Extract<RuntimeConversationItem, { type: 'assistant_text' }>,
) {
  if (before.content.length >= after.content.length) return false
  const sequence = textAppends.get(before)
  return (sequence && sequence === textAppends.get(after)) || after.content.startsWith(before.content)
}

export function upsertAssistantText(
  items: RuntimeConversationItem[],
  itemId: string,
  content: string,
  contentMode: "delta" | "snapshot" | undefined,
  offset: number | undefined,
  edits: TurnAliasChanges,
): RuntimeConversationItem[] {
  const cached = assistantTextItemIndexes.get(items);
  const index =
    cached?.id === itemId ? cached.index : findTurnItem(items, itemId);
  const streamTextOffset =
    contentMode === "snapshot" || offset === undefined ? undefined : offset + content.length;
  if (index < 0) {
    const next = appendTurnItem(items, {
      id: itemId,
      type: "assistant_text",
      content,
      streamTextOffset,
      createdAt: new Date().toISOString(),
    });
    edits.record(undefined, next[items.length])
    assistantTextItemIndexes.set(next, { id: itemId, index: items.length });
    return retainSettledReconnects(items, next);
  }
  const existing = items[index];
  const current =
    existing.type === "block" && existing.block.type === "text"
      ? {
          id: existing.id,
          position: existing.position,
          type: "assistant_text" as const,
          content: existing.block.content ?? "",
          createdAt: new Date(existing.block.createdAt).toISOString(),
        }
      : existing;
  if (current.type !== "assistant_text") return items;
  const append = offset === undefined || offset >= current.content.length
  const mergedContent =
    contentMode === "snapshot"
      ? content
      : append
        ? `${current.content}${content}`
        : `${current.content.slice(0, offset)}${content}${current.content.slice(
            offset + content.length,
          )}`;
  const next = replaceTurnItem(items, index, {
    ...current,
    content: mergedContent,
    streamTextOffset,
  });
  if (existing.type === 'block') edits.record(existing, next[index])
  if (append && contentMode !== 'snapshot' && content.length > 0) {
    const previous = textAppends.get(current)
    const sequence = previous?.length === current.content.length ? previous : { length: 0 }
    sequence.length = mergedContent.length
    textAppends.set(next[index], sequence)
  }
  const visible = assistantTextVisibility.get(existing)
  if (visible !== undefined && contentMode !== 'snapshot') {
    // An overwrite can erase the only visible character. Recheck on demand.
    if (!visible || append)
      assistantTextVisibility.set(next[index], visible || /\S/.test(content))
  }
  assistantTextItemIndexes.set(next, cached?.id === itemId ? cached : { id: itemId, index });
  return retainSettledReconnects(items, next);
}

export function applyCompletedAssistantContent(
  items: RuntimeConversationItem[],
  turnId: string | null,
  itemId: string | undefined,
  content: string | undefined,
  edits: TurnAliasChanges
): RuntimeConversationItem[] {
  if (!content) return items
  const completedItemId = resolveCompletedAssistantItemId(
    items,
    turnId,
    itemId,
    content,
    item => (item.type === 'block' ? item.block : undefined)
  )
  return completedItemId
    ? upsertAssistantText(items, completedItemId, content, 'snapshot', undefined, edits)
    : items
}

export function resolveCompletedAssistantItemId<
  T extends RuntimeAssistantDisplayItem | { id: string; type: 'user_message' }
>(
  items: T[],
  turnId: string | null | undefined,
  itemId: string | undefined,
  content: string,
  processingBlock: (item: T) => { type: string; content?: string } | undefined
): string | undefined {
  if (itemId) return itemId
  const latestMessageIndex = findLastIndex(
    items,
    item => item.type === 'user_message' || item.type === 'assistant_text'
  )
  const latestMessage = items[latestMessageIndex]
  if (
    latestMessage?.type === 'assistant_text' &&
    latestMessage.content &&
    content.startsWith(latestMessage.content)
  )
    return latestMessage.id
  // A later processing item separates streamed prose from the final reply.
  const matchingProcessTextIndex = findLastIndex(
    items,
    (item, index) => {
      if (index <= latestMessageIndex) return false
      const block = processingBlock(item)
      return block?.type === 'text' && block.content === content
    }
  )
  if (matchingProcessTextIndex >= 0) return items[matchingProcessTextIndex].id
  if (
    latestMessage?.type === 'assistant_text' &&
    !items.some((item, index) => index > latestMessageIndex && processingBlock(item)?.type === 'tool')
  )
    return undefined
  return `runtime-final:${turnId ?? 'pending'}`
}

export function upsertReasoningChunk(
  items: RuntimeConversationItem[],
  subtaskId: string | undefined,
  reasoningChunk: string | undefined,
  edits: TurnAliasChanges,
): RuntimeConversationItem[] {
  if (!subtaskId || !reasoningChunk) return items;
  const itemId = `runtime-reasoning:${subtaskId}`;
  const tail = items.at(-1);
  const index = tail?.type === "block" && tail.id === itemId
    ? items.length - 1
    : findTurnItem(items, itemId, true);
  if (index < 0) {
    const reasoningBlock: ProcessingBlock = {
      id: itemId,
      subtaskId,
      type: "thinking",
      content: reasoningChunk,
      status: "streaming",
      createdAt: Date.now(),
    };
    const block =
      limitWorkbenchProcessingBlock<TurnFileChangesSummary>(reasoningBlock);
    const item: RuntimeConversationItem = { id: itemId, type: 'block', block }
    edits.record(undefined, item, items.length)
    return retainSettledReconnects(items, appendTurnItem(items, item))
  }
  const current = items[index];
  if (current.type !== "block" || current.block.type !== "thinking")
    return items;
  const content = `${current.block.content}${reasoningChunk}`;
  return retainSettledReconnects(items, replaceTurnItem(items, index, {
    ...current,
    block: limitWorkbenchProcessingBlock({
      ...current.block,
      content,
      contentOriginalChars:
        (current.block.contentOriginalChars ?? current.block.content.length) +
        reasoningChunk.length,
      status: "streaming",
    }),
  }));
}

export function upsertBlocks(
  items: RuntimeConversationItem[],
  blocks: ProcessingBlock[],
  edits: TurnAliasChanges | undefined
): RuntimeConversationItem[] {
  for (const block of blocks) {
    const exactIndex = findTurnItem(items, block.id)
    items = upsertBlock(items, block, exactIndex, edits)
  }
  return items
}

function upsertBlock(
  items: RuntimeConversationItem[],
  block: ProcessingBlock,
  exactIndex: number,
  edits: TurnAliasChanges | undefined
): RuntimeConversationItem[] {
  if (items[exactIndex]?.type === 'assistant_text' && block.type === 'text') return items
  const index =
    exactIndex < 0 && isContextCompactionBlock(block)
      ? items.findIndex(
          (item) =>
            item.type === "block" &&
            item.block.subtaskId === block.subtaskId &&
            isContextCompactionBlock(item.block),
        )
      : exactIndex;
  const canonicalItem = mergeRuntimeConversationItem(
    index >= 0 ? items[index] : undefined,
    {
      id: block.id,
      position: items[index]?.position,
      type: "block",
      block: limitWorkbenchProcessingBlock(block),
    },
    false,
  );
  if (index < 0) return insertRuntimeBlockBeforeLaterGuidance(items, canonicalItem, edits)
  edits?.record(items[index], canonicalItem, index)
  return replaceTurnItem(items, index, canonicalItem)
}

export function insertRuntimeBlockBeforeLaterGuidance(
  items: RuntimeConversationItem[],
  blockItem: Extract<RuntimeConversationItem, { type: "block" }>,
  edits?: TurnAliasChanges,
): RuntimeConversationItem[] {
  const guidanceIndex = !mayHaveGuidance(items, blockItem.block.createdAt) ? -1 : items.findIndex((item) => {
    if (item.type !== "user_message" || item.message.runtimeGuidance !== true)
      return false;
    const guidanceCreatedAt = Date.parse(item.message.createdAt ?? "");
    return (
      Number.isFinite(guidanceCreatedAt) &&
      blockItem.block.createdAt <= guidanceCreatedAt
    );
  });
  edits?.record(undefined, blockItem, guidanceIndex < 0 ? items.length : guidanceIndex)
  if (guidanceIndex < 0) return appendTurnItem(items, blockItem);
  const next = [...items];
  next.splice(guidanceIndex, 0, blockItem);
  return next;
}

export function isContextCompactionBlock(block: ProcessingBlock): boolean {
  return block.type === "tool" && block.toolName === "context_compaction";
}

export function replaceAssistantTextWithBlock(
  items: RuntimeConversationItem[],
  assistantTextItemId: string | undefined,
  block: ProcessingBlock,
  edits?: TurnAliasChanges
): RuntimeConversationItem[] {
  if (!assistantTextItemId) return upsertBlocks(items, [block], edits)
  const index = items.findIndex(
    (item) => item.type === "assistant_text" && item.id === assistantTextItemId,
  );
  if (index < 0) return upsertBlocks(items, [block], edits)
  const item: RuntimeConversationItem = {
    id: block.id,
    position: items[index].position,
    type: 'block',
    block: limitWorkbenchProcessingBlock(block),
  }
  edits?.record(items[index], item)
  return replaceTurnItem(items, index, item)
}

export function upsertRuntimeBlock(
  items: RuntimeConversationItem[],
  assistantTextItemId: string | undefined,
  block: ProcessingBlock,
  turnStatus: RuntimeConversationTurn["status"],
  edits: TurnAliasChanges,
): RuntimeConversationItem[] {
  if (assistantTextItemId) {
    return replaceAssistantTextWithBlock(items, assistantTextItemId, block, edits)
  }

  const existingIndex = findTurnItem(items, block.id);
  if (existingIndex >= 0) {
    if (
      items[existingIndex]?.type === "assistant_text" &&
      turnStatus === "done"
    ) {
      return items
    }
    return upsertBlock(items, block, existingIndex, edits)
  }
  if (turnStatus !== "done") {
    return block.type === "subagent"
      ? insertDelayedSubagentBlock(items, block, edits)
      : upsertBlock(items, block, existingIndex, edits)
  }

  const terminalTextIndex = findLastIndex(
    items,
    (item) => item.type === "assistant_text",
  );
  if (terminalTextIndex < 0) return upsertBlock(items, block, existingIndex, edits)
  const nextItems = [...items];
  nextItems.splice(terminalTextIndex, 0, {
    id: block.id,
    type: "block",
    block: limitWorkbenchProcessingBlock(block),
  });
  edits.record(undefined, nextItems[terminalTextIndex])
  return nextItems
}

export function insertDelayedSubagentBlock(
  items: RuntimeConversationItem[],
  block: Extract<ProcessingBlock, { type: "subagent" }>,
  edits: TurnAliasChanges,
): RuntimeConversationItem[] {
  const blockItem: Extract<RuntimeConversationItem, { type: "block" }> = {
    id: block.id,
    type: "block",
    block: limitWorkbenchProcessingBlock(block),
  };
  edits.record(undefined, blockItem)
  const insertionIndex = items.findIndex((item) => {
    if (item.type === "user_message") {
      if (item.message.runtimeGuidance !== true) return false;
      const createdAt = Date.parse(item.message.createdAt ?? "");
      return Number.isFinite(createdAt) && createdAt > block.createdAt;
    }
    const createdAt =
      item.type === "assistant_text"
        ? Date.parse(item.createdAt)
        : item.block.createdAt;
    return Number.isFinite(createdAt) && createdAt > block.createdAt;
  });
  if (insertionIndex < 0) return [...items, blockItem];
  const nextItems = [...items];
  nextItems.splice(insertionIndex, 0, blockItem);
  return nextItems;
}

export function latestRuntimeThinkingContent(
  items: RuntimeConversationItem[],
): string | undefined {
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index];
    if (
      item.type === "block" &&
      item.block.type === "thinking" &&
      item.block.content.trim()
    )
      return item.block.content;
  }
  return undefined;
}

export function resolveRuntimeStreamingThinkingContent(
  turn: RuntimeConversationTurn,
  action: Extract<RuntimePaneMessageAction, { type: "assistant_chunk" }>,
  items: RuntimeConversationItem[],
): string | undefined {
  return resolveStreamingThinkingContent(
    {
      previousContent: turn.streamingThinkingContent,
      reasoningChunk: action.reasoningChunk,
      content: action.content,
      incomingBlocks: action.blocks,
    },
    () => latestRuntimeThinkingContent(items),
  );
}

const processingWindows = new WeakMap<RuntimeConversationItem[], { count: number; start: number }>()

export function boundVisibleRuntimeProcessingBlocks(
  turn: RuntimeConversationTurn,
  items: RuntimeConversationItem[],
  edits: TurnAliasChanges,
): Pick<RuntimeConversationTurn, "items" | "contentTruncated"> {
  if (items.length <= MAX_VISIBLE_RUNTIME_PROCESSING_BLOCKS)
    return { items, contentTruncated: turn.contentTruncated };
  let previous = processingWindows.get(turn.items)
  if (previous === undefined) {
    const count = turn.items.reduce((total, item) => total + Number(isEvictableProcessingBlock(item)), 0)
    previous = { count, start: 0 }
    processingWindows.set(turn.items, previous)
  }
  const blockCount = previous.count + edits.processingDelta
  if (blockCount <= MAX_VISIBLE_RUNTIME_PROCESSING_BLOCKS) {
    return {
      items,
      contentTruncated: turn.contentTruncated,
    };
  }

  // Skip the protected prefix already inspected by earlier evictions.
  let remaining = blockCount - MAX_VISIBLE_RUNTIME_PROCESSING_BLOCKS
  let index = Math.min(previous.start, edits.processingStart)
  while (index < items.length && !isEvictableProcessingBlock(items[index])) index++
  const start = index
  const retained: RuntimeConversationItem[] = []
  for (; index < items.length && remaining > 0; index++) {
    const item = items[index]
    if (isEvictableProcessingBlock(item)) {
      edits.record(item, undefined, index)
      remaining--
    } else retained.push(item)
  }
  const next = replaceTurnSuffix(items, start, retained.concat(items.slice(index)))
  processingWindows.set(next, { count: MAX_VISIBLE_RUNTIME_PROCESSING_BLOCKS + remaining, start })
  return { items: next, contentTruncated: true }
}

export function settleProcessingBlocks(
  items: RuntimeConversationItem[],
): RuntimeConversationItem[] {
  return items.map((item) => {
    if (item.type !== "block") return item;
    return {
      ...item,
      block: settleWorkbenchProcessingBlock(item.block),
    };
  });
}

export function settleRuntimeReconnectingBlocks(
  items: RuntimeConversationItem[],
): RuntimeConversationItem[] {
  // A WebView refresh can miss the dedicated completion event. Any later turn
  // progress proves the connection recovered, so the transient block must settle.
  if (withoutActiveReconnect.has(items) || !mayHaveReconnect(items)) return items;
  let next = items;
  let completedAt: number | undefined;
  for (let index = 0; index < items.length; index++) {
    const item = items[index];
    if (
      item.type !== "block" ||
      !isRuntimeReconnectingBlock(item.block) ||
      item.block.status === "done" ||
      item.block.status === "error"
    ) {
      continue;
    }
    if (next === items) next = items.slice();
    next[index] = {
      ...item,
      block: {
        ...item.block,
        status: "done",
        completedAt: item.block.completedAt ?? (completedAt ??= Date.now()),
      },
    };
  }
  withoutActiveReconnect.add(next);
  return next;
}

export function hasAssistantChunkProgress(
  action: Extract<RuntimePaneMessageAction, { type: "assistant_chunk" }>,
): boolean {
  if (action.content || action.reasoningChunk) return true;
  return Boolean(
    action.blocks?.some((block) => !isRuntimeReconnectingBlock(block)),
  );
}

export function isRuntimeReconnectingBlock(block: ProcessingBlock): boolean {
  return (
    block.type === "tool" && block.toolName === RUNTIME_RECONNECTING_TOOL_NAME
  );
}

export function mergeProcessingBlockUpdate(
  block: ProcessingBlock,
  updates: Extract<
    RuntimePaneMessageAction,
    { type: "block_updated" }
  >["updates"],
): ProcessingBlock {
  return limitWorkbenchProcessingBlock(
    mergeWorkbenchProcessingBlockUpdate(block, updates),
  );
}

function replaceTurn(
  turns: RuntimeConversationTurn[],
  index: number,
  turn: RuntimeConversationTurn,
  edits?: TurnAliasChanges
) {
  if (edits && turn.items.length >= MAX_VISIBLE_RUNTIME_PROCESSING_BLOCKS) {
    const previous = processingWindows.get(turns[index].items)
    if (previous && !processingWindows.has(turn.items)) {
      processingWindows.set(turn.items, {
        count: previous.count + edits.processingDelta,
        start: Math.min(previous.start, edits.processingStart),
      })
    }
  }
  const next = replaceHistoryRow(turns, index, turn)
  retainHistoryForReplacement(turns, next, index, edits)
  retainLivePrefix(turns, next, index)
  const addressed = addressedTurnIndexes.get(turns)
  if (addressed?.index === index && addressed.turnId === turn.id) {
    // An opening notification can repeat after text has started streaming.
    const previous = turns[index]
    const sameUser =
      previous.clientUserMessageId === turn.clientUserMessageId && previous.items[0] === turn.items[0]
    addressedTurnIndexes.set(next, sameUser ? addressed : { turnId: addressed.turnId, index })
  }
  return next
}

export function replaceAt<T>(items: T[], index: number, item: T): T[] {
  const next = copyHistory(items)
  next[index] = item;
  return next;
}
