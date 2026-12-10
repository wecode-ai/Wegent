import { createContext } from 'react'
import type { WorkspaceAttachmentPreviewSource } from '@/types/workspace-files'

export type AttachmentPreviewPresentation = 'panel' | 'dialog'

export type AttachmentPreviewHandler = ((source: WorkspaceAttachmentPreviewSource) => void) & {
  presentation?: AttachmentPreviewPresentation
}

export function createDialogAttachmentPreview(
  open: (source: WorkspaceAttachmentPreviewSource) => void
): AttachmentPreviewHandler {
  return Object.assign((source: WorkspaceAttachmentPreviewSource) => open(source), {
    presentation: 'dialog' as const,
  })
}

export const AttachmentPreviewContext = createContext<AttachmentPreviewHandler | null>(null)
