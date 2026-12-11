import { act, cleanup, render as renderView, screen, waitFor } from '@testing-library/react'
import { createContext, createRef, useContext, useImperativeHandle, useState } from 'react'
import { useWindowEvent } from '@wegent/collaboration/dom-events'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { WorkspaceTabsProvider } from '@/features/workspace-tabs/WorkspaceTabsContext'
import {
  useWorkspaceTabs,
  type WorkspaceTabsContextValue,
} from '@/features/workspace-tabs/workspaceTabsContextValue'
import type { WorkspaceTab } from '@/features/workspace-tabs/workspaceTabs'
import { createWeworkSchemeService } from './weworkSchemeService'
import i18n from '@/i18n'
import { openWeworkScheme } from './schemeEvents'
import {
  parseWeworkScheme,
  weworkInteractionScheme,
  weworkAssistantMessageScheme,
  weworkDestinationRoute,
} from './scheme'
import {
  CloudConnectionContext,
  type CloudConnectionContextValue,
} from '@/features/cloud-connection/CloudConnectionContext'

vi.mock('@/lib/runtime-environment', () => ({ isElectronRuntime: () => false }))

interface TabReadPort {
  tabs: WorkspaceTabsContextValue
  connection: CloudConnectionContextValue | null
}
const ReadPortContext = createContext<ReturnType<typeof createRef<TabReadPort>> | null>(null)
const releaseSchemes = new Set<() => void>()

/** Commit the real tab UI first, then arrange its native navigation owner. */
function render(
  ui: Parameters<typeof renderView>[0],
  openPlatformTask?: Parameters<
    ReturnType<typeof createWeworkSchemeService>['observe']
  >[0]['openPlatformTask'],
  readStandInTask?: Parameters<
    ReturnType<typeof createWeworkSchemeService>['observe']
  >[0]['readStandInTask'],
  experimentEnabled = false
) {
  const read = createRef<TabReadPort>()
  const view = renderView(<ReadPortContext.Provider value={read}>{ui}</ReadPortContext.Provider>)
  const service = createWeworkSchemeService()
  const observe = () => {
    if (!read.current) throw new Error('Workspace tabs did not commit their read port')
    const { tabs, connection } = read.current
    service.observe({
      openPlatformTask,
      readStandInTask,
      tabs: {
        ...tabs,
        selectTab: (...args) => {
          tabs.selectTab(...args)
          observe()
        },
        openTab: (...args) => {
          const tab = tabs.openTab(...args)
          observe()
          return tab
        },
      },
      connection,
      experiment: { enabled: experimentEnabled, loaded: true },
      t: i18n.getFixedT(null, 'common'),
    })
  }
  observe()
  releaseSchemes.add(() => service.disconnect())
  return {
    ...view,
    rerender(ui: Parameters<typeof renderView>[0]) {
      view.rerender(<ReadPortContext.Provider value={read}>{ui}</ReadPortContext.Provider>)
      observe()
    },
  }
}

function TabsProbe() {
  const value = useWorkspaceTabs()
  const connection = useContext(CloudConnectionContext)
  const read = useContext(ReadPortContext)
  useImperativeHandle(read, () => ({ tabs: value, connection }), [value, connection])
  const { tabs, activeTab } = value
  return (
    <>
      <span data-testid="tab-count">{tabs.length}</span>
      <span data-testid="active-tab">{activeTab.id}</span>
      <span data-testid="active-route">{activeTab.contentRoute}</span>
    </>
  )
}

function Harness({ tabs }: { tabs: WorkspaceTab[] }) {
  const [location, setLocation] = useState(() => ({
    pathname: window.location.pathname,
    search: window.location.search,
  }))
  useWindowEvent('popstate', () =>
    setLocation({ pathname: window.location.pathname, search: window.location.search })
  )
  return (
    <WorkspaceTabsProvider
      {...location}
      storageScope="notification-navigation-test"
      labels={{
        task: 'Tasks',
        board: 'Boards',
        agent: 'Agent',
        auxiliary: 'Other',
        auxiliaryRoutes: {},
      }}
      fixedTabs={tabs}
      restoreSessionTabs={false}
    >
      <TabsProbe />
    </WorkspaceTabsProvider>
  )
}

beforeEach(() => {
  localStorage.clear()
  window.history.replaceState({}, '', '/todo')
})
afterEach(() => {
  for (const release of releaseSchemes) release()
  releaseSchemes.clear()
  vi.unstubAllGlobals()
  cleanup()
})

test('a legacy assistant link keeps its identity and settings intent when the preview is off', () => {
  render(
    <Harness
      tabs={[
        { id: 'tasks', kind: 'task', title: 'Tasks', contentRoute: '/', fixed: true },
        { id: 'boards', kind: 'board', title: 'Boards', contentRoute: '/todo', fixed: true },
      ]}
    />
  )
  act(() => {
    openWeworkScheme(
      'wework://collaboration-exp?view=assistant&deviceId=runner&profileId=role-1&settingsRequest=1'
    )
  })
  expect(screen.getByTestId('active-tab')).toHaveTextContent('tasks')
  expect(screen.getByTestId('active-route')).toHaveTextContent(
    '/stand-in?deviceId=runner&profileId=role-1&settingsRequest=1'
  )
  expect(screen.getByTestId('tab-count')).toHaveTextContent('2')
})

test('interaction deep links reuse a restored pending-route tab when the canonical tab points elsewhere', () => {
  render(
    <Harness
      tabs={[
        { id: 'boards', kind: 'board', title: 'Boards', contentRoute: '/todo', fixed: true },
        {
          id: 'pending-interactions',
          kind: 'auxiliary',
          title: 'Sites',
          contentRoute: '/sites',
          fixed: true,
        },
        {
          id: 'restored-inbox',
          kind: 'auxiliary',
          title: 'Pending',
          contentRoute: '/pending-interactions?interaction=old',
          fixed: false,
        },
      ]}
    />
  )
  act(() =>
    openWeworkScheme(weworkInteractionScheme({ deviceId: 'device', taskId: 'task' }, 'request'))
  )
  expect(screen.getByTestId('tab-count')).toHaveTextContent('3')
  expect(screen.getByTestId('active-tab')).toHaveTextContent('restored-inbox')
  expect(new URLSearchParams(window.location.search).get('interaction')).toBe(
    JSON.stringify(['device', 'task', 'request'])
  )
})

test('repeated comment notifications update real tab routing without duplicating the board', () => {
  render(
    <CloudConnectionContext.Provider
      value={{ isConnected: true, token: 'test-token' } as CloudConnectionContextValue}
    >
      <Harness
        tabs={[
          { id: 'boards', kind: 'board', title: 'Boards', contentRoute: '/todo', fixed: true },
        ]}
      />
    </CloudConnectionContext.Provider>
  )

  const open = () => {
    act(() => {
      openWeworkScheme('wework://boards/12/issues/WEG-1/comments/comment-1')
    })
    const params = new URLSearchParams(window.location.search)
    expect(params.get('projectId')).toBe('12')
    expect(params.get('itemId')).toBe('WEG-1')
    expect(params.get('commentId')).toBe('comment-1')
    expect(params.get('focusRequest')).toBeTruthy()
    expect(screen.getByTestId('active-route')).toHaveTextContent(
      `focusRequest=${params.get('focusRequest')}`
    )
    return params.get('focusRequest')
  }
  const first = open()
  const second = open()
  expect(second).not.toBe(first)
  expect(screen.getByTestId('tab-count')).toHaveTextContent('1')
  expect(screen.getByTestId('active-tab')).toHaveTextContent('boards')
})

test('removing the collaboration route returns issue links to the board with a retained experiment tab', () => {
  const slots = window.__WEWORK_DSH_UI__!
  const getEntries = slots.getEntries.bind(slots)
  const entries = vi.spyOn(slots, 'getEntries')
  try {
    render(
      <CloudConnectionContext.Provider
        value={{ isConnected: true, token: 'test-token' } as CloudConnectionContextValue}
      >
        <Harness
          tabs={[
            { id: 'boards', kind: 'board', title: 'Boards', contentRoute: '/todo', fixed: true },
            {
              id: 'experience',
              kind: 'auxiliary',
              title: 'Experience',
              contentRoute: '/collaboration-exp',
              fixed: true,
            },
          ]}
        />
      </CloudConnectionContext.Provider>,
      undefined,
      undefined,
      true
    )
    act(() => openWeworkScheme('wework://boards/12/issues/first'))
    expect(screen.getByTestId('active-tab')).toHaveTextContent('experience')
    entries.mockImplementation(slot =>
      getEntries(slot).filter(entry => entry.id !== 'collaboration-experience.root')
    )
    act(() => openWeworkScheme('wework://boards/12/issues/second'))
    expect(screen.getByTestId('active-tab')).toHaveTextContent('boards')
    expect(new URLSearchParams(window.location.search).get('itemId')).toBe('second')
  } finally {
    entries.mockRestore()
  }
})

test('repeated first-turn notifications reuse the existing task surface with real tab routing', () => {
  render(
    <Harness
      tabs={[
        { id: 'tasks', kind: 'task', title: 'Tasks', contentRoute: '/', fixed: true },
        { id: 'boards', kind: 'board', title: 'Boards', contentRoute: '/todo', fixed: true },
      ]}
    />
  )

  act(() => {
    openWeworkScheme('wework://tasks/device-1/first-turn')
    openWeworkScheme('wework://tasks/device-1/first-turn')
  })

  expect(screen.getByTestId('tab-count')).toHaveTextContent('2')
  expect(screen.getByTestId('active-tab')).toHaveTextContent('tasks')
  expect(screen.getByTestId('active-route')).toHaveTextContent(
    '/runtime-tasks?deviceId=device-1&taskId=first-turn'
  )
  expect(new URLSearchParams(window.location.search).get('workspaceTab')).toBe('tasks')
})

test('creates one task tab when absent and reuses it for subsequent notifications', () => {
  window.history.replaceState({}, '', '/app/wegent')
  render(
    <Harness
      tabs={[
        { id: 'agent', kind: 'agent', title: 'Agent', contentRoute: '/app/wegent', fixed: true },
      ]}
    />
  )

  act(() => {
    openWeworkScheme('wework://tasks/device-1/first-turn')
    openWeworkScheme('wework://tasks/device-1/first-turn')
  })
  const firstTab = screen.getByTestId('active-tab').textContent
  act(() => {
    openWeworkScheme('wework://tasks/device-1/second-task')
  })

  expect(screen.getByTestId('tab-count')).toHaveTextContent('2')
  expect(screen.getByTestId('active-tab').textContent).toBe(firstTab)
  expect(screen.getByTestId('active-route')).toHaveTextContent(
    '/runtime-tasks?deviceId=device-1&taskId=second-task'
  )
})

test.each([true, false])(
  'an old shared Issue link respects project access (access: %s)',
  async allowed => {
    const fetchIssue = vi.fn(async (url: string) => {
      if (!url.endsWith('/v1/loop-items/share-12-test')) throw new Error(url)
      return allowed
        ? Response.json({ id: 'share-12-test', cloud_project_id: '12', can_view_detail: true })
        : Response.json({ detail: 'Issue not found' }, { status: 404 })
    })
    vi.stubGlobal('fetch', fetchIssue)
    render(
      <CloudConnectionContext.Provider
        value={
          {
            isConnected: true,
            token: 'test-token',
            apiBaseUrl: 'https://backend.example.test/api',
          } as CloudConnectionContextValue
        }
      >
        <Harness
          tabs={[
            { id: 'boards', kind: 'board', title: 'Boards', contentRoute: '/todo', fixed: true },
          ]}
        />
      </CloudConnectionContext.Provider>
    )
    act(() => {
      openWeworkScheme('wework://personal-issues/share-12-test')
    })
    await waitFor(() => {
      const params = new URLSearchParams(window.location.search)
      expect(params.get('projectId')).toBe(allowed ? '12' : null)
      expect(params.get('itemId')).toBe(allowed ? 'share-12-test' : null)
      expect(params.get('personalIssueId')).toBe(allowed ? null : 'share-12-test')
    })
    expect(fetchIssue).toHaveBeenCalledTimes(1)
  }
)

test('a delayed shared Issue lookup cannot replace a newer conversation link', async () => {
  let finishLookup!: (response: Response) => void
  const lookup = new Promise<Response>(resolve => {
    finishLookup = resolve
  })
  const fetchIssue = vi.fn(() => lookup)
  vi.stubGlobal('fetch', fetchIssue)
  render(
    <CloudConnectionContext.Provider
      value={
        {
          isConnected: true,
          token: 'test-token',
          apiBaseUrl: 'https://backend.example.test/api',
        } as CloudConnectionContextValue
      }
    >
      <Harness
        tabs={[
          { id: 'boards', kind: 'board', title: 'Boards', contentRoute: '/todo', fixed: true },
        ]}
      />
    </CloudConnectionContext.Provider>
  )

  act(() => {
    openWeworkScheme('wework://personal-issues/share-12-test')
  })
  expect(fetchIssue).toHaveBeenCalledTimes(1)
  act(() => {
    openWeworkScheme('wework://tasks/device-1/newer-task')
  })
  await act(async () => {
    finishLookup(Response.json({ id: 'share-12-test' }))
  })

  expect(screen.getByTestId('active-route')).toHaveTextContent('taskId=newer-task')
})

test('a platform task opens the verified device conversation independently of any Issue', async () => {
  const apiBaseUrl = 'https://backend.example.test/api'
  const resolve = vi.fn(async () =>
    Response.json({ id: 42, user: { id: 7 }, device_id: 'executor-a' })
  )
  vi.stubGlobal('fetch', resolve)
  const openTask = vi.fn(async () => ({ taskId: 'verified-task' }))
  render(
    <CloudConnectionContext.Provider
      value={
        {
          isConnected: true,
          token: 'test-token',
          apiBaseUrl,
          user: { id: 7 },
        } as CloudConnectionContextValue
      }
    >
      <Harness
        tabs={[
          { id: 'boards', kind: 'board', title: 'Boards', contentRoute: '/todo', fixed: true },
        ]}
      />
    </CloudConnectionContext.Provider>,
    openTask
  )
  act(() => openWeworkScheme(`wework://platform-tasks/${encodeURIComponent(apiBaseUrl)}/7/42`))
  await waitFor(() =>
    expect(screen.getByTestId('active-route')).toHaveTextContent(
      'deviceId=executor-a&taskId=verified-task'
    )
  )
  expect(openTask).toHaveBeenCalledWith('executor-a', 42, apiBaseUrl, 7)
  expect(parseWeworkScheme('wework://platform-tasks/42')).toBeNull()
})

test.each([
  ['https://other.example/api', 7],
  ['https://backend.example/api', 8],
])('rejects a platform task from another connection or account (%s, %i)', async (source, owner) => {
  const apiBaseUrl = 'https://backend.example/api'
  const openTask = vi.fn()
  const fetch = vi.fn(async () => Response.json({ ok: true, result: { response: 0 } }))
  vi.stubGlobal('fetch', fetch)
  render(
    <CloudConnectionContext.Provider
      value={
        {
          isConnected: true,
          token: 'test-token',
          apiBaseUrl,
          user: { id: 7 },
        } as CloudConnectionContextValue
      }
    >
      <Harness
        tabs={[
          { id: 'boards', kind: 'board', title: 'Boards', contentRoute: '/todo', fixed: true },
        ]}
      />
    </CloudConnectionContext.Provider>,
    openTask
  )
  act(() => openWeworkScheme(`wework://platform-tasks/${encodeURIComponent(source)}/${owner}/42`))
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1))
  expect(fetch).toHaveBeenCalledWith(
    '/wework/electron-host/v1/invoke',
    expect.objectContaining({ body: expect.stringContaining('"capability":"dialog.message"') })
  )
  expect(openTask).not.toHaveBeenCalled()
  expect(screen.getByTestId('active-route')).toHaveTextContent('/todo')
})

test('assistant notifications preserve the current role entry and the exact historical task', async () => {
  const roleId = 'role-' + 'a'.repeat(60)
  const identity = 'stand-in-chat-7-role-' + roleId
  const current = identity + '-session-' + 'b'.repeat(64)
  const readTask = vi.fn(
    async (
      _device: string,
      taskId: string,
      options?: { resolveIdentityConversation?: boolean }
    ) => {
      const resolved = options?.resolveIdentityConversation ? current : taskId
      return {
        success: true,
        task: {
          taskId: resolved,
          runtimeHandle: {
            origin: {
              type: 'stand_in_identity',
              userId: 7,
              standInId: roleId,
              runtimeTaskId: resolved,
              conversationIdentityTaskId: identity,
            },
            standInIdentityHistorical: resolved === identity,
          },
        },
      }
    }
  ) as unknown as NonNullable<
    Parameters<ReturnType<typeof createWeworkSchemeService>['observe']>[0]['readStandInTask']
  >
  render(
    <Harness
      tabs={[{ id: 'tasks', kind: 'task', title: 'Tasks', contentRoute: '/', fixed: true }]}
    />,
    undefined,
    readTask
  )
  act(() => openWeworkScheme('wework://tasks/device-1/' + current))
  await waitFor(() =>
    expect(screen.getByTestId('active-route')).toHaveTextContent(
      '/stand-in?deviceId=device-1&userId=7&profileId=' + roleId
    )
  )
  act(() => openWeworkScheme('wework://tasks/device-1/' + identity))
  await waitFor(() =>
    expect(screen.getByTestId('active-route')).toHaveTextContent(
      '/runtime-tasks?deviceId=device-1&taskId=' + identity
    )
  )
})

test('a connectivity change during an assistant task lookup opens the exact local task', async () => {
  type ReadTask = NonNullable<
    Parameters<ReturnType<typeof createWeworkSchemeService>['observe']>[0]['readStandInTask']
  >
  let finishLookup!: (result: Awaited<ReturnType<ReadTask>>) => void
  const readTask: ReadTask = vi.fn(
    () =>
      new Promise(resolve => {
        finishLookup = resolve
      })
  )
  const taskId = 'stand-in-chat-7-primary'
  const view = (connected: boolean) => (
    <CloudConnectionContext.Provider
      value={
        {
          isConnected: connected,
          token: 'test-token',
          apiBaseUrl: 'https://backend.example.test/api',
        } as CloudConnectionContextValue
      }
    >
      <Harness
        tabs={[{ id: 'tasks', kind: 'task', title: 'Tasks', contentRoute: '/', fixed: true }]}
      />
    </CloudConnectionContext.Provider>
  )
  const rendered = render(view(true), undefined, readTask)
  act(() => openWeworkScheme('wework://tasks/device-1/' + taskId))
  expect(readTask).toHaveBeenCalledOnce()
  rendered.rerender(view(false))
  await act(async () => finishLookup({ success: false }))
  expect(screen.getByTestId('active-route')).toHaveTextContent(
    '/runtime-tasks?deviceId=device-1&taskId=' + taskId
  )
})

test('assistant message links preserve exact identity and reject malformed external input', () => {
  const target = {
    userId: 7,
    deviceId: 'device-1',
    roleId: '@primary',
    scope: 'personal' as const,
    clientMessageId: '..',
  }
  const link = weworkAssistantMessageScheme(target)
  const destination = parseWeworkScheme(link)
  expect(destination).toEqual({ kind: 'assistant-message', ...target })
  if (destination?.kind !== 'assistant-message') throw new Error('Expected assistant message')
  const first = weworkDestinationRoute(destination, 'first')
  const next = weworkDestinationRoute(destination, 'next')
  expect(first).not.toBe(next)
  expect(new URLSearchParams(first.split('?')[1]).get('assistantMessageId')).toBe('..')
  for (const invalid of [
    link + '?userId=8',
    link + '/extra',
    link.replace('/7/', '/9007199254740992/'),
    link.replace('message-..', 'message-%00'),
  ]) {
    expect(parseWeworkScheme(invalid)).toBeNull()
  }
})
