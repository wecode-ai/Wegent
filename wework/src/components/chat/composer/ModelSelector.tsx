import { useCallback } from 'react'
import { ModelSelector as SharedModelSelector } from '@wegent/collaboration/controls/ModelSelector'
import type { ModelSelectorProps } from '@wegent/collaboration/controls/model-selector-types'
import { useTranslation } from '@/hooks/useTranslation'
import { useConfiguredKeybinding } from '@/hooks/useConfiguredKeybinding'
import { setEmbeddedBrowserOcclusion } from '@/lib/embedded-browser'
import { useIsMobile } from '@/hooks/useIsMobile'
import { navigateTo } from '@/lib/navigation'
import { TOGGLE_MODEL_SELECTOR_COMMAND } from '@/lib/keybindings'

function getDesktopViewportRightBoundary(anchor: HTMLElement | null | undefined): number {
  const pane = anchor?.closest('[data-active-workbench-pane]')
  const shell =
    pane?.querySelector<HTMLElement>('#right-workspace-panel-shell') ??
    document.getElementById('right-workspace-panel-shell')
  if (shell?.dataset.panelPresent === 'true') {
    const rect = shell.getBoundingClientRect()
    if (rect.width > 0 && !anchor?.closest('#right-workspace-panel-shell')) {
      const motion = shell.querySelector<HTMLElement>(
        '[data-testid="right-workspace-panel-motion"]'
      )
      return Math.round(Math.min(rect.right, motion?.getBoundingClientRect().left ?? rect.left))
    }
  }
  return window.innerWidth
}

export function ModelSelector(props: ModelSelectorProps) {
  const { t } = useTranslation('common')
  const isMobile = useIsMobile()
  const shortcut = useConfiguredKeybinding(TOGGLE_MODEL_SELECTOR_COMMAND)
  const reportFlyout = useCallback((open: boolean) => {
    setEmbeddedBrowserOcclusion('model-selector-flyout', open)
  }, [])
  return (
    <SharedModelSelector
      {...props}
      translate={(key, fallback, options) => t(key, fallback ?? key, options)}
      isMobile={isMobile}
      shortcut={shortcut}
      onOpenModelSettings={() => navigateTo('/settings/personal/models')}
      onOpenCloudConnections={() => navigateTo('/settings/connections')}
      onFlyoutOpenChange={reportFlyout}
      getViewportRightBoundary={getDesktopViewportRightBoundary}
    />
  )
}
