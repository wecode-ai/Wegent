import { connectorAuthText, omitAuthRecords, type AuthText } from './connectorAuth'
import { countSubagent, createSubagentCounts, type SubagentCounts } from './blocks/subagentPresentation'
import {
  getAssistantContentPresentation as runtimeContent,
  isCancelledAssistantMessage,
  projectRuntimeAssistantDisplay,
  nestWorkbenchProcessingBlocks,
  type AssistantProseRegion as ProseRegion,
  projectWorkbenchSubagentActivity,
  settleWorkbenchProcessingBlock,
} from "@wegent/chat-core";
import {
  isRequestUserInputBlock,
  hasRequestUserInputResponse,
  type RequestUserInputBlock,
} from "@wegent/chat-core/runtime-user-input";
import type {
  WorkbenchMessage,
  ProcessingBlock,
  RuntimeConversationTurn,
} from "@wegent/chat-core/runtime-conversation";
import {
  isContextCompactionToolName,
  isGuidanceToolName,
} from "./blocks/toolBlockKinds";
import {
  hasProcessingDisplayRows,
  isWebSearchToolName,
} from "./blocks/toolBlockActivity";

export function getTurnStartMs(createdAt: string): number | undefined {
  return getMessageTimestampMs(createdAt);
}

export function getMessageTimestampMs(
  value: string | number | null | undefined,
): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    if (value > 1_000_000_000_000) return value;
    if (value > 1_000_000_000) return value * 1000;
    return undefined;
  }

  if (typeof value !== "string" || !value.trim()) return undefined;
  const numericValue = Number(value);
  if (Number.isFinite(numericValue)) {
    return getMessageTimestampMs(numericValue);
  }

  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : undefined;
}

export function formatCompactDuration(durationMs: number): string {
  const seconds = Math.max(0, Math.floor(durationMs / 1000));
  if (seconds < 60) return `${seconds}s`;

  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = seconds % 60;
  if (minutes < 60)
    return remainingSeconds > 0
      ? `${minutes}m ${remainingSeconds}s`
      : `${minutes}m`;

  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return remainingMinutes > 0 ? `${hours}h ${remainingMinutes}m` : `${hours}h`;
}

export function getStoppedElapsedDuration(
  message: WorkbenchMessage,
  turn?: RuntimeConversationTurn,
): string | null {
  if (turn?.durationMs !== undefined) {
    return turn.durationMs >= 1000
      ? formatCompactDuration(turn.durationMs)
      : null;
  }
  if (turn) return null;

  const startedAt = getTurnStartMs(message.createdAt);
  if (startedAt === undefined) return null;

  const completedAt = getMessageTimestampMs(message.completedAt);
  if (completedAt !== undefined && completedAt >= startedAt) {
    const durationMs = completedAt - startedAt;
    return durationMs >= 1000 ? formatCompactDuration(durationMs) : null;
  }

  const blockEndTimes =
    message.blocks
      ?.map((block) => block.createdAt)
      .filter((createdAt): createdAt is number => Number.isFinite(createdAt)) ??
    [];
  const endedAt =
    blockEndTimes.length > 0 ? Math.max(...blockEndTimes) : startedAt;

  const durationMs = endedAt - startedAt;
  return durationMs >= 1000 ? formatCompactDuration(durationMs) : null;
}

const processingStartTimes = new WeakMap<ProcessingBlock[], number>();

export function getProcessingSummaryStartMs(
  message: WorkbenchMessage,
  blocks: ProcessingBlock[],
  isStreaming: boolean,
): number | undefined {
  let earliestBlockStart = processingStartTimes.get(blocks);
  if (earliestBlockStart === undefined) {
    earliestBlockStart = Infinity;
    for (const block of blocks) {
      if (Number.isFinite(block.createdAt))
        earliestBlockStart = Math.min(earliestBlockStart, block.createdAt);
    }
    if (blocks.length) processingStartTimes.set(blocks, earliestBlockStart);
  }
  if (earliestBlockStart !== Infinity) return earliestBlockStart;
  return blocks.length > 0 || !isStreaming
    ? getTurnStartMs(message.createdAt)
    : undefined;
}

function visibleProcessingBlocks(
  blocks: ProcessingBlock[] | undefined,
  finalContent = '',
) {
  let stableSource: ProcessingBlock[] | null | undefined = blocks
  let finalText: string | undefined
  const processingInput = blocks?.filter(block => {
    if (block.type === 'thinking') return false
    if (block.type !== 'text') return true
    // Only text blocks can become duplicates of the final prose on an append.
    stableSource = null
    finalText ??= finalContent.trim()
    const text = block.content.trim()
    return Boolean(text) && text !== finalText
  }) ?? []
  return { processingInput, stableSource }
}

function projectProcessingBlocks(blocks: ProcessingBlock[], cancelled: boolean) {
  if (!blocks.length) return blocks;
  return nestWorkbenchProcessingBlocks(
    projectWorkbenchSubagentActivity(
      cancelled
        ? blocks.map((block) => settleWorkbenchProcessingBlock(block))
        : blocks,
    ),
  );
}

export function getDisplayProcessingBlocks(
  blocks: ProcessingBlock[] | undefined,
  settleForCancelledTurn = false,
  finalContent = "",
): ProcessingBlock[] {
  return projectProcessingBlocks(
    visibleProcessingBlocks(blocks, finalContent).processingInput,
    settleForCancelledTurn,
  );
}

export function getWebSearchToolBlocks(blocks: ProcessingBlock[]) {
  return blocks.filter(
    (block): block is Extract<ProcessingBlock, { type: "tool" }> =>
      block.type === "tool" && isWebSearchToolName(block.toolName),
  );
}

export function hasSameAssistantRenderInputs(
  previous: WorkbenchMessage,
  next: WorkbenchMessage,
): boolean {
  if (
    previous.id !== next.id ||
    previous.content !== next.content ||
    previous.status !== next.status ||
    previous.runtimeStatus !== next.runtimeStatus ||
    previous.error !== next.error
  )
    return false;

  const nextBlocks = next.blocks;
  if (
    previous.blocks !== nextBlocks &&
    (!previous.blocks ||
      !nextBlocks ||
      previous.blocks.length !== nextBlocks.length ||
      !previous.blocks.every(
        (block, index) =>
          block === nextBlocks[index] ||
          (block.type === "thinking" && nextBlocks[index]?.type === "thinking"),
      ))
  )
    return false;

  const nextItems = next.runtimeDisplayItems;
  return (
    previous.runtimeDisplayItems === nextItems ||
    Boolean(
      previous.runtimeDisplayItems &&
      nextItems &&
      previous.runtimeDisplayItems.length === nextItems.length &&
      previous.runtimeDisplayItems.every((item, index) => {
        const candidate = nextItems[index];
        if (item === candidate) return true;
        return (
          item.id === candidate.id &&
          (item.type === "assistant_text"
            ? candidate.type === "assistant_text" &&
              item.content === candidate.content
            : candidate.type === "block")
        );
      }),
    )
  );
}

export function getAssistantContentPresentation(message: Parameters<typeof runtimeContent>[0]) {
  const presentation = runtimeContent(message)
  const auth = connectorAuthText(message, presentation.content)
  return auth ? { ...presentation, content: auth.content } : presentation
}

type DisplaySegment = ReturnType<typeof projectRuntimeAssistantDisplay<ProcessingBlock>>['segments'][number]

// Runtime prose is the joined text of the content segments. Use its one Markdown
// parse even when a tool separates a marker from the rest of its fields.
function projectAuthSegments(segments: DisplaySegment[], auth: AuthText, search: boolean) {
  let offset = 0
  let index = 0
  return segments.map(segment => {
    if (segment.kind !== 'content') return segment
    const start = offset
    const end = start + segment.content.length
    offset = end + 2 // The runtime joins prose with two newlines.
    const hidden: { start: number; end: number }[] = []
    while (auth.records[index]?.start < end) {
      const record = auth.records[index]
      if (record.end > start) {
        hidden.push({ start: Math.max(0, record.start - start), end: Math.min(end, record.end) - start })
      }
      if (record.end > end) break
      index++
    }
    if (!hidden.length) return segment
    return search
      ? { ...segment, hidden }
      : { ...segment, content: omitAuthRecords(segment.content, hidden) }
  })
}

export function getAssistantRenderProjection(
  message: WorkbenchMessage,
  includeSearchSources = false,
  previous?: {
    stableSource: ProcessingBlock[] | undefined | null
    processingInput: ProcessingBlock[];
    cancelled: boolean;
    blocks: ProcessingBlock[];
  },
) {
  const cancelled = isCancelledAssistantMessage(message)
  let stableSource = previous?.stableSource
  let processingInput = previous?.processingInput ?? []
  const display = projectRuntimeAssistantDisplay<ProcessingBlock>(message, content => {
    if (previous && previous.cancelled === cancelled && stableSource === message.blocks)
      return previous.blocks
    const input = visibleProcessingBlocks(message.blocks, content)
    processingInput = input.processingInput
    stableSource = input.stableSource
    // Streaming prose can change without invalidating the immutable tool history.
    if (
      previous &&
      previous.cancelled === cancelled &&
      previous.processingInput.length === processingInput.length &&
      processingInput.every((block, index) => block === previous.processingInput[index])
    ) return previous.blocks
    return projectProcessingBlocks(processingInput, cancelled)
  }, includeSearchSources)
  const auth = connectorAuthText(message, display.content)
  return {
    ...display,
    content: auth?.content ?? display.content,
    segments: auth && (display.interleaved || includeSearchSources)
      ? projectAuthSegments(display.segments, auth, includeSearchSources)
      : display.segments,
    auth,
    stableSource,
    hasNarrative: stableSource === null,
    processingInput,
    cancelled,
  };
}

export type RuntimeDisplaySegment = ReturnType<
  typeof getAssistantRenderProjection
>["segments"][number];

export type AssistantProseRegion = ProseRegion & {
  hidden?: { start: number; end: number }[]
}

export function getAssistantSearchRegions(message: WorkbenchMessage) {
  return getAssistantRenderProjection(
    message,
    true,
  ).segments.flatMap<AssistantProseRegion>((segment) =>
    segment.kind === "content"
      ? [segment]
      : segment.blocks.flatMap((block) =>
          block.type === "text"
            ? [
                {
                  id: block.id,
                  content: block.content,
                  hidden: connectorAuthText(block, block.content)?.records,
                  sources: [
                    {
                      itemId: block.id,
                      start: 0,
                      end: block.content.length,
                      sourceStart: 0,
                      sourceEnd: block.content.length,
                    },
                  ],
                },
              ]
            : [],
        ),
  );
}

export function getLastAssistantTextItemId(
  items: WorkbenchMessage["runtimeDisplayItems"],
): string | undefined {
  if (!items) return undefined;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item.type === "assistant_text") return item.id;
  }
  return undefined;
}

export function getMessageDisplayStateKey(
  conversationKey: string | number | null | undefined,
  message: WorkbenchMessage,
): string {
  const conversationPart =
    conversationKey == null ? "default" : String(conversationKey);
  return `${conversationPart}:${message.id}`;
}

export function collectProcessingActivity(blocks: ProcessingBlock[]) {
  let hasRunningBlocks = false
  let hasPlanResponse = false
  const mcpBlocks: Extract<ProcessingBlock, { type: 'tool' }>[] = []
  let subagents: SubagentCounts | undefined
  for (const block of blocks) {
    if (block.status !== 'done' && block.status !== 'error') hasRunningBlocks = true
    if (block.type === 'plan' && block.content.trim()) hasPlanResponse = true
    if (block.type === 'tool' && block.mcpServer) mcpBlocks.push(block)
    if (block.type === 'subagent') countSubagent(subagents ??= createSubagentCounts(), block)
  }
  return { hasRunningBlocks, hasPlanResponse, mcpBlocks, subagents }
}

type ProcessingSegment = {
  kind: "tool" | "narrative";
  blocks: ProcessingBlock[];
};

export function splitProcessingBlocks(
  blocks: ProcessingBlock[],
): ProcessingSegment[] {
  if (blocks.length === 0) return [{ kind: "tool", blocks: [] }];

  const segments: ProcessingSegment[] = [];

  blocks.forEach((block) => {
    const kind = isCollapsibleToolBlock(block) ? "tool" : "narrative";
    const previous = segments.at(-1);
    if (previous?.kind === kind) {
      previous.blocks.push(block);
      return;
    }
    segments.push({ kind, blocks: [block] });
  });

  return segments;
}

export function isAnsweredQuestion(block: ProcessingBlock): block is RequestUserInputBlock {
  if (!isRequestUserInputBlock(block)) return false;
  const payload = block.renderPayload;
  const kind = payload.interactionKind ?? payload.interaction_kind;
  return (
    hasRequestUserInputResponse(payload) &&
    block.status !== "error" &&
    (!kind || kind === "question") &&
    payload.interactionStatus !== "cancelled" &&
    payload.interactionStatus !== "expired"
  );
}

export function isCollapsibleToolBlock(block: ProcessingBlock): boolean {
  if (block.type === "file_changes") return true;
  if (block.type !== "tool") return false;
  return (
    !isAnsweredQuestion(block) &&
    !isGuidanceToolName(block.toolName) &&
    !isContextCompactionToolName(block.toolName)
  );
}

export function shouldShowAssistantThinkingIndicator({
  isStreaming,
  blocks,
  hasVisibleContent,
}: {
  isStreaming: boolean;
  blocks: ProcessingBlock[];
  hasVisibleContent: boolean;
}): boolean {
  if (!isStreaming || hasVisibleContent) return false;

  // Completed guidance has no live indicator of its own.
  const pendingBlocks = blocks.filter(
    (block) =>
      block.type !== "tool" ||
      !isGuidanceToolName(block.toolName) ||
      (block.status !== "done" && block.status !== "error"),
  );
  const lastBlock = pendingBlocks.at(-1);
  const hasTrailingCompletedText =
    lastBlock?.type === "text" &&
    (lastBlock.status === "done" || lastBlock.status === "error");
  return hasTrailingCompletedText || !hasProcessingDisplayRows(pendingBlocks);
}

export {
  isCancelledAssistantMessage,
  shouldHideFailedAssistantContent,
} from "@wegent/chat-core";
