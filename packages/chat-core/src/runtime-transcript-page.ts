import { seedRuntimeConversationTurns } from "./runtime-turn-updates";
import {
  mergeRuntimeConversationTurns,
  projectRuntimeConversationTurns,
} from "./runtime-turns";
import type {
  RuntimeName,
  RuntimeTaskAddress,
  RuntimeTranscriptRequest,
  RuntimeContextUsage,
  RuntimeTurnNavigationItem,
  RuntimeTranscriptResponse,
} from "./runtime";
import type {
  WorkbenchMessage,
  RuntimeConversationTurn,
} from "./runtime-conversation";
import {
  runtimeMessagesToWorkbenchMessages,
  runtimeTranscriptTurnsToConversationTurns,
} from "./runtime-transcript";
const MAX_SUPERSEDED_TURN_CANDIDATES = 256;

export function supersededTurnReconciliationOptions(
  address: RuntimeTaskAddress,
  options: Pick<RuntimeTranscriptRequest, "beforeCursor" | "afterCursor" | "refresh">,
  turns: readonly RuntimeConversationTurn[],
): Pick<RuntimeTranscriptRequest, "reconcileSupersededTurnIds"> {
  const cursor = options.beforeCursor ?? options.afterCursor;
  if (
    address.runtime !== "claude_code" ||
    options.refresh ||
    !cursor?.startsWith("offset:") ||
    turns.length > MAX_SUPERSEDED_TURN_CANDIDATES
  ) return {};
  return { reconcileSupersededTurnIds: turns.flatMap(turn => turn.id ? [turn.id] : []) };
}

export interface LoadedTranscriptRange {
  start: number;
  end: number;
}
export interface RuntimePaneTranscript {
  acceptedClientUserMessageIds?: string[];
  handoffSegments?: import("./runtime-task-api-types").HandoffSegmentRecord[];
  supersededTurnIds?: string[];
  threadId?: string | null;
  historyUnavailable?: boolean;
  runtime?: RuntimeName;
  messages: WorkbenchMessage[];
  turns: RuntimeConversationTurn[];
  running?: boolean;
  contextUsage?: RuntimeContextUsage | null;
  turnNavigation?: RuntimeTurnNavigationItem[];
  fullContent?: boolean;
  rangeStart?: number | null;
  rangeEnd?: number | null;
  hasMoreBefore?: boolean;
  beforeCursor?: string | null;
  hasMoreAfter?: boolean;
  afterCursor?: string | null;
}

export function projectRuntimePaneTranscript(
  transcript: RuntimeTranscriptResponse,
): RuntimePaneTranscript {
  const projectedMessages = runtimeMessagesToWorkbenchMessages(
    transcript.messages ?? [],
  );
  // A guidance correction keeps a single visible user message. Provider turns
  // can outlive the message list, so carry the suppression by identity.
  const suppressedUserMessageIds = new Set(
    projectedMessages
      .filter((message) => message.suppressedUserMessage === true)
      .map((message) => message.id),
  );
  const messages = projectedMessages.filter(
    (message) => !suppressedUserMessageIds.has(message.id),
  );
  let turns = mergeRuntimeConversationTurns(
    runtimeTranscriptTurnsToConversationTurns(transcript.turns ?? []),
    runtimeTranscriptTurnsToConversationTurns(transcript.runtimeTurns ?? []),
  );
  if (suppressedUserMessageIds.size > 0) {
    turns = turns.map((turn) => ({
      ...turn,
      items: turn.items.filter(
        (item) =>
          item.type !== "user_message" ||
          !suppressedUserMessageIds.has(item.message.id),
      ),
    }));
  }
  // Legacy previews own a user presentation but have no provider turn identity.
  // Represent them in the same store without inventing a native turn.
  if (
    turns.length === 0 &&
    messages.every((message) => message.role === "user")
  ) {
    turns = seedRuntimeConversationTurns(messages, []);
  }
  return {
    ...(transcript.acceptedClientUserMessageIds !== undefined
      ? {
          acceptedClientUserMessageIds: transcript.acceptedClientUserMessageIds,
        }
      : {}),
    ...(Array.isArray(transcript.handoffSegments)
      ? { handoffSegments: transcript.handoffSegments }
      : {}),
    supersededTurnIds: transcript.supersededTurnIds ?? [],
    threadId: transcript.threadId,
    historyUnavailable: transcript.historyUnavailable,
    runtime: transcript.runtime,
    running: transcript.running,
    messages:
      Array.isArray(transcript.runtimeTurns) && turns.length > 0
        ? projectRuntimeConversationTurns(turns)
        : messages,
    turns,
    contextUsage: transcript.contextUsage ?? null,
    turnNavigation: transcript.turnNavigation ?? [],
    fullContent: transcript.fullContent === true,
    rangeStart: transcript.rangeStart ?? null,
    rangeEnd: transcript.rangeEnd ?? null,
    hasMoreBefore: Boolean(transcript.hasMoreBefore),
    beforeCursor: transcript.beforeCursor ?? null,
    hasMoreAfter: Boolean(transcript.hasMoreAfter),
    afterCursor: transcript.afterCursor ?? null,
  };
}

export function transcriptRangeFromPage(
  transcript: RuntimePaneTranscript,
): LoadedTranscriptRange[] {
  const pageStart =
    numericValue(transcript.rangeStart) ?? cursorOffset(transcript.beforeCursor);
  const pageEnd =
    numericValue(transcript.rangeEnd) ?? cursorOffset(transcript.afterCursor);
  const indexedRange =
    pageStart === null || pageEnd === null
      ? transcriptRangeFromMessageIndexes(transcript.messages)
      : null;
  const rangeStart =
    pageStart ?? indexedRange?.start ?? (transcript.hasMoreBefore ? null : 0);
  const rangeEnd =
    pageEnd ??
    indexedRange?.end ??
    (rangeStart === null ? null : rangeStart + transcript.messages.length);

  if (rangeStart === null || rangeEnd === null || rangeEnd < rangeStart)
    return [];
  return [{ start: rangeStart, end: rangeEnd }];
}

export function transcriptRangeFromMessageIndexes(
  messages: WorkbenchMessage[],
): LoadedTranscriptRange | null {
  let start = Number.POSITIVE_INFINITY;
  let end = Number.NEGATIVE_INFINITY;
  for (const message of messages) {
    const index = numericValue(message.runtimeMessageIndex);
    if (index === null) continue;
    start = Math.min(start, index);
    end = Math.max(end, index);
  }
  return Number.isFinite(start) ? { start, end: end + 1 } : null;
}

export function mergeTranscriptRanges(
  currentRanges: LoadedTranscriptRange[],
  incomingRanges: LoadedTranscriptRange[],
): LoadedTranscriptRange[] {
  const ranges = [...currentRanges, ...incomingRanges]
    .filter((range) => range.end > range.start)
    .sort((left, right) => left.start - right.start);

  const merged: LoadedTranscriptRange[] = [];
  for (const range of ranges) {
    const previous = merged[merged.length - 1];
    if (!previous || range.start > previous.end) {
      merged.push({ ...range });
      continue;
    }
    previous.end = Math.max(previous.end, range.end);
  }
  return merged;
}

export function numericValue(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function cursorOffset(cursor: string | null | undefined): number | null {
  if (!cursor) return null;
  const match = /^offset:(\d+)$/.exec(cursor.trim());
  if (!match) return null;
  return Number.parseInt(match[1], 10);
}

export function runtimeTurnNavigationLoadOptions(
  item: RuntimeTurnNavigationItem,
  loadedRanges: LoadedTranscriptRange[],
  pageSize: number,
) {
  if (item.cursor && !item.cursor.startsWith("offset:")) {
    return {
      limit: pageSize,
      beforeCursor: item.cursor,
    };
  }

  const messageIndex = Number.isFinite(item.messageIndex)
    ? Math.max(0, item.messageIndex)
    : 0;
  const sortedRanges = mergeTranscriptRanges(loadedRanges, []);
  const nextLoadedRange = sortedRanges.find(
    (range) => range.start > messageIndex,
  );
  const pageEnd = Math.max(
    messageIndex + 1,
    Math.min(
      nextLoadedRange?.start ?? messageIndex + pageSize,
      messageIndex + pageSize,
    ),
  );

  return {
    limit: pageSize,
    beforeCursor: `offset:${pageEnd}`,
  };
}
