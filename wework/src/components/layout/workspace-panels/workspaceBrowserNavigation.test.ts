import { expect, test, vi } from 'vitest'
import { normalizeBrowserUrl } from '@/lib/browser-url'
import {
  navigateEmbeddedBrowser,
  openEmbeddedBrowser,
  readEmbeddedBrowserPageState,
  reloadEmbeddedBrowser,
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
    activePageUrl: null,
    internalExtensionPage: false,
    dom: { host: null, addressInput: null },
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
  return { model, runtime, options, navigation: createBrowserNavigation(model) }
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
