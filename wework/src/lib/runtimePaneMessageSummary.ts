import type { WorkbenchMessage } from '@/types/workbench'
import { summarizeRuntimeDisplayItems } from './runtimePaneDiagnostics'

export interface MessageSummary {
  total: number
  byRole: Record<string, number>
  byStatus: Record<string, number>
  activeAssistantMessage: MessageSummaryItem | null
  lastMessage: MessageSummaryItem | null
}

export interface MessageSummaryItem {
  id: string
  role: WorkbenchMessage['role']
  status: WorkbenchMessage['status']
  runtimeStatus: WorkbenchMessage['runtimeStatus'] | null
  runtimeMessageIndex: number | null
  contentLength: number
  displayItems?: ReturnType<typeof summarizeRuntimeDisplayItems>
  blockCount: number
  hasFileChanges: boolean
  referenceCount: number
  memoryCitationCount: number
  generatedImages?: Array<{
    id: string
    status: string
    hasPayload: boolean
    hasWorkspaceSource: boolean
    hasInlineData: boolean
    hasMimeType: boolean
  }>
}

export function summarizeMessages(messages: WorkbenchMessage[]): MessageSummary {
  const byRole: Record<string, number> = {}
  const byStatus: Record<string, number> = {}
  let activeAssistant: WorkbenchMessage | undefined
  for (const message of messages) {
    const role = message.role || 'unknown'
    const status = message.status || 'unknown'
    byRole[role] = (byRole[role] ?? 0) + 1
    byStatus[status] = (byStatus[status] ?? 0) + 1
    if (role === 'assistant' && status === 'streaming') activeAssistant = message
  }
  const last = messages.at(-1)
  const lastMessage = last ? createMessageSummaryItem(last) : null
  const activeAssistantMessage =
    activeAssistant && activeAssistant !== last
      ? createMessageSummaryItem(activeAssistant)
      : activeAssistant
        ? lastMessage
        : null
  return { total: messages.length, byRole, byStatus, activeAssistantMessage, lastMessage }
}

export function summarizeActiveAssistantMessage(
  message: WorkbenchMessage | null,
  summary: MessageSummary
): MessageSummaryItem | null {
  if (!message) return null
  if (summary.activeAssistantMessage?.id === message.id) return summary.activeAssistantMessage
  if (summary.lastMessage?.id === message.id) return summary.lastMessage
  return createMessageSummaryItem(message)
}

function createMessageSummaryItem(message: WorkbenchMessage): MessageSummaryItem {
  const generatedImages = (message.blocks ?? []).flatMap(block => {
    if (block.type !== 'tool' || block.toolName !== 'image_generation') return []
    const payload =
      block.renderPayload &&
      typeof block.renderPayload === 'object' &&
      !Array.isArray(block.renderPayload)
        ? (block.renderPayload as Record<string, unknown>)
        : null
    const source = payload?.source
    const workspaceSource =
      source && typeof source === 'object' && !Array.isArray(source)
        ? (source as Record<string, unknown>)
        : null
    return [
      {
        id: block.id,
        status: block.status,
        hasPayload: payload?.kind === 'image_generation',
        hasWorkspaceSource:
          workspaceSource?.type === 'workspace_file' &&
          ['deviceId', 'workspacePath', 'path'].every(
            key =>
              typeof workspaceSource[key] === 'string' && workspaceSource[key].trim().length > 0
          ),
        hasInlineData: typeof payload?.imageBase64 === 'string' && payload.imageBase64.length > 0,
        hasMimeType: typeof payload?.mimeType === 'string' && payload.mimeType.length > 0,
      },
    ]
  })
  return {
    id: message.id,
    role: message.role,
    status: message.status,
    runtimeStatus: message.runtimeStatus ?? null,
    runtimeMessageIndex:
      typeof message.runtimeMessageIndex === 'number' ? message.runtimeMessageIndex : null,
    contentLength: message.content.length,
    displayItems: summarizeRuntimeDisplayItems(message),
    blockCount: message.blocks?.length ?? 0,
    hasFileChanges: Boolean(message.fileChanges),
    referenceCount: message.references?.length ?? 0,
    memoryCitationCount: message.memoryCitations?.length ?? 0,
    ...(generatedImages.length ? { generatedImages } : {}),
  }
}
