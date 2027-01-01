import type { MobileFileLease } from '@/services/mobileFileStore'
import { createContext, useContext } from 'react'
import type { Attachment, TurnFileChangesSummary } from '../../../../packages/chat-core/src/runtime'
import type { MobileVisualizationLocation } from '@/services/mobileVisualization'
import type { MobileWorkspaceFileTarget } from '@/domain/mobileFileTarget'
import type { MobileFileRequest } from '@/types/files'
import type { MobileWorkspaceChanges, WorkspaceGitSelection } from '@/types/workspaceGit'

export interface AttachmentGallery {
  images: readonly Attachment[]
  index: number
  onSelect: (index: number) => void
}

export interface ImageNavigation {
  index: number
  count: number
  onStep: (delta: -1 | 1) => void
  onDisplayChange: (displayed: boolean) => void
}

export interface AttachmentPreviewActions {
  openAttachment: (attachment: Attachment, gallery?: AttachmentGallery) => void
  isAttachmentPreviewable?: (attachment: Attachment) => boolean
  cachedAttachmentUri?: (attachment: Attachment) => string | null
  subscribeAttachmentCache?: (attachment: Attachment, listener: () => void) => () => void
  acquireCachedAttachment?: (attachment: Attachment) => MobileFileLease | null
  acquireAttachmentImage?: (attachment: Attachment, signal: AbortSignal) => Promise<MobileFileLease>
  invalidateAttachmentCache?: (attachment: Attachment, uri: string) => void
}

export interface MobileFilePreviewActions extends AttachmentPreviewActions {
  forGallery?: (
    row: { id: string },
    grouped: boolean,
    previous?: { id: string }
  ) => AttachmentPreviewActions | undefined
  target: MobileWorkspaceFileTarget | null
  attachmentScopeKey?: string
  isCurrentFileDevice: (deviceId: string) => boolean
  acquireImage: (source: string | Attachment, signal: AbortSignal) => Promise<MobileFileLease>
  openBrowser: () => void
  openChangesBrowser: (selection?: WorkspaceGitSelection) => void
  loadChanges: (
    selection: WorkspaceGitSelection,
    signal?: AbortSignal
  ) => Promise<MobileWorkspaceChanges>
  openFile: (request: MobileFileRequest) => void
  visualizationResource: (path: string) => MobileVisualizationLocation['resource']
  openVisualization: (location: MobileVisualizationLocation) => void
  openLink: (href: string) => void
  openWorkspaceFile: (path: string, lineStart?: number, lineEnd?: number) => void
  openChanges: (summary: TurnFileChangesSummary, path?: string) => void
}

export const FilePreviewContext = createContext<MobileFilePreviewActions | null>(null)
export const useMobileFilePreview = () => useContext(FilePreviewContext)
