import type {
  ProcessingBlock,
  RuntimeConversationItem,
  RuntimeConversationTurn,
  TextBlock,
  ToolBlock,
  WorkbenchMessage,
} from '@/types/workbench'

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
  createdAt = '2026-07-30T00:00:00.000Z'
): WorkbenchMessage & { role: 'user' } {
  return { id, role: 'user', content, status: 'done', createdAt }
}

export function userItem(message: WorkbenchMessage & { role: 'user' }) {
  return { id: message.id, type: 'user_message' as const, message }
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
