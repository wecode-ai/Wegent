import { WorkbenchMainHeaderPortal } from '@/components/topnav/TitlebarActionsPortal'
import { useUnifiedWorkspace } from '@/features/workspace-tabs/useUnifiedWorkspace'
import { useOptionalWorkspaceTabs } from '@/features/workspace-tabs/workspaceTabsContextValue'

export function useMyWorkHeaderSlot(enabled: boolean) {
  const unified = useUnifiedWorkspace()
  const workspace = useOptionalWorkspaceTabs()
  return enabled &&
    unified &&
    workspace &&
    !workspace.focusedWindow &&
    (workspace.display?.tabs ?? workspace.tabs).length === 1
    ? WorkbenchMainHeaderPortal
    : undefined
}
