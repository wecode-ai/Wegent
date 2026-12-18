import type { KeyboardEvent, PointerEvent } from 'react'
import {
  clearEmbeddedBrowserData,
  evalEmbeddedBrowserJson,
  goBackEmbeddedBrowser,
  goForwardEmbeddedBrowser,
  setEmbeddedBrowserAgentControlPaused,
  type EmbeddedBrowserDataKind,
} from '@/lib/embedded-browser'
import { invokeDesktopHost } from '@/api/dsh/desktopHost'
import {
  formatBrowserAgentActionLabel,
  formatBrowserAgentApprovalReason,
} from '@/lib/browser-agent-approval'
import { browserAgentApprovalSource } from '@/features/notifications/browserAgentApprovalSource'
import { siteOrigin } from '@/features/browser-tabs/browserProfile'
import { BROWSER_ZOOM_DEFAULT_PERCENT, stepZoomPercent } from '@/lib/browser-zoom'
import { keybindingFromKeyboardEvent } from '@/lib/keybindings'
import { getPlatform } from '@/lib/platform'
import {
  clampDeviceDimension,
  matchDevicePresetId,
  resizeDeviceDimensions,
  resolveDevicePreset,
  BROWSER_DEVICE_MIN_HEIGHT,
  BROWSER_DEVICE_MIN_WIDTH,
  type BrowserDeviceResizeEdge,
  type BrowserDeviceToolbarState,
} from '@/lib/browser-device-toolbar'
import {
  clearEmbeddedBrowserFind,
  searchEmbeddedBrowserPage,
  stepEmbeddedBrowserFind,
} from './browser-find/browser-find-store'
import type { BrowserSessionModel } from './workspaceBrowserSessionTypes'
import {
  BROWSER_CLEAR_STARTED_NOTICE_MIN_MS,
  type BrowserAgentState,
} from './workspaceBrowserSessionTypes'
export function createBrowserActions(model: BrowserSessionModel) {
  const clearBrowserData = async (kinds: EmbeddedBrowserDataKind[]): Promise<void> => {
    if (model.state.clearingDataKind) return
    model.set('clearingDataKind', kinds[0] ?? null)
    model.set('clearDataNotice', {
      id: Date.now(),
      message: model.options.t('workbench.browser_clear_started'),
      tone: 'success',
    })
    await new Promise<void>(resolve =>
      window.setTimeout(resolve, BROWSER_CLEAR_STARTED_NOTICE_MIN_MS)
    )
    try {
      await clearEmbeddedBrowserData(kinds)
      model.set('clearDataNotice', {
        id: Date.now(),
        message: model.options.t('workbench.browser_clear_completed'),
        tone: 'success',
      })
    } catch (error) {
      console.error('Failed to clear embedded browser data:', error)
      model.set('clearDataNotice', {
        id: Date.now(),
        message: model.options.t('workbench.browser_clear_failed'),
        tone: 'error',
      })
    } finally {
      model.set('clearingDataKind', null)
    }
  }
  const setAgentControlPaused = (paused: boolean, cancelHandoff = false): void => {
    void setEmbeddedBrowserAgentControlPaused(paused, model.options.label, cancelHandoff).catch(
      error => {
        console.error('Failed to update embedded browser agent control:', error)
      }
    )
  }
  const resolveAgentApproval = (approvalId: string, approved: boolean): void => {
    void browserAgentApprovalSource
      .resolveApproval(model.options.label, approvalId, approved)
      .catch(error => {
        console.error('Failed to resolve embedded browser agent approval:', error)
      })
  }
  const agentActionLabel = (action: string | null): string =>
    formatBrowserAgentActionLabel(model.options.t, action)
  const agentStatusText = (state: BrowserAgentState): string => {
    if (state.status === 'error') {
      return model.options.t('workbench.browser_agent_error')
    }
    if (
      state.status === 'needs_user' &&
      state.approval &&
      state.errorCode &&
      state.errorCode !== 'approval_required'
    ) {
      return model.options.t('workbench.browser_agent_needs_user')
    }
    if (state.approval) {
      return model.options.t('workbench.browser_agent_approval_required', {
        action: model.actions.agentActionLabel(state.action || state.approval.actionKind),
      })
    }
    if (state.status === 'running') {
      return model.options.t('workbench.browser_agent_running', {
        action: model.actions.agentActionLabel(state.action),
      })
    }
    if (state.status === 'paused') {
      if (state.handoff === 'waiting') return model.options.t('workbench.browser_handoff_private')
      if (state.handoff === 'cancelled')
        return model.options.t('workbench.browser_handoff_cancelled')
      if (state.handoff === 'site_changed')
        return model.options.t('workbench.browser_handoff_changed')
      return model.options.t('workbench.browser_agent_paused')
    }
    if (state.status === 'needs_user') {
      switch (state.errorCode) {
        case 'approval_expired':
          return model.options.t('workbench.browser_agent_approval_expired')
        case 'approval_rejected':
        case 'approval_cancelled':
          return model.options.t('workbench.browser_agent_approval_stopped')
        case 'wait_timeout':
          return model.options.t('workbench.browser_agent_wait_timeout')
        default:
          return model.options.t('workbench.browser_agent_error')
      }
    }
    return model.options.t('workbench.browser_agent_ready')
  }
  const agentApprovalReason = (state: BrowserAgentState): string | null =>
    formatBrowserAgentApprovalReason(model.options.t, state.approval, state.message)
  const clearLocalFilePreviewToast = (): void => model.set('localFilePreviewToast', null)
  const clearClearDataNotice = (): void => model.set('clearDataNotice', null)
  const runFindSearch = (query: string): void => {
    const request = ++model.runtime.findRequestSequence
    if (!query) {
      model.set('findResult', null)
      model.set('findUnavailable', false)
      void clearEmbeddedBrowserFind(model.options.label)
      return
    }
    void searchEmbeddedBrowserPage(query, model.options.label)
      .then(state => {
        if (model.runtime.findRequestSequence !== request) return
        model.set('findResult', state)
        model.set('findUnavailable', state === null)
      })
      .catch(() => {
        if (model.runtime.findRequestSequence !== request) return
        model.set('findResult', null)
        model.set('findUnavailable', true)
      })
  }
  const openFindBar = (): void => {
    model.set('findOpen', true)
    model.set('findFocusRequest', count => count + 1)
    if (!model.runtime.nativeBrowserOpen) return
    // Mirror Codex: prefill the find query with the current page selection.
    void evalEmbeddedBrowserJson<string | null>(
      'window.getSelection()?.toString()?.trim() || null',
      model.options.label
    )
      .then(selection => {
        if (typeof selection === 'string' && selection && !/[\r\n]/.test(selection)) {
          model.set('findQuery', selection)
        }
      })
      .catch(() => undefined)
  }
  const closeFindBar = (): void => {
    model.runtime.findRequestSequence += 1
    model.set('findOpen', false)
    model.set('findQuery', '')
    model.set('findResult', null)
    model.set('findUnavailable', false)
    void clearEmbeddedBrowserFind(model.options.label)
  }
  const stepFind = (direction: 1 | -1): void => {
    if (!model.state.findQuery) return
    void stepEmbeddedBrowserFind(direction, model.options.label)
      .then(state => {
        if (state) model.set('findResult', state)
      })
      .catch(() => undefined)
  }
  const changeBrowserZoom = (nextPercent: number): void => {
    model.set('zoomPercent', nextPercent)
    // The bounds sync applies the correct combined zoom (page zoom alone,
    // or folded into the device viewport fit scale).
    model.actions.scheduleEmbeddedBrowserBoundsSync(model.options.active)
  }
  const zoomIn = (): void => {
    if (!model.activePageUrl || model.internalExtensionPage) return
    changeBrowserZoom(stepZoomPercent(model.state.zoomPercent, 1))
  }
  const zoomOut = (): void => {
    if (!model.activePageUrl || model.internalExtensionPage) return
    changeBrowserZoom(stepZoomPercent(model.state.zoomPercent, -1))
  }
  const resetZoom = (): void => {
    if (!model.activePageUrl || model.internalExtensionPage) return
    changeBrowserZoom(BROWSER_ZOOM_DEFAULT_PERCENT)
  }
  const focusAddressBar = (): void => {
    const input = model.dom.addressInput
    if (!input) return
    input.focus()
    input.select()
  }
  const openBookmarkDialog = (): void => {
    const url = model.activePageUrl
    if (
      !url ||
      model.internalExtensionPage ||
      !model.embeddedBrowserAvailable ||
      model.state.annotationMode ||
      !siteOrigin(url)
    ) {
      return
    }
    const nextId = (model.runtime.bookmarkDialogRequestSequence += 1)
    model.set('bookmarkDialogRequest', { id: nextId, url, documentId: model.state.documentId })
  }
  const printCurrentPage = (): void => {
    if (!model.activePageUrl || model.internalExtensionPage || !model.embeddedBrowserAvailable) {
      return
    }
    void invokeDesktopHost('browser.print', { label: model.options.label }).catch(error => {
      console.error('[Wework] Browser print shortcut failed:', error)
    })
  }
  const updateDeviceToolbar = (patch: Partial<BrowserDeviceToolbarState>): void => {
    model.runtime.browserBoundsSyncGeneration += 1
    model.set('deviceToolbar', current => {
      const next = { ...current, ...patch }
      return next
    })
    model.actions.scheduleEmbeddedBrowserBoundsSync(model.options.active)
  }
  const toggleDeviceToolbar = (): void => {
    model.actions.updateDeviceToolbar({ isEnabled: !model.state.deviceToolbar.isEnabled })
  }
  const handleDevicePresetChange = (presetId: string): void => {
    const preset = resolveDevicePreset(presetId)
    if (!preset) return
    model.set('zoomPercent', BROWSER_ZOOM_DEFAULT_PERCENT)
    model.actions.updateDeviceToolbar({ presetId, width: preset.width, height: preset.height })
  }
  const handleDeviceDimensionsChange = (
    width: number,
    height: number,
    isEnabled = model.state.deviceToolbar.isEnabled
  ): void => {
    const nextWidth = clampDeviceDimension(width, BROWSER_DEVICE_MIN_WIDTH)
    const nextHeight = clampDeviceDimension(height, BROWSER_DEVICE_MIN_HEIGHT)
    model.actions.updateDeviceToolbar({
      isEnabled,
      width: nextWidth,
      height: nextHeight,
      presetId: matchDevicePresetId(nextWidth, nextHeight),
    })
  }
  const handleDeviceRotate = (): void => {
    const current = model.state.deviceToolbar
    model.actions.updateDeviceToolbar({ width: current.height, height: current.width })
  }
  const handleDeviceResizeStart = (event: PointerEvent<HTMLDivElement>): void => {
    const edge = event.currentTarget.dataset.edge as BrowserDeviceResizeEdge
    if (!edge) return
    event.preventDefault()
    event.stopPropagation()
    const current = model.state.deviceToolbar
    model.runtime.deviceResizeState = {
      pointerId: event.pointerId,
      edge,
      startX: event.clientX,
      startY: event.clientY,
      startWidth: current.width,
      startHeight: current.height,
    }
    if (event.nativeEvent.isTrusted) {
      event.currentTarget.setPointerCapture(event.pointerId)
    }
  }
  const handleDeviceResizeMove = (event: PointerEvent<HTMLDivElement>): void => {
    const drag = model.runtime.deviceResizeState
    if (!drag || drag.pointerId !== event.pointerId) return
    const next = resizeDeviceDimensions(
      drag.edge,
      drag.startWidth,
      drag.startHeight,
      event.clientX - drag.startX,
      event.clientY - drag.startY,
      model.runtime.deviceFitScale
    )
    model.actions.handleDeviceDimensionsChange(next.width, next.height)
  }
  const handleDeviceResizeEnd = (event: PointerEvent<HTMLDivElement>): void => {
    const drag = model.runtime.deviceResizeState
    if (!drag || drag.pointerId !== event.pointerId) return
    model.runtime.deviceResizeState = null
    if (event.nativeEvent.isTrusted && event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
  }
  const handleBrowserKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.defaultPrevented || event.nativeEvent.isComposing) return
    const isMac = getPlatform() === 'mac'
    const primary = isMac ? 'Command' : 'Control'
    const shiftPrimary = isMac ? 'Shift+Command' : 'Control+Shift'
    const key = keybindingFromKeyboardEvent(event.nativeEvent)
    if (key === `${primary}+F`) {
      if (model.canUsePageFind && model.embeddedBrowserAvailable) {
        event.preventDefault()
        event.stopPropagation()
        model.actions.openFindBar()
      }
      return
    }
    if (key === `${primary}+L`) {
      event.preventDefault()
      event.stopPropagation()
      focusAddressBar()
      return
    }
    if (key === `${primary}+D`) {
      if (
        model.activePageUrl &&
        !model.internalExtensionPage &&
        model.embeddedBrowserAvailable &&
        !model.state.annotationMode &&
        siteOrigin(model.activePageUrl)
      ) {
        event.preventDefault()
        event.stopPropagation()
        openBookmarkDialog()
      }
      return
    }
    if (key === `${primary}+P`) {
      if (model.activePageUrl && !model.internalExtensionPage && model.embeddedBrowserAvailable) {
        event.preventDefault()
        event.stopPropagation()
        printCurrentPage()
      }
      return
    }
    if (key === `${primary}+R` || (!isMac && key === 'F5')) {
      if (model.activePageUrl) {
        event.preventDefault()
        event.stopPropagation()
        model.actions.handleReload(false)
      }
      return
    }
    if (key === `${shiftPrimary}+R` || (!isMac && key === 'Control+F5')) {
      if (model.activePageUrl) {
        event.preventDefault()
        event.stopPropagation()
        model.actions.handleReload(true)
      }
      return
    }
    if (key === `${primary}+Plus`) {
      if (model.activePageUrl && !model.internalExtensionPage) {
        event.preventDefault()
        event.stopPropagation()
        zoomIn()
      }
      return
    }
    if (key === `${primary}+Minus`) {
      if (model.activePageUrl && !model.internalExtensionPage) {
        event.preventDefault()
        event.stopPropagation()
        zoomOut()
      }
      return
    }
    if (key === `${primary}+0`) {
      if (model.activePageUrl && !model.internalExtensionPage) {
        event.preventDefault()
        event.stopPropagation()
        resetZoom()
      }
      return
    }
    if (key === `${primary}+[` || (!isMac && key === 'Alt+ArrowLeft')) {
      if (model.state.currentUrl && model.embeddedBrowserAvailable && model.state.canGoBack) {
        event.preventDefault()
        event.stopPropagation()
        void model.actions.runBrowserCommand(() => goBackEmbeddedBrowser(model.options.label))
      }
      return
    }
    if (key === `${primary}+]` || (!isMac && key === 'Alt+ArrowRight')) {
      if (model.state.currentUrl && model.embeddedBrowserAvailable && model.state.canGoForward) {
        event.preventDefault()
        event.stopPropagation()
        void model.actions.runBrowserCommand(() => goForwardEmbeddedBrowser(model.options.label))
      }
      return
    }
    if (model.options.onSelectTabIndex) {
      if (key === `${primary}+9`) {
        event.preventDefault()
        event.stopPropagation()
        model.options.onSelectTabIndex('last')
        return
      }
      const digitMatch = new RegExp(`^${primary}\\+([1-8])$`).exec(key)
      if (digitMatch) {
        event.preventDefault()
        event.stopPropagation()
        model.options.onSelectTabIndex(Number.parseInt(digitMatch[1], 10) - 1)
      }
    }
  }
  return {
    clearBrowserData,
    setAgentControlPaused,
    resolveAgentApproval,
    agentActionLabel,
    agentStatusText,
    agentApprovalReason,
    clearLocalFilePreviewToast,
    clearClearDataNotice,
    runFindSearch,
    openFindBar,
    closeFindBar,
    stepFind,
    changeBrowserZoom,
    zoomIn,
    zoomOut,
    resetZoom,
    focusAddressBar,
    openBookmarkDialog,
    printCurrentPage,
    updateDeviceToolbar,
    toggleDeviceToolbar,
    handleDevicePresetChange,
    handleDeviceDimensionsChange,
    handleDeviceRotate,
    handleDeviceResizeStart,
    handleDeviceResizeMove,
    handleDeviceResizeEnd,
    handleBrowserKeyDown,
  }
}
