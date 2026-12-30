import { useWindowEvent } from '@wegent/collaboration/dom-events'
import { keybindingFromKeyboardEvent, shouldIgnoreWorkbenchShortcut } from '@/lib/keybindings'
import { getPlatform } from '@/lib/platform'
import { rightWorkspaceBrowserToggleKey } from '../../../../electron/src/shared/workbench-shortcut-keys'

interface RightWorkspaceShortcutOptions {
  active: boolean
  canOpenReview: boolean
  allowTemporaryChat: boolean
  canBrowseFiles: boolean
  onNavigate: (action: () => void) => void
  onSelectReview: () => void
  onSelectBrowser: () => void
  onReopenBrowserTab?: () => void
  onToggleBrowserPanel: () => void
  onSelectChat: () => void
  onSelectFiles: () => void
}

export function useRightWorkspaceShortcuts({
  active,
  canOpenReview,
  allowTemporaryChat,
  canBrowseFiles,
  onNavigate,
  onSelectReview,
  onSelectBrowser,
  onReopenBrowserTab,
  onToggleBrowserPanel,
  onSelectChat,
  onSelectFiles,
}: RightWorkspaceShortcutOptions) {
  const primary = getPlatform() === 'mac' ? 'Command' : 'Control'
  const shiftPrimary = primary === 'Command' ? 'Shift+Command' : 'Control+Shift'
  const toggleBrowserKey = rightWorkspaceBrowserToggleKey(primary === 'Command')

  const altPrimary = primary === 'Control' ? 'Control+Alt' : 'Alt+Command'
  const actions: Record<string, (() => void) | false> = {
    [`${primary}+T`]: onSelectBrowser,
    [`${shiftPrimary}+T`]: Boolean(onReopenBrowserTab) && (onReopenBrowserTab as () => void),
    [`${altPrimary}+R`]: canOpenReview && onSelectReview,
    [`${altPrimary}+S`]: allowTemporaryChat && onSelectChat,
    [`${altPrimary}+F`]: canBrowseFiles && onSelectFiles,
  }
  const handleKeyDown = (event: KeyboardEvent) => {
    if (event.defaultPrevented || event.isComposing) return
    const key = keybindingFromKeyboardEvent(event)
    const toggleBrowser = key === toggleBrowserKey
    const action = toggleBrowser ? onToggleBrowserPanel : actions[key]
    if (!action) return
    const target = event.target
    const workbench =
      target instanceof HTMLElement ? target.closest('[data-active-workbench-pane]') : null
    if (
      (target instanceof HTMLElement && target.closest('[role="dialog"], [role="alertdialog"]')) ||
      (workbench && workbench.getAttribute('data-active-workbench-pane') !== 'true')
    ) {
      return
    }
    if (shouldIgnoreWorkbenchShortcut(event) && !workbench) return
    event.preventDefault()
    event.stopPropagation()
    if (toggleBrowser) {
      if (!event.repeat) action()
    } else {
      onNavigate(action)
    }
  }

  useWindowEvent('keydown', handleKeyDown, { enabled: active, capture: true })
}
