import { expect, test, vi } from 'vitest'
import { normalizeBrowserUrl } from '@/lib/browser-url'
import {
  navigateEmbeddedBrowser,
  openEmbeddedBrowser,
  readEmbeddedBrowserPageState,
  reloadEmbeddedBrowser,
  type EmbeddedBrowserOpenRequest,
  type EmbeddedBrowserPageState,
} from '@/lib/embedded-browser'
import { createBrowserNavigation } from './workspaceBrowserNavigation'
import {
  createBrowserSessionInitial,
  type BrowserSessionModel,
  type BrowserSessionOptions,
} from './workspaceBrowserSessionTypes'

vi.mock('@/lib/embedded-browser', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/embedded-browser')>()),
  openEmbeddedBrowser: vi.fn(),
  navigateEmbeddedBrowser: vi.fn(async () => undefined),
  readEmbeddedBrowserPageState: vi.fn(),
  reloadEmbeddedBrowser: vi.fn(async () => undefined),
  setEmbeddedBrowserBounds: vi.fn(async () => undefined),
}))

vi.mock('@/telemetry/client', () => ({ track: vi.fn() }))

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
