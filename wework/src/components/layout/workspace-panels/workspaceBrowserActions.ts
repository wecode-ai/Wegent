import type { PointerEvent } from 'react'
import {
  clearEmbeddedBrowserData,
  EMBEDDED_BROWSER_FIND_OPENED_EVENT,
  evalEmbeddedBrowserJson,
  setEmbeddedBrowserAgentControlPaused,
  type EmbeddedBrowserDataKind,
} from '@/lib/embedded-browser'
import { isImeComposingEvent } from '@/lib/ime'
import { getPlatform } from '@/lib/platform'
import {
  TOGGLE_SIDE_PANEL_COMMAND,
  getActiveKeybinding,
  keybindingFromKeyboardEvent,
} from '@/lib/keybindings'
import {
  formatBrowserAgentActionLabel,
  formatBrowserAgentApprovalReason,
} from '@/lib/browser-agent-approval'
import { browserAgentApprovalSource } from '@/features/notifications/browserAgentApprovalSource'
import { BROWSER_ZOOM_DEFAULT_PERCENT } from '@/lib/browser-zoom'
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
function isEventInBrowserSurface(
  target: EventTarget | null,
  panel: HTMLDivElement | null,
  ownerLabel: string
): boolean {
  if (!(target instanceof Node)) return false
  if (panel?.contains(target)) return true
  if (!(target instanceof Element)) return false
  const findBar = target.closest<HTMLElement>('[data-testid="workspace-browser-find-bar"]')
  if (findBar) {
    const owner = findBar.dataset.browserFindOwner
    return !owner || owner === ownerLabel
  }
  const collaborationHost = panel?.closest('[data-testid="collaboration-embedded-browser-panel"]')
  if (collaborationHost?.contains(target)) return true
  return false
}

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
  const setAgentControlPaused = (paused: boolean): void => {
    void setEmbeddedBrowserAgentControlPaused(paused, model.options.label).catch(error => {
      console.error('Failed to update embedded browser agent control:', error)
    })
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
    if (!query) {
      model.set('findResult', null)
      model.set('findUnavailable', false)
      void clearEmbeddedBrowserFind(model.options.label)
      return
    }
    const request = ++model.runtime.findRequestSequence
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
    if (!model.canUsePageFind || model.state.annotationMode) return
    model.runtime.findFocusOwned = true
    model.set('findOpen', true)
    model.set('findFocusRequest', current => current + 1)
    window.dispatchEvent(
      new CustomEvent(EMBEDDED_BROWSER_FIND_OPENED_EVENT, {
        detail: { label: model.options.label },
      })
    )
    if (!model.runtime.nativeBrowserOpen) return
    const request = model.runtime.findRequestSequence
    const focusRequest = model.state.findFocusRequest
    // Mirror Codex: prefill the find query with the current page selection.
    void evalEmbeddedBrowserJson<string | null>(
      'window.getSelection()?.toString()?.trim() || null',
      model.options.label
    )
      .then(selection => {
        if (
          request !== model.runtime.findRequestSequence ||
          focusRequest !== model.state.findFocusRequest ||
          !model.state.findOpen
        )
          return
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
    if (model.runtime.nativeBrowserOpen) void clearEmbeddedBrowserFind(model.options.label)
  }
  const stepFind = (direction: 1 | -1): void => {
    if (!model.state.findOpen || !model.state.findQuery) return
    const request = ++model.runtime.findRequestSequence
    void stepEmbeddedBrowserFind(direction, model.options.label)
      .then(state => {
        if (request !== model.runtime.findRequestSequence || state?.query !== model.state.findQuery)
          return
        model.set('findResult', state)
      })
      .catch(() => undefined)
  }
  const changeBrowserZoom = (nextPercent: number): void => {
    model.set('zoomPercent', nextPercent)
    // The bounds sync applies the correct combined zoom (page zoom alone,
    // or folded into the device viewport fit scale).
    model.actions.scheduleEmbeddedBrowserBoundsSync(model.options.active)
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
  const handleDocumentPointerOrFocus = (event: Event): void => {
    if (!model.observed || !model.options.active) return
    model.runtime.findFocusOwned = isEventInBrowserSurface(
      event.target,
      model.dom.panel,
      model.options.label
    )
  }
  const handleConversationFindOpened = (): void => {
    model.runtime.findFocusOwned = false
    if (model.state.findOpen) model.actions.closeFindBar()
  }
  const handleBrowserFindOpened = (event: Event): void => {
    const detail = (event as CustomEvent<{ label?: string }>).detail
    if (detail?.label && detail.label === model.options.label) return
    model.runtime.findFocusOwned = false
    if (model.state.findOpen) model.actions.closeFindBar()
  }
  const handleWindowKeyDown = (event: KeyboardEvent): void => {
    if (
      !model.observed ||
      !model.options.active ||
      event.defaultPrevented ||
      isImeComposingEvent(event)
    )
      return
    if (
      !model.canUsePageFind ||
      !model.embeddedBrowserAvailable ||
      (model.state.annotationMode && !model.internalExtensionPage)
    )
      return
    const target = event.target instanceof HTMLElement ? event.target : null
    if (
      target?.closest(
        '.cm-editor, .xterm, [data-editor-search-surface], [data-pierre-editor-surface], dialog[open], [role="dialog"]'
      )
    )
      return
    const ownsFocusedFindBar =
      target?.closest<HTMLElement>('[data-testid="workspace-browser-find-bar"]')?.dataset
        .browserFindOwner === model.options.label
    if (!ownsFocusedFindBar) {
      const ownPane = model.dom.panel?.closest('[data-active-workbench-pane]')
      if (ownPane && ownPane.getAttribute('data-active-workbench-pane') !== 'true') return
      const workbench = target?.closest('[data-active-workbench-pane]')
      if (workbench && workbench.getAttribute('data-active-workbench-pane') !== 'true') return
    }
    const configuredPanelShortcut = getActiveKeybinding(TOGGLE_SIDE_PANEL_COMMAND)
    if (configuredPanelShortcut && keybindingFromKeyboardEvent(event) === configuredPanelShortcut)
      return
    const platform = getPlatform()
    const primary =
      platform === 'mac' ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey
    if (primary && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'f') {
      const focusedFindOwner = target?.closest<HTMLElement>(
        '[data-testid="workspace-browser-find-bar"]'
      )?.dataset.browserFindOwner
      if (focusedFindOwner && focusedFindOwner !== model.options.label) return
      const ownsFind =
        Boolean(model.options.expanded) ||
        model.runtime.findFocusOwned ||
        isEventInBrowserSurface(event.target, model.dom.panel, model.options.label) ||
        isEventInBrowserSurface(document.activeElement, model.dom.panel, model.options.label)
      if (!ownsFind) return
      event.preventDefault()
      event.stopPropagation()
      model.actions.openFindBar()
      return
    }
    if (!model.state.findOpen) return
    if (
      (primary && !event.altKey && event.key.toLowerCase() === 'g') ||
      (platform !== 'mac' &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        event.key === 'F3')
    ) {
      event.preventDefault()
      event.stopPropagation()
      model.actions.stepFind(event.shiftKey ? -1 : 1)
    } else if (event.key === 'Escape') {
      if (target?.closest('[role="menu"], [role="listbox"]')) return
      const ownsBrowser = Boolean(
        model.runtime.findFocusOwned ||
        isEventInBrowserSurface(event.target, model.dom.panel, model.options.label) ||
        isEventInBrowserSurface(document.activeElement, model.dom.panel, model.options.label)
      )
      if (!ownsBrowser) return
      event.preventDefault()
      event.stopPropagation()
      model.actions.closeFindBar()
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
    updateDeviceToolbar,
    toggleDeviceToolbar,
    handleDevicePresetChange,
    handleDeviceDimensionsChange,
    handleDeviceRotate,
    handleDeviceResizeStart,
    handleDeviceResizeMove,
    handleDeviceResizeEnd,
    handleDocumentPointerOrFocus,
    handleConversationFindOpened,
    handleBrowserFindOpened,
    handleWindowKeyDown,
  }
}
