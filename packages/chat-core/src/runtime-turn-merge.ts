import {
  compareNativePositions,
  nativePositionSession,
  nativePositionValue,
} from './runtime-conversation'
import { insertMissingOrderedEntries } from "./ordered-conversation-entries";
import {
  processingBlocks,
  assistantTextContent,
  preserveProcessingBlockTiming,
  completeRuntimeTurnTiming,
} from "./runtime-turn-helpers";
import { preserveRequestUserInputResponse } from "./runtime-user-input";
import {
  commandExecutionPayload,
  mergeCommandExecutionPayload,
} from "./command-execution";

import {
  getLatestThinkingContent,
  nestWorkbenchProcessingBlocks,
} from "./workbench-message-reducer";

import type {
  ProcessingBlock,
  RuntimeConversationItem,
  RuntimeConversationTurn,
} from "./runtime-conversation";

// Claude and ACP persist the user row as done before queue admission.
// Its delivery status alone cannot settle the assistant's turn.
export function isRuntimeReplySettled(turn: RuntimeConversationTurn): boolean {
  if (turn.orderOnly || !isTerminalTurnStatus(turn.status)) return false;
  return (
    turn.status !== "done" ||
    turn.completedAt != null ||
    turn.items.some((item) => item.type !== "user_message")
  );
}

export function isUserDeliveryOnly(turn: RuntimeConversationTurn): boolean {
  // A turn-level acknowledgement may carry just the client ID, without rows.
  return turn.status === "done" && turn.items.length > 0 && !isRuntimeReplySettled(turn);
}

export function mergeRuntimeConversationTurn(
  local: RuntimeConversationTurn,
  snapshot: RuntimeConversationTurn,
): RuntimeConversationTurn {
  if (snapshot.orderOnly) return local;
  if (local.orderOnly) return snapshot;

  // A user-only read can finish after turn/start. It cannot retract the native
  // identity or lifecycle already observed by the live stream.
  const deliveryOnly = isUserDeliveryOnly(snapshot);
  if (
    local.id !== null &&
    (snapshot.id === null ||
      (deliveryOnly && snapshot.id === local.id && local.status === "streaming"))
  ) {
    return {
      ...local,
      items: mergeRuntimeConversationItems(snapshot.items, local.items),
    };
  }
  const localIsTerminal = isTerminalTurnStatus(local.status) && !isUserDeliveryOnly(local);
  const preserveLocalTerminal =
    localIsTerminal && (isUnsettledTurnStatus(snapshot.status) || deliveryOnly);
  let items =
    snapshot.itemMerge === "prepend"
      ? prependRuntimeConversationItems(
          local.items,
          snapshot.items,
          preserveLocalTerminal,
        )
      : mergeRuntimeConversationItems(
          local.items,
          snapshot.items,
          preserveLocalTerminal,
        );
  if (local.id !== null && local.id === snapshot.id) {
    const previousById = new Map(local.items.map((item) => [item.id, item]));
    items = items.map((item) =>
      preserveCompletedImageArtifact(previousById.get(item.id), item),
    );
  }
  const preserveLocalFailure =
    local.status === "failed" && Boolean(local.error) && !snapshot.error;
  const preserveStreamingThinking =
    snapshot.status === "streaming" &&
    assistantTextContent(local.items) === assistantTextContent(snapshot.items);
  const snapshotIsTerminal = isTerminalTurnStatus(snapshot.status) && !deliveryOnly;
  const hasLongerRecordedDuration =
    snapshotIsTerminal && (snapshot.durationMs ?? 0) > (local.durationMs ?? 0);
  const preserveLocalTiming = localIsTerminal && !hasLongerRecordedDuration;
  const timing =
    !localIsTerminal && snapshotIsTerminal && local.startedAt !== undefined
      ? completeRuntimeTurnTiming(local, snapshot)
      : {
          startedAt: hasLongerRecordedDuration
            ? (snapshot.startedAt ?? local.startedAt)
            : (local.startedAt ?? snapshot.startedAt),
          durationMs: preserveLocalTiming
            ? (local.durationMs ?? snapshot.durationMs)
            : snapshot.durationMs,
          completedAt: preserveLocalTiming
            ? (local.completedAt ?? snapshot.completedAt)
            : snapshot.completedAt,
        };
  return {
    ...local,
    ...snapshot,
    source: snapshot.source ?? local.source,
    clientUserMessageId:
      snapshot.clientUserMessageId ?? local.clientUserMessageId,
    runtimeMessageIndex: earliestRuntimeMessageIndex(local, snapshot),
    itemMerge: undefined,
    items,
    position:
      Math.min(local.position ?? Infinity, snapshot.position ?? Infinity) ===
      Infinity
        ? undefined
        : Math.min(local.position ?? Infinity, snapshot.position ?? Infinity),
    fileChanges:
      local.fileChanges &&
      snapshot.fileChanges &&
      local.fileChanges.artifact_id === snapshot.fileChanges.artifact_id &&
      local.fileChanges.device_id === snapshot.fileChanges.device_id &&
      local.fileChanges.workspace_path ===
        snapshot.fileChanges.workspace_path &&
      local.fileChanges.status !== "active" &&
      snapshot.fileChanges.status === "active"
        ? local.fileChanges
        : (snapshot.fileChanges ?? local.fileChanges),
    status:
      preserveLocalTerminal || preserveLocalFailure
        ? local.status
        : snapshot.status,
    ...timing,
    error:
      preserveLocalTerminal || preserveLocalFailure
        ? local.error
        : snapshot.error,
    errorType:
      preserveLocalTerminal || preserveLocalFailure
        ? local.errorType
        : snapshot.errorType,
    errorInfo:
      preserveLocalTerminal || preserveLocalFailure
        ? local.errorInfo
        : snapshot.errorInfo,
    stoppedNotice: preserveLocalTerminal
      ? local.stoppedNotice
      : snapshot.stoppedNotice,
    streamingThinkingContent: preserveLocalTerminal
      ? undefined
      : preserveStreamingThinking
        ? getLatestThinkingContent(processingBlocks(items))
        : snapshot.streamingThinkingContent,
  };
}

/** An explicit replacement or removal takes precedence even when its value is null. */
export function isThinImagePayload(
  payload: unknown,
): payload is { kind: "image_generation" } | undefined {
  return (
    payload === undefined ||
    (payload !== null &&
      typeof payload === "object" &&
      !Array.isArray(payload) &&
      Reflect.get(payload, "kind") === "image_generation" &&
      !Object.hasOwn(payload, "source") &&
      !Object.hasOwn(payload, "imageBase64"))
  );
}

/** Optional artifact references omitted by a snapshot cannot retract a completed image. */
export function preserveCompletedImageArtifact(
  previous: RuntimeConversationItem | undefined,
  incoming: RuntimeConversationItem,
): RuntimeConversationItem {
  if (previous?.type !== "block" || incoming.type !== "block") return incoming;
  const local = previous.block;
  const snapshot = incoming.block;
  if (
    local.type !== "tool" ||
    snapshot.type !== "tool" ||
    local.toolName !== "image_generation" ||
    snapshot.toolName !== local.toolName ||
    local.status !== "done" ||
    snapshot.status !== "done"
  )
    return incoming;
  const artifact = local.renderPayload;
  const payload = snapshot.renderPayload;
  if (
    !artifact ||
    typeof artifact !== "object" ||
    Array.isArray(artifact) ||
    Reflect.get(artifact, "kind") !== "image_generation"
  )
    return incoming;
  if (!isThinImagePayload(payload)) return incoming;
  if (!hasGeneratedImageArtifact(artifact)) return incoming;
  return {
    ...incoming,
    block: { ...snapshot, renderPayload: { ...artifact, ...payload } },
  };
}

function hasGeneratedImageArtifact(payload: object): boolean {
  const source = Reflect.get(payload, "source");
  const inline = Reflect.get(payload, "imageBase64");
  return (
    (typeof inline === "string" && inline.trim().length > 0) ||
    Boolean(
      source &&
      typeof source === "object" &&
      !Array.isArray(source) &&
      Reflect.get(source, "type") === "workspace_file" &&
      ["deviceId", "workspacePath", "path"].every((key) => {
        const value = Reflect.get(source, key);
        return typeof value === "string" && value.trim().length > 0;
      }),
    )
  );
}

function prependRuntimeConversationItems(
  localItems: RuntimeConversationItem[],
  snapshotItems: RuntimeConversationItem[],
  preserveLocalTerminal: boolean,
): RuntimeConversationItem[] {
  // A legacy history page can assign its own item ID to a live user row.
  // Keep repeated item IDs in occurrence order and prefer the native ID.
  const byItem = new Map<string, number[]>();
  const byUser = new Map<string, number>();
  for (let i = localItems.length - 1; i >= 0; i--) {
    const item = localItems[i];
    const indexes = byItem.get(item.id);
    if (indexes) indexes.push(i);
    else byItem.set(item.id, [i]);
    if (item.type === "user_message") byUser.set(item.message.id, i);
  }
  const matchedLocalIndexes = new Set<number>();
  // A matched item separates replies that can legitimately have identical text.
  const repliesAfter = new Map<number, Map<string, number>>()
  let anchor = -1
  const mergedSnapshotItems = snapshotItems.map((snapshotItem) => {
    const indexes = byItem.get(snapshotItem.id);
    let localIndex = indexes?.pop();
    while (localIndex !== undefined && matchedLocalIndexes.has(localIndex))
      localIndex = indexes?.pop();
    if (localIndex === undefined && snapshotItem.type === "user_message")
      localIndex = byUser.get(snapshotItem.message.id);
    if (localIndex === undefined || matchedLocalIndexes.has(localIndex)) {
      // Legacy pages assign new IDs to live replies. Reserve exact matches first.
      if (snapshotItem.type === 'assistant_text' && snapshotItem.position !== undefined) {
        const { content } = snapshotItem
        let counts = repliesAfter.get(anchor)
        if (!counts) {
          counts = new Map()
          repliesAfter.set(anchor, counts)
        }
        counts.set(content, (counts.get(content) ?? 0) + 1)
      }
      return snapshotItem
    }
    anchor = localIndex
    matchedLocalIndexes.add(localIndex);
    return mergeRuntimeConversationItem(
      localItems[localIndex],
      snapshotItem,
      preserveLocalTerminal,
    );
  });
  anchor = -1
  const remainingLocalItems = localItems.filter((item, index) => {
    if (matchedLocalIndexes.has(index)) {
      anchor = index
      return false
    }
    if (item.type !== 'assistant_text' || item.position !== undefined) return true
    const counts = repliesAfter.get(anchor)
    const count = counts?.get(item.content)
    if (!counts || !count) return true
    counts.set(item.content, count - 1)
    return false
  })
  const leadingUserCount = remainingLocalItems.findIndex(
    (item) => item.type !== "user_message",
  );
  const insertionIndex =
    leadingUserCount < 0 ? remainingLocalItems.length : leadingUserCount;
  return orderRuntimeConversationItems([
    ...remainingLocalItems.slice(0, insertionIndex),
    ...mergedSnapshotItems,
    ...remainingLocalItems.slice(insertionIndex),
  ]);
}

export function isTerminalTurnStatus(
  status: RuntimeConversationTurn["status"],
): boolean {
  return status === "done" || status === "failed" || status === "cancelled";
}

export function isUnsettledTurnStatus(
  status: RuntimeConversationTurn["status"],
): boolean {
  return status === "pending" || status === "streaming";
}

export function earliestRuntimeMessageIndex(
  local: RuntimeConversationTurn,
  snapshot: RuntimeConversationTurn,
): number | undefined {
  const indexes = [
    local.runtimeMessageIndex,
    snapshot.runtimeMessageIndex,
  ].filter((index): index is number => typeof index === "number");
  return indexes.length > 0 ? Math.min(...indexes) : undefined;
}

export function orderRuntimeConversationTurns(
  turns: RuntimeConversationTurn[],
  sources: RuntimeConversationTurn[][] = [turns],
): RuntimeConversationTurn[] {
  // Native pages already in position order need no timestamp or gap reconstruction.
  let previous: RuntimeConversationTurn | undefined
  const ordered = turns.every(turn => {
    if (turn.id === null || !Number.isSafeInteger(turn.position)) return false
    if (previous && compareNativePositions(previous, turn) >= 0) return false
    previous = turn
    return true
  })
  if (ordered) return turns.slice()
  const pendingOptimisticTurns: RuntimeConversationTurn[] = []
  const bound: RuntimeConversationTurn[] = []
  let unindexedSession: number | undefined
  for (const turn of turns) {
    if (turn.id === null) {
      pendingOptimisticTurns.push(turn)
      continue
    }
    bound.push(turn)
    if (turn.position === undefined) continue
    // In a cached-only timeline provisional rows share the indexed rows'
    // gaps. Native positions introduce a second, independent set of gaps.
    if (turn.runtimeMessageIndex === undefined) unindexedSession = 0
    else unindexedSession ??= -1
  }
  if (unindexedSession !== undefined) {
    const anchors = observedNativePositionAnchors(turns, sources, unindexedSession)
    return [...orderNativePositionEntries(bound, anchors, unindexedSession), ...pendingOptimisticTurns]
  }
  const indexedTurns = bound.map((turn, index) => ({
    turn,
    index,
    timestamp: runtimeConversationTurnTimestamp(turn),
  }))
  let orderedTurns: RuntimeConversationTurn[];
  if (indexedTurns.every(({ turn }) => turn.runtimeMessageIndex !== undefined)) {
    orderedTurns = indexedTurns
      .sort(
        (left, right) =>
          left.turn.runtimeMessageIndex! - right.turn.runtimeMessageIndex! ||
          left.index - right.index,
      )
      .map(({ turn }) => turn);
  } else if (indexedTurns.every(({ timestamp }) => timestamp !== undefined)) {
    orderedTurns = indexedTurns
      .sort(
        (left, right) =>
          left.timestamp! - right.timestamp! || left.index - right.index,
      )
      .map(({ turn }) => turn);
  } else {
    orderedTurns = indexedTurns.map(({ turn }) => turn);
  }
  return [...orderedTurns, ...pendingOptimisticTurns];
}

export function runtimeConversationTurnTimestamp(
  turn: RuntimeConversationTurn,
): number | undefined {
  const itemTimestamps = turn.items.map((item) =>
    item.type === "user_message"
      ? item.message.createdAt
      : item.type === "assistant_text"
        ? item.createdAt
        : item.block.createdAt,
  );
  // Failed turns can have no items while retaining their lifecycle timestamps.
  for (const value of [...itemTimestamps, turn.startedAt, turn.completedAt]) {
    const timestamp =
      typeof value === "number" ? value : Date.parse(value ?? "");
    if (Number.isFinite(timestamp)) return timestamp;
  }
  return undefined;
}

export function mergeRuntimeConversationItems(
  localItems: RuntimeConversationItem[],
  snapshotItems: RuntimeConversationItem[],
  preserveLocalTerminal = false,
): RuntimeConversationItem[] {
  snapshotItems = removeEquivalentAssistantTextItems(
    snapshotItems,
    localItems.filter((item) => item.position !== undefined),
  );
  const snapshotUserIds = new Map(
    snapshotItems.flatMap((item) =>
      item.type === "user_message" ? [[item.message.id, item.id] as const] : [],
    ),
  );
  const localUsers = new Map(
    localItems.flatMap((item) =>
      item.type === "user_message" ? [[item.message.id, item] as const] : [],
    ),
  );
  const reconciledLocalItems = removeEquivalentAssistantTextItems(
    localItems,
    snapshotItems,
  );
  const canonicalLocalItems = reconciledLocalItems.filter(
    (item) =>
      item.type !== "user_message" ||
      !snapshotUserIds.has(item.message.id) ||
      snapshotUserIds.get(item.message.id) === item.id,
  );
  const localById = new Map(canonicalLocalItems.map((item) => [item.id, item]));
  const mergedSnapshotItems = snapshotItems.map((item) =>
    mergeRuntimeConversationItem(
      localById.get(item.id) ??
        (item.type === "user_message"
          ? localUsers.get(item.message.id)
          : undefined),
      item,
      preserveLocalTerminal,
    ),
  );
  const snapshotById = new Map(
    mergedSnapshotItems.map((item) => [item.id, item]),
  );
  const mergedLocalItems = canonicalLocalItems.map(
    (item) => snapshotById.get(item.id) ?? item,
  );
  const items = insertMissingOrderedEntries(
    mergedLocalItems,
    mergedSnapshotItems,
  );
  return orderRuntimeConversationItems(items, [
    canonicalLocalItems,
    snapshotItems,
  ]);
}

type PositionedEntry = Pick<
  RuntimeConversationTurn,
  'id' | 'position' | 'sessionOffset' | 'runtimeMessageIndex'
>

function observedNativePositionAnchors<T extends PositionedEntry>(
  entries: T[],
  sources: T[][],
  unindexedSession = 0,
): Map<string, number> {
  const positions = new Map<string, number>()
  for (const entry of entries) {
    const position = nativePositionValue(entry)
    if (entry.id !== null && position !== undefined) positions.set(entry.id, position)
  }
  const anchors = new Map<string, number>();
  // Only original source sequences witness adjacency, never the merged union.
  for (const source of sources) {
    // A native position only describes a gap in its own session.
    const nextBySession = new Map<number, number>()
    for (const entry of source) {
      if (entry.id !== null && positions.has(entry.id))
        nextBySession.set(nativePositionSession(entry, unindexedSession), Infinity)
    }
    for (let index = source.length - 1; index >= 0; index--) {
      const { id } = source[index];
      if (id === null) continue;
      const sessionOffset = nativePositionSession(source[index], unindexedSession)
      const position = positions.get(id);
      if (position !== undefined) nextBySession.set(sessionOffset, position);
      // A later source can explicitly observe output after its last native
      // boundary. Preserve that trailing placement instead of an older gap.
      else if (nextBySession.has(sessionOffset) || !anchors.has(id))
        anchors.set(id, nextBySession.get(sessionOffset) ?? Infinity);
    }
  }
  return anchors;
}

/** Persisted positions are authoritative; items still in flight remain provisional. */
function orderRuntimeConversationItems(
  items: RuntimeConversationItem[],
  sources?: RuntimeConversationItem[][],
): RuntimeConversationItem[] {
  // Native items already in order need neither provisional anchors nor sorting.
  let previous = -Infinity
  if (items.every(item => {
    if (item.position === undefined || item.position < previous) return false
    previous = item.position
    return true
  })) return items

  const anchors = observedNativePositionAnchors(items, sources ?? [items])
  for (const item of items) {
    if (
      item.type === "user_message" &&
      !item.message.runtimeGuidance &&
      item.position === undefined
    )
      anchors.set(item.id, -Infinity);
  }
  return orderNativePositionEntries(items, anchors);
}

function orderNativePositionEntries<T extends PositionedEntry>(
  entries: T[],
  anchors: ReadonlyMap<string, number>,
  unindexedSession = 0,
): T[] {
  return entries
    .map((entry, index) => ({
      entry,
      index,
      sessionOffset: nativePositionSession(entry, unindexedSession),
      position: nativePositionValue(entry) ??
        (entry.id === null ? undefined : anchors.get(entry.id)) ?? Infinity,
    }))
    .sort(
      (left, right) =>
        compareNativePositions(left, right) ||
        Number(nativePositionValue(left.entry) !== undefined) -
          Number(nativePositionValue(right.entry) !== undefined) ||
        left.index - right.index,
    )
    .map(({ entry }) => entry);
}

export function removeEquivalentAssistantTextItems(
  localItems: RuntimeConversationItem[],
  snapshotItems: RuntimeConversationItem[],
): RuntimeConversationItem[] {
  const localById = new Map(localItems.map((item) => [item.id, item]));
  const candidateGroups = new Map<string, AssistantTextCandidateGroup>();
  snapshotItems.forEach((item, index) => {
    // Exact provisional identities receive their native positions before text alias matching.
    if (
      item.position !== undefined &&
      localById.has(item.id) &&
      localById.get(item.id)?.position === undefined
    ) {
      return;
    }
    const content = assistantTextRepresentationContent(item);
    if (content === undefined) return;
    const group =
      candidateGroups.get(content) ?? createAssistantTextCandidateGroup();
    const queue = assistantTextCandidateQueue(group, item);
    queue.candidates.push({
      item,
      queueIndex: queue.candidates.length,
      snapshotIndex: index,
    });
    candidateGroups.set(content, group);
  });
  return localItems.filter((localItem) => {
    const content = assistantTextRepresentationContent(localItem);
    if (content === undefined) return true;
    const group = candidateGroups.get(content);
    if (!group) return true;
    const match = assistantTextCandidateQueues(group, localItem)
      .map((queue) => ({
        queue,
        candidate: peekAssistantTextCandidate(queue, localItem),
      }))
      .filter(
        (
          entry,
        ): entry is {
          queue: AssistantTextCandidateQueue;
          candidate: AssistantTextCandidate;
        } => entry.candidate !== undefined,
      )
      .sort(
        (left, right) =>
          left.candidate.snapshotIndex - right.candidate.snapshotIndex,
      )[0];
    if (!match) return true;
    consumeAssistantTextCandidate(match.queue, match.candidate);
    return false;
  });
}

export interface AssistantTextCandidate {
  item: RuntimeConversationItem;
  queueIndex: number;
  snapshotIndex: number;
}

export interface AssistantTextCandidateQueue {
  candidates: AssistantTextCandidate[];
  cursor: number;
  consumedIndexes: Set<number>;
}

export interface AssistantTextCandidateGroup {
  assistantText: AssistantTextCandidateQueue;
  textBlock: AssistantTextCandidateQueue;
}

export function createAssistantTextCandidateGroup(): AssistantTextCandidateGroup {
  const queue = (): AssistantTextCandidateQueue => ({
    candidates: [],
    cursor: 0,
    consumedIndexes: new Set(),
  });
  return { assistantText: queue(), textBlock: queue() };
}

export function assistantTextCandidateQueue(
  group: AssistantTextCandidateGroup,
  item: RuntimeConversationItem,
): AssistantTextCandidateQueue {
  return item.type === "assistant_text" ? group.assistantText : group.textBlock;
}

export function assistantTextCandidateQueues(
  group: AssistantTextCandidateGroup,
  localItem: RuntimeConversationItem,
): AssistantTextCandidateQueue[] {
  return localItem.type === "assistant_text"
    ? [group.assistantText, group.textBlock]
    : [group.assistantText];
}

export function peekAssistantTextCandidate(
  queue: AssistantTextCandidateQueue,
  localItem: RuntimeConversationItem,
): AssistantTextCandidate | undefined {
  while (queue.consumedIndexes.has(queue.cursor)) queue.cursor += 1;
  for (let index = queue.cursor; index < queue.candidates.length; index += 1) {
    if (queue.consumedIndexes.has(index)) continue;
    const candidate = queue.candidates[index];
    if (
      candidate &&
      isEquivalentAssistantTextRepresentation(localItem, candidate.item)
    ) {
      return candidate;
    }
  }
  return undefined;
}

export function consumeAssistantTextCandidate(
  queue: AssistantTextCandidateQueue,
  candidate: AssistantTextCandidate,
): void {
  queue.consumedIndexes.add(candidate.queueIndex);
  while (queue.consumedIndexes.has(queue.cursor)) queue.cursor += 1;
}

export function isEquivalentAssistantTextRepresentation(
  local: RuntimeConversationItem,
  snapshot: RuntimeConversationItem,
): boolean {
  if (local.id === snapshot.id) return false;
  // Native positions identify distinct output; only provisional items can be aliases.
  if (local.position !== undefined) return false;
  if (local.type === "assistant_text" && snapshot.type === "assistant_text") {
    return local.content === snapshot.content;
  }
  if (local.type === snapshot.type) return false;
  const localContent = assistantTextRepresentationContent(local);
  const snapshotContent = assistantTextRepresentationContent(snapshot);
  return localContent !== undefined && localContent === snapshotContent;
}

export function assistantTextRepresentationContent(
  item: RuntimeConversationItem,
): string | undefined {
  if (item.type === "assistant_text") return item.content;
  return item.type === "block" && item.block.type === "text"
    ? item.block.content
    : undefined;
}

export function mergeRuntimeConversationItem(
  local: RuntimeConversationItem | undefined,
  snapshot: Extract<RuntimeConversationItem, { type: "block" }>,
  preserveLocalTerminal: boolean,
): Extract<RuntimeConversationItem, { type: "block" }>;
export function mergeRuntimeConversationItem(
  local: RuntimeConversationItem | undefined,
  snapshot: RuntimeConversationItem,
  preserveLocalTerminal: boolean,
): RuntimeConversationItem;
export function mergeRuntimeConversationItem(
  local: RuntimeConversationItem | undefined,
  snapshot: RuntimeConversationItem,
  preserveLocalTerminal: boolean,
): RuntimeConversationItem {
  snapshot = { ...snapshot, position: snapshot.position ?? local?.position };
  if (local?.type === "user_message" && snapshot.type === "user_message") {
    return {
      ...snapshot,
      message: {
        ...local.message,
        ...snapshot.message,
        source: snapshot.message.source ?? local.message.source,
      },
    };
  }
  if (local?.type !== "block" || snapshot.type !== "block") return snapshot;
  let snapshotBlock = preserveProcessingBlockOutput(
    local.block,
    preserveRequestUserInputResponse(local.block, snapshot.block),
  );

  if (
    local.block.type === "subagent" &&
    snapshotBlock.type === "subagent" &&
    !(
      local.block.agentThreadId &&
      snapshotBlock.agentThreadId &&
      local.block.agentThreadId !== snapshotBlock.agentThreadId
    )
  ) {
    snapshotBlock = nestWorkbenchProcessingBlocks([
      local.block,
      snapshotBlock,
    ])[0];
  }

  // A command can exit while its containing model turn is still streaming.
  const localCommand = commandExecutionPayload(local.block);
  if (
    (preserveLocalTerminal || localCommand) &&
    isTerminalProcessingBlockStatus(local.block.status) &&
    !isTerminalProcessingBlockStatus(snapshotBlock.status)
  ) {
    return {
      ...snapshot,
      block: {
        ...snapshotBlock,
        ...(localCommand &&
          snapshotBlock.type === "tool" && {
            renderPayload: mergeCommandExecutionPayload(
              snapshotBlock.renderPayload,
              localCommand,
            ),
          }),
        status: local.block.status,
        completedAt: local.block.completedAt,
        durationMs: local.block.durationMs,
      } as ProcessingBlock,
    };
  }

  return {
    ...snapshot,
    block: preserveProcessingBlockTiming(local.block, snapshotBlock),
  };
}

function preserveProcessingBlockOutput(
  local: ProcessingBlock,
  snapshot: ProcessingBlock,
): ProcessingBlock {
  // Active plan snapshots can predate observed deltas; completed plans may rewrite them.
  if (
    local.type === "plan" &&
    snapshot.type === "plan" &&
    !isTerminalProcessingBlockStatus(snapshot.status) &&
    local.content &&
    local.content.startsWith(snapshot.content ?? "")
  )
    return { ...snapshot, content: local.content };
  if (
    local.type !== "tool" ||
    snapshot.type !== "tool" ||
    local.toolName !== snapshot.toolName
  )
    return snapshot;
  const previous = local.toolOutput;
  const incoming = snapshot.toolOutput;
  if (previous === undefined || previous === null || previous === "")
    return snapshot;
  const missingOutput =
    incoming === undefined || incoming === null || incoming === "";
  const partialCommandOutput =
    commandExecutionPayload(local) &&
    commandExecutionPayload(snapshot)?.status === "inProgress" &&
    typeof previous === "string" &&
    typeof incoming === "string" &&
    previous.startsWith(incoming);
  if (!missingOutput && !partialCommandOutput) return snapshot;
  return {
    ...snapshot,
    toolOutput: previous,
    toolOutputTruncated: local.toolOutputTruncated,
    toolOutputOriginalBytes: local.toolOutputOriginalBytes,
    toolOutputOriginalChars: local.toolOutputOriginalChars,
    toolOutputLoadRef: local.toolOutputLoadRef,
  };
}

export function isTerminalProcessingBlockStatus(
  status: ProcessingBlock["status"],
): boolean {
  return status === "done" || status === "error";
}
