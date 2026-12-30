import { WorkbenchMainHeaderPortal } from '@/components/topnav/TitlebarActionsPortal'
import { useUnifiedWorkspace } from '@/features/workspace-tabs/useUnifiedWorkspace'
import { useOptionalWorkspaceTabs } from '@/features/workspace-tabs/workspaceTabsContextValue'

// An inactive docked page has no header target. Rendering inline here would
// remount the entire toolbar inside the hidden page on every switch.
function HiddenHeader() {
  return null
}

export function useMyWorkHeaderSlot(isDesktop: boolean, headerVisible: boolean) {
  const unified = useUnifiedWorkspace()
  const workspace = useOptionalWorkspaceTabs()
  if (
    !isDesktop ||
    !unified ||
    !workspace ||
    workspace.focusedWindow ||
    (workspace.display?.tabs ?? workspace.tabs).length !== 1
  )
    return undefined
  return headerVisible ? WorkbenchMainHeaderPortal : HiddenHeader
}
