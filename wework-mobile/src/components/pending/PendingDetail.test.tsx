import React from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, expect, it, vi } from 'vitest'
import type { PendingEntry } from '@/domain/pendingWork'
import type { PendingPerson } from '@/services/pendingAssignment'
import { Context, createAsyncResource, type Screen } from '../collaboration/context'
import { PendingContext } from './context'
import { PendingDetailScreen } from './PendingScreens'
vi.mock('@react-navigation/native', () => ({ useIsFocused: () => true }))
vi.mock('./PendingList', () => ({ PendingList: 'PendingList' }))
vi.mock('expo-crypto', () => ({}))
vi.mock('expo-file-system/legacy', () => ({}))
import { PendingDetail } from './PendingDetail'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('react-native', () => ({
  Keyboard: { dismiss: vi.fn() },
  Platform: { OS: 'ios' },
  StyleSheet: { create: (value: unknown) => value, hairlineWidth: 1 },
  ActivityIndicator: 'ActivityIndicator',
  KeyboardAvoidingView: 'KeyboardAvoidingView',
  FlatList: ({
    data,
    renderItem,
  }: {
    data: PendingPerson[]
    renderItem: (props: { item: PendingPerson }) => React.ReactNode
  }) => (
    <>
      {data.map(item => (
        <React.Fragment key={item.id}>{renderItem({ item })}</React.Fragment>
      ))}
    </>
  ),
  Modal: ({ visible, children }: { visible: boolean; children: React.ReactNode }) =>
    visible ? <>{children}</> : null,
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  TextInput: 'TextInput',
  View: 'View',
}))
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 16 }),
}))
vi.mock('react-native-keyboard-controller', () => ({
  KeyboardAwareScrollView: 'KeyboardAwareScrollView',
}))
vi.mock('react-native-paper', () => ({ Text: 'Text', useTheme: () => ({ colors: {} }) }))
vi.mock('@expo/vector-icons/Ionicons', () => ({ default: 'Icon' }))
vi.mock('expo-clipboard', () => ({ setStringAsync: vi.fn() }))
vi.mock('../LiquidGlass', () => ({ LiquidGlassSurface: 'GlassSurface' }))

let renderer: ReactTestRenderer
afterEach(async () => {
  if (renderer) await act(() => renderer.unmount())
})
const find = (testID: string) =>
  renderer.root.findAll(node => typeof node.type === 'string' && node.props.testID === testID)

it('never offers ordinary replies to an approval and revokes action on a cached snapshot', async () => {
  const row: PendingEntry = {
    id: 'approval-1',
    title: 'Build',
    source: 'task',
    question: 'Allow?',
    timestamp: 1,
    replyTarget: 'native',
    block: {
      id: 'approval',
      subtaskId: 'turn-1',
      type: 'tool',
      toolName: 'request_user_input',
      status: 'pending',
      createdAt: 1,
      renderPayload: {
        kind: 'request_user_input',
        requestId: 0,
        interactionScope: 'turn-1',
        interactionKind: 'approval',
        approvalKind: 'command',
        command: 'git status',
        questions: [
          { id: '__codex_approval', options: [{ label: 'allow_once' }, { label: 'decline' }] },
        ],
      },
    },
  }
  const reply = vi.fn().mockResolvedValue(true)
  const detail = (item: PendingEntry) => (
    <PendingDetail
      row={item}
      busy={false}
      draft=""
      setDraft={vi.fn()}
      discardDraft={vi.fn()}
      reply={reply}
      dismiss={vi.fn()}
      openOriginal={vi.fn()}
    />
  )
  await act(() => {
    renderer = create(detail(row))
  })
  const approve = 'request-user-input-inline-option-__codex_approval-0'
  expect(find(approve)).toHaveLength(1)
  expect(find('pending-send')).toHaveLength(0)
  await act(() => renderer.update(detail({ ...row, cached: true })))
  expect(find(approve)).toHaveLength(0)
  await act(() => renderer.update(detail({ ...row, replyTarget: 'task' })))
  expect(find('pending-choice-0')).toHaveLength(0)
  expect(find('pending-send')).toHaveLength(0)
  expect(reply).not.toHaveBeenCalled()
  await act(() => renderer.update(detail(row)))
  await act(() => find(approve)[0]!.props.onPress())
  expect(reply).toHaveBeenCalledWith({
    requestId: 0,
    interactionScope: 'turn-1',
    answers: { __codex_approval: { answers: ['allow_once'] } },
  })
})

it.each(['backend', 'local'] as const)(
  'cancels opening a %s discussion on disconnect and waits for a new tap',
  async store => {
    const row: PendingEntry = {
      id: 'project',
      source: 'project',
      title: 'Task',
      question: 'Review',
      timestamp: 1,
      cached: true,
      projectItem: true,
      issue: { store, projectId: 'p', issueId: 'i' },
    }
    const navigate = vi.fn()
    const project = { id: 'p', project_store: store }
    const gate = Promise.withResolvers<(typeof project)[]>()
    const load = vi.fn(async () => [project]).mockReturnValueOnce(gate.promise)
    const catalog = createAsyncResource('projects', load)
    const service = store === 'local' ? { localProjects: catalog } : { cloudProjects: catalog }
    const queue = {
      subscribe: () => () => {},
      getSnapshot: () => row,
      find: () => row,
      isBusy: () => false,
      getDraft: () => '',
    } as unknown as React.ContextType<typeof PendingContext>
    const props = {
      navigation: { navigate },
      route: { params: { id: row.id, history: false } },
    } as unknown as Screen<'pendingDetail'>
    function screen(ready: boolean) {
      const value = {
        service,
        phone: {},
        localReady: store !== 'local' || ready,
        cloudReady: store !== 'backend' || ready,
      } as unknown as React.ContextType<typeof Context>
      return (
        <Context.Provider value={value}>
          <PendingContext.Provider value={queue}>
            <PendingDetailScreen {...props} />
          </PendingContext.Provider>
        </Context.Provider>
      )
    }
    const open = () => act(async () => find('pending-discussion')[0]!.props.onPress())
    await act(() => {
      renderer = create(screen(true))
    })
    await open()
    expect(find('pending-dismiss')[0]!.props.disabled).toBe(true)
    await act(() => renderer.update(screen(false)))
    expect(find('pending-discussion')).toHaveLength(0)
    expect(find('pending-dismiss')[0]!.props.disabled).toBe(false)
    await act(async () => gate.resolve([project]))
    await act(() => renderer.update(screen(true)))
    expect(navigate).not.toHaveBeenCalled()
    await open()
    expect(navigate).toHaveBeenCalledExactlyOnceWith(
      'issue',
      expect.objectContaining({ project, id: 'i' })
    )
    await open()
    expect(navigate).toHaveBeenCalledTimes(2)
    expect(load).toHaveBeenCalledTimes(2)
  }
)

it('loads only project members on demand, revokes a stale selection and never submits an answer when assigning', async () => {
  const members = vi.fn().mockResolvedValue([{ user_id: 8, user_name: 'other' }])
  const context = {
    service: { members },
    userId: 7,
    userLabel: 'me',
  } as unknown as React.ContextType<typeof Context>
  const request: NonNullable<PendingEntry['sharedRequest']> = {
    id: 'q',
    project_id: 'p',
    issue_id: 'i',
    root_comment_id: 'root',
    runtime_device_id: 'desktop',
    runtime_task_id: 'task',
    item_id: 'item',
    question: 'Proceed?',
    recipient_user_id: null,
    recipient_name: null,
    responsible_user_id: 7,
    blocks_progress: true,
    status: 'pending',
    can_assign: true,
    version: 1,
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
  }
  const row: PendingEntry = {
    id: 'row',
    title: 'Issue',
    source: 'project',
    question: request.question,
    timestamp: 1,
    issue: { store: 'backend', projectId: 'p', issueId: 'i', rootCommentId: 'root' },
    sharedRequest: request,
  }
  const assign = vi.fn().mockResolvedValue(true)
  const reply = vi.fn()
  const detail = (item: PendingEntry) => (
    <Context.Provider value={context}>
      <PendingDetail
        row={item}
        busy={false}
        draft=""
        setDraft={vi.fn()}
        discardDraft={vi.fn()}
        reply={reply}
        assign={assign}
        dismiss={vi.fn()}
        openOriginal={vi.fn()}
      />
    </Context.Provider>
  )
  await act(() => {
    renderer = create(detail(row))
  })
  expect(members).not.toHaveBeenCalled()
  expect(find('pending-send')).toHaveLength(0)
  await act(async () => find('collab-pending-assign')[0]!.props.onPress())
  expect(members).toHaveBeenCalledWith(
    { id: 'p', project_store: 'backend' },
    expect.any(AbortSignal)
  )
  expect(find('collab-pending-person-8')).toHaveLength(1)
  await act(() =>
    renderer.update(detail({ ...row, sharedRequest: { ...request, can_assign: false } }))
  )
  expect(find('collab-pending-person-8')).toHaveLength(0)
  expect(find('collab-pending-assign')).toHaveLength(0)
  expect(assign).not.toHaveBeenCalled()
  await act(() => renderer.update(detail(row)))
  expect(find('collab-pending-person-8')).toHaveLength(0)
  await act(() => renderer.update(detail({ ...row, cached: true })))
  expect(find('collab-pending-assign')).toHaveLength(0)
  await act(() => renderer.update(detail(row)))
  await act(async () => find('collab-pending-assign')[0]!.props.onPress())
  await act(async () => find('collab-pending-person-8')[0]!.props.onPress())
  expect(assign).toHaveBeenCalledWith({ id: 8, name: 'other' })
  expect(reply).not.toHaveBeenCalled()
})
