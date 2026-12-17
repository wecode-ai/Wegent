import { act, cleanup, fireEvent, renderHook } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import {
  CONVERSATION_FIND_OPENED_EVENT,
  EMBEDDED_BROWSER_FIND_OPENED_EVENT,
  type EmbeddedBrowserPageState,
} from '@/lib/embedded-browser'
import { createBrowserActions } from '@/components/layout/workspace-panels/workspaceBrowserActions'
import {
  createBrowserSessionInitial,
  type BrowserSessionModel,
  type BrowserSessionOptions,
} from '@/components/layout/workspace-panels/workspaceBrowserSessionTypes'
import { createWorkspaceBrowserSession } from '@/components/layout/workspace-panels/workspaceBrowserSession'
import { TOGGLE_SIDE_PANEL_COMMAND, setActiveKeybindings } from '@/lib/keybindings'
import { useConversationFind } from './useConversationFind'

vi.mock('@/lib/platform', () => ({ getPlatform: () => 'mac' }))
vi.mock('@/lib/runtime-environment', () => ({
  isElectronRuntime: () => true,
  isDesktopRuntime: () => true,
  getDesktopWindowLabel: () => 'main',
}))
const desktopHost = vi.hoisted(() => ({
  invoke: vi.fn<(command: string, payload?: unknown) => Promise<unknown>>(
    () => new Promise(() => {})
  ),
  subscribe: vi.fn(() => () => {}),
}))
vi.mock('@/api/dsh/desktopHost', () => ({
  invokeDesktopHost: desktopHost.invoke,
  subscribeDesktopHostEvents: desktopHost.subscribe,
}))
const props = { conversationKey: 'a', messages: [], loading: false }
function inputIn(tag = 'div') {
  const parent = document.createElement(tag)
  parent.dataset.keyboardFixture = ''
  const input = document.createElement('input')
  parent.append(input)
  document.body.append(parent)
  return { parent, input }
}
afterEach(() => {
  cleanup()
  document.querySelectorAll('[data-keyboard-fixture]').forEach(node => node.remove())
  vi.restoreAllMocks()
})

test('native open dialogs retain their own Cmd+F and Escape events', () => {
  const { result } = renderHook(() => useConversationFind(props, true))
  const { parent, input } = inputIn('dialog')
  parent.setAttribute('open', '')
  const command = new KeyboardEvent('keydown', {
    key: 'f',
    metaKey: true,
    bubbles: true,
    cancelable: true,
  })
  fireEvent(input, command)
  expect(command.defaultPrevented).toBe(false)
  expect(result.current.open).toBe(false)
  act(() => {
    fireEvent.keyDown(window, { key: 'f', metaKey: true })
  })
  expect(result.current.open).toBe(true)
  const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
  fireEvent(input, escape)
  expect(escape.defaultPrevented).toBe(false)
  expect(result.current.open).toBe(true)
})

test.each([
  'cm-editor',
  'xterm',
  'data-editor-search-surface',
  'data-pierre-editor-surface',
  'workspace-browser-find-bar',
  'dialog-role',
])('preserves search ownership for %s', surface => {
  const { result } = renderHook(() => useConversationFind(props, true))
  const { parent, input } = inputIn()
  if (surface === 'cm-editor' || surface === 'xterm') parent.className = surface
  else if (surface === 'dialog-role') parent.setAttribute('role', 'dialog')
  else if (surface === 'workspace-browser-find-bar') parent.dataset.testid = surface
  else parent.setAttribute(surface, '')
  fireEvent.keyDown(input, { key: 'f', metaKey: true })
  expect(result.current.open).toBe(false)
})

test('IME and previously consumed shortcuts do not open find', () => {
  const { result } = renderHook(() => useConversationFind(props, true))
  fireEvent.keyDown(window, { key: 'f', metaKey: true, isComposing: true })
  expect(result.current.open).toBe(false)
  const event = new KeyboardEvent('keydown', { key: 'f', metaKey: true, cancelable: true })
  event.preventDefault()
  fireEvent(window, event)
  expect(result.current.open).toBe(false)
})

test('repeated Cmd+F retains the original focus owner and closing restores it', () => {
  const { result } = renderHook(() => useConversationFind(props, true))
  const opener = inputIn().input
  const search = inputIn().input
  opener.focus()
  fireEvent.keyDown(opener, { key: 'f', metaKey: true })
  search.focus()
  fireEvent.keyDown(search, { key: 'f', metaKey: true })
  expect(result.current.focusRequest).toBe(2)
  act(() => result.current.close())
  expect(opener).toHaveFocus()
})

test('conversation changes do not restore a previous conversation focus owner', () => {
  const { result, rerender } = renderHook(
    ({ conversationKey }) => useConversationFind({ ...props, conversationKey }, true),
    {
      initialProps: { conversationKey: 'a' },
    }
  )
  const old = inputIn().input
  const current = inputIn().input
  old.focus()
  fireEvent.keyDown(old, { key: 'f', metaKey: true })
  rerender({ conversationKey: 'b' })
  current.focus()
  act(() => result.current.close())
  expect(current).toHaveFocus()
})

test('inactive panes ignore shortcuts and unmount releases the keyboard binding', () => {
  const add = vi.spyOn(window, 'addEventListener')
  const remove = vi.spyOn(window, 'removeEventListener')
  const { result, rerender, unmount } = renderHook(
    ({ active }) => useConversationFind(props, active),
    { initialProps: { active: false } }
  )
  fireEvent.keyDown(window, { key: 'f', metaKey: true })
  expect(result.current.open).toBe(false)
  rerender({ active: true })
  fireEvent.keyDown(window, { key: 'f', metaKey: true })
  expect(result.current.open).toBe(true)
  const handler = add.mock.calls.find(([event]) => event === 'keydown')?.[1]
  expect(handler).toBeDefined()
  unmount()
  expect(
    remove.mock.calls.some(([event, listener]) => event === 'keydown' && listener === handler)
  ).toBe(true)
  const after = new KeyboardEvent('keydown', { key: 'f', metaKey: true, cancelable: true })
  fireEvent(window, after)
  expect(after.defaultPrevented).toBe(false)
})

test('Cmd+G and Shift+Cmd+G step between matches while find is open', () => {
  const messages = [
    { id: 'm1', role: 'user' as const, content: 'needle one', createdAt: '2026-01-01T00:00:00Z' },
    {
      id: 'm2',
      role: 'assistant' as const,
      content: 'needle two',
      createdAt: '2026-01-01T00:00:01Z',
    },
  ]
  const { result } = renderHook(() =>
    useConversationFind({ conversationKey: 'a', messages, loading: false }, true)
  )
  act(() => {
    fireEvent.keyDown(window, { key: 'f', metaKey: true })
  })
  act(() => {
    result.current.changeQuery('needle')
  })
  act(() => {
    result.current.submit(1)
  })
  expect(result.current.result).toEqual({ matches: 2, active: 1, isCapped: false })
  act(() => {
    fireEvent.keyDown(window, { key: 'g', metaKey: true })
  })
  expect(result.current.result.active).toBe(2)
  act(() => {
    fireEvent.keyDown(window, { key: 'g', metaKey: true, shiftKey: true })
  })
  expect(result.current.result.active).toBe(1)
})

test('Cmd+F follows focus between conversation and open browser panel without closing browser', () => {
  const browserPanel = document.createElement('div')
  browserPanel.dataset.keyboardFixture = ''
  browserPanel.dataset.testid = 'workspace-browser-panel'
  const browserInput = document.createElement('input')
  browserPanel.append(browserInput)
  document.body.append(browserPanel)

  const conversationArea = document.createElement('div')
  conversationArea.dataset.keyboardFixture = ''
  const conversationMessage = document.createElement('p')
  conversationMessage.textContent = 'assistant reply'
  const conversationInput = document.createElement('input')
  conversationArea.append(conversationMessage, conversationInput)
  document.body.append(conversationArea)

  const options: BrowserSessionOptions = {
    active: true,
    expanded: false,
    hideToolbar: false,
    label: 'workspace-browser-collaboration-1',
    browserTabId: 'workspace-browser-collaboration-1',
    openRequest: { id: 1, url: 'https://example.com', source: 'user' },
    codeCommentCount: 0,
    codeCommentContexts: [],
    geometry: null,
    t: ((key: string) => key) as BrowserSessionOptions['t'],
  }
  const initial = createBrowserSessionInitial(options)
  let browserState = {
    ...initial.state,
    currentUrl: 'https://example.com',
    pageUrl: 'https://example.com',
  }
  const model = {
    get state() {
      return browserState
    },
    options,
    runtime: initial.runtime,
    dom: { panel: browserPanel, host: null, addressInput: browserInput },
    observed: true,
    electronRuntime: true,
    embeddedBrowserAvailable: true,
    get activePageUrl() {
      return browserState.pageUrl ?? browserState.currentUrl
    },
    internalExtensionPage: false,
    embeddedBrowserOccluded: false,
    pendingCommentContextCount: 0,
    hasQueuedTweaks: false,
    originalViewEnabled: false,
    get canUsePageFind() {
      return Boolean(browserState.pageUrl ?? browserState.currentUrl)
    },
    set(key: keyof typeof browserState, update: unknown) {
      const value =
        typeof update === 'function'
          ? (update as (current: unknown) => unknown)(browserState[key])
          : update
      browserState = { ...browserState, [key]: value }
    },
    dispatchOcclusion: vi.fn(),
  } as unknown as BrowserSessionModel
  const browserActions = createBrowserActions(model)
  ;(model as unknown as { actions: typeof browserActions }).actions = browserActions

  const { result } = renderHook(() => useConversationFind(props, true))

  document.addEventListener('pointerdown', browserActions.handleDocumentPointerOrFocus, {
    capture: true,
  })
  document.addEventListener('focusin', browserActions.handleDocumentPointerOrFocus, {
    capture: true,
  })
  window.addEventListener(
    CONVERSATION_FIND_OPENED_EVENT,
    browserActions.handleConversationFindOpened
  )
  window.addEventListener('keydown', browserActions.handleWindowKeyDown, { capture: true })
  try {
    // 1. A focused browser panel owns Cmd+F.
    browserInput.focus()
    fireEvent.pointerDown(browserInput)
    act(() => {
      fireEvent.keyDown(window, { key: 'f', metaKey: true })
    })
    expect(browserState.findOpen).toBe(true)
    expect(browserState.findFocusRequest).toBe(1)
    expect(result.current.open).toBe(false)

    // 2. Clicking a non-focusable message on the conversation page yields Cmd+F back to conversation
    //    search and dismisses the browser find bar while the browser stays open.
    browserInput.blur()
    act(() => {
      fireEvent.pointerDown(conversationMessage)
      fireEvent.keyDown(conversationMessage, { key: 'f', metaKey: true })
    })
    expect(result.current.open).toBe(true)
    expect(browserState.findOpen).toBe(false)

    // 3. Clicking back into the browser panel reclaims Cmd+F for browser find and dismisses
    //    conversation find without stealing focus back to the conversation.
    conversationInput.focus()
    act(() => {
      fireEvent.pointerDown(browserInput)
      browserInput.focus()
      fireEvent.keyDown(browserInput, { key: 'f', metaKey: true })
    })
    expect(browserState.findOpen).toBe(true)
    expect(browserState.findFocusRequest).toBe(2)
    expect(result.current.open).toBe(false)
    expect(browserInput).toHaveFocus()

    // 4. Expanded full-width browser always owns Cmd+F even after an outside pointerdown.
    options.expanded = true
    act(() => {
      fireEvent.pointerDown(conversationMessage)
      fireEvent.keyDown(conversationMessage, { key: 'f', metaKey: true })
    })
    expect(browserState.findOpen).toBe(true)
    expect(browserState.findFocusRequest).toBe(3)
    expect(result.current.open).toBe(false)

    // 5. Escape closes browser find.
    act(() => {
      fireEvent.keyDown(window, { key: 'Escape' })
    })
    expect(browserState.findOpen).toBe(false)
  } finally {
    document.removeEventListener('pointerdown', browserActions.handleDocumentPointerOrFocus, {
      capture: true,
    })
    document.removeEventListener('focusin', browserActions.handleDocumentPointerOrFocus, {
      capture: true,
    })
    window.removeEventListener(
      CONVERSATION_FIND_OPENED_EVENT,
      browserActions.handleConversationFindOpened
    )
    window.removeEventListener('keydown', browserActions.handleWindowKeyDown, { capture: true })
  }

  // Direct browser-find event still dismisses conversation find without stealing focus.
  conversationInput.focus()
  act(() => {
    fireEvent.keyDown(conversationInput, { key: 'f', metaKey: true })
  })
  expect(result.current.open).toBe(true)
  browserInput.focus()
  act(() => {
    window.dispatchEvent(new CustomEvent(EMBEDDED_BROWSER_FIND_OPENED_EVENT))
  })
  expect(result.current.open).toBe(false)
  expect(browserInput).toHaveFocus()
})

test('Cmd+F in another browser find bar stays with its owner when this browser is expanded', () => {
  const browserPanel = document.createElement('div')
  browserPanel.dataset.keyboardFixture = ''
  const findBar = document.createElement('div')
  findBar.dataset.keyboardFixture = ''
  findBar.dataset.testid = 'workspace-browser-find-bar'
  findBar.dataset.browserFindOwner = 'browser-owner'
  const findInput = document.createElement('input')
  findBar.append(findInput)
  document.body.append(browserPanel, findBar)

  const options: BrowserSessionOptions = {
    active: true,
    expanded: true,
    hideToolbar: false,
    label: 'browser-other',
    browserTabId: 'browser-other',
    openRequest: null,
    codeCommentCount: 0,
    codeCommentContexts: [],
    geometry: null,
    t: ((key: string) => key) as BrowserSessionOptions['t'],
  }
  const initial = createBrowserSessionInitial(options)
  let browserState = {
    ...initial.state,
    currentUrl: 'https://example.com',
    pageUrl: 'https://example.com',
  }
  const model = {
    get state() {
      return browserState
    },
    options,
    runtime: initial.runtime,
    dom: { panel: browserPanel, host: null, addressInput: null },
    observed: true,
    electronRuntime: true,
    embeddedBrowserAvailable: true,
    get activePageUrl() {
      return browserState.pageUrl ?? browserState.currentUrl
    },
    internalExtensionPage: false,
    embeddedBrowserOccluded: false,
    pendingCommentContextCount: 0,
    hasQueuedTweaks: false,
    originalViewEnabled: false,
    get canUsePageFind() {
      return Boolean(browserState.pageUrl ?? browserState.currentUrl)
    },
    set(key: keyof typeof browserState, update: unknown) {
      const value =
        typeof update === 'function'
          ? (update as (current: unknown) => unknown)(browserState[key])
          : update
      browserState = { ...browserState, [key]: value }
    },
    dispatchOcclusion: vi.fn(),
  } as unknown as BrowserSessionModel
  const browserActions = createBrowserActions(model)
  ;(model as unknown as { actions: typeof browserActions }).actions = browserActions
  window.addEventListener('keydown', browserActions.handleWindowKeyDown, { capture: true })
  try {
    const event = new KeyboardEvent('keydown', {
      key: 'f',
      metaKey: true,
      bubbles: true,
      cancelable: true,
    })
    findInput.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(false)
    expect(browserState.findOpen).toBe(false)
  } finally {
    window.removeEventListener('keydown', browserActions.handleWindowKeyDown, { capture: true })
  }
})

test('background navigation and panel reactivation do not steal Cmd+F from the conversation', async () => {
  const browserPanel = document.createElement('div')
  browserPanel.dataset.keyboardFixture = ''
  const browserHost = document.createElement('div')
  const browserInput = document.createElement('input')
  browserPanel.append(browserHost, browserInput)
  document.body.append(browserPanel)
  const conversationInput = document.createElement('input')
  conversationInput.dataset.keyboardFixture = ''
  browserHost.getBoundingClientRect = () =>
    ({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 800,
      bottom: 600,
      width: 800,
      height: 600,
      toJSON: () => ({}),
    }) as DOMRect
  document.body.append(conversationInput)
  const requestedPage: EmbeddedBrowserPageState = {
    nativeLabel: 'browser-focus-regression',
    title: 'Next',
    url: 'https://example.com/next',
    isLoading: false,
  }
  let browserOpenResolved = false
  let resolveBrowserOpen: ((page: EmbeddedBrowserPageState) => void) | undefined
  desktopHost.invoke.mockImplementation((command: string) => {
    if (command === 'browser.open') {
      return new Promise(resolve => {
        resolveBrowserOpen = resolve as (page: EmbeddedBrowserPageState) => void
      })
    }
    if (command === 'browser.navigate') return Promise.resolve(undefined)
    if (command === 'browser.pageState' && browserOpenResolved)
      return Promise.resolve(requestedPage)
    return new Promise(() => {})
  })

  const options: BrowserSessionOptions = {
    active: true,
    expanded: false,
    hideToolbar: false,
    label: 'browser-focus-regression',
    browserTabId: 'browser:focus-regression',
    openRequest: null,
    codeCommentCount: 0,
    codeCommentContexts: [],
    geometry: null,
    t: ((key: string) => key) as BrowserSessionOptions['t'],
  }
  const session = createWorkspaceBrowserSession(options, {
    panel: browserPanel,
    host: browserHost,
    addressInput: null,
  })
  const { result } = renderHook(() =>
    useConversationFind({ conversationKey: 'focus-regression', messages: [], loading: false }, true)
  )
  let unsubscribe = session.observe(options).subscribe(() => {})
  const flush = () =>
    act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
  document.addEventListener('pointerdown', session.actions.handleDocumentPointerOrFocus, {
    capture: true,
  })
  document.addEventListener('focusin', session.actions.handleDocumentPointerOrFocus, {
    capture: true,
  })
  window.addEventListener('keydown', session.actions.handleWindowKeyDown, { capture: true })
  window.addEventListener(
    CONVERSATION_FIND_OPENED_EVENT,
    session.actions.handleConversationFindOpened
  )
  window.addEventListener(
    EMBEDDED_BROWSER_FIND_OPENED_EVENT,
    session.actions.handleBrowserFindOpened
  )
  try {
    await flush()
    conversationInput.focus()
    fireEvent.pointerDown(conversationInput)

    // The first page URL arrives while the conversation remains focused.
    session.set('currentUrl', 'https://example.com')
    await flush()
    expect(conversationInput).toHaveFocus()
    fireEvent.keyDown(conversationInput, { key: 'f', metaKey: true })
    expect(session.getSnapshot().findOpen).toBe(false)
    expect(result.current.open).toBe(true)

    // Collapsing and reopening the right panel preserves conversation ownership.
    fireEvent.keyDown(conversationInput, { key: 'Escape' })
    conversationInput.focus()
    const hideUnsubscribe = session.observe({ ...options, active: false }).subscribe(() => {})
    unsubscribe()
    unsubscribe = hideUnsubscribe
    await flush()
    const showUnsubscribe = session.observe({ ...options, active: true }).subscribe(() => {})
    unsubscribe()
    unsubscribe = showUnsubscribe
    await flush()
    expect(conversationInput).toHaveFocus()
    fireEvent.keyDown(conversationInput, { key: 'f', metaKey: true })
    expect(session.getSnapshot().findOpen).toBe(false)
    expect(result.current.open).toBe(true)

    // A non-agent open request arriving asynchronously does not claim find while
    // the conversation input still holds focus.
    fireEvent.keyDown(conversationInput, { key: 'Escape' })
    conversationInput.focus()
    const requestUnsubscribe = session
      .observe({
        ...options,
        openRequest: {
          id: 'async-user-request',
          url: 'https://example.com/next',
          baseLabel: 'browser-focus-regression',
          source: 'user',
          disposition: 'current-tab',
          label: 'browser-focus-regression',
          targetLabel: 'browser-focus-regression',
        },
      })
      .subscribe(() => {})
    unsubscribe()
    unsubscribe = requestUnsubscribe
    await flush()
    expect(resolveBrowserOpen).toBeTypeOf('function')
    browserOpenResolved = true
    await act(async () => {
      resolveBrowserOpen!(requestedPage)
    })
    await flush()
    await flush()
    expect(session.getSnapshot().currentUrl).toBe('https://example.com/next')
    expect(session.getSnapshot().pageUrl).toBe('https://example.com/next')
    expect(session.getSnapshot().status).toBe('ready')
    expect(conversationInput).toHaveFocus()
    fireEvent.keyDown(conversationInput, { key: 'f', metaKey: true })
    expect(session.getSnapshot().findOpen).toBe(false)
    expect(result.current.open).toBe(true)

    fireEvent.keyDown(conversationInput, { key: 'Escape' })
    // Focusing the browser surface gives Cmd+F back to browser find.
    fireEvent.pointerDown(browserInput)
    browserInput.focus()
    fireEvent.keyDown(browserInput, { key: 'f', metaKey: true })
    expect(session.getSnapshot().findOpen).toBe(true)
    expect(result.current.open).toBe(false)
  } finally {
    unsubscribe()
    await flush()
    document.removeEventListener('pointerdown', session.actions.handleDocumentPointerOrFocus, {
      capture: true,
    })
    document.removeEventListener('focusin', session.actions.handleDocumentPointerOrFocus, {
      capture: true,
    })
    window.removeEventListener('keydown', session.actions.handleWindowKeyDown, { capture: true })
    window.removeEventListener(
      CONVERSATION_FIND_OPENED_EVENT,
      session.actions.handleConversationFindOpened
    )
    window.removeEventListener(
      EMBEDDED_BROWSER_FIND_OPENED_EVENT,
      session.actions.handleBrowserFindOpened
    )
  }
})

test('hidden conversation dismisses find when browser find opens while panel is expanded', () => {
  const { result, rerender } = renderHook(({ active }) => useConversationFind(props, active), {
    initialProps: { active: true },
  })
  act(() => {
    fireEvent.keyDown(window, { key: 'f', metaKey: true })
  })
  expect(result.current.open).toBe(true)

  // Expanding the browser panel deactivates the conversation surface temporarily.
  rerender({ active: false })
  act(() => {
    window.dispatchEvent(
      new CustomEvent(EMBEDDED_BROWSER_FIND_OPENED_EVENT, { detail: { label: 'browser-tab-1' } })
    )
  })
  rerender({ active: true })
  expect(result.current.open).toBe(false)
})

test('agent browser opens do not hijack Cmd+F and sibling browser find or menu Escape behave cleanly', () => {
  const browserPanel = document.createElement('div')
  browserPanel.dataset.keyboardFixture = ''
  const menu = document.createElement('div')
  menu.setAttribute('role', 'menu')
  const menuItem = document.createElement('button')
  menu.append(menuItem)
  browserPanel.append(menu)
  document.body.append(browserPanel)

  const options: BrowserSessionOptions = {
    active: true,
    expanded: false,
    hideToolbar: false,
    label: 'browser-tab-a',
    browserTabId: 'browser-tab-a',
    openRequest: { id: 1, url: 'https://example.com', source: 'agent' },
    codeCommentCount: 0,
    codeCommentContexts: [],
    geometry: null,
    t: ((key: string) => key) as BrowserSessionOptions['t'],
  }
  const initial = createBrowserSessionInitial(options)
  expect(initial.runtime.findFocusOwned).toBe(false)

  let browserState = {
    ...initial.state,
    currentUrl: 'https://example.com',
    pageUrl: 'https://example.com',
  }
  const model = {
    get state() {
      return browserState
    },
    options,
    runtime: initial.runtime,
    dom: { panel: browserPanel, host: null, addressInput: null },
    observed: true,
    electronRuntime: true,
    embeddedBrowserAvailable: true,
    get activePageUrl() {
      return browserState.pageUrl ?? browserState.currentUrl
    },
    internalExtensionPage: false,
    embeddedBrowserOccluded: false,
    pendingCommentContextCount: 0,
    hasQueuedTweaks: false,
    originalViewEnabled: false,
    get canUsePageFind() {
      return Boolean(browserState.pageUrl ?? browserState.currentUrl)
    },
    set(key: keyof typeof browserState, update: unknown) {
      const value =
        typeof update === 'function'
          ? (update as (current: unknown) => unknown)(browserState[key])
          : update
      browserState = { ...browserState, [key]: value }
    },
    dispatchOcclusion: vi.fn(),
  } as unknown as BrowserSessionModel
  const browserActions = createBrowserActions(model)
  ;(model as unknown as { actions: typeof browserActions }).actions = browserActions

  window.addEventListener('keydown', browserActions.handleWindowKeyDown, { capture: true })
  window.addEventListener(
    EMBEDDED_BROWSER_FIND_OPENED_EVENT,
    browserActions.handleBrowserFindOpened
  )
  try {
    // Agent-initiated browser panel does not steal Cmd+F before user interacts with it.
    fireEvent.keyDown(window, { key: 'f', metaKey: true })
    expect(browserState.findOpen).toBe(false)

    // Opening find directly on tab A keeps tab A open, ignores Escape from an open menu,
    // and closes when sibling tab B opens find.
    browserActions.openFindBar()
    expect(browserState.findOpen).toBe(true)

    const menuEscape = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    })
    fireEvent(menuItem, menuEscape)
    expect(menuEscape.defaultPrevented).toBe(false)
    expect(browserState.findOpen).toBe(true)

    window.dispatchEvent(
      new CustomEvent(EMBEDDED_BROWSER_FIND_OPENED_EVENT, { detail: { label: 'browser-tab-b' } })
    )
    expect(browserState.findOpen).toBe(false)
  } finally {
    window.removeEventListener('keydown', browserActions.handleWindowKeyDown, { capture: true })
    window.removeEventListener(
      EMBEDDED_BROWSER_FIND_OPENED_EVENT,
      browserActions.handleBrowserFindOpened
    )
  }
})

test('inactive split-pane browser does not hijack Cmd+F or Escape from the active split pane', () => {
  const root = document.createElement('div')
  root.dataset.keyboardFixture = ''
  const inactivePane = document.createElement('div')
  inactivePane.setAttribute('data-active-workbench-pane', 'false')
  const inactiveBrowserPanel = document.createElement('div')
  inactivePane.append(inactiveBrowserPanel)
  const activePane = document.createElement('div')
  activePane.setAttribute('data-active-workbench-pane', 'true')
  const activePaneComposer = document.createElement('textarea')
  activePane.append(activePaneComposer)
  root.append(inactivePane, activePane)
  document.body.append(root)

  const options: BrowserSessionOptions = {
    active: true,
    expanded: true,
    hideToolbar: false,
    label: 'browser-inactive-pane',
    browserTabId: 'browser-inactive-pane',
    openRequest: null,
    codeCommentCount: 0,
    codeCommentContexts: [],
    geometry: null,
    t: ((key: string) => key) as BrowserSessionOptions['t'],
  }
  const initial = createBrowserSessionInitial(options)
  initial.runtime.findFocusOwned = true
  let browserState = {
    ...initial.state,
    currentUrl: 'https://example.com',
    pageUrl: 'https://example.com',
  }
  const model = {
    get state() {
      return browserState
    },
    options,
    runtime: initial.runtime,
    dom: { panel: inactiveBrowserPanel, host: null, addressInput: null },
    observed: true,
    electronRuntime: true,
    embeddedBrowserAvailable: true,
    get activePageUrl() {
      return browserState.pageUrl ?? browserState.currentUrl
    },
    internalExtensionPage: false,
    embeddedBrowserOccluded: false,
    pendingCommentContextCount: 0,
    hasQueuedTweaks: false,
    originalViewEnabled: false,
    get canUsePageFind() {
      return Boolean(browserState.pageUrl ?? browserState.currentUrl)
    },
    set(key: keyof typeof browserState, update: unknown) {
      const value =
        typeof update === 'function'
          ? (update as (current: unknown) => unknown)(browserState[key])
          : update
      browserState = { ...browserState, [key]: value }
    },
    dispatchOcclusion: vi.fn(),
  } as unknown as BrowserSessionModel
  const browserActions = createBrowserActions(model)
  ;(model as unknown as { actions: typeof browserActions }).actions = browserActions

  window.addEventListener('keydown', browserActions.handleWindowKeyDown, { capture: true })
  try {
    activePaneComposer.focus()
    const findEvent = new KeyboardEvent('keydown', {
      key: 'f',
      metaKey: true,
      bubbles: true,
      cancelable: true,
    })
    fireEvent(activePaneComposer, findEvent)
    expect(findEvent.defaultPrevented).toBe(false)
    expect(browserState.findOpen).toBe(false)

    // Even if the inactive pane still had a find bar open, Escape in the active pane must not be hijacked.
    browserState = { ...browserState, findOpen: true }
    const escapeEvent = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    })
    fireEvent(activePaneComposer, escapeEvent)
    expect(escapeEvent.defaultPrevented).toBe(false)
    expect(browserState.findOpen).toBe(true)
  } finally {
    window.removeEventListener('keydown', browserActions.handleWindowKeyDown, { capture: true })
  }
})

test('Cmd+F routes to the focused conversation surface and dismisses the other', () => {
  const main = inputIn()
  main.parent.setAttribute('data-conversation-find-surface', '')
  const side = inputIn()
  side.parent.setAttribute('data-conversation-find-surface', '')
  const mainSurface = { current: main.parent as HTMLElement | null }
  const sideSurface = { current: side.parent as HTMLElement | null }
  const mainHook = renderHook(() =>
    useConversationFind(
      {
        conversationKey: 'main-surface',
        messages: [],
        loading: false,
        findSurfaceRef: mainSurface,
      },
      true
    )
  )
  const sideHook = renderHook(() =>
    useConversationFind(
      {
        conversationKey: 'side-surface',
        messages: [],
        loading: false,
        findSurfaceRef: sideSurface,
      },
      true
    )
  )

  side.input.focus()
  fireEvent.keyDown(side.input, { key: 'f', metaKey: true })
  expect(sideHook.result.current.open).toBe(true)
  expect(mainHook.result.current.open).toBe(false)

  main.input.focus()
  fireEvent.keyDown(main.input, { key: 'f', metaKey: true })
  expect(mainHook.result.current.open).toBe(true)
  expect(sideHook.result.current.open).toBe(false)
})

test('configured toggleSidePanel shortcut takes precedence over browser find', () => {
  setActiveKeybindings([{ command: TOGGLE_SIDE_PANEL_COMMAND, key: 'Command+F' }])
  const panel = document.createElement('div')
  panel.dataset.keyboardFixture = ''
  const input = document.createElement('input')
  panel.append(input)
  document.body.append(panel)
  const openFindBar = vi.fn()
  const model = {
    observed: true,
    options: {
      active: true,
      expanded: false,
      label: 'browser-shortcut',
      browserTabId: 'browser-shortcut',
      openRequest: null,
      codeCommentCount: 0,
      codeCommentContexts: [],
      geometry: null,
      t: (key: string) => key,
    },
    state: { findOpen: false, annotationMode: false },
    runtime: { findFocusOwned: true },
    dom: { panel, host: null, addressInput: null },
    canUsePageFind: true,
    embeddedBrowserAvailable: true,
    internalExtensionPage: false,
    actions: { openFindBar, stepFind: vi.fn(), closeFindBar: vi.fn() },
  } as unknown as BrowserSessionModel
  const browserActions = createBrowserActions(model)
  window.addEventListener('keydown', browserActions.handleWindowKeyDown, { capture: true })
  try {
    const event = new KeyboardEvent('keydown', {
      key: 'f',
      metaKey: true,
      bubbles: true,
      cancelable: true,
    })
    fireEvent(input, event)
    expect(event.defaultPrevented).toBe(false)
    expect(openFindBar).not.toHaveBeenCalled()
  } finally {
    window.removeEventListener('keydown', browserActions.handleWindowKeyDown, { capture: true })
    setActiveKeybindings([])
  }
})
