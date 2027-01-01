import React from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { expect, it, vi } from 'vitest'
import {
  config,
  deferred,
  mocks,
  resetMobileRuntimeMocks,
  workFor,
} from '@/hooks/mobileRuntimeTestFixtures'
import { useMobileRuntime, type MobileRuntimeState } from '@/hooks/useMobileRuntime'
import { loadAssistants, type AssistantDirectory } from '@/services/mobileAssistant'
import {
  AssistantSessionProvider,
  createAssistantChat,
  useAssistantSession,
} from './AssistantSession'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('@expo/vector-icons/Ionicons', () => ({ default: 'Icon' }))
vi.mock('@legendapp/list/keyboard', () => ({ useKeyboardChatComposerInset: () => ({}) }))
vi.mock('react-native-keyboard-controller', () => ({ KeyboardStickyView: 'KeyboardStickyView' }))
vi.mock('react-native-paper', () => ({ useTheme: () => ({ colors: {} }) }))
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0 }),
}))
vi.mock('./WorkbenchGlassControls', () => ({
  WorkbenchGlassButton: 'Button',
  WorkbenchGlassTitle: 'Title',
}))
vi.mock('./AssistantProfileForm', () => ({ AssistantAvatar: 'Avatar' }))
vi.mock('./ChatComposer', () => ({ ChatComposer: 'Composer' }))
vi.mock('./ConversationEdgeMask', () => ({ ConversationEdgeMask: 'EdgeMask' }))
vi.mock('./MessageList', () => ({ MessageList: 'Messages' }))

it('refreshes the selected assistant project from the directory without restarting the transcript', async () => {
  resetMobileRuntimeMocks()
  // The runtime fixture supplies AppState. Only the screen needs native layout primitives.
  vi.doMock('react-native', () => ({
    View: 'View',
    StyleSheet: { create: (styles: unknown) => styles },
  }))
  let focused = true
  vi.doMock('@react-navigation/native', () => ({ useIsFocused: () => focused }))
  vi.doMock('./AssistantOverviewScreen', () => ({ AssistantOverviewScreen: 'Overview' }))
  vi.doMock('./AssistantProfilePage', () => ({ AssistantProfilePage: 'Profile' }))
  const { AssistantConversationRoute } = await import('./AssistantConversationRoute')
  const deviceId = 'app-record-11'
  let runtime!: MobileRuntimeState
  let session!: ReturnType<typeof useAssistantSession>
  function Route({ online }: { online: boolean }) {
    runtime = useMobileRuntime(config, 7)
    session = useAssistantSession()
    return (
      <AssistantConversationRoute
        entry="chat"
        userId={7}
        runtime={online ? runtime : { ...runtime, devices: [] }}
        navigation={{ setOptions: vi.fn(), goBack: vi.fn(), navigate: vi.fn() }}
        onOpenTask={vi.fn()}
        onOpenIssue={vi.fn()}
      />
    )
  }
  const screen = (online = true) => (
    <AssistantSessionProvider scope="account" directoryVisible>
      <Route online={online} />
    </AssistantSessionProvider>
  )
  let renderer!: ReactTestRenderer
  await act(async () => {
    renderer = create(screen())
  })

  async function inventory(
    key: string,
    { extraRoot = '/extra', role = 'reviewer', includeSelected = true, otherRunning = false } = {}
  ) {
    const workspace = workFor(deviceId).chats[0]!
    const task = workspace.tasks[0]!
    task.running = false
    task.runtimeHandle = {
      origin: {
        type: 'stand_in_task',
        initiatedBy: 'stand_in',
        userId: 7,
        deviceId,
        standInId: role,
        sourceTaskId: `stand-in-chat-7-role-${role}`,
      },
    }
    // The latest conversation for the same assistant is not the selected one.
    const other = { ...task, taskId: 'other', updatedAt: 100, running: otherRunning }
    workspace.tasks = includeSelected ? [other, task] : [other]
    const project = {
      key,
      name: key,
      stateDeviceId: deviceId,
      source: 'local_project' as const,
      roots: [workspace.workspacePath, extraRoot].map(path => ({ kind: 'local' as const, path })),
    }
    const work = {
      projects: [{ project, deviceWorkspaces: [workspace] }],
      chats: [],
      totalTasks: workspace.tasks.length,
    }
    mocks.listWork.mockResolvedValue(work)
    const api = Object.assign(runtime.api, {
      assistantAccount: async () => ({
        definitions: [
          {
            roleId: 'reviewer',
            bot: {
              metadata: { displayName: 'Assistant' },
              spec: { execution_policy: { environment_id: deviceId } },
            },
            ghost: { spec: { systemPrompt: '' } },
          },
        ],
        revision: '1',
        retiredRoleIds: [],
      }),
      assistantSettings: async () => ({
        userId: 7,
        executionDeviceId: deviceId,
        version: 1,
        roles: [],
      }),
      assistantWork: async () => ({ work, inbox: { items: [], sourceErrors: [] } }),
    })
    return loadAssistants(api, 7, runtime.devices, undefined, runtime.captureAssistantWork)
  }
  const publish = (directory: AssistantDirectory) =>
    act(async () => session.update(old => ({ ...old, directory })))
  try {
    const first = await inventory('first')
    const chat = createAssistantChat('chat', first.assistants[0]!, first.conversations[1]!.item)
    await act(async () => session.update(old => ({ ...old, directory: first, chat })))
    expect(runtime.currentAddress?.taskId).toBe('task')
    expect(runtime.selectedProject?.key).toBe('first')
    mocks.listWork.mockClear()
    focused = false
    const next = await inventory('next')
    await publish(next)
    focused = true
    await act(async () => renderer.update(screen(false)))
    expect(mocks.listWork).not.toHaveBeenCalled()
    await act(async () => renderer.update(screen()))
    expect(runtime.selectedProject?.key).toBe('next')
    for (const key of ['first', 'next']) {
      await publish(await inventory(key))
      expect(runtime.selectedProject?.key).toBe(key)
    }
    const latest = await inventory('next', { extraRoot: '/updated' })
    await publish(latest)
    expect(runtime.selectedProject?.roots?.[1]?.path).toBe('/updated')
    await publish(first)
    await publish(next)
    await publish(await inventory('other-role', { role: 'other' }))
    await publish(await inventory('unrelated', { includeSelected: false }))
    expect(session.chat?.item).toBe(latest.conversations[1]!.item)
    expect(session.chat?.draft).toBe(chat.draft)
    expect(runtime.currentAddress?.taskId).toBe('task')
    expect(runtime.selectedProject?.roots?.[1]?.path).toBe('/updated')
    expect(mocks.listWork).not.toHaveBeenCalled()
    // A newer sidebar read must win even if the older directory publishes last.
    for (const key of ['next', 'stale']) {
      const delayed = await inventory(key, { extraRoot: '/stale' })
      await inventory('next', { extraRoot: '/fresh' })
      await act(async () => {
        await runtime.refreshWork(deviceId)
      })
      await publish(delayed)
      expect(runtime.selectedProject?.roots?.[1]?.path).toBe('/fresh')
      expect(runtime.selectedProject?.key).toBe('next')
    }
    expect(mocks.listWork).toHaveBeenCalledTimes(2)
    await publish(await inventory('recovered'))
    expect(runtime.selectedProject?.key).toBe('recovered')
    expect(mocks.listWork).toHaveBeenCalledTimes(2)
    // The directory indexes work before publication. A newer turn must survive that read.
    const other = () => runtime.conversations.find(row => row.address.taskId === 'other')!
    for (const subtaskId of ['one', 'two']) {
      const delayed = await inventory('recovered')
      const { address } = other()
      const [event] = mocks.lifecycleSubscribe.mock.lastCall!
      await act(async () =>
        event(address, { name: 'response.created', payload: { ...address, subtaskId } })
      )
      await publish(delayed)
      expect(other().running).toBe(true)
      await publish(await inventory('recovered'))
      expect(other().running).toBe(false)

      await publish(await inventory('recovered', { otherRunning: true }))
      expect(other().running).toBe(true)
      mocks.collaborationTask.mockImplementation(async (_device, taskId) => ({
        taskId,
        running: false,
      }))
      const [, reconnect] = mocks.lifecycleSubscribe.mock.lastCall!
      await act(async () => reconnect(false))
      expect(other().running).toBe(false)
    }
    expect(mocks.listWork).toHaveBeenCalledTimes(2)
    expect(mocks.conversationSubscribe).toHaveBeenCalledOnce()
    expect(mocks.transcript).toHaveBeenCalledOnce()
    // A later status request wins regardless of which result arrives first.
    for (const directoryFirst of [true, false]) {
      const pending = await inventory('recovered', { otherRunning: true })
      const status = deferred<{ taskId: string; running: boolean }>()
      mocks.collaborationTask.mockReturnValueOnce(status.promise)
      await act(async () => {
        const [event] = mocks.lifecycleSubscribe.mock.lastCall!
        event(other().address, { name: 'runtime.work.changed', payload: {} })
      })
      if (directoryFirst) await publish(pending)
      await act(async () => status.resolve({ taskId: 'other', running: false }))
      if (!directoryFirst) await publish(pending)
      expect(other().running).toBe(false)
    }

    const receipt = deferred<{ accepted: boolean }>()
    mocks.sendMessage.mockReturnValueOnce(receipt.promise)
    let sent!: Promise<boolean>
    await act(async () => {
      sent = runtime.send('Continue')
    })
    expect(mocks.sendMessage).toHaveBeenCalledOnce()
    const history = deferred<{ taskId: string; running: boolean; messages: [] }>()
    mocks.transcript.mockReturnValueOnce(history.promise)
    await act(async () => {
      mocks.conversationSubscribe.mock.lastCall![2]()
    })
    const beforeAcceptance = await inventory('recovered')
    await act(async () => history.resolve({ taskId: 'task', running: true, messages: [] }))
    await act(async () => {
      receipt.resolve({ accepted: true })
      expect(await sent).toBe(true)
    })
    expect(runtime.running).toBe(true)
    await publish(beforeAcceptance)
    expect(runtime.running).toBe(true)
  } finally {
    await act(() => renderer.unmount())
  }
})
