import { lazyWorkspaceView } from '@/features/workspace-tabs/lazyWorkspaceView'
import type { ReactElement } from 'react'

function activePanelStatus({ active }: { active: boolean }, feedback: ReactElement) {
  return active ? feedback : null
}

export const WorkspaceBrowserPanel = lazyWorkspaceView(
  'workspace-browser',
  async () => (await import('./WorkspaceBrowserPanel')).WorkspaceBrowserTabPanel,
  activePanelStatus
)
export const WorkspaceFileTree = lazyWorkspaceView(
  'file-tree',
  async () => (await import('./WorkspaceFileTree')).WorkspaceFileTree,
  (props, feedback) => (props.visible === false ? null : feedback)
)
export const WorkspaceDirectoryPicker = lazyWorkspaceView(
  'directory-picker',
  async () => (await import('./WorkspaceDirectoryPicker')).WorkspaceDirectoryPicker
)
export const WorkspaceFilePreview = lazyWorkspaceView(
  'file-preview',
  async () => (await import('./WorkspaceFilePreview')).WorkspaceFilePreview
)
export const FileChangesReviewPanel = lazyWorkspaceView(
  'file-changes-review',
  async () => (await import('@/components/chat/FileChangesReviewPanel')).FileChangesReviewPanel
)
export const EmbeddedLocalTerminal = lazyWorkspaceView(
  'embedded-local-terminal',
  async () => (await import('./EmbeddedLocalTerminal')).EmbeddedLocalTerminal,
  activePanelStatus
)
export const RemoteTerminal = lazyWorkspaceView(
  'remote-terminal',
  async () => (await import('./RemoteTerminal')).RemoteTerminal,
  activePanelStatus
)
export const BackgroundTerminalPanel = lazyWorkspaceView(
  'background-terminal',
  async () => (await import('./BackgroundTerminalPanel')).BackgroundTerminalPanel
)
