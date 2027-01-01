import { Bot } from 'lucide-react'
import { useContext } from 'react'
import type { useDesktopWorkbenchPaneModel } from './useDesktopWorkbenchPaneModel'
import { PaneSplitActionsContext } from './workbenchPanePresentation'
import type { WorkspaceAddMenuItem } from './workspace-panels/WorkspaceAddMenu'

export function useWorkspaceChatActions({
  paneContext: { startNewChat, paneId, currentRuntimeTask, ownsConversation, t },
  workspaceTargets: { chatWorkspace },
  paneLayout: { effectiveRightPanelView },
  panelActions: { toggleRightPanel },
}: ReturnType<typeof useDesktopWorkbenchPaneModel>) {
  const split = useContext(PaneSplitActionsContext)
  const actions = (side: 'right' | 'bottom'): WorkspaceAddMenuItem[] => {
    if (!ownsConversation || !chatWorkspace) return []
    return [
      {
        id: 'coding-session',
        telemetryPanel: 'chat',
        testId: 'workspace-add-harness-option',
        icon: Bot,
        label: t('workbench.harness_session_picker_title'),
        onSelect: () => {
          if (side === 'right') {
            if (effectiveRightPanelView === 'launcher') toggleRightPanel()
            if (currentRuntimeTask) split?.onSplit(paneId, 'right')
          }
          startNewChat({ workspace: chatWorkspace })
        },
      },
    ]
  }
  return { bottom: actions('bottom'), right: actions('right') }
}
