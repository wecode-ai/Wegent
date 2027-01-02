import { Activity } from 'react'
import { canReplyToInteraction, interactionReplyTarget } from './runtimeInteractions'
import { render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, vi } from 'vitest'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import { NotificationTaskContext, type TaskSource } from './NotificationTaskSourceContext'
import { RuntimeInteractionsProvider } from './RuntimeInteractionsProvider'
import { RuntimeInteractionNotice } from './RuntimeInteractionNotice'
import { RuntimeInteractionsPage } from './RuntimeInteractionsPage'
import { useRuntimeInteractions } from './RuntimeInteractionsContext'
import {
  InteractionProbe,
  UnrelatedForm,
  type InteractionProbeHandle,
} from './RuntimeInteractionTestComponents'
import {
  interactionQuestion,
  interactionTask,
  interactionTranscript,
} from './runtimeInteractions.fixtures'

vi.mock('./NotificationEntitySurface', () => ({
  NotificationEntitySurface: () => <div data-testid="original-notification-entity" />,
}))

const harness = vi.hoisted(() => ({
  t: (key: string) => key,
  tabs: {
    tabs: [
      { id: 'task', kind: 'task', contentRoute: '/' },
      { id: 'board', kind: 'board', contentRoute: '/todo' },
    ],
    activeTab: { kind: 'board', contentRoute: '/todo' },
    openTab: vi.fn(),
    selectTab: vi.fn(),
  },
  locks: new Map<string, Promise<unknown>>(),
  desktop: false,
  focused: true,
  focusListeners: new Set<(focused: boolean) => void>(),
  host: vi.fn(),
  flushStorage: vi.fn(),
  readStorage: vi.fn(),
  commitStorage: vi.fn(),
  hostListeners: new Set<(event: { type: string }) => void>(),
  transcript: vi.fn(),
  send: vi.fn(),
  guide: vi.fn(),
  read: vi.fn(),
  refresh: vi.fn(),
  list: vi.fn(),
}))
export { harness }
vi.mock('@/desktop/localStoragePersistence', () => ({
  flushDesktopLocalStoragePersistence: harness.flushStorage,
  readCommittedLocalStorageValue: harness.readStorage,
  commitLocalStorageValue: (...args: unknown[]) => harness.commitStorage(...args),
}))
// The desktop queue shares the workbench's device and account controls.
vi.mock('@/features/workbench/useWorkbench', async importOriginal => ({
  ...(await importOriginal<typeof import('@/features/workbench/useWorkbench')>()),
  useWorkbench: () => ({ state: { devices: [], user: null } }),
}))
vi.mock('@/features/auth/useAuth', async importOriginal => ({
  ...(await importOriginal<typeof import('@/features/auth/useAuth')>()),
  useAuth: () => ({ logout: vi.fn() }),
}))
vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => ({ t: harness.t, i18n: { language: 'en' } }),
}))
vi.mock('@/features/workspace-tabs/workspaceTabsContextValue', async importOriginal => ({
  ...(await importOriginal<typeof import('@/features/workspace-tabs/workspaceTabsContextValue')>()),
  useWorkspaceTabs: () => harness.tabs,
}))
vi.mock('@/desktop/windowFocus', () => ({
  isMainWindowFocused: () => harness.focused,
  subscribeMainWindowFocus: (listener: (focused: boolean) => void) => {
    harness.focusListeners.add(listener)
    return () => harness.focusListeners.delete(listener)
  },
}))
vi.mock('@/lib/runtime-environment', () => ({
  isElectronRuntime: () => harness.desktop,
  isDesktopRuntime: () => harness.desktop,
  getDesktopWindowLabel: () => 'main',
}))

vi.mock('@/api/dsh/desktopHost', () => ({
  invokeDesktopHost: harness.host,
  subscribeDesktopHostEvents: (listener: (event: { type: string }) => void) => {
    harness.hostListeners.add(listener)
    return () => harness.hostListeners.delete(listener)
  },
}))

export let context: ReturnType<typeof useRuntimeInteractions>
const captureContext = (handle: InteractionProbeHandle | null) => {
  if (handle) context = handle.value
}
export const probe = <InteractionProbe ref={captureContext} />
export const unrelatedForm = <UnrelatedForm />

export function view(
  payload = interactionQuestion,
  task = interactionTask,
  active = false,
  initialError?: Error,
  listed = true,
  running = false,
  previousTabId?: string
) {
  if (initialError) harness.transcript.mockRejectedValue(initialError)
  else harness.transcript.mockResolvedValue({ ...interactionTranscript(payload), running })
  const services = {
    runtimeWorkApi: {
      getRuntimeTranscript: harness.transcript,
      sendRuntimeMessage: harness.send,
      guideRuntimeTask: harness.guide,
      listRuntimeWork: harness.list,
    },
  } as unknown as WorkbenchServices
  const taskSource: TaskSource = {
    items: listed ? [task] : [],
    services,
    unreadTaskKeys: new Set(),
    markRuntimeTaskRead: harness.read,
    refresh: harness.refresh,
  }
  const tree = (taskSource: TaskSource, accountKey = 'test:1', hidden = false) => (
    <NotificationTaskContext.Provider value={{ taskSource }}>
      <RuntimeInteractionsProvider accountKey={accountKey}>
        {probe}
        <RuntimeInteractionNotice />
        <Activity mode={hidden ? 'hidden' : 'visible'}>
          <RuntimeInteractionsPage active={active} previousTabId={previousTabId} />
        </Activity>
      </RuntimeInteractionsProvider>
    </NotificationTaskContext.Provider>
  )
  const rendered = render(tree(taskSource))
  return {
    ...rendered,
    taskSource,
    rerenderSource: (source: TaskSource, accountKey?: string, hidden = false) =>
      rendered.rerender(tree(source, accountKey, hidden)),
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  harness.locks.clear()
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: {
      request: (name: string, callback: () => unknown) => {
        const previous = harness.locks.get(name) ?? Promise.resolve()
        const next = previous.catch(() => undefined).then(callback)
        harness.locks.set(name, next)
        return next
      },
    },
  })
  harness.focused = true
  harness.focusListeners.clear()
  harness.desktop = false
  harness.hostListeners.clear()
  harness.host.mockReset()
  harness.flushStorage.mockReset().mockResolvedValue(undefined)
  harness.readStorage
    .mockReset()
    .mockImplementation(async (key: string) => localStorage.getItem(key))
  harness.commitStorage.mockReset().mockImplementation(async (key: string, value: string) => {
    await harness.flushStorage()
    localStorage.setItem(key, value)
  })
  localStorage.clear()
  harness.send.mockResolvedValue({ accepted: true })
  harness.guide.mockResolvedValue({ accepted: true })
  harness.refresh.mockResolvedValue(undefined)
  harness.list.mockResolvedValue({ projects: [], chats: [], totalTasks: 0 })
})

afterEach(() => {
  vi.restoreAllMocks()
  Reflect.deleteProperty(navigator, 'locks')
})

export async function openStandInQuestion(createdAt?: string, local = false) {
  const { taskSource, rerenderSource } = view(undefined, undefined, false, undefined, false)
  await waitFor(() => expect(context!.loading).toBe(false))
  const origin = {
    type: 'issue_dispatch',
    initiatedBy: 'stand_in',
    publicConversation: true,
    runtimeTaskId: interactionTask.address.taskId,
    deviceId: interactionTask.address.deviceId,
    userId: local ? 0 : 7,
    standInId: 'reviewer',
    projectStore: local ? 'local' : 'cloud',
    cloudProjectId: '22',
    loopItemId: 'issue',
    triggerCommentId: 'mention',
  }
  const transcript = { ...interactionTranscript(), origin }
  transcript.messages[0].createdAt = '2026-10-29T00:00:00Z'
  transcript.messages[0].blocks![0].createdAt = createdAt
  const list = vi.fn().mockResolvedValue({ items: [] })
  harness.transcript.mockResolvedValue(transcript)
  rerenderSource({
    ...taskSource,
    userId: local ? undefined : 7,
    items: [interactionTask],
    services: {
      ...taskSource.services,
      localParticipationIdentity: local
        ? { currentUser: { id: 0, user_name: 'Local' }, nativeOwnerUserId: 0, viewerUserIds: [0] }
        : undefined,
      [local ? 'localIssueHumanRequestsApi' : 'issueHumanRequestsApi']: {
        inbox: async () => ({ items: [] }),
        list,
        assign: vi.fn(),
      },
    } as WorkbenchServices,
  })
  await waitFor(() => expect(context!.pending).toHaveLength(1))
  const item = context!.pending[0]
  expect(interactionReplyTarget(item)).toBe('owner')
  expect(canReplyToInteraction(item)).toBe(true)
  return { item, list, transcript, origin }
}
