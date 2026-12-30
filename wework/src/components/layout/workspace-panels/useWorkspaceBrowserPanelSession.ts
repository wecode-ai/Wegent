import { useMemo, useState, useSyncExternalStore } from 'react'
import { useDOMEvent, useElementGeometry, useWindowEvent } from '@wegent/collaboration/dom-events'
import {
  CONVERSATION_FIND_OPENED_EVENT,
  EMBEDDED_BROWSER_FIND_OPENED_EVENT,
} from '@/lib/embedded-browser'
import {
  createWorkspaceBrowserSession,
  EMBEDDED_BROWSER_DEBUG_PANEL_VISIBILITY_EVENT,
  EMBEDDED_BROWSER_OCCLUSION_EVENT,
} from './workspaceBrowserSession'
import { createBrowserSessionDom } from './workspaceBrowserPanelDom'
import type { BrowserSessionOptions } from './workspaceBrowserSessionTypes'
import { readRightWorkspacePanelLayoutRect } from './rightWorkspacePanelGeometry'
export function useWorkspaceBrowserPanelSession({
  active,
  expanded,
  hideToolbar,
  label,
  ownerLabel,
  onCloseBrowserTab,
  onPanelRequest,
  onSelectTabIndex,
  onMediaChange,
  onDocumentChange,
  onAttachBrowserImage,
  transferFromLabel,
  transferredNativeLabel,
  transferredUrl,
  browserTabId,
  openRequest,
  codeCommentCount,
  codeCommentContexts,
  browserAnnotationCommand,
  onAddCodeComment,
  onReplaceBrowserCodeComments,
  onRemoveBrowserCodeComments,
  onNativeLabelChange,
  onDownloadActivityChange,
  onFaviconChange,
  onLoadingChange,
  onTitleChange,
  onAgentActiveChange,
  onUrlChange,
  t,
}: Omit<BrowserSessionOptions, 'geometry'>) {
  const [
    {
      browserPanelRef,
      geometryTargets,
      bindPanel,
      bindHost,
      bindAddressInput,
      readPanel,
      readHost,
      readAddressInput,
    },
  ] = useState(createBrowserSessionDom)
  const geometry = useElementGeometry(geometryTargets, true, readRightWorkspacePanelLayoutRect)
  const options = useMemo(
    () => ({
      active,
      expanded,
      hideToolbar,
      label,
      ownerLabel,
      onCloseBrowserTab,
      onPanelRequest,
      onSelectTabIndex,
      onMediaChange,
      onDocumentChange,
      onAttachBrowserImage,
      transferFromLabel,
      transferredNativeLabel,
      transferredUrl,
      browserTabId,
      openRequest,
      codeCommentCount,
      codeCommentContexts,
      browserAnnotationCommand,
      onAddCodeComment,
      onReplaceBrowserCodeComments,
      onRemoveBrowserCodeComments,
      onNativeLabelChange,
      onDownloadActivityChange,
      onFaviconChange,
      onLoadingChange,
      onTitleChange,
      onAgentActiveChange,
      onUrlChange,
      t,
      geometry,
    }),
    [
      active,
      expanded,
      hideToolbar,
      label,
      ownerLabel,
      onCloseBrowserTab,
      onPanelRequest,
      onSelectTabIndex,
      onMediaChange,
      onDocumentChange,
      onAttachBrowserImage,
      transferFromLabel,
      transferredNativeLabel,
      transferredUrl,
      browserTabId,
      openRequest,
      codeCommentCount,
      codeCommentContexts,
      browserAnnotationCommand,
      onAddCodeComment,
      onReplaceBrowserCodeComments,
      onRemoveBrowserCodeComments,
      onNativeLabelChange,
      onDownloadActivityChange,
      onFaviconChange,
      onLoadingChange,
      onTitleChange,
      onAgentActiveChange,
      onUrlChange,
      t,
      geometry,
    ]
  )
  const [source] = useState(() =>
    createWorkspaceBrowserSession(options, {
      get panel() {
        return readPanel()
      },
      get host() {
        return readHost()
      },
      get addressInput() {
        return readAddressInput()
      },
    })
  )
  const observation = useMemo(() => source.observe(options), [source, options])
  useDOMEvent('window', 'resize', source.boundsChanged)
  useDOMEvent(window.visualViewport, 'resize', source.boundsChanged)
  useDOMEvent('window', 'scroll', source.recheckOverlay, { capture: true })
  useDOMEvent('window', 'pagehide', source.pageHide)
  useDOMEvent('window', 'pageshow', source.pageShow)
  useDOMEvent('window', 'blur', source.resetOriginalView)
  useDOMEvent('document', 'visibilitychange', source.documentVisibilityChanged)
  useDOMEvent('window', EMBEDDED_BROWSER_DEBUG_PANEL_VISIBILITY_EVENT, source.debugPanelVisibility)
  useDOMEvent('window', EMBEDDED_BROWSER_OCCLUSION_EVENT, source.browserOcclusionChanged)
  useDOMEvent('document', 'pointerover', source.recheckOverlay, { capture: true })
  useDOMEvent('document', 'pointerout', source.recheckOverlay, { capture: true })
  useDOMEvent('document', 'focusin', source.recheckOverlay, { capture: true })
  useDOMEvent('document', 'focusout', source.recheckOverlay, { capture: true })
  useDOMEvent('document', 'pointerdown', source.actions.handleDocumentPointerOrFocus, {
    enabled: active,
    capture: true,
  })
  useDOMEvent('document', 'focusin', source.actions.handleDocumentPointerOrFocus, {
    enabled: active,
    capture: true,
  })
  useDOMEvent(
    'window',
    CONVERSATION_FIND_OPENED_EVENT,
    source.actions.handleConversationFindOpened,
    { enabled: active }
  )
  useDOMEvent(
    'window',
    EMBEDDED_BROWSER_FIND_OPENED_EVENT,
    source.actions.handleBrowserFindOpened,
    { enabled: active }
  )
  useWindowEvent('keydown', source.actions.handleWindowKeyDown, { enabled: active, capture: true })
  const state = useSyncExternalStore(observation.subscribe, source.getSnapshot, source.getSnapshot)

  return { state, source, browserPanelRef, bindPanel, bindHost, bindAddressInput }
}
