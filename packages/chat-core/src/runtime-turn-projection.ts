import { processingBlocks, turnStatus } from "./runtime-turn-helpers";
import { nestWorkbenchProcessingBlocks } from "./workbench-message-reducer";

import type { ConversationSearchSource } from "./conversation-search";
import {
  projectPluginWorkspaceResultText,
  stripPluginWorkspaceResultMarkers,
} from "./plugin-workspace-result";
import { parseCodeCommentContexts } from "./code-comment-context";
import { appendHistory, historyPrefix, prependHistory, replaceHistoryRow } from './runtime-history-pages'
import type {
  ProcessingBlock,
  RuntimeAssistantDisplayItem,
  RuntimeConversationItem,
  RuntimeConversationTurn,
  WorkbenchMessage,
} from "./runtime-conversation";

type UserItem = Extract<RuntimeConversationItem, { type: "user_message" }>;
type BlockItem = Extract<RuntimeConversationItem, { type: "block" }>;
type DisplayBlock = Extract<RuntimeAssistantDisplayItem, { type: "block" }>;

// Preserve detached dispatches for the graph without putting child content
// into the root assistant's display blocks or persisting extra messages.
type DetachedDispatch = { index: number; turnId: string; blocks: ProcessingBlock[] }
type DetachedView = { entries: DetachedDispatch[]; source: ReturnType<typeof buildHierarchy> }
const detached = new WeakMap<WorkbenchMessage[], DetachedView>()

export function detachedSubagents(messages: WorkbenchMessage[]) {
  return detached.get(messages)?.entries
}

function carryDetached(messages: WorkbenchMessage[], previous: WorkbenchMessage[], offset = 0) {
  const view = detached.get(previous)
  if (!view || messages === previous) return
  detached.set(messages, offset ? {
    source: view.source,
    entries: view.entries.map(entry => ({ ...entry, index: entry.index + offset })),
  } : view)
}

const displayBlocks = new WeakMap<BlockItem, DisplayBlock>();

// A local receipt can insert a prompt before an already rendered reply.
// Keep this distinction out of serialized history and scoped to the item.
const acceptedPrompts = new WeakSet<RuntimeConversationItem | WorkbenchMessage>()

export function markAcceptedPrompt(item: RuntimeConversationItem) {
  acceptedPrompts.add(item)
}

export function isAcceptedPrompt(message: WorkbenchMessage) {
  return acceptedPrompts.has(message)
}

const userProjections = new WeakMap<
  UserItem,
  { turnId: string | null; message: WorkbenchMessage }
>();
interface FlatTurnProjection {
  messages: WorkbenchMessage[];
  textOnly: boolean;
}
const flatTurnProjections = new WeakMap<RuntimeConversationTurn, FlatTurnProjection>();
const precedingTailProjections = new WeakMap<RuntimeConversationTurn, FlatTurnProjection>();

interface ProjectedView {
  messages: WorkbenchMessage[]
  hierarchical: boolean
}

interface PrependedProjection {
  prefix: RuntimeConversationTurn[]
  previous: ProjectedView
  replaced: number
}

// Only retain the previous view until the new page is projected.
const views = new WeakMap<RuntimeConversationTurn[], ProjectedView | PrependedProjection>()

// Keep rendered rows, never a chain of previous turn arrays or streaming frames.
interface LivePrefix {
  count: number
  view?: ProjectedView | PrependedProjection
  beforePrevious?: ProjectedView | PrependedProjection
}
const livePrefixes = new WeakMap<RuntimeConversationTurn[], LivePrefix>()

export function retainLivePrefix(
  before: RuntimeConversationTurn[],
  after: RuntimeConversationTurn[],
  index = before.length
) {
  const prefix = livePrefixes.get(before)
  if (before.length < after.length) {
    const view = views.get(before)
    if (view && 'messages' in view)
      livePrefixes.set(after, {
        count: before.length,
        view,
        beforePrevious: prefix?.count === before.length - 1 ? prefix.view : undefined,
      })
    else if (prefix?.view) livePrefixes.set(after, prefix)
    return
  }
  if (index < before.length - 1) {
    if (prefix && prefix.count <= index) livePrefixes.set(after, prefix)
    else if (prefix?.count === index + 1 && prefix.beforePrevious)
      livePrefixes.set(after, { count: index, view: prefix.beforePrevious })
    else if (index > 0) {
      // A refresh or a later start can seal a still-unbound prompt into the
      // prefix. Unseal only the changed rows, using their actual display sizes.
      const view = prefix?.view ?? views.get(before)
      if (!view || !('messages' in view) || view.hierarchical) return
      let count = view.messages.length
      for (let i = (prefix?.view ? prefix.count : before.length) - 1; i >= index; i--) {
        const row = flatTurnProjections.get(before[i])
        if (!row) return
        count -= row.messages.length
      }
      const first = flatTurnProjections.get(before[0])
      if (!first) return
      livePrefixes.set(after, {
        count: index,
        view: {
          messages: historyPrefix(view.messages, count, first.messages),
          hierarchical: false,
        },
      })
    }
    return
  }
  const shared = prefix ?? { count: before.length - 1 }
  if (!prefix) livePrefixes.set(before, shared)
  livePrefixes.set(after, shared)
}

export function sameTurnsBeforeLast(
  before: RuntimeConversationTurn[],
  after: RuntimeConversationTurn[],
  indexedOnly = false
) {
  if (before.length !== after.length) return false
  if (before === after) return true
  const prefix = livePrefixes.get(before)
  const start = prefix && prefix === livePrefixes.get(after) ? prefix.count : 0
  // A late receipt can change the preceding reply while the next one streams.
  const preceding = before.length - 2
  if (indexedOnly && start < preceding) return false
  if (start <= preceding && before[preceding] !== after[preceding]) return false
  for (let i = start; i < preceding; i++) if (before[i] !== after[i]) return false
  return true
}

function isTextTurn(turn: RuntimeConversationTurn): boolean {
  return turn.items.every(
    item =>
      item.type === 'assistant_text' ||
      (item.type === 'user_message' && !item.message.runtimeGuidance)
  )
}

function needsHierarchy(turn: RuntimeConversationTurn) {
  return (
    !flatTurnProjections.has(turn) &&
    !precedingTailProjections.has(turn) &&
    turn.items.some(
      item => item.type === 'block' && (item.block.type === 'subagent' || item.block.parentToolUseId)
    )
  )
}

// When a retry retires one failed row, reuse its rendered prefix even if
// an older page arrives before the next render. Hierarchies need recomputing.
export function retainProjectionForRemoval(
  before: RuntimeConversationTurn[],
  after: RuntimeConversationTurn[],
  removed: number
) {
  const view = views.get(before)
  if (!view || !('messages' in view) || view.hierarchical || after.length < 2) return
  const row = flatTurnProjections.get(before[removed])
  if (!row) return
  let end = view.messages.length
  for (let i = before.length - 1; i > removed; i--) {
    const later = flatTurnProjections.get(before[i])
    if (!later) return
    end -= later.messages.length
  }
  const first = flatTurnProjections.get(before[0])
  if (!first) return
  const prefix = historyPrefix(view.messages, end - row.messages.length, first.messages)
  views.set(after, {
    messages: appendHistory(prefix, view.messages.slice(end)),
    hierarchical: false,
  })
}

export function retainProjectionForPrepend(
  before: RuntimeConversationTurn[],
  after: RuntimeConversationTurn[],
  prefix: RuntimeConversationTurn[]
) {
  const previous = views.get(before)
  const first = flatTurnProjections.get(before[0])
  if (!previous || !('messages' in previous) || !first) return
  // A text-only page cannot change child ownership. A newly loaded tool
  // might own a previously hidden child, even if the tool is not a subagent.
  if (previous.hierarchical && (!first.textOnly || !prefix.every(isTextTurn))) return
  const replaced = first.messages.length
  const live = livePrefixes.get(before)
  // A delta may land before the older page renders. Keep the page with the
  // stable prefix so it can be projected once, independently of the reply.
  if (
    live?.view &&
    'messages' in live.view &&
    live.count === before.length - 1 &&
    !previous.hierarchical &&
    !prefix.some(needsHierarchy)
  ) {
    livePrefixes.set(after, {
      count: after.length - 1,
      view: { prefix, previous: live.view, replaced },
    })
    return
  }
  views.set(after, { prefix, previous, replaced })
}

function projectLivePrefix(prefix: LivePrefix) {
  const view = prefix.view
  if (!view || 'messages' in view) return view
  const page = projectRuntimeConversationTurns(view.prefix)
  const messages = prependHistory(page, view.previous.messages, view.replaced)
  carryDetached(messages, view.previous.messages, page.length - view.replaced)
  prefix.view = {
    messages,
    hierarchical: view.previous.hierarchical,
  }
  return prefix.view
}

const tailRevisionKeys = new WeakMap<RuntimeConversationTurn, object>();

export function runtimeTurnTailRevisionKey(turn: RuntimeConversationTurn): object {
  return tailRevisionKeys.get(turn) ?? turn;
}

/** Keep the last rendered view across revisions that replace only the last item. */
export function retainProjectionForTailItem(
  before: RuntimeConversationTurn,
  after: RuntimeConversationTurn,
) {
  const revisionKey = runtimeTurnTailRevisionKey(before);
  tailRevisionKeys.set(after, revisionKey);
  const projection = flatTurnProjections.get(before) ?? precedingTailProjections.get(before);
  if (projection) precedingTailProjections.set(after, projection);
}

// Replacing the final text changes neither the first prose item nor the block order.
interface DisplayLayout {
  firstTextIndex: number
  processingAfterText: boolean
  prefixes?: WeakMap<object, {
    segments: RuntimeDisplaySegment<unknown>[]
    prose: string
    processingAfterText: boolean
  }>
}
const displayLayouts = new WeakMap<RuntimeAssistantDisplayItem[], DisplayLayout>()

function updateTailProjection(
  turn: RuntimeConversationTurn,
  previous: FlatTurnProjection,
): FlatTurnProjection | undefined {
  const message = previous.messages.at(-1);
  const items = message?.runtimeDisplayItems;
  const before = items?.at(-1);
  const after = turn.items.at(-1);
  if (!message || !items || !before || !after || before.id !== after.id) return;

  let next: WorkbenchMessage;
  if (before.type === "assistant_text" && after.type === "assistant_text") {
    const displayItems = replaceHistoryRow(items, items.length - 1, {
      ...before,
      content: after.content,
    })
    const layout = displayLayouts.get(items)
    if (layout) displayLayouts.set(displayItems, layout)
    next = {
      ...message,
      content: message.content.slice(0, message.content.length - before.content.length) + after.content,
      runtimeDisplayItems: displayItems,
    };
  } else {
    const blocks = message.blocks;
    const lastBlock = blocks?.at(-1);
    if (
      before.type !== "block" ||
      after.type !== "block" ||
      after.block.type !== "thinking" ||
      !blocks ||
      lastBlock?.type !== "thinking" ||
      lastBlock.id !== after.block.id
    ) return;

    const nextBlocks = replaceHistoryRow(blocks, blocks.length - 1, after.block)
    next = {
      ...message,
      blocks: nextBlocks,
      streamingThinkingContent: turn.streamingThinkingContent,
    };
  }

  return {
    messages: replaceHistoryRow(previous.messages, previous.messages.length - 1, next),
    textOnly: previous.textOnly,
  }
}

export function runtimeAssistantViewId(
  turnId: string,
  anchor = "assistant",
): string {
  return `runtime-view:${turnId}:${anchor}`;
}

export function projectRuntimeConversationTurn(
  turn: RuntimeConversationTurn,
): WorkbenchMessage[] {
  return projectRuntimeConversationTurns([turn]);
}

function reusableRows(turn: RuntimeConversationTurn, requireText: boolean) {
  const cached = flatTurnProjections.get(turn)
  if (cached) return !requireText || cached.textOnly ? cached.messages : undefined
  const preceding = precedingTailProjections.get(turn)
  if (!preceding || (requireText && !preceding.textOnly)) return
  const updated = updateTailProjection(turn, preceding)
  if (!updated) return
  flatTurnProjections.set(turn, updated)
  return updated.messages
}

/** Resolve child ownership before guidance or turn boundaries split assistant views. */
export function projectRuntimeConversationTurns(
  turns: RuntimeConversationTurn[],
): WorkbenchMessage[] {
  const retained = views.get(turns)
  if (retained && 'messages' in retained) return retained.messages
  const prefix = livePrefixes.get(turns)
  let live = prefix && projectLivePrefix(prefix)
  let changed = retained?.prefix ?? turns
  // appendHistory can return an input array for an empty prefix. Do not
  // associate its detached dispatches with an independent tail projection.
  if (live && !live.messages.length && detached.has(live.messages)) live = undefined
  // A validated tail edit preserves item kinds. Even after a child thread,
  // its cached text-only projection proves no earlier ownership can change.
  const tailIndex = prefix && live ? prefix.count : 0
  if (!retained && turns.length === tailIndex + 1) {
    const rows = reusableRows(turns[tailIndex], live?.hierarchical ?? false)
    if (rows) {
      if (!live) return rows
      const messages = appendHistory(live.messages, rows)
      carryDetached(messages, live.messages)
      views.set(turns, { messages, hierarchical: live.hierarchical })
      return messages
    }
  }
  if (prefix && live) {
    const tail = turns.slice(prefix.count)
    // A new tool can change ownership of a child in an older turn.
    if (!live.hierarchical || tail.every(isTextTurn)) changed = tail
    else live = undefined
  }
  // A child can keep streaming after guidance splits its parent's display
  // message, or after the root starts another turn. Resolve ownership first.
  const hierarchy = changed.some(needsHierarchy) ? resolveBlockHierarchy(turns) : undefined
  let index = 0
  const projectRows = (turn: RuntimeConversationTurn) => {
    const rows = reusableRows(turn, Boolean(hierarchy))
    if (rows) {
      index += rows.length
      return rows
    }
    const messages = projectTurn(turn, hierarchy, index);
    index += messages.length
    // Text projections are independent of child ownership across turns.
    const textOnly = isTextTurn(turn)
    if (!hierarchy || textOnly)
      flatTurnProjections.set(turn, { messages, textOnly });
    return messages;
  }
  // A live suffix already owns its rows. Flatten only when combining turns
  // or when detached dispatch metadata needs a separate array identity.
  const projected = !hierarchy && !retained && changed.length === 1
    ? projectRows(changed[0])
    : (hierarchy ? turns : changed).flatMap(projectRows)
  let messages = projected
  if (!hierarchy && retained)
    messages = prependHistory(projected, retained.previous.messages, retained.replaced)
  else if (!hierarchy) {
    // A refresh or a batch can publish many turns together. Seal the rows
    // before the live reply once, without changing any sibling snapshot.
    const last = changed.at(-1)
    const active =
      changed.length > 1 &&
      last &&
      (last.status === 'streaming' || last.status === 'pending') &&
      flatTurnProjections.get(last)
    if (active) {
      projected.length -= active.messages.length
      const earlier = live ? appendHistory(live.messages, projected) : projected
      if (live) carryDetached(earlier, live.messages)
      livePrefixes.set(turns, {
        count: turns.length - 1,
        view: { messages: earlier, hierarchical: live?.hierarchical ?? false },
        beforePrevious: changed.length === 2 ? live : undefined,
      })
      messages = appendHistory(earlier, active.messages)
    } else if (live) messages = appendHistory(live.messages, projected)
  }
  if (hierarchy?.detached.length)
    detached.set(messages, { entries: hierarchy.detached, source: hierarchy.source })
  else if (!hierarchy && retained)
    carryDetached(messages, retained.previous.messages, projected.length - retained.replaced)
  else if (!hierarchy && live) carryDetached(messages, live.messages)
  if (turns.length > 1) {
    views.set(turns, {
      messages,
      hierarchical: Boolean(hierarchy || retained?.previous.hierarchical || live?.hierarchical),
    })
  }
  return messages
}

// Reuse a detached branch across text-only revisions. A changed block or
// newly loaded ancestor requires rebuilding ownership from the canonical list.
const pendingHierarchies = new WeakMap<ProcessingBlock, WeakRef<ReturnType<typeof buildHierarchy>>>()

function resolveBlockHierarchy(turns: RuntimeConversationTurn[]) {
  const blocks = turns.flatMap(turn => processingBlocks(turn.items))
  const first = blocks[0]
  const cached = first && pendingHierarchies.get(first)?.deref()
  const hierarchy = cached && cached.blocks.length === blocks.length &&
    blocks.every((block, index) => block === cached.blocks[index])
    ? cached
    : buildHierarchy(blocks)
  if (first && hierarchy !== cached && hierarchy.groups.size)
    pendingHierarchies.set(first, new WeakRef(hierarchy))
  return { source: hierarchy, detached: [] as DetachedDispatch[] }
}

function buildHierarchy(blocks: ProcessingBlock[]) {
  const nonSubagentParentIds = new Set(
    blocks.filter(block => block.type !== 'subagent').map(block => block.id)
  )
  const blocksById = new Map<string, ProcessingBlock>()
  const groups = new Map<string, ProcessingBlock[]>()
  for (const block of nestWorkbenchProcessingBlocks(blocks)) {
    if (block.type === 'subagent') blocksById.set(block.id, block)
    const parent = block.parentToolUseId
    if (!parent || nonSubagentParentIds.has(parent) ||
        (block.type !== 'subagent' && block.type !== 'tool')) continue
    const siblings = groups.get(parent)
    if (siblings) siblings.push(block)
    else groups.set(parent, [block])
  }
  const rows = groups.size ? new WeakMap<ProcessingBlock, ProcessingBlock[]>() : undefined
  return { blocks, blocksById, nonSubagentParentIds, groups, rows }
}

function projectUserItem(
  item: UserItem,
  turnId: string | null,
): WorkbenchMessage {
  const cached = userProjections.get(item);
  if (cached?.turnId === turnId) return cached.message;
  const parsedContexts = parseCodeCommentContexts(item.message.content);
  const message = {
    ...item.message,
    ...(turnId ? { turnId, subtaskId: turnId } : {}),
    runtimeItemId: item.id,
    ...(parsedContexts
      ? {
          content: parsedContexts.content,
          codeComments: item.message.codeComments?.length
            ? item.message.codeComments
            : parsedContexts.codeComments,
        }
      : {}),
  };
  if (acceptedPrompts.has(item)) acceptedPrompts.add(message)
  userProjections.set(item, { turnId, message });
  return message;
}

function projectTurn(
  turn: RuntimeConversationTurn,
  hierarchy: ReturnType<typeof resolveBlockHierarchy> | undefined,
  start: number,
): WorkbenchMessage[] {
  // A send cancelled before native turn/start has no backend history to keep.
  // Do not project its optimistic prompt after a later turn has taken the tail.
  if (
    turn.id === null &&
    turn.status === "cancelled" &&
    turn.items.every((item) => item.type === "user_message")
  ) {
    return [];
  }
  const messages: WorkbenchMessage[] = [];
  let displayItems: RuntimeAssistantDisplayItem[] = [];
  let blocks: ProcessingBlock[] = [];
  let text: string[] = [];
  let firstTextAt: string | undefined;
  let firstTextIndex = -1

  let followsGuidance = false;
  let assistantAnchor = "assistant";
  let hasUser = false;

  const flushAssistant = (isLast: boolean, splitBefore: boolean) => {
    const shouldProjectEmptyAssistant =
      isLast &&
      (turn.status !== "done" || turn.connectorAuth !== undefined) &&
      (turn.id !== null || turn.stoppedNotice === true);
    const fileChanges = isLast ? turn.fileChanges : undefined;
    if (!displayItems.length && !fileChanges && !shouldProjectEmptyAssistant) {
      return;
    }
    if (blocks.length) {
      // Before the first text every item is a block.
      displayLayouts.set(displayItems, {
        firstTextIndex,
        processingAfterText: firstTextIndex >= 0 && blocks.length > firstTextIndex,
      })
    }
    // Reuse the matching root row as well as its detached sibling groups.
    const rows = hierarchy?.source.rows
    if (rows && blocks.length) {
      const previous = rows.get(blocks[0])
      if (previous?.length === blocks.length && blocks.every((block, i) => block === previous[i]))
        blocks = previous
      else rows.set(blocks[0], blocks)
    }
    const createdAt =
      firstTextAt ??
      (blocks[0] ? new Date(blocks[0].createdAt).toISOString() : "");
    messages.push({
      id: runtimeAssistantViewId(
        turn.id ?? turn.clientUserMessageId ?? "pending",
        assistantAnchor,
      ),
      role: "assistant",
      source: turn.source,
      content: text.join("\n\n"),
      status: isLast ? turnStatus(turn) : "done",
      runtimeStatus: isLast ? turn.status : "done",
      subtaskId: turn.id ?? undefined,
      turnId: turn.id ?? undefined,
      runtimeMessageIndex: turn.runtimeMessageIndex,
      runtimeClientUserMessageId: turn.clientUserMessageId ?? undefined,
      blocks: blocks.length > 0 ? blocks : undefined,
      runtimeDisplayItems: displayItems,
      fileChanges,
      ...(isLast && turn.connectorAuth && { connectorAuth: turn.connectorAuth }),
      error: isLast ? turn.error : undefined,
      errorType: isLast ? turn.errorType : undefined,
      errorInfo: isLast ? turn.errorInfo : undefined,
      stoppedNotice: isLast ? turn.stoppedNotice : undefined,
      contentTruncated: isLast ? turn.contentTruncated : undefined,
      streamingThinkingContent: isLast
        ? turn.streamingThinkingContent
        : undefined,
      references: isLast ? turn.references : undefined,
      memoryCitations: isLast ? turn.memoryCitations : undefined,
      runtimeGuidanceSplitBefore: splitBefore || undefined,
      runtimeGuidanceContinuation: followsGuidance || undefined,
      createdAt,
    });
    displayItems = [];
    text = [];
    blocks = [];
    firstTextAt = undefined;
    firstTextIndex = -1
    followsGuidance = false;
  };

  for (const item of turn.items) {
    if (item.type === "user_message") {
      const hadAssistant = displayItems.length > 0;
      const splitsReply =
        hasUser ||
        item.message.runtimeGuidance === true ||
        text.length > 0;
      if (splitsReply) flushAssistant(false, hadAssistant);
      hasUser = true;
      messages.push(projectUserItem(item, turn.id));
      followsGuidance = item.message.runtimeGuidance === true;
      // Output items can be reordered or recovered while the same reply streams.
      // Only user boundaries establish another assistant view within a turn.
      if (
        splitsReply &&
        (hadAssistant || followsGuidance || assistantAnchor !== "assistant")
      ) {
        assistantAnchor = `after:${item.id}`;
      }
      if (followsGuidance && turn.id !== null) {
        const block = projectedGuidanceBlock(item.message, turn.id);
        blocks.push(block);
        displayItems.push({ id: block.id, type: "block" });
      }
      continue;
    }
    if (item.type === "block") {
      // An unloaded parent does not turn a child into root output. The flat
      // canonical items retain it until its parent is available.
      if (
        hierarchy &&
        item.block.parentToolUseId &&
        !hierarchy.source.nonSubagentParentIds.has(item.block.parentToolUseId)
      ) {
        const group = hierarchy.source.groups.get(item.block.parentToolUseId)
        if (group && group[0].id === item.block.id) {
          hierarchy.detached.push({
            index: start + messages.length,
            turnId: turn.id ?? turn.clientUserMessageId ?? item.id,
            blocks: group,
          })
        }
        continue
      }
      blocks.push(hierarchy?.source.blocksById.get(item.block.id) ?? item.block);
      // Content deltas reuse the canonical block items from earlier snapshots.
      let display = displayBlocks.get(item);
      if (!display) {
        display = { id: item.id, type: "block" };
        displayBlocks.set(item, display);
      }
      displayItems.push(display);
    } else {
      if (text.length === 0) {
        firstTextAt = item.createdAt
        firstTextIndex = blocks.length
      }
      text.push(item.content);
      displayItems.push({ id: item.id, type: item.type, content: item.content });
    }
  }
  flushAssistant(true, false);
  return messages;
}

export function projectedGuidanceBlock(
  message: WorkbenchMessage & { role: "user" },
  turnId: string,
): ProcessingBlock {
  const createdAt = Date.parse(message.createdAt ?? "");
  return {
    id: `runtime-view-guidance:${message.id}`,
    subtaskId: turnId,
    type: "tool",
    toolName: "conversation_guidance",
    toolInput: { message: message.content },
    status: message.status === "pending" ? "streaming" : "done",
    createdAt: Number.isFinite(createdAt) ? createdAt : Date.now(),
  };
}

type RuntimeDisplaySegment<Block> =
  | {
      id: string;
      kind: "content";
      content: string;
      sources: ConversationSearchSource[];
    }
  | {
      id: string;
      kind: "processing";
      blocks: Block[];
    };

interface ProseSpan {
  segment: number
  first: number
  last: number
}

export interface RuntimeDisplayTimeline<Block> {
  segments: RuntimeDisplaySegment<Block>[]
  spans: Map<number, ProseSpan>
  locations: Pick<ReadonlyMap<string, { segment: number; index: number }[]>, 'get'>
  processingAfterText: boolean
}

/** Each pair of immutable text and processing snapshots owns its rendered segments. */
export interface RuntimeDisplayOrder<Block> {
  textIndices: number[]
  lastBlockIndex: number
  prose?: { raw: string; display: string; ordered: string }
  timelines: WeakMap<Block[], RuntimeDisplayTimeline<Block>>
}

export function runtimeProsePart(raw: string) {
  // Include the separator when normalizing so a trailing CR joins its LF
  // and a plugin marker at the boundary consumes only its own line.
  const prefix = stripPluginWorkspaceResultMarkers(raw + '\n\n', { preserveTrailingWhitespace: true })
  const display = prefix.trimEnd()
  return { raw, prefix, display, ordered: display }
}

function getOrderedRuntimeDisplaySegments<
  Block extends { id: string; type: string; anchorBlockId?: string },
>(
  items: RuntimeAssistantDisplayItem[] | undefined,
  displayBlocks: Block[],
  includeSearchSources: boolean,
  order?: RuntimeDisplayOrder<Block>
): RuntimeDisplaySegment<Block>[] {
  if (!items?.length) return []
  const cached = order?.timelines.get(displayBlocks)
  if (cached) return cached.segments

  const segments: RuntimeDisplaySegment<Block>[] = []
  function appendText(item: Extract<RuntimeAssistantDisplayItem, { type: 'assistant_text' }>) {
    const projection = includeSearchSources
      ? projectPluginWorkspaceResultText(item.content)
      : undefined
    const content = projection?.content ?? stripPluginWorkspaceResultMarkers(item.content)
    if (!content.trim()) return false
    const previous = segments.at(-1)
    if (previous?.kind === 'content') {
      const start = previous.content.length + 2
      if (projection)
        previous.sources.push(
          ...projection.sources.map((source) => ({
            ...source,
            itemId: item.id,
            start: source.start + start,
            end: source.end + start,
          }))
        )
      previous.content = `${previous.content}\n\n${content}`
    } else {
      segments.push({
        kind: 'content',
        id: item.id,
        content,
        sources:
          projection?.sources.map((source) => ({
            ...source,
            itemId: item.id,
          })) ?? [],
      })
    }
    return true
  }

  // Adjacent text items can share a region, including across hidden tools.
  const spans = order && new Map<number, ProseSpan>()
  const locations = order && new Map<string, { segment: number; index: number }[]>()
  let span: ProseSpan | undefined
  let processingAfterText = false
  const blocksById = new Map(displayBlocks.map((block) => [block.id, block]))
  const subagentsByAnchorId = new Map(
    displayBlocks.flatMap((block) =>
      block.type === 'subagent' && block.anchorBlockId
        ? [[block.anchorBlockId, block] as const]
        : []
    )
  )
  const renderedAnchoredSubagentIds = new Set<string>()
  items.forEach((item, index) => {
    if (item.type === 'assistant_text') {
      if (appendText(item) && spans) {
        const segment = segments.length - 1
        if (span?.segment !== segment) span = { segment, first: index, last: index }
        else span.last = index
        spans.set(index, span)
      }
      return
    }

    const block = subagentsByAnchorId.get(item.id) ?? blocksById.get(item.id)
    if (!block) return
    if (block.type === 'subagent' && block.anchorBlockId) {
      if (renderedAnchoredSubagentIds.has(block.id)) return
      renderedAnchoredSubagentIds.add(block.id)
    }
    const previous = segments.at(-1)
    const group = previous?.kind === 'processing' ? previous.blocks : []
    if (!group.length) {
      segments.push({ id: item.id, kind: 'processing', blocks: group })
      if (span) processingAfterText = true
    }
    if (
      locations &&
      (block.type === 'text' || block.type === 'thinking' || block.type === 'plan' || block.type === 'tool')
    ) {
      const entries = locations.get(block.id) ?? []
      entries.push({ segment: segments.length - 1, index: group.length })
      locations.set(block.id, entries)
    }
    group.push(block)
  })

  if (order && spans && locations)
    order.timelines.set(displayBlocks, { segments, spans, locations, processingAfterText })
  return segments
}

// A layout is shared only by replacements of the last text. The host may
// filter tools differently as prose grows, so also key by the visible blocks.
function projectLiveSegments<Block extends { id: string; type: string; anchorBlockId?: string }>(
  layout: DisplayLayout,
  items: RuntimeAssistantDisplayItem[],
  blocks: Block[],
  presentation: string
) {
  const tail = items.at(-1)
  if (tail?.type !== 'assistant_text') return
  layout.prefixes ??= new WeakMap()
  const prefixes = layout.prefixes
  let prefix = prefixes.get(blocks)
  if (!prefix) {
    const segments = getOrderedRuntimeDisplaySegments(items.slice(0, -1), blocks, false)
    const first = segments.findIndex(segment => segment.kind === 'content')
    prefix = {
      segments,
      prose: segments.filter(segment => segment.kind === 'content').map(s => s.content).join('\n\n'),
      processingAfterText: first >= 0 && segments.some((s, i) => i > first && s.kind === 'processing'),
    }
    prefixes.set(blocks, prefix)
  }
  // The last item cannot introduce processing after prose.
  if (!prefix.processingAfterText) return []
  const segments = prefix.segments as RuntimeDisplaySegment<Block>[]
  const content = stripPluginWorkspaceResultMarkers(tail.content)
  if (!content) return prefix.prose === presentation ? segments : []
  if (prefix.prose + '\n\n' + content !== presentation) return []
  const last = segments.at(-1)
  if (last?.kind === 'content')
    return replaceHistoryRow(segments, segments.length - 1, {
      ...last,
      content: last.content + '\n\n' + content,
    })
  return appendHistory<RuntimeDisplaySegment<Block>>(segments, [
    { kind: 'content', id: tail.id, content, sources: [] },
  ])
}

interface RuntimeAssistantContent {
  id: string;
  content: string;
  status: string;
  error?: string | null;
  runtimeStatus?: WorkbenchMessage["runtimeStatus"];
  runtimeDisplayItems?: RuntimeAssistantDisplayItem[];
}

export function isCancelledAssistantMessage(
  message: RuntimeAssistantContent,
): boolean {
  return message.runtimeStatus === "cancelled";
}

function isCancelledPlaceholderContent(content: string): boolean {
  return ["interrupted", "cancelled", "canceled", "aborted"].includes(
    content.trim().toLowerCase(),
  );
}

const RAW_FAILED_MESSAGE_PATTERNS = [
  /^api error:/i,
  /^task failed/i,
  /^error:/i,
  /"error"\s*:/i,
  /"error_(type|code)"\s*:/i,
  /\b(status|type)\s*:\s*failed\b/i,
];

export function shouldHideFailedAssistantContent(message: RuntimeAssistantContent) {
  if (message.status !== "failed" || !message.error) return false;

  const content = message.content.trim();
  const error = message.error.trim();
  if (!content) return false;
  if (content === error) return true;

  return RAW_FAILED_MESSAGE_PATTERNS.some((pattern) => pattern.test(content));
}

/** Applies the same prose visibility rules to rendering and search projection. */
export function getAssistantContentPresentation(
  message: RuntimeAssistantContent,
  prose?: RuntimeDisplayOrder<unknown>['prose']
): {
  content: string;
  hidden: boolean;
} {
  const hidden =
    shouldHideFailedAssistantContent(message) ||
    (isCancelledAssistantMessage(message) &&
      isCancelledPlaceholderContent(message.content));
  return {
    content: hidden
      ? ''
      : prose?.raw === message.content
        ? prose.display
        : stripPluginWorkspaceResultMarkers(message.content),
    hidden,
  };
}

export interface AssistantProseRegion {
  id: string;
  content: string;
  sources: ConversationSearchSource[];
}

/** Rendering and search share the prose layout. Only the index needs source offsets. */
export function projectRuntimeAssistantDisplay<
  Block extends { id: string; type: string; anchorBlockId?: string },
>(
  message: RuntimeAssistantContent,
  processing: Block[] | ((content: string) => Block[]),
  includeSearchSources = false,
  order?: RuntimeDisplayOrder<Block>
) {
  const prose =
    !includeSearchSources && order?.prose?.raw === message.content ? order.prose : undefined
  const presentation = getAssistantContentPresentation(message, prose)
  // Some hosts hide processing blocks that duplicate the normalized final prose.
  const blocks = typeof processing === 'function' ? processing(presentation.content) : processing
  const hasContent = Boolean(presentation.content)
  const items = message.runtimeDisplayItems
  const layout = !order && items ? displayLayouts.get(items) : undefined
  const firstTextIndex = order
    ? (order.textIndices[0] ?? -1)
    : (layout?.firstTextIndex ?? items?.findIndex((item) => item.type === 'assistant_text') ?? -1)
  const firstItem = items?.[firstTextIndex]
  // Tool history followed by prose already has the default presentation order.
  const needsTimeline =
    hasContent &&
    blocks.length &&
    firstTextIndex >= 0 &&
    (order
      ? order.lastBlockIndex > firstTextIndex
      : (layout?.processingAfterText ??
        items?.some((item, index) => index > firstTextIndex && item.type === 'block')))
  const live =
    needsTimeline && layout && items && !includeSearchSources
      ? projectLiveSegments(layout, items, blocks, presentation.content)
      : undefined
  const ordered =
    live ??
    (needsTimeline || includeSearchSources
      ? getOrderedRuntimeDisplaySegments(
          items,
          blocks,
          includeSearchSources,
          includeSearchSources ? undefined : order
        )
      : [])
  const contentSegments =
    !live && !prose && ordered.length ? ordered.filter(segment => segment.kind === 'content') : undefined
  const firstProseIndex = contentSegments?.length ? ordered.indexOf(contentSegments[0]) : -1
  // Per-item trimming only removes whitespace from the joined presentation.
  // An equal length means no separator or whitespace was lost between items.
  const interleaved = live
    ? live.length > 0
    : hasContent &&
      (prose
        ? !!order?.timelines.get(blocks)?.processingAfterText &&
          prose.ordered.length === presentation.content.length
        : !!contentSegments?.length &&
          contentSegments.map(segment => segment.content).join('\n\n') === presentation.content &&
          ordered.some((segment, index) => index > firstProseIndex && segment.kind === 'processing'))
  const finalRegion: AssistantProseRegion = {
    id: firstItem?.id ?? message.id,
    content: presentation.content,
    sources: [],
  };
  if (includeSearchSources && !firstItem && presentation.content) {
    finalRegion.sources = projectPluginWorkspaceResultText(
      message.content,
    ).sources.map((source) => ({ ...source, itemId: message.id }));
  } else if (includeSearchSources && contentSegments) {
    let cursor = 0;
    for (const segment of contentSegments) {
      const offset = presentation.content.indexOf(segment.content, cursor);
      if (offset < 0) continue;
      finalRegion.sources.push(
        ...segment.sources.map((source) => ({
          ...source,
          start: source.start + offset,
          end: source.end + offset,
        })),
      );
      cursor = offset + segment.content.length;
    }
  }
  const segments: RuntimeDisplaySegment<Block>[] = interleaved ? ordered : []
  if (!interleaved) {
    if (blocks.length) segments.push({ id: blocks[0].id, kind: 'processing', blocks })
    if (presentation.content) segments.push({ kind: 'content', ...finalRegion })
  }
  return {
    ...presentation,
    blocks,
    segments,
    interleaved,
    finalRegion,
  };
}
