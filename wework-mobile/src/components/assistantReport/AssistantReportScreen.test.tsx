import { Fragment, useState, type ReactNode } from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { expect, it, vi } from 'vitest'
import { indexConversations, resolveWorkspaceSelection } from '@/domain/work'
import type { RuntimeApi } from '@/services/runtimeApi'
import { AssistantSessionProvider } from '../AssistantSession'
import AssistantReportScreen from './AssistantReportScreen'
import { createHandoffSession } from '../../../../wework/src/features/todo/standInHandoffSession'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('@expo/vector-icons/Ionicons', () => ({ default: 'Icon' }))
vi.mock('expo-crypto', () => ({ randomUUID: () => 'message-id' }))
vi.mock('react-native-svg', () => ({ default: 'Svg', Circle: 'Circle' }))
vi.mock('react-native', () => ({
  Keyboard: { dismiss: vi.fn() },
  Platform: { OS: 'ios' },
  Pressable: 'Pressable',
  TextInput: 'TextInput',
  View: 'View',
  ScrollView: 'ScrollView',
  StyleSheet: { create: (s: unknown) => s, hairlineWidth: 1 },
  useWindowDimensions: () => ({ width: 390, fontScale: 1 }),
  FlatList: ({
    data,
    ListHeaderComponent,
    ListEmptyComponent,
    ListFooterComponent,
    renderItem,
  }: {
    data: unknown[]
    ListHeaderComponent?: ReactNode
    ListEmptyComponent?: ReactNode
    ListFooterComponent?: ReactNode
    renderItem(input: { item: unknown }): ReactNode
  }) => (
    <>
      {ListHeaderComponent}
      {data.length
        ? data.map((item, i) => <Fragment key={i}>{renderItem({ item })}</Fragment>)
        : ListEmptyComponent}
      {ListFooterComponent}
    </>
  ),
}))
vi.mock('react-native-paper', () => ({
  Text: 'Text',
  ActivityIndicator: 'ActivityIndicator',
  useTheme: () => ({ colors: {} }),
}))
vi.mock('../errors/ErrorNotice', () => ({ ErrorNotice: 'ErrorNotice' }))
vi.mock('../AssistantProfileForm', () => ({
  AssistantAvatar: 'Avatar',
  GlassAction: 'GlassAction',
}))
vi.mock('../WorkbenchGlassControls', () => ({ WorkbenchGlassButton: 'Button' }))
vi.mock('../ChoiceSheet', () => ({
  ChoiceSheet: ({ visible, children }: { visible: boolean; children: ReactNode }) =>
    visible ? children : null,
}))

const end = new Date().setHours(12, 0, 0, 0)
const yesterday = new Date(end).setDate(new Date(end).getDate() - 1)
const previous = [yesterday - 3000, yesterday, 0, 'done']
const latest = [end - 5000, end, 1200, 'needs_owner']
function work(id: string) {
  const task = (taskId: string, run: unknown[]) => ({
    taskId,
    title: taskId,
    runtime: 'codex',
    workspacePath: '/',
    updatedAt: end,
    completedAt: end,
    running: false,
    status: 'done',
    runtimeHandle: {
      origin: {
        type: 'stand_in_task',
        initiatedBy: 'stand_in',
        standInId: id,
        userId: 7,
        deviceId: 'pc',
      },
      standInLastRun: run,
      standInPreviousAt: run === latest ? yesterday : undefined,
    },
  })
  return {
    projects: [],
    totalTasks: 2,
    chats: [
      {
        deviceId: 'pc',
        workspacePath: '/',
        available: true,
        deviceName: 'PC',
        tasks: [task(id, latest), task(id + '-done', [end - 3000, end, 0, 'done'])],
      },
    ],
  }
}

function report(api: unknown, id: string | null, offline = false) {
  return <ReportRoute api={api} id={id} offline={offline} />
}

function ReportRoute({ api, id, offline }: { api: unknown; id: string | null; offline: boolean }) {
  const [handoffs] = useState(createHandoffSession)
  return (
    <AssistantSessionProvider scope="owner" directoryVisible>
      {id && (
        <AssistantReportScreen
          handoffs={handoffs}
          top={0}
          bottom={0}
          active
          api={api as RuntimeApi}
          assistant={{ id, deviceId: 'pc', ownerId: 7, name: id }}
          devices={[
            {
              id: 1,
              device_id: 'pc',
              device_type: 'cloud',
              name: 'PC',
              status: offline ? 'offline' : 'online',
              bind_shell: 'claudecode',
            },
          ]}
          onOpenTask={vi.fn()}
          onOpenIssue={vi.fn()}
          onBack={vi.fn()}
          onSwitch={vi.fn()}
        />
      )}
    </AssistantSessionProvider>
  )
}

it('ignores detached assistant reads and keeps only the selected report on reconnect', async () => {
  let finish!: (value: ReturnType<typeof work>) => void
  const pending = new Promise(resolve => {
    finish = resolve
  })
  const api = {
    assistantRuntimeWork: vi.fn().mockReturnValueOnce(pending).mockResolvedValue(work('b')),
    assistantInbox: vi.fn().mockResolvedValue({ items: [], sourceErrors: [] }),
  }
  let renderer!: ReactTestRenderer
  await act(async () => {
    renderer = create(report(api, 'a'))
  })
  await act(async () => renderer.update(report(api, 'b')))
  await act(async () => finish(work('a')))
  await act(async () => renderer.update(report(api, 'b', true)))
  expect(renderer.root.findAllByProps({ testID: 'assistant-report-task-pc-a' })).toHaveLength(0)
  expect(renderer.root.findByProps({ testID: 'assistant-report-task-pc-b' })).toBeTruthy()
  await act(async () => renderer.update(report(api, 'b')))
  expect(api.assistantRuntimeWork).toHaveBeenCalledTimes(2)
  expect(api.assistantInbox).toHaveBeenCalledTimes(2)
  await act(async () => renderer.unmount())
})

it('opens the same source project from report detail and activity for a task in a worktree', async () => {
  const source = work('a')
  const workspace = { ...source.chats[0], deviceStatus: 'online', workspacePath: '/source' }
  const project = { key: 'project', name: 'Project', stateDeviceId: 'owner' }
  const inventory = {
    projects: [{ project, deviceWorkspaces: [workspace] }],
    chats: [],
    totalTasks: 2,
  }
  const api = {
    assistantRuntimeWork: vi.fn().mockResolvedValue(inventory),
    assistantInbox: vi.fn().mockResolvedValue({ items: [], sourceErrors: [] }),
    getTranscript: vi.fn().mockResolvedValue({ taskId: 'a', messages: [] }),
  }
  let renderer!: ReactTestRenderer
  await act(async () => {
    renderer = create(report(api, 'a'))
  })
  const open = renderer.root.findByType(AssistantReportScreen).props.onOpenTask
  const press = (testID: string) =>
    act(async () => {
      renderer.root.findByProps({ testID }).props.onPress()
    })
  await press('assistant-report-task-pc-a')
  await press('report-original')
  await press('assistant-report-activity')
  await press('report-activity-pc-a')
  expect(open).toHaveBeenCalledTimes(2)
  for (const [conversation] of open.mock.calls) {
    expect(
      resolveWorkspaceSelection({ conversation }, indexConversations(inventory).tasks)?.project
    ).toBe(project)
    expect(conversation.address.workspacePath).toBe('/')
    expect(conversation.inventorySnapshot).toEqual(expect.any(Symbol))
  }
  await act(async () => renderer.unmount())
})

it('loads history only for the chosen period and submits a reviewed instruction once for the latest run', async () => {
  const failure = new Error('History unavailable')
  const api = {
    assistantRuntimeWork: vi.fn().mockResolvedValue(work('a')),
    assistantInbox: vi.fn().mockResolvedValue({ items: [], sourceErrors: [] }),
    reportRuns: vi
      .fn()
      .mockRejectedValueOnce(failure)
      .mockResolvedValue({ report: { a: [previous, latest] } }),
    getTranscript: vi.fn().mockResolvedValue({
      taskId: 'a',
      messages: [
        {
          role: 'assistant',
          createdAt: end - 1,
          content: '【需要接手】检查内容\n【建议操作】核对｜先核对数据',
        },
        { role: 'assistant', createdAt: end + 1, content: '【建议操作】其他｜错误轮次' },
      ],
    }),
    continueAssistantWork: vi.fn().mockResolvedValue(undefined),
  }
  let renderer!: ReactTestRenderer
  await act(async () => {
    renderer = create(report(api, 'a'))
  })
  const node = (testID: string) => renderer.root.findByProps({ testID })
  const press = (id: string) =>
    act(async () => {
      node(id).props.onPress()
    })
  expect(api.reportRuns).not.toHaveBeenCalled()
  await press('assistant-report-yesterday')
  expect(api.reportRuns).toHaveBeenCalledWith(7, 'pc', 'a', ['a'], expect.any(AbortSignal))
  expect(node('report-history-error').props.error).toBe(failure)
  const retry = node('report-history-error').props.onRetry
  await act(async () => {
    const loading = retry()
    retry()
    await loading
  })
  expect(api.reportRuns).toHaveBeenCalledTimes(2)
  expect(renderer.root.findAllByProps({ testID: 'report-history-error' })).toHaveLength(0)
  expect(node('assistant-report-task-pc-a')).toBeTruthy()
  expect(renderer.root.findAllByProps({ testID: 'assistant-report-waiting' })).toHaveLength(0)
  await press('assistant-report-today')
  await press('assistant-report-waiting')
  expect(renderer.root.findAllByProps({ testID: 'assistant-report-task-pc-a-done' })).toHaveLength(
    0
  )
  expect(api.getTranscript).not.toHaveBeenCalled()
  await press('assistant-report-task-pc-a')
  await press('report-later')
  await press('report-resume')
  await press('report-suggestion-0')
  expect(node('report-draft').props.value).toBe('先核对数据')
  expect(api.continueAssistantWork).not.toHaveBeenCalled()
  const confirm = node('report-confirm').props.onPress
  await act(async () => {
    confirm()
    confirm()
  })
  expect(api.continueAssistantWork).toHaveBeenCalledTimes(1)
  expect(api.continueAssistantWork).toHaveBeenCalledWith(
    expect.objectContaining({ deviceId: 'pc', taskId: 'a' }),
    '先核对数据',
    end,
    'message-id'
  )
  await act(async () => renderer.unmount())
})

it('keeps the pending handoff and its eventual failure across report navigation', async () => {
  const failure = new Error('Delivery unknown')
  let reject!: (cause: Error) => void
  const pending = new Promise<void>((_, rejectSend) => {
    reject = rejectSend
  })
  const api = {
    assistantRuntimeWork: vi.fn().mockResolvedValue(work('a')),
    assistantInbox: vi.fn().mockResolvedValue({ items: [], sourceErrors: [] }),
    getTranscript: vi.fn().mockResolvedValue({ taskId: 'a', messages: [] }),
    continueAssistantWork: vi.fn().mockReturnValue(pending),
  }
  let renderer!: ReactTestRenderer
  await act(async () => {
    renderer = create(report(api, 'a'))
  })
  const node = (testID: string) => renderer.root.findByProps({ testID })
  await act(async () => node('assistant-report-task-pc-a').props.onPress())
  await act(async () => node('report-edit').props.onPress())
  await act(async () => node('report-draft').props.onChangeText('先核对范围'))
  await act(async () => node('report-confirm').props.onPress())
  await act(async () => renderer.update(report(api, null)))
  await act(async () => renderer.update(report(api, 'a')))
  await act(async () => node('assistant-report-task-pc-a').props.onPress())
  expect(renderer.root.findByProps({ children: '正在提交' })).toBeTruthy()
  expect(renderer.root.findAllByProps({ testID: 'report-confirm' })).toHaveLength(0)
  await act(async () => renderer.update(report(api, null)))
  await act(async () => reject(failure))
  await act(async () => renderer.update(report(api, 'a')))
  await act(async () => node('assistant-report-task-pc-a').props.onPress())
  expect(node('report-send-error').props.error).toBe(failure)
  expect(node('report-draft').props.value).toBe('先核对范围')
  expect(api.continueAssistantWork).toHaveBeenCalledOnce()
  await act(async () => renderer.unmount())
})
