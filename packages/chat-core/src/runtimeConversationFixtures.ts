import type {
  RuntimePaneMessageAction,
  ProcessingBlock,
  RuntimeConversationItem,
  RuntimeConversationTurn,
  TextBlock,
  ToolBlock,
  WorkbenchMessage,
} from './runtime-conversation'

export function conversationTurn(
  id: RuntimeConversationTurn['id'],
  status: RuntimeConversationTurn['status'],
  items: RuntimeConversationItem[] = [],
  details: Omit<RuntimeConversationTurn, 'id' | 'status' | 'items'> = {}
): RuntimeConversationTurn {
  return { id, status, items, ...details }
}

export function userMessage(
  id: string,
  content: string,
  createdAt = '2026-07-30T00:00:00.000Z',
  fields: Omit<WorkbenchMessage, 'id' | 'role' | 'content' | 'createdAt' | 'status'> &
    Partial<Pick<WorkbenchMessage, 'status'>> = {}
) {
  return { role: 'user' as const, id, content, createdAt, status: 'done' as const, ...fields }
}

export function userItem(message: WorkbenchMessage & { role: 'user' }, id = message.id) {
  return { id, type: 'user_message' as const, message }
}

export function assistantText(id: string, content: string, createdAt: string) {
  return { id, type: 'assistant_text' as const, content, createdAt }
}

export function toolBlock(
  subtaskId: string,
  id: string,
  toolName: string,
  details: Omit<ToolBlock, 'subtaskId' | 'id' | 'type' | 'toolName'>
): ToolBlock {
  return { id, subtaskId, type: 'tool', toolName, ...details }
}

export function textBlock(
  subtaskId: string,
  id: string,
  content: string,
  details: Omit<TextBlock, 'subtaskId' | 'id' | 'type' | 'content'>
): TextBlock {
  return { id, subtaskId, type: 'text', content, ...details }
}

export function blockItem(block: ProcessingBlock) {
  return { id: block.id, type: 'block' as const, block }
}

export function blockCreated(block: ProcessingBlock) {
  return { type: 'block_created' as const, subtaskId: block.subtaskId, block }
}

export function userAdded(id: string, content: string, createdAt?: string) {
  return { type: 'user_added' as const, message: userMessage(id, content, createdAt) }
}

type Action<T extends RuntimePaneMessageAction['type']> = Extract<
  RuntimePaneMessageAction,
  { type: T }
>

export function assistantChunk(
  subtaskId: string,
  content: string,
  fields: Omit<Action<'assistant_chunk'>, 'type' | 'subtaskId' | 'content'> = {}
) {
  return { type: 'assistant_chunk' as const, subtaskId, content, ...fields }
}

export function assistantDone(
  subtaskId: string,
  fields: Omit<Action<'assistant_done'>, 'type' | 'subtaskId'> = {}
) {
  return { type: 'assistant_done' as const, subtaskId, ...fields }
}

export function blockUpdated(
  subtaskId: string,
  blockId: string,
  updates: Action<'block_updated'>['updates']
) {
  return { type: 'block_updated' as const, subtaskId, blockId, updates }
}
