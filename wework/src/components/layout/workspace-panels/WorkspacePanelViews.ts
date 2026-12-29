import { lazyWorkspaceView } from '@/features/workspace-tabs/lazyWorkspaceView'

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
  (props, feedback) => (props.active ? feedback : null)
)
export const RemoteTerminal = lazyWorkspaceView(
  'remote-terminal',
  async () => (await import('./RemoteTerminal')).RemoteTerminal,
  (props, feedback) => (props.active ? feedback : null)
)
export const BackgroundTerminalPanel = lazyWorkspaceView(
  'background-terminal',
  async () => (await import('./BackgroundTerminalPanel')).BackgroundTerminalPanel
)
