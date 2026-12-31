import { memo, useCallback } from 'react'
import { useDesktopWorkbenchPaneModel } from './useDesktopWorkbenchPaneModel'
import { DesktopWorkbenchPaneView } from './DesktopWorkbenchPaneView'
import { OpenPaneBrowserContext } from './workbenchPanePresentation'

export const DesktopWorkbenchPane = memo(function DesktopWorkbenchPane(
  props: Parameters<typeof useDesktopWorkbenchPaneModel>[0]
) {
  const model = useDesktopWorkbenchPaneModel(props)
  const { navigateRightWorkspace } = model.panelActions
  const { selectBrowserView } = model.browserActions
  const openBrowser = useCallback(
    (url: string) => navigateRightWorkspace(() => selectBrowserView(undefined, url)),
    [navigateRightWorkspace, selectBrowserView]
  )
  return (
    <OpenPaneBrowserContext.Provider value={openBrowser}>
      <DesktopWorkbenchPaneView
        model={model}
        renderAssistantContent={props.renderAssistantContent}
      />
    </OpenPaneBrowserContext.Provider>
  )
})
