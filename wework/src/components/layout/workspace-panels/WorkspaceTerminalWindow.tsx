import { cn } from '@/lib/utils'
import { EmbeddedLocalTerminal, RemoteTerminal } from './WorkspacePanelViews'
import { getTerminalSessionLabel, type WorkspaceTerminalSession } from './workspace-panel-tools'

interface WorkspaceTerminalWindowProps {
  showWorkbenchBackground: boolean
  panelActive: boolean
  testIdsEnabled: boolean
  session: WorkspaceTerminalSession
  onExit: (sessionId: string) => void
  onTitleChange: (sessionId: string, title: string) => void
}

export function WorkspaceTerminalWindow({
  showWorkbenchBackground,
  panelActive,
  testIdsEnabled,
  session,
  onExit,
  onTitleChange,
}: WorkspaceTerminalWindowProps) {
  const { sessionId, taskId, workspacePath, cwd } = session
  const props = {
    sessionId,
    taskId,
    workspacePath,
    cwd,
    active: panelActive,
    title: getTerminalSessionLabel(session),
    onExit: () => onExit(sessionId),
    onTitleChange: (title: string) => onTitleChange(sessionId, title),
    testIdsEnabled,
    showWorkbenchBackground,
  }
  return (
    <div
      data-testid={testIdsEnabled ? 'workspace-terminal-window' : undefined}
      className={cn(
        'flex h-full min-h-0 w-full flex-col overflow-hidden',
        showWorkbenchBackground ? 'bg-transparent' : 'bg-background'
      )}
    >
      {session.kind === 'remote' ? (
        <RemoteTerminal {...props} client={session.client} />
      ) : (
        <EmbeddedLocalTerminal {...props} />
      )}
    </div>
  )
}
