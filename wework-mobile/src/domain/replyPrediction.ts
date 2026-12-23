import type { ChatMessage, RuntimeTaskAddress } from '@/types/runtime'

export function predictionTurn(
  address: RuntimeTaskAddress | null,
  last: ChatMessage | undefined
): string | null {
  if (!address?.deviceId || !address.taskId) return null
  const runtime = address.runtime ?? address.runtimeHandle?.runtime
  if (runtime && runtime !== 'codex') return null
  if (address.workspaceKind !== 'chat' && !address.projectSession && !address.workspacePath)
    return null
  if (last?.role !== 'assistant' || last.status !== 'completed' || last.stoppedNotice) return null
  if (last.runtimeStatus === 'cancelled' || last.runtimeStatus === 'failed') return null
  return last.turnId || last.subtaskId || null
}

export function predictionEdit(previous: string, next: string, suggestion?: string) {
  return previous === '' && next === ' ' && suggestion ? suggestion : next
}
