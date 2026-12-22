import {
  classifyMarkdownLink,
  extractMarkdownLinks,
} from '@/components/chat/assistantMarkdownLinks'
import { stripMarkdownCode } from '@/components/chat/stripMarkdownCode'
import { isCadFile } from '@/components/layout/workspace-panels/workspaceFileTypes'
import { resolveWorkspaceFilePath } from '@wegent/chat-core/workspace-file-paths'
import type { WorkbenchMessage } from '@/types/workbench'
import type { WorkspaceTarget } from '@/types/workspace-files'
import { isCadRequest } from './cadRequest'

export type CadRequestStatus = 'generating' | 'missing'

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
  let waitingForTarget: string | undefined
  let checkedUser: string | undefined
  let generating = false
  return (
    key: string,
    message: WorkbenchMessage | undefined,
    target?: WorkspaceTarget | null,
    isBusy = false,
    preceding?: WorkbenchMessage
  ): string | { request: CadRequestStatus } | undefined => {
    if (scope !== key) {
      scope = key
      previousReply = undefined
      waitingForTarget = undefined
      busy = false
      armed = false
      checkedUser = undefined
      generating = false
    }
    // A short response can complete between two pane commits, without a streaming snapshot.
    if (isBusy && !busy) {
      armed = true
      waitingForTarget = undefined
      checkedUser = undefined
      previousReply = message?.role === 'assistant' ? message.id : undefined
    }
    busy = isBusy
    if (!message) return
    const status = message.runtimeStatus ?? message.status
    const streaming = status === 'pending' || status === 'streaming'
    if (streaming) {
      armed = true
      waitingForTarget = undefined
      previousReply = undefined
    }
    if (streaming || (busy && message.role === 'user')) {
      const user = message.role === 'user' ? message : preceding
      if (!generating && user?.role === 'user' && user.id !== checkedUser) {
        checkedUser = user.id
        if (
          !user.suppressedUserMessage &&
          !user.codeComments?.length &&
          isCadRequest(user.content)
        ) {
          generating = true
          return { request: 'generating' }
        }
      }
      return
    }
    if (!busy && generating && message.role === 'user') {
      generating = false
      return { request: 'missing' }
    }
    if (!armed || message.role !== 'assistant') return
    if (message.id === previousReply) {
      if (!busy) armed = false
      return
    }
    if (!target && status === 'done') {
      if (waitingForTarget === message.id) return
      if (/\.cad\.json/i.test(message.content)) {
        waitingForTarget = message.id
        return
      }
    }
    armed = false
    const expected = generating
    generating = false
    if (target && status === 'done') {
      const path = cadDeliveryPath(message.content, target)
      if (path) return path
    }
    if (expected) return { request: 'missing' }
  }
}
