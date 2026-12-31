import { act, fireEvent, render, renderHook } from '@testing-library/react'
import { createElement, useState } from 'react'
import { expect, test, vi } from 'vitest'
import {
  createBrowserMentionIndex,
  createBrowserSwitchTabIndex,
  createTabSearchSource,
} from '@/features/browser-tabs/browserMentions'
import { getSmartAppErrorMessage } from '@/lib/smart-app-error-message'
import { normalizeBrowserUrl } from '@/lib/browser-url'
import { invokeDesktopHost } from '@/api/dsh/desktopHost'
import { queueSmartAppDevelopmentPreview } from '@/features/harness-apps/smartAppDevelopmentPreview'
import { createScopedDraftStore } from '@/features/workbench/scopedDraftStore'
import {
  canUseEmbeddedBrowser,
  navigateEmbeddedBrowser,
  openEmbeddedBrowser,
  readEmbeddedBrowserPageState,
  reloadEmbeddedBrowser,
  type EmbeddedBrowserOpenRequest,
  type EmbeddedBrowserPageState,
} from '@/lib/embedded-browser'
import {
  createDesktopPaneBrowserService,
  type DesktopPaneBrowserInput,
} from '../desktopPaneBrowserService'
import { createDesktopPaneWorkspaceSession } from '../desktopPaneWorkspaceSession'
import { createDesktopPaneWorkspaceStateForPane } from '../desktopPaneWorkspaceState'
import {
  createInitialBrowserWorkspaceState,
  isRightWorkspaceBrowserTab,
  normalizeRightWorkspaceBrowserState,
} from '../desktopWorkbenchMainHelpers'
import { useDesktopPaneBrowserActions } from '../useDesktopPaneBrowserActions'
import { useDesktopPanePanelActions } from '../useDesktopPanePanelActions'
import type { RightWorkspaceBrowserTab, RightWorkspacePanelTab } from './RightWorkspacePanel.types'
import { BrowserAddressBar } from './BrowserAddressBar'
import { createBrowserNavigation } from './workspaceBrowserNavigation'
import { createWorkspaceBrowserSession } from './workspaceBrowserSession'
import {
  createBrowserSessionInitial,
  type BrowserSessionModel,
  type BrowserSessionOptions,
} from './workspaceBrowserSessionTypes'

vi.mock('@/lib/embedded-browser', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/embedded-browser')>()),
  canUseEmbeddedBrowser: vi.fn(() => false),
  setEmbeddedBrowserActiveTab: vi.fn(async () => undefined),
  openEmbeddedBrowser: vi.fn(),
  navigateEmbeddedBrowser: vi.fn(async () => undefined),
  readEmbeddedBrowserPageState: vi.fn(),
  reloadEmbeddedBrowser: vi.fn(async () => undefined),
  setEmbeddedBrowserBounds: vi.fn(async () => undefined),
}))

vi.mock('@/api/dsh/desktopHost', () => ({
  invokeDesktopHost: vi.fn(async () => undefined),
  subscribeDesktopHostEvents: () => () => {},
}))
vi.mock('@/telemetry/client', () => ({ track: vi.fn() }))
// These actions need only panel types. Keep the full desktop view out of this unit suite.
vi.mock('./RightWorkspacePanel', () => ({}))

test('choosing an exact tab title never submits the title to web search', async () => {
  const title = 'SavedCaptions'
  const navigate = vi.fn()
  const select = vi.fn()
  const suggestTabs = createTabSearchSource(
    () => true,
    () => [{ id: 'browser:2', title, url: 'https://example.test/', select }]
  )
  function Address() {
    const [address, onChange] = useState('')
    return createElement(BrowserAddressBar, {
      active: true,
      historyAvailable: false,
      suggestTabs,
      address,
      onChange,
      onNavigate: navigate,
    })
  }
  for (const inputMethod of ['click', 'keyboard']) {
    const view = render(createElement(Address))
    const input = view.getByTestId('workspace-browser-url-input')
    act(() => input.focus())
    fireEvent.input(input, { target: { value: title } })
    const option = await view.findByTestId('workspace-browser-switch-option')
    if (inputMethod === 'click') fireEvent.click(option)
    else {
      fireEvent.keyDown(input, { key: 'ArrowDown' })
      expect(input.getAttribute('aria-activedescendant')).toBe(option.id)
      fireEvent.keyDown(input, { key: 'Enter' })
    }
    expect(navigate).not.toHaveBeenCalled()
    expect(select).toHaveBeenCalledOnce()
    select.mockClear()
    view.unmount()
  }
})

function browserPanel(count: number, confirmDownload?: () => Promise<boolean>) {
  const tabs = Array.from({ length: count }, (_, i) => `browser:${i + 1}` as const)
  const states = Object.fromEntries(
    tabs.map(tab => [
      tab,
      {
        ...normalizeRightWorkspaceBrowserState(
          tab,
          { url: `https://example.test/${tab}`, title: 'Shared ' + tab },
          tab
        ),
        nativeLabel: 'guest-' + tab,
        documentId: 'guest-' + tab + '@doc',
      },
    ])
  )
  const state = createDesktopPaneWorkspaceStateForPane(undefined, states)
  state.setRightPanelTabs(tabs)
  state.setRightPanelView(tabs[count - 1])
  state.setRightPanelOpen(true)
  const isAvailable = (tab: RightWorkspacePanelTab) => tab !== 'files'
  const input = {
    ...state,
    services: {},
    smartAppDevelopmentPreviewRequestsRef: { current: new Map() },
    t: (key: string) => key,
    getHarnessModelOptions: () => [],
    paneMessages: [],
    effectiveRightPanelTabs: tabs,
    defaultEmbeddedBrowserLabel: 'example',
    allocateBrowserTab: (): RightWorkspaceBrowserTab => `browser:${++count}`,
    browserStatesRef: {
      get current() {
        return state.getSnapshot().browserStates
      },
    },
    removeRightPanelTab: (tab: RightWorkspacePanelTab) =>
      state.removeRightPanelTab(tab, isAvailable),
    removeBrowserTabs: (
      anchor: RightWorkspaceBrowserTab,
      scope: 'others' | 'right',
      confirm: () => Promise<boolean>
    ) => state.removeBrowserTabs(anchor, scope, confirmDownload ?? confirm, isAvailable),
  }
  const { result } = renderHook(() => {
    const browser = useDesktopPaneBrowserActions(
      input as unknown as Parameters<typeof useDesktopPaneBrowserActions>[0]
    )
    const panel = useDesktopPanePanelActions({ ...input, ...browser } as unknown as Parameters<
      typeof useDesktopPanePanelActions
    >[0])
    return { ...browser, ...panel }
  })
  vi.mocked(invokeDesktopHost).mockClear()
  return { state, actions: result.current }
}

test.each(['task', 'other'])(
  'an in-flight browser transfer only updates its original pane after a snapshot refresh to %s',
  async paneKey => {
    const { state } = browserPanel(3)
    const { resources } = createDesktopPaneWorkspaceSession(state, 'task', 3)
    const service = createDesktopPaneBrowserService(state, resources)
    const original = state.getSnapshot()
    const first = Promise.withResolvers<void>()
    vi.mocked(invokeDesktopHost).mockReturnValueOnce(first.promise)
    const input = {
      paneKey: 'task',
      sourceBrowserLabel: 'workspace-browser-task',
      initialBlankWorkspaceState: { ...original, transferredFromBlank: true },
    } as DesktopPaneBrowserInput
    try {
      service.reconcile(input)
      state.removeRightPanelTab('browser:2', () => true)
      const remaining = state.getSnapshot().browserStates
      // A persisted panel snapshot no longer carries the one-time transfer marker.
      service.reconcile({ ...input, paneKey, initialBlankWorkspaceState: null })
      await act(async () => first.resolve())
      expect(invokeDesktopHost).not.toHaveBeenCalledWith(
        'browser.relabel',
        expect.objectContaining({ fromLabel: 'browser:2' })
      )
      const { browserStates } = state.getSnapshot()
      if (paneKey === 'task') {
        expect(browserStates).toMatchObject({
          'browser:1': { label: 'workspace-browser-task', nativeLabel: 'guest-browser:1' },
          'browser:3': { label: 'workspace-browser-task-3', nativeLabel: 'guest-browser:3' },
        })
      } else {
        expect(browserStates).toBe(remaining)
      }
    } finally {
      service.suspend()
    }
  }
)

test('same-name previews in different task tabs own separate browsers', async () => {
  const released = Promise.withResolvers<void>()
  const loading = Promise.withResolvers<void>()
  const update = vi.fn(async () => {
    if (update.mock.calls.length === 2) released.resolve()
    return false
  })
  vi.stubGlobal('weworkElectronLifecycle', { smartAppWindow: update })
  const panes = ['first', 'second'].map(workspaceTabId => {
    const { state, actions } = browserPanel(1)
    const paneKey = 'blank:1'
    const draftStore = createScopedDraftStore()
    const { resources } = createDesktopPaneWorkspaceSession(state, paneKey, 1)
    const service = createDesktopPaneBrowserService(state, resources)
    const resume = vi.fn()
    queueSmartAppDevelopmentPreview(
      draftStore,
      paneKey,
      {
        installationId: 'canvas',
        displayName: 'Canvas',
      },
      resume
    )
    const input = {
      active: true,
      workspaceTabId,
      paneKey,
      draftStore,
      openBrowserTab: actions.openBrowserTab,
      loadSmartPreview: () => loading.promise,
    } as unknown as DesktopPaneBrowserInput
    service.reconcile({ ...input, paneKey: 'blank:0' })
    service.reconcile({ ...input, active: false })
    service.reconcile({ ...input, draftStore: createScopedDraftStore() })
    expect(state.getSnapshot().browserStates['browser:2']).toBeUndefined()
    service.reconcile({ ...input, active: false })
    service.reconcile(input)
    service.reconcile(input)
    return { service, resume, read: () => state.getSnapshot().browserStates['browser:2'] }
  })
  try {
    const [first, second] = panes
    const survivor = second.read()
    expect(first.read()?.developmentPreview?.displayName).toBe('Canvas')
    expect(survivor?.developmentPreview?.displayName).toBe('Canvas')
    expect(first.read()?.label).not.toBe(survivor?.label)
    // Once the pane owns the preview, a slow runtime must not block the next draft.
    await vi.waitFor(() => {
      for (const pane of panes) expect(pane.resume).toHaveBeenCalledOnce()
    })
    for (const { service } of panes) service.closeWorkspaceTabs(new Set(['first']))
    expect(first.read()).toBeUndefined()
    expect(second.read()).toBe(survivor)
  } finally {
    loading.resolve()
    for (const { service } of panes) {
      service.suspend()
      service.disposePreviews()
    }
    await released.promise
    vi.unstubAllGlobals()
  }
})

test('refused reloads preserve the shared preview and a stale plugin dialog cannot report success', async () => {
  const { state, actions } = browserPanel(2)
  const tab = 'browser:2'
  const preview = {
    installationId: 'canvas',
    displayName: 'Canvas',
    viewId: 'original',
    status: 'ready',
    verificationStatus: 'passed',
  } as const
  actions.updateBrowserState(tab, { developmentPreview: preview })
  const host = vi.mocked(invokeDesktopHost)
  const running = { id: preview.installationId, state: 'running', webUrl: 'https://example.test/' }
  vi.stubGlobal('weworkElectronLifecycle', { smartAppWindow: async () => false })
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      host.mockResolvedValueOnce([running])
      await actions.loadSmartAppDevelopmentPreview(tab, preview.installationId, true)
      expect(state.getSnapshot().browserStates[tab]).toMatchObject({
        nativeLabel: 'guest-browser:2',
        developmentPreview: { ...preview, error: 'workbench.smart_app_preview_shared' },
      })
      expect(host.mock.calls.map(([name]) => name)).not.toContain('browser.close')
      expect(host.mock.calls.map(([name]) => name)).not.toContain('smartApps.stop')
    }
    const retaining = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<boolean>()
    vi.stubGlobal('weworkElectronLifecycle', {
      smartAppWindow: async (action: string) => {
        if (action !== 'retain-preview') return false
        retaining.resolve()
        return resume.promise
      },
    })
    const install = () =>
      actions.addSmartAppDevelopmentPlugin(
        tab,
        preview.installationId,
        'sample-plugin',
        preview.viewId
      )
    const pending = install()
    try {
      await Promise.race([retaining.promise, pending])
      await actions.closeRightPanelTab(tab)
    } finally {
      resume.resolve(true)
    }
    const message = pending.catch(error => getSmartAppErrorMessage(error, 'generic', key => key))
    await expect(message).resolves.toBe('workbench.smart_app_preview_not_found')
    await expect(install()).rejects.toThrow('workbench.smart_app_preview_not_found')
    actions.openBrowserTab(null, tab, { developmentPreview: { ...preview, viewId: 'new' } })
    await expect(install()).rejects.toThrow('workbench.smart_app_preview_not_found')
    expect(host.mock.calls.map(([name]) => name)).not.toContain('smartApps.addPlugin')
  } finally {
    vi.unstubAllGlobals()
  }
})

test.each([true, false])(
  'a moved preview keeps one owner until the final pane closes, attached %s',
  async attached => {
    const { state, actions } = browserPanel(2)
    const preview = {
      installationId: 'canvas',
      displayName: 'Canvas',
      viewId: 'moving',
      status: 'ready',
      verificationStatus: 'passed',
    } as const
    // Moving before the first native attachment must retain the same view too.
    const tab = attached
      ? 'browser:2'
      : actions.openBrowserTab(null, undefined, { developmentPreview: preview })
    if (attached) actions.updateBrowserState(tab, { developmentPreview: preview })
    const released = Promise.withResolvers<void>()
    const update = vi.fn(async () => {
      released.resolve()
      return false
    })
    vi.stubGlobal('weworkElectronLifecycle', { smartAppWindow: update })
    const input = {
      active: false,
      visible: false,
      loadSmartPreview: vi.fn(),
    } as unknown as DesktopPaneBrowserInput
    function mount(current: typeof state) {
      const { resources } = createDesktopPaneWorkspaceSession(current, 'pane', 2)
      const service = createDesktopPaneBrowserService(current, resources)
      service.reconcile(input)
      return service
    }
    let pane = state
    let service = mount(pane)
    const closes = () =>
      vi.mocked(invokeDesktopHost).mock.calls.filter(([method]) => method === 'browser.closeMany')
    try {
      for (const label of ['other', 'original']) {
        const snapshot = pane.getSnapshot()
        const { states } = createInitialBrowserWorkspaceState({
          initialWorkspaceState: snapshot,
          defaultEmbeddedBrowserLabel: label,
        })
        pane = createDesktopPaneWorkspaceStateForPane(snapshot, states)
        service.suspend()
        service.disposePreviews(pane)
        service = mount(pane)
        service.adoptPreviews(input.loadSmartPreview)
        expect(pane.getSnapshot().browserStates[tab]?.developmentPreview).toEqual(preview)
        expect(update).not.toHaveBeenCalled()
        expect(closes()).toEqual([])
      }
      service.disposePreviews()
      await released.promise
      expect(closes()).toEqual(
        attached
          ? [['browser.closeMany', { targets: [{ label: tab, nativeLabel: 'guest-browser:2' }] }]]
          : []
      )
      expect(update).toHaveBeenCalledExactlyOnceWith(
        'release-preview',
        preview.installationId,
        preview.viewId
      )
    } finally {
      service.suspend()
      vi.unstubAllGlobals()
    }
  }
)

test('batches viewport detach on session disposal and cleans up a late registration by ID', async () => {
  const late = Promise.withResolvers<void>()
  const host = vi.mocked(invokeDesktopHost)
  const stop: Array<() => void> = []
  vi.mocked(canUseEmbeddedBrowser).mockReturnValue(true)
  host
    .mockClear()
    .mockImplementation((method, params) =>
      method === 'browser.setViewportObservers' && params?.observed
        ? late.promise
        : Promise.resolve()
    )
  const updates = () =>
    host.mock.calls.filter(([method]) => method === 'browser.setViewportObservers')
  try {
    for (let index = 0; index < 65; index++) {
      const label = 'tab-' + index
      const options = {
        label,
        active: false,
        browserTabId: label,
        transferFromLabel: 'previous-' + index,
        transferredUrl: 'https://example.test/',
        transferredNativeLabel: 'guest-' + index,
        codeCommentCount: 0,
        codeCommentContexts: [],
        geometry: null,
        t: (key: string) => key,
      } as BrowserSessionOptions
      const session = createWorkspaceBrowserSession(options, {
        panel: null,
        host: null,
        addressInput: null,
      })
      stop.push(session.observe(options).subscribe(() => {}))
      if (!index) host.mockResolvedValue(undefined)
    }
    await act(async () => {})
    const registrations = updates()
    expect(registrations).toHaveLength(65)
    const targets = registrations.flatMap(([, params]) => params!.targets)
    expect(targets).toHaveLength(65)
    host.mockClear()
    await act(async () => {
      for (const unsubscribe of stop.splice(0)) unsubscribe()
    })
    const detach = (items: unknown[]) => [
      'browser.setViewportObservers',
      { windowLabel: 'main', observed: false, targets: items },
    ]
    expect(updates()).toEqual([detach(targets)])
    await act(async () => late.resolve())
    expect(updates()).toEqual([detach(targets), detach([targets[0]])])
  } finally {
    late.resolve()
    for (const unsubscribe of stop) unsubscribe()
    vi.mocked(canUseEmbeddedBrowser).mockReturnValue(false)
    host.mockResolvedValue(undefined)
  }
})

test('publishes one batch closure and keeps both search indexes current through a rename and reopen', async () => {
  const { state, actions } = browserPanel(66)
  const mentions = createBrowserMentionIndex()
  const tabs = createBrowserSwitchTabIndex(isRightWorkspaceBrowserTab)
  const sync = () => {
    const { browserStates } = state.getSnapshot()
    mentions.sync(browserStates, 'Browser')
    tabs.sync(browserStates)
  }
  sync()
  const publish = vi.fn()
  const stop = state.subscribe(publish)
  await actions.closeOtherBrowserTabs('browser:1')
  await actions.closeOtherBrowserTabs('browser:1')
  stop()
  expect(publish).toHaveBeenCalledOnce()
  expect(invokeDesktopHost).toHaveBeenCalledExactlyOnceWith('browser.closeMany', {
    targets: Array.from({ length: 65 }, (_, index) => ({
      label: 'browser:' + (index + 2),
      nativeLabel: 'guest-browser:' + (index + 2),
    })),
  })
  expect(state.getSnapshot().closedBrowserTabs).toHaveLength(20)
  expect(state.getSnapshot().rightPanelView).toBe('browser:1')
  actions.updateBrowserState('browser:1', { customTitle: 'Shared renamed' })
  sync()
  expect(mentions.search('shared').map(hit => hit.title)).toEqual(['Shared renamed'])
  expect(tabs.search('review', 'shared').map(hit => hit.title)).toEqual(['Shared renamed'])
  expect(mentions.fullSyncCount).toBe(1)
  expect(tabs.fullSyncCount).toBe(1)
  for (let cycle = 0; cycle < 2; cycle++) {
    actions.reopenClosedBrowserTab()
    actions.reopenClosedBrowserTab()
    const { rightPanelTabs, browserStates } = state.getSnapshot()
    const open = rightPanelTabs.filter(isRightWorkspaceBrowserTab)
    expect(open.map(tab => browserStates[tab]?.title)).toEqual([
      'Shared browser:1',
      'Shared browser:65',
      'Shared browser:66',
    ])
    // The native page reports its URL only after the reopen request is consumed.
    for (const tab of open.slice(1)) {
      const url = browserStates[tab]?.openRequest?.url
      expect(url).toBeTruthy()
      actions.updateBrowserState(tab, { url })
    }
    await actions.closeBrowserTabsToRight('browser:1')
    expect(state.getSnapshot().rightPanelTabs).toEqual(['browser:1'])
  }
})

test('rechecks live targets and selection when a batch download confirmation is interrupted', async () => {
  const approval = Promise.withResolvers<boolean>()
  const confirm = vi.fn().mockReturnValueOnce(approval.promise).mockResolvedValueOnce(false)
  const { state, actions } = browserPanel(9, confirm)
  actions.updateBrowserState('browser:3', { hasActiveDownload: true })
  actions.updateBrowserState('browser:4', { hasActiveDownload: true })
  const pending = actions.closeBrowserTabsToRight('browser:1')
  try {
    expect(confirm).toHaveBeenCalledOnce()
    actions.togglePinBrowserTab('browser:3')
    actions.updateBrowserState('browser:2', { hasActiveDownload: true })
    actions.updateBrowserState('browser:5', { browserSessionId: 'replacement' })
    await actions.closeRightPanelTab('browser:6', 'guest-browser:6')
    actions.selectRightPanelTab('browser:4')
  } finally {
    approval.resolve(true)
    await pending
  }
  expect(confirm).toHaveBeenCalledTimes(2)
  expect(state.getSnapshot().rightPanelTabs).toEqual([
    'browser:3',
    'browser:1',
    'browser:2',
    'browser:4',
    'browser:5',
  ])
  expect(state.getSnapshot().rightPanelView).toBe('browser:4')
  expect(invokeDesktopHost).toHaveBeenCalledExactlyOnceWith('browser.closeMany', {
    targets: [
      { label: 'browser:7', nativeLabel: 'guest-browser:7' },
      { label: 'browser:8', nativeLabel: 'guest-browser:8' },
      { label: 'browser:9', nativeLabel: 'guest-browser:9' },
    ],
  })
})

function createNavigationModel() {
  const options = {
    active: false,
    label: 'browser-tab',
    browserTabId: 'browser:1',
    ownerLabel: 'workspace-browser',
    t: (key: string) => key,
  } as BrowserSessionOptions
  const { state, runtime } = createBrowserSessionInitial(options)
  const model = {
    state,
    runtime,
    options,
    observed: true,
    embeddedBrowserAvailable: true,
    canUsePageFind: true,
    scheduleReconciliation: vi.fn(),
    get activePageUrl() {
      return state.pageUrl ?? state.currentUrl
    },
    internalExtensionPage: false,
    dom: { panel: null, host: null, addressInput: null },
    set(key, update) {
      state[key] = typeof update === 'function' ? update(state[key]) : update
    },
    actions: {
      adoptNativeLabel: vi.fn(),
      markDownloadsRead: vi.fn(),
      reconcileDownloadSnapshot: vi.fn(),
      applyNativePageStatus: vi.fn(),
      updatePageUrl: vi.fn(),
      refreshPageState: vi.fn(async () => true),
      runBrowserCommand: vi.fn(async (command: () => Promise<void>) => {
        await command()
      }),
      schedulePostOpenBoundsSync: vi.fn(),
      cancelViewportResize: vi.fn(),
    },
  } as unknown as BrowserSessionModel
  const navigation = createBrowserNavigation(model)
  Object.assign(model.actions, navigation)
  return { model, runtime, options, navigation }
}

test('keeps queued navigation attribution while the native browser opens', async () => {
  const { runtime, options, navigation } = createNavigationModel()
  const firstUrl = normalizeBrowserUrl('https://first.example.test')!
  const secondUrl = normalizeBrowserUrl('https://second.example.test')!
  const opening = Promise.withResolvers<EmbeddedBrowserPageState>()
  vi.mocked(readEmbeddedBrowserPageState).mockResolvedValue({
    nativeLabel: 'native-browser',
    url: firstUrl,
    title: 'First',
    isLoading: false,
  })

  const firstOpen = Promise.withResolvers<void>()
  vi.mocked(openEmbeddedBrowser).mockImplementationOnce(async () => {
    firstOpen.resolve()
    return opening.promise
  })

  navigation.openBrowserUrl(firstUrl, { source: 'agent', agentAttributed: true })
  navigation.ensureNativeBrowser()
  await firstOpen.promise
  navigation.openBrowserUrl(secondUrl, { source: 'user' })
  opening.resolve({
    nativeLabel: 'native-browser',
    url: firstUrl,
    title: 'First',
    isLoading: false,
  })

  await vi.waitFor(() => {
    expect(navigateEmbeddedBrowser).toHaveBeenCalledWith(secondUrl, options.label, {
      source: 'user',
    })
  })
  expect(runtime.pendingOpenContext).toBeNull()
})

test('keeps same-URL reload attribution while the native browser opens', async () => {
  const { runtime, options, navigation } = createNavigationModel()
  const url = normalizeBrowserUrl('https://same.example.test')!
  const opening = Promise.withResolvers<EmbeddedBrowserPageState>()
  const firstOpen = Promise.withResolvers<void>()
  vi.mocked(openEmbeddedBrowser).mockImplementationOnce(async () => {
    firstOpen.resolve()
    return opening.promise
  })
  vi.mocked(readEmbeddedBrowserPageState).mockResolvedValue({
    nativeLabel: 'native-browser',
    url,
    title: 'Same',
    isLoading: false,
  })

  navigation.openBrowserUrl(url, { source: 'user' })
  navigation.ensureNativeBrowser()
  await firstOpen.promise
  navigation.reloadCurrentUrl(url, false, { source: 'agent', agentAttributed: true })
  opening.resolve({
    nativeLabel: 'native-browser',
    url,
    title: 'Same',
    isLoading: false,
  })

  await vi.waitFor(() => {
    expect(reloadEmbeddedBrowser).toHaveBeenCalledWith(options.label, {
      source: 'agent',
      agentAttributed: true,
    })
  })
  expect(runtime.pendingOpenContext).toBeNull()
})

function pageState(
  url: string,
  overrides: Partial<EmbeddedBrowserPageState> = {}
): EmbeddedBrowserPageState {
  return {
    nativeLabel: 'native-browser',
    url,
    title: null,
    isLoading: false,
    ...overrides,
  }
}

function openRequestFor(url: string, options: BrowserSessionOptions): EmbeddedBrowserOpenRequest {
  return {
    id: 'agent-open-1',
    url,
    label: options.label,
    baseLabel: options.label,
    source: 'agent',
    agentAttributed: true,
    disposition: 'current-tab',
    targetLabel: options.label,
  }
}

test('defers a user navigation until the pending agent bridge open settles', async () => {
  const { model, runtime, options, navigation } = createNavigationModel()
  const agentUrl = normalizeBrowserUrl('https://agent.example.test')!
  const userUrl = normalizeBrowserUrl('https://user.example.test')!
  const opening = Promise.withResolvers<EmbeddedBrowserPageState>()
  const openStarted = Promise.withResolvers<void>()
  vi.mocked(openEmbeddedBrowser).mockImplementationOnce(() => {
    openStarted.resolve()
    return opening.promise
  })
  vi.mocked(readEmbeddedBrowserPageState)
    .mockResolvedValueOnce(pageState(agentUrl, { title: 'Agent' }))
    .mockResolvedValue(pageState(userUrl, { title: 'User' }))

  options.openRequest = openRequestFor(agentUrl, options)
  navigation.consumeOpenRequest()
  navigation.ensureNativeBrowser()
  await openStarted.promise
  opening.resolve(pageState('about:blank', { isLoading: true }))
  await vi.waitFor(() => expect(runtime.pendingBridgeOpenNavigation).toBe(true))
  expect(runtime.nativeBrowserOpen).toBe(true)

  vi.mocked(navigateEmbeddedBrowser).mockClear()
  navigation.openBrowserUrl(userUrl)
  expect(navigateEmbeddedBrowser).not.toHaveBeenCalled()
  expect(runtime.pendingNavigationUrl).toBe(userUrl)

  await navigation.refreshPageState()
  await vi.waitFor(() => {
    expect(navigateEmbeddedBrowser).toHaveBeenCalledWith(userUrl, options.label, undefined)
  })
  await vi.waitFor(() => {
    expect(runtime.pendingBridgeOpenNavigation).toBe(false)
    expect(runtime.pendingNavigationUrl).toBeNull()
    expect(model.state.currentUrl).toBe(userUrl)
  })
})

test('preserves a user navigation submitted while the agent host is still opening', async () => {
  const { runtime, options, navigation } = createNavigationModel()
  const agentUrl = normalizeBrowserUrl('https://agent.example.test')!
  const userUrl = normalizeBrowserUrl('https://user.example.test')!
  const opening = Promise.withResolvers<EmbeddedBrowserPageState>()
  const openStarted = Promise.withResolvers<void>()
  vi.mocked(openEmbeddedBrowser).mockImplementationOnce(() => {
    openStarted.resolve()
    return opening.promise
  })
  vi.mocked(readEmbeddedBrowserPageState).mockResolvedValue(pageState(agentUrl))

  options.openRequest = openRequestFor(agentUrl, options)
  navigation.consumeOpenRequest()
  navigation.ensureNativeBrowser()
  await openStarted.promise
  navigation.openBrowserUrl(userUrl)
  opening.resolve(pageState('about:blank', { isLoading: true }))
  await vi.waitFor(() => expect(runtime.pendingBridgeOpenNavigation).toBe(true))
  expect(runtime.pendingNavigationUrl).toBe(userUrl)

  vi.mocked(navigateEmbeddedBrowser).mockClear()
  await navigation.refreshPageState()
  await vi.waitFor(() => {
    expect(navigateEmbeddedBrowser).toHaveBeenCalledWith(userUrl, options.label, undefined)
    expect(runtime.pendingBridgeOpenNavigation).toBe(false)
    expect(runtime.pendingNavigationUrl).toBeNull()
  })
})

test('navigates to the deferred user URL when the agent bridge open fails', async () => {
  const { runtime, options, navigation } = createNavigationModel()
  const agentUrl = normalizeBrowserUrl('https://agent.example.test')!
  const userUrl = normalizeBrowserUrl('https://user.example.test')!
  vi.mocked(openEmbeddedBrowser).mockResolvedValue(pageState('about:blank', { isLoading: true }))
  vi.mocked(readEmbeddedBrowserPageState).mockResolvedValue(
    pageState(agentUrl, {
      navigationError: { code: -2, message: 'Failed to load', url: agentUrl },
    })
  )

  options.openRequest = openRequestFor(agentUrl, options)
  navigation.consumeOpenRequest()
  navigation.ensureNativeBrowser()
  await vi.waitFor(() => expect(runtime.pendingBridgeOpenNavigation).toBe(true))

  vi.mocked(navigateEmbeddedBrowser).mockClear()
  navigation.openBrowserUrl(userUrl)
  await navigation.refreshPageState()
  await vi.waitFor(() => {
    expect(navigateEmbeddedBrowser).toHaveBeenCalledWith(userUrl, options.label, undefined)
  })
})
