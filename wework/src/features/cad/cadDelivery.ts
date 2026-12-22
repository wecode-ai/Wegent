import {
  classifyMarkdownLink,
  extractMarkdownLinks,
} from '@/components/chat/assistantMarkdownLinks'
import { stripMarkdownCode } from '@/components/chat/stripMarkdownCode'
import { isCadFile } from '@/components/layout/workspace-panels/workspaceFileTypes'
import { resolveWorkspaceFilePath } from '@wegent/chat-core/workspace-file-paths'
import type { WorkbenchMessage } from '@/types/workbench'
import type { WorkspaceTarget } from '@/types/workspace-files'

export interface CadDocument {
  target: WorkspaceTarget
  path: string
  generation: number
}

// Automatic preview never resolves a message link against another device or outside the task.
export function cadDeliveryPath(content: string, target: WorkspaceTarget) {
  if (!/\.cad\.json/i.test(content)) return
  const root = resolveWorkspaceFilePath(target, target.path)
  if (!root || root === '/' || /^[A-Z]:\/$/i.test(root)) return
  for (const link of extractMarkdownLinks(stripMarkdownCode(content))) {
    const file = classifyMarkdownLink(link.href)
    if (file.kind !== 'file' || file.isDirectory || !isCadFile(file.path)) continue
    const path = resolveWorkspaceFilePath(target, file.path)
    if (path?.startsWith(root.replace(/\/+$/, '') + '/')) return path
  }
}

// Observe only the live tail. Restoring a transcript must not steal the user's panel.
export function createCadDeliveryObserver() {
  let scope: string | undefined
  let armed = false
  let busy = false
  let previousReply: string | undefined
  return (
    key: string,
    message: WorkbenchMessage | undefined,
    target?: WorkspaceTarget | null,
    isBusy = false
  ) => {
    if (scope !== key) {
      scope = key
      previousReply = undefined
      busy = false
      armed = false
    }
    // A short response can complete between two pane commits, without a streaming snapshot.
    if (isBusy && !busy) {
      armed = true
      previousReply = message?.role === 'assistant' ? message.id : undefined
    }
    busy = isBusy
    if (!message) return
    const status = message.runtimeStatus ?? message.status
    if (status === 'pending' || status === 'streaming') {
      armed = true
      previousReply = undefined
      return
    }
    if (!armed || message.role !== 'assistant') return
    if (message.id === previousReply) {
      if (!busy) armed = false
      return
    }
    if (!target && status === 'done') return
    armed = false
    if (target && status === 'done') return cadDeliveryPath(message.content, target)
  }
}
