import { createDrafts, DraftContext } from './drafts'
import { InlineBack } from '../InlineBack'
import React from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { expect, it, vi } from 'vitest'
import { createCollaboration } from '@/services/collaboration'
import { showErrorAlert } from '@/services/errorAlerts'
import { indexConversations, resolveWorkspaceSelection } from '@/domain/work'
import { installReactNativeAbortGlobals } from '../../../test/reactNativeAbortController'
import {
  runnerModelKey,
  type RunnerModel,
} from '../../../../packages/collaboration/src/agent-form/runnerRouting'
import type { ProjectChatClient } from '../../../../packages/chat-core/src/project-chat'
import { FilePreviewContext, type MobileFilePreviewActions } from '../files/FilePreviewContext'
import { Context, createAsyncResource, type Screen } from './context'
import { Detail } from './Detail'
import { IssueBody } from './IssueBody'
import type { DetailRow, DetailSection } from './DetailRows'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
vi.mock('../LiquidGlass', () => ({
  LiquidGlassSurface: 'GlassSurface',
  LiquidGlassButton: 'GlassButton',
}))
vi.mock('@expo/vector-icons/Ionicons', () => ({ default: 'Icon' }))
vi.mock('@react-navigation/native', () => ({ useIsFocused: () => true, usePreventRemove: vi.fn() }))
vi.mock('@react-navigation/elements', () => ({ useHeaderHeight: () => 103 }))
vi.mock('expo-linear-gradient', () => ({ LinearGradient: 'Gradient' }))
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ bottom: 34 }),
  SafeAreaProvider: 'SafeAreaProvider',
  SafeAreaView: 'SafeAreaView',
}))
vi.mock('@/services/errorAlerts', () => ({ showErrorAlert: vi.fn() }))
vi.mock('react-native-paper', () => ({
  Text: 'Text',
  useTheme: () => ({ colors: { elevation: {}, onSurfaceVariant: '#888888' } }),
}))
vi.mock('expo-crypto', () => ({ randomUUID: () => 'uuid' }))
vi.mock('react-native-keyboard-controller', () => ({
  KeyboardAvoidingView: 'KeyboardAvoidingView',
  KeyboardGestureArea: 'KeyboardGestureArea',
  KeyboardChatScrollView: 'KeyboardChatScrollView',
  KeyboardStickyView: 'KeyboardStickyView',
}))
vi.mock('react-native-reanimated', () => ({
  useSharedValue: (value: number) => React.useRef({ value }).current,
}))
vi.mock('react-native-enriched-markdown', () => ({ EnrichedMarkdownText: 'Markdown' }))
vi.mock('../errors/ErrorNotice', () => ({ ErrorNotice: 'ErrorNotice' }))
vi.mock('./AgentRun', () => ({ AgentRun: 'AgentRun' }))
vi.mock('./Compose', () => ({ PeoplePicker: ({ prefix }: { prefix: React.ReactNode }) => prefix }))
vi.mock('react-native', () => ({
  View: 'View',
  TextInput: 'TextInput',
  RefreshControl: 'RefreshControl',
  Pressable: 'Pressable',
  ActivityIndicator: 'ActivityIndicator',
  Modal: 'Modal',
  ScrollView: 'ScrollView',
  FlatList: ({
    ListHeaderComponent,
    data,
    renderItem,
  }: {
    ListHeaderComponent: React.ReactNode
    data: RunnerModel[]
    renderItem: (props: { item: RunnerModel }) => React.ReactNode
  }) => (
    <>
      {ListHeaderComponent}
      {data.map(item => (
        <React.Fragment key={runnerModelKey(item)}>{renderItem({ item })}</React.Fragment>
      ))}
    </>
  ),
  SectionList: ({
    ListHeaderComponent,
    sections,
    renderSectionHeader,
    renderItem,
  }: {
    ListHeaderComponent: React.ReactNode
    sections: DetailSection[]
    renderSectionHeader: (props: { section: DetailSection }) => React.ReactNode
    renderItem: (props: { section: DetailSection; item: DetailRow }) => React.ReactNode
  }) => (
    <>
      {ListHeaderComponent}
      {sections.map(section => (
        <React.Fragment key={section.key}>
          {renderSectionHeader({ section })}
          {section.data.map(item => (
            <React.Fragment
              key={
                'taskId' in item
                  ? item.id
                  : item.kind === 'reply'
                    ? item.message.messageId
                    : item.index
              }
            >
              {renderItem({ section, item })}
            </React.Fragment>
          ))}
        </React.Fragment>
      ))}
    </>
  ),
  Platform: { OS: 'ios' },
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 0.5 },
}))

async function mountDetail(invited = false, content = '修复完成') {
  const project = {
    id: 'p',
    name: 'Mobile',
    task_provider: 'gitlab',
    project_store: 'backend',
    access_role: 'Owner',
    current_user_id: 7,
  }
  const issue = {
    id: 'i',
    cloud_project_id: 'p',
    invited_only: invited,
    title: '引用回复',
    is_unread: true,
    activity_read_sequence: 1,
    version: 3,
    content_revision: 2,
    created_at: '2026-12-27T04:00:00Z',
    badges: [{ id: 'pr', label: 'PR #1234', url: 'https://example.test/pull/1234' }],
    can_view_detail: true,
    can_edit: true,
    status: 'pending',
    description: [
      '请检查 **浅色模式** 和 `feature_12345_example_view`',
      'Feedback report: WF-00000000-0000-4000-8000-000000000001',
      '[feedback.zip](/uploads/a/feedback.zip)\n<!-- wegent-attachment:gitlab-Zip1 -->',
      '![修复(浅色).png](/uploads/b/修复(浅色).png)\n<!-- wegent-attachment:gitlab-Png1 -->',
      '![修复(浅色).png](wegent://attachments/gitlab-Png1)',
    ].join('\n\n'),
  }
  const root = {
    projectId: 'p',
    taskId: 'i',
    sequenceNumber: 1,
    messageId: 'root',
    sender: { type: 'agent', id: 'bot', name: '研发工程师' },
    metadata: { dispatch_role: 'manager' },
    type: 'text',
    status: 'completed',
    content,
    traceState: 'available',
    runtimeAddress: { deviceId: 'pc', taskId: 't' },
    createdAt: '2026-12-27T04:01:00Z',
    updatedAt: '2026-12-27T04:01:00Z',
  }
  const reply = {
    ...root,
    messageId: 'reply',
    rootMessageId: 'root',
    replyToMessageId: 'root',
    sequenceNumber: 2,
    content: '请确认',
    metadata: { mentions: [{ type: 'user', id: '7' }] },
  }
  const task = {
    id: 'one',
    task_user_id: 7,
    loop_item_id: 'i',
    task_id: 't',
    device_id: 'pc',
    task_title: '引用回复栏不透明修复'.repeat(5),
  }
  let finishComments!: () => void
  let finishFiles!: () => void
  let finishBindings!: () => void
  const bindings = new Promise<void>(resolve => {
    finishBindings = resolve
  })
  const comments = new Promise<void>(resolve => {
    finishComments = resolve
  })
  const files = new Promise<void>(resolve => {
    finishFiles = resolve
  })
  const get = vi.fn(async (url: string) => {
    if (url.endsWith('/attachments')) await files
    if (url.endsWith('/tasks')) await bindings
    if (url.endsWith('/tasks'))
      return [task, { ...task, id: 'two', task_user_id: 8, task_title: 'private task title' }]
    if (url.endsWith('/attachments'))
      return [{ id: 'gitlab-Png1', display_name: '修复(浅色).png', loop_item_id: 'i' }]
    return issue
  })
  const unsubscribe = vi.fn()
  const subscribe = vi.fn(async () => {
    await comments
    return {
      unsubscribe,
      snapshot: {
        currentUserId: '7',
        latestSequence: 3,
        messages: [
          root,
          reply,
          { ...reply, messageId: 'reply2', sequenceNumber: 3 },
          {
            ...root,
            messageId: 'other',
            content: 'other discussion',
            sequenceNumber: 4,
            sender: { type: 'user', id: '7', name: 'me' },
          },
          { ...root, taskId: 'different', messageId: 'foreign', content: 'wrong issue' },
        ],
      },
    }
  })
  const executeTaskComment = vi
    .fn<NonNullable<ProjectChatClient['executeTaskComment']>>()
    .mockResolvedValue([])
  const send = vi.fn(async () => ({
    ...root,
    messageId: 'sent',
    sequenceNumber: 5,
    content: 'draft',
  }))
  const post = vi.fn(async (_url: string, _data: unknown) => ({
    ...issue,
    activity_read_sequence: 4,
    is_unread: false,
  }))
  const projects = vi.fn(async () => ({ items: [project] }))
  if (invited) projects.mockResolvedValueOnce({ items: [] })
  const service = createCollaboration(
    {
      get: async <T,>(url: string) =>
        (url === '/v1/cloud-projects' ? await projects() : await get(url)) as T,
      post: async <T,>(url: string, data: unknown) => (await post(url, data)) as T,
      patch: vi.fn(),
      delete: vi.fn(),
    },
    null,
    7,
    'me'
  )
  const openFile = vi.fn()
  const openTask = vi.fn()
  const value = {
    service,
    cloudReady: true,
    localReady: false,
    userId: 7,
    openTask,
    changed: vi.fn(),
    runtime: {
      api: {
        projectChat: () => ({ subscribe, send, executeTaskComment }),
        collaborationTask: async () => ({
          taskId: 't',
          workspacePath: '/checkout',
          runtime: 'codex',
        }),
      },
      devices: [{ device_id: 'pc', name: 'My Mac' }],
    },
  } as unknown as React.ContextType<typeof Context>
  const props = {
    navigation: { setOptions: vi.fn() },
    route: { params: { id: 'i', project: invited ? null : project, projectId: 'p' } },
  } as unknown as Screen<'issue'>
  let renderer!: ReactTestRenderer
  const screen = (cloudReady: boolean) => (
    <FilePreviewContext.Provider value={{ openFile } as unknown as MobileFilePreviewActions}>
      <Context.Provider value={{ ...value!, cloudReady }}>
        <Detail {...props} />
      </Context.Provider>
    </FilePreviewContext.Provider>
  )
  await act(async () => {
    renderer = create(screen(true))
  })
  const control = (testID: string) => renderer.root.findByProps({ testID }).props
  const press = (testID: string) =>
    act(async () => {
      control(testID).onPress()
    })
  return {
    renderer,
    changed: value!.changed,
    projects,
    project,
    connect: (ready: boolean) =>
      act(async () => {
        renderer.update(screen(ready))
        if (!ready) service.invalidateProjects('backend')
      }),
    issue,
    control,
    press,
    finishComments,
    finishFiles,
    finishBindings,
    get,
    post,
    openFile,
    openTask,
    service,
    subscribe,
    send,
    executeTaskComment,
    task,
    unsubscribe,
  }
}

it('extends short Markdown previews and preserves expansion across full-screen reading', async () => {
  const content = '**修复完成** '.repeat(240).trim()
  const { renderer, control, press, finishComments } = await mountDetail(false, content)
  try {
    await act(async () => finishComments())
    const initial = control('collab-body-comment-root')
    expect(initial.markdown.length).toBeLessThan(content.length)
    await act(async () => initial.onPreviewLayout({ nativeEvent: { height: 0 } }))
    const comment = control('collab-body-comment-root')
    expect(comment.markdown.length).toBeGreaterThan(initial.markdown.length)
    expect(comment.previewLines).toBe(8)
    await act(async () => comment.onPreviewLayout({ nativeEvent: { height: 182 } }))
    await press('collab-expand-comment-root')
    expect(control('collab-expand-comment-root').accessibilityState.expanded).toBe(true)
    await press('collab-fullscreen-comment-root')
    expect(control('collab-reader-comment-root').markdown).toBe(content)
    await press('collab-mode-comment-root')
    expect(renderer.root.findAllByProps({ testID: 'collab-reader-comment-root' })).toHaveLength(0)
    await press('collab-close-comment-root')
    expect(control('collab-expand-comment-root').accessibilityState.expanded).toBe(true)
    await press('collab-expand-comment-root')
    expect(control('collab-body-comment-root').markdown).toBe(comment.markdown)
    await act(async () =>
      control('collab-body-comment-root').onPreviewLayout({ nativeEvent: { height: 0 } })
    )
    expect(control('collab-body-comment-root').markdown).toBe(content)
    await act(async () =>
      control('collab-body-comment-root').onPreviewLayout({ nativeEvent: { height: 0 } })
    )
    expect(renderer.root.findAllByProps({ testID: 'collab-expand-comment-root' })).toHaveLength(0)
  } finally {
    await act(async () => renderer.unmount())
  }
})

it('renders provider attachments without exposing metadata, groups Issue discussions and gates task reads and titles', async () => {
  const {
    renderer,
    control,
    press,
    finishComments,
    finishFiles,
    finishBindings,
    get,
    post,
    openFile,
    openTask,
    send,
    executeTaskComment,
    task,
    unsubscribe,
  } = await mountDetail()
  try {
    const dock = () => control('collab-comment-dock')
    const scrollProps = () => {
      const list = control('collab-detail')
      return list.renderScrollComponent({ refreshControl: list.refreshControl }).props
    }
    const measure = (height: number) =>
      act(() => {
        dock().onLayout({ nativeEvent: { layout: { height } } })
      })
    expect(renderer.root.findAllByType('KeyboardAvoidingView' as never)).toHaveLength(0)
    expect(dock().style.bottom).toBe(34)
    expect(dock().offset.opened).toBe(dock().style.bottom)
    expect(scrollProps().offset).toBe(dock().offset.opened)
    expect(scrollProps().refreshControl.props.onRefresh).toEqual(expect.any(Function))
    expect(scrollProps().keyboardLiftBehavior).toBe('whenAtEnd')
    const gesture = () => renderer.root.findByType('KeyboardGestureArea' as never).props
    expect(gesture().textInputNativeID).toBe(control('collab-comment').nativeID)
    await measure(66)
    expect(scrollProps().extraContentPadding.value).toBe(66)
    expect(gesture().offset).toBe(66)
    const description = control('collab-body-description')
    expect(description.markdown).toBe('请检查 **浅色模式** 和 `feature_12345_example_view`')
    expect(description.markdownStyle.code).toMatchObject({
      backgroundColor: 'transparent',
      borderColor: 'transparent',
    })
    expect(description.markdownStyle.codeBlock.padding).toBe(12)
    expect(description.markdownStyle.link).toMatchObject({
      underline: true,
      color: expect.any(String),
    })
    expect(control('collab-comment-send').disabled).toBe(true)
    expect(renderer.root.findAllByProps({ testID: 'collab-author' })).toHaveLength(0)
    expect(renderer.root.findAllByProps({ testID: 'collab-file-description-2' })).toHaveLength(0)
    expect(get.mock.calls.map(([url]) => url)).toEqual(['/v1/loop-items/i'])
    await press('collab-file-description-1')
    expect(openFile).not.toHaveBeenCalled()
    await act(async () => finishComments())
    expect(control('collab-body-comment-root').markdown).toBe('修复完成')
    expect(renderer.root.findAllByProps({ testID: 'collab-body-comment-foreign' })).toHaveLength(0)
    expect(renderer.root.findAllByProps({ testID: 'collab-body-comment-reply' })).toHaveLength(0)
    await press('collab-replies-root')
    expect(control('collab-body-comment-reply').markdown).toBe('请确认')
    await press('collab-replies-root')
    await press('collab-filter-mentions')
    expect(control('collab-body-comment-reply').markdown).toBe('请确认')
    expect(renderer.root.findAllByProps({ testID: 'collab-body-comment-other' })).toHaveLength(0)
    await press('collab-filter-unread')
    expect(control('collab-body-comment-root').markdown).toBe('修复完成')
    expect(renderer.root.findAllByProps({ testID: 'collab-body-comment-other' })).toHaveLength(0)
    expect(post).not.toHaveBeenCalled()
    await press('collab-mark-read')
    expect(post).toHaveBeenCalledWith('/v1/loop-items/i/read', {
      activity_sequence: 4,
      content_revision: 2,
    })
    expect(renderer.root.findAllByProps({ testID: 'collab-mark-read' })).toHaveLength(0)
    expect(renderer.root.findAllByProps({ testID: 'collab-body-comment-root' })).toHaveLength(0)
    expect(control('collab-filter-unread').accessibilityState.selected).toBe(true)
    await press('collab-filter-all')
    expect(renderer.root.findAllByProps({ testID: 'collab-body-comment-reply' })).toHaveLength(0)
    await act(async () => finishFiles())
    expect(openFile).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'gitlab-Png1', issueId: 'i' })
    )
    await act(() => control('collab-comment').onChangeText('draft'))
    await press('collab-owner')
    await press('collab-owner-cancel')
    expect(control('collab-comment').value).toBe('draft')
    await press('collab-owner')
    await act(() => renderer.root.findByType(InlineBack).props.onBack())
    expect(control('collab-comment').value).toBe('draft')
    await press('collab-reply-root')
    await measure(110)
    expect(scrollProps().extraContentPadding.value).toBe(110)
    expect(gesture().offset).toBe(110)
    await measure(156)
    expect(scrollProps().extraContentPadding.value).toBe(156)
    expect(gesture().offset).toBe(156)
    expect(control('collab-comment-send').accessibilityLabel).toBe('发送回复')
    expect(control('collab-comment-send').disabled).toBe(false)
    await press('collab-comment-send')
    await measure(66)
    expect(scrollProps().extraContentPadding.value).toBe(66)
    expect(gesture().offset).toBe(66)
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: 'p',
        taskId: 'i',
        text: 'draft',
        replyToMessageId: 'root',
      })
    )
    expect(executeTaskComment.mock.calls[0][0]).toEqual({
      projectId: 'p',
      taskId: 'i',
      triggerMessageId: 'sent',
      attachmentIds: [],
    })
    await press('collab-updates')
    expect(JSON.stringify(renderer.toJSON())).toContain('创建事项')
    await press('collab-execution-root')
    await press('collab-execution-root')
    await press('collab-tasks')
    expect(openTask).not.toHaveBeenCalled()
    await act(async () => finishBindings())
    expect(openTask).toHaveBeenCalledOnce()
    const tree = JSON.stringify(renderer.toJSON())
    expect(tree).toContain(task.task_title)
    expect(tree).not.toContain('private task title')
    expect(control('collab-task-two').disabled).toBe(true)
    await press('collab-task-one')
    expect(openTask).toHaveBeenCalledWith(
      expect.objectContaining({ title: task.task_title, deviceName: 'My Mac' })
    )
    const conversation = openTask.mock.lastCall![0]
    const project = { key: 'source', name: 'Source' }
    const workspace = {
      deviceId: 'pc',
      deviceName: 'My Mac',
      deviceStatus: 'online',
      available: true,
      workspacePath: '/source',
      tasks: [{ taskId: 't', title: 'Task', runtime: 'codex', workspacePath: '/checkout' }],
    }
    const { tasks } = indexConversations({
      projects: [{ project, deviceWorkspaces: [workspace] }],
      chats: [],
      totalTasks: 1,
    })
    expect(resolveWorkspaceSelection({ conversation }, tasks)?.project).toBe(project)
    for (const conflict of [
      { projectKey: 'other' },
      { projectStateDeviceId: 'other' },
      { address: { ...conversation.address, workspacePath: '/different' } },
      { address: { ...conversation.address, deviceId: 'other' } },
    ])
      expect(
        resolveWorkspaceSelection({ conversation: { ...conversation, ...conflict } }, tasks)
      ).toBeNull()
    await press('collab-tasks')
    expect(renderer.root.findAllByProps({ testID: 'collab-task-one' })).toHaveLength(0)
    await press('collab-tasks')
    expect(get.mock.calls.filter(([url]) => url.endsWith('/tasks'))).toHaveLength(1)
  } finally {
    await act(() => renderer.unmount())
    expect(unsubscribe).toHaveBeenCalledOnce()
  }
})

it('uses the current role after reconnect and keeps the draft while access is reduced', async () => {
  const { renderer, control, finishComments, connect, projects, project } = await mountDetail()
  try {
    await act(async () => finishComments())
    await act(() => control('collab-comment').onChangeText('pending edit'))
    await connect(false)
    projects.mockResolvedValueOnce({ items: [{ ...project, access_role: 'Viewer' }] })
    await connect(true)
    expect(control('collab-detail')).toBeDefined()
    for (const testID of ['collab-owner', 'collab-comment'])
      expect(renderer.root.findAllByProps({ testID })).toHaveLength(0)
    await connect(false)
    await connect(true)
    expect(control('collab-comment').value).toBe('pending edit')
    expect(control('collab-owner')).toBeDefined()
  } finally {
    await act(() => renderer.unmount())
  }
})

it('restores project permissions for a route opened by invitation', async () => {
  const { renderer, connect, issue, control, finishComments } = await mountDetail(true)
  try {
    await act(async () => finishComments())
    expect(renderer.root.findAllByProps({ testID: 'collab-owner' })).toHaveLength(0)
    await act(() => control('collab-comment').onChangeText('draft'))
    await connect(false)
    issue.invited_only = false
    await connect(true)
    expect(control('collab-owner')).toBeDefined()
    expect(control('collab-comment').value).toBe('draft')
  } finally {
    await act(() => renderer.unmount())
  }
})

it('ignores an old failure but reports a new failure after reconnect', async () => {
  const { renderer, connect, post, press, finishComments } = await mountDetail()
  try {
    await act(async () => finishComments())
    const receipt = Promise.withResolvers<never>()
    post.mockReturnValueOnce(receipt.promise)
    await press('collab-mark-read')
    expect(post).toHaveBeenCalledOnce()
    await connect(false)
    await connect(true)
    const old = new Error('old session')
    await act(async () => receipt.reject(old))
    expect(showErrorAlert).not.toHaveBeenCalledWith(old, expect.anything())
    const current = new Error('current session')
    post.mockRejectedValueOnce(current)
    await press('collab-mark-read')
    expect(showErrorAlert).toHaveBeenCalledWith(current, { title: '未能标记已读' })
  } finally {
    await act(() => renderer.unmount())
  }
})

it('does not publish a read receipt from a disconnected session', async () => {
  const { renderer, press, connect, post, changed, issue, control, finishComments } =
    await mountDetail()
  try {
    await act(async () => finishComments())
    const receipt = Promise.withResolvers<void>()
    const respond = post.getMockImplementation()!
    post.mockImplementationOnce(async (...args) => {
      await receipt.promise
      return respond(...args)
    })
    await press('collab-mark-read')
    expect(post).toHaveBeenCalledOnce()
    await connect(false)
    issue.version++
    await connect(true)
    await act(async () => receipt.resolve())
    expect(changed).not.toHaveBeenCalled()
    expect(control('collab-mark-read')).toBeDefined()
  } finally {
    await act(() => renderer.unmount())
  }
})

it('keeps detail retry available when the invitation is absent from the catalog', async () => {
  const { renderer, connect, projects, get, control } = await mountDetail(true)
  try {
    await connect(false)
    projects.mockResolvedValueOnce({ items: [] })
    const detail = Promise.withResolvers<never>()
    get.mockReturnValueOnce(detail.promise)
    await connect(true)
    expect(renderer.root.findAllByProps({ children: '项目已移除或无权访问' })).toHaveLength(0)
    const failure = new Error('detail unavailable')
    await act(async () => detail.reject(failure))
    const notice = control('collab-error-detail')
    expect(notice.error).toBe(failure)
    await act(async () => notice.onRetry())
    expect(control('collab-detail')).toBeDefined()
  } finally {
    await act(() => renderer.unmount())
  }
})

it('keeps the invited discussion subscribed when the catalog has no matching project', async () => {
  const { renderer, connect, projects, issue, subscribe, finishComments } = await mountDetail()
  try {
    await act(async () => finishComments())
    await connect(false)
    Object.assign(issue, { invited_only: true })
    const pending = Promise.withResolvers<{ items: [] }>()
    projects.mockReturnValueOnce(pending.promise)
    await connect(true)
    const count = subscribe.mock.calls.length
    expect(count).toBeGreaterThan(1)
    await act(async () => pending.resolve({ items: [] }))
    expect(subscribe).toHaveBeenCalledTimes(count)
  } finally {
    await act(() => renderer.unmount())
  }
})

it('restores a reply draft on reconnect without submitting it', async () => {
  const { renderer, control, press, finishComments, connect, send, get, issue } =
    await mountDetail()
  try {
    await act(async () => finishComments())
    await press('collab-reply-root')
    await act(() => control('collab-comment').onChangeText('keep my reply'))
    await connect(false)
    expect(renderer.root.findAllByProps({ testID: 'collab-comment' })).toHaveLength(0)
    get.mockResolvedValueOnce({
      ...issue,
      title: 'Reconnected issue',
      version: issue.version + 1,
    })
    await connect(true)
    expect(JSON.stringify(renderer.toJSON())).toContain('Reconnected issue')
    expect(control('collab-comment').value).toBe('keep my reply')
    expect(control('collab-comment').placeholder).toBe('写回复…')
    expect(send).not.toHaveBeenCalled()
  } finally {
    await act(() => renderer.unmount())
  }
})

it.each([false, true])(
  'applies a late save receipt only to the submitted draft (edited=%s)',
  async edited => {
    const { renderer, control, press, finishComments, connect, send } = await mountDetail()
    try {
      await act(async () => finishComments())
      const receipt = Promise.withResolvers<void>()
      const save = send.getMockImplementation()!
      send.mockImplementationOnce(() => receipt.promise.then(save))
      await press('collab-reply-root')
      await act(() => control('collab-comment').onChangeText('initial'))
      await press('collab-comment-send')
      await connect(false)
      await connect(true)
      await act(() => control('collab-comment').onChangeText(' initial  '))
      expect(control('collab-comment').value).toBe(' initial  ')
      await press('collab-reply-root')
      expect(control('collab-comment-send').disabled).toBe(true)
      await press('collab-comment-send')
      expect(send).toHaveBeenCalledOnce()
      if (edited) await act(() => control('collab-comment').onChangeText('new draft'))
      await act(async () => receipt.resolve())
      expect(control('collab-comment').value).toBe(edited ? 'new draft' : '')
      expect(send).toHaveBeenCalledOnce()
    } finally {
      await act(() => renderer.unmount())
    }
  }
)

it('clears only saved drafts and distinguishes execution failure from send failure', async () => {
  const { renderer, control, press, finishComments, send, executeTaskComment } = await mountDetail()
  try {
    await act(async () => finishComments())
    const failure = new Error('Device offline')
    executeTaskComment.mockRejectedValueOnce(failure)
    await act(() => control('collab-comment').onChangeText('continue'))
    await press('collab-comment-send')
    expect(control('collab-comment').value).toBe('')
    expect(showErrorAlert).toHaveBeenCalledWith(failure, {
      title: expect.stringContaining('评论已发送'),
    })
    expect(send).toHaveBeenCalledOnce()
    send.mockRejectedValueOnce(failure)
    await act(() => control('collab-comment').onChangeText('unsaved'))
    await press('collab-comment-send')
    expect(control('collab-comment').value).toBe('unsaved')
    expect(executeTaskComment).toHaveBeenCalledOnce()
  } finally {
    await act(() => renderer.unmount())
  }
})

it.each([true, false])(
  'reports the save outcome after discussion access is lost (saved=%s)',
  async saved => {
    const { renderer, control, press, finishComments, send, subscribe, executeTaskComment } =
      await mountDetail()
    try {
      vi.mocked(showErrorAlert).mockClear()
      await act(async () => finishComments())
      const pending = Promise.withResolvers<void>()
      const save = send.getMockImplementation()!
      send.mockImplementationOnce(() => pending.promise.then(save))
      await act(() => control('collab-comment').onChangeText('in flight'))
      await press('collab-comment-send')
      subscribe.mockRejectedValueOnce(new Error('Access revoked'))
      await act(async () => control('collab-detail').refreshControl.props.onRefresh())
      expect(control('collab-error-comments').error).toBe('Access revoked')
      const failure = new Error('Save failed')
      await act(async () => (saved ? pending.resolve() : pending.reject(failure)))
      expect(control('collab-comment').value).toBe(saved ? '' : 'in flight')
      if (saved) expect(showErrorAlert).not.toHaveBeenCalled()
      else expect(showErrorAlert).toHaveBeenCalledWith(failure, { title: '评论未发送' })
      expect(executeTaskComment).not.toHaveBeenCalled()
    } finally {
      await act(() => renderer.unmount())
    }
  }
)

it('reports mention lookup failures only while the Issue is open', async () => {
  const { renderer, control, press, finishComments, service, send } = await mountDetail()
  const lookup = Promise.withResolvers<[]>()
  try {
    vi.mocked(showErrorAlert).mockClear()
    await act(async () => finishComments())
    const failure = new Error('Lookup failed')
    vi.spyOn(service, 'projectAgentMentions')
      .mockRejectedValueOnce(failure)
      .mockReturnValueOnce(lookup.promise)
    await act(() => control('collab-comment').onChangeText('@QA review'))
    await press('collab-comment-send')
    expect(showErrorAlert).toHaveBeenCalledWith(failure, { title: '评论未发送' })
    expect(control('collab-comment').value).toBe('@QA review')
    await press('collab-comment-send')
  } finally {
    await act(() => renderer.unmount())
  }
  await act(async () => lookup.resolve([]))
  expect(showErrorAlert).toHaveBeenCalledOnce()
  expect(send).not.toHaveBeenCalled()
})

it.each(['before', 'after'])(
  'keeps the saved comment refresh when it completes %s the next save fails',
  async timing => {
    const { renderer, control, press, finishComments, issue, get, service, send } =
      await mountDetail()
    try {
      await act(async () => finishComments())
      const detail = vi.spyOn(service, 'detail')
      const first = Promise.withResolvers<typeof issue>()
      get.mockReturnValueOnce(first.promise)
      await act(() => control('collab-comment').onChangeText('first'))
      await press('collab-comment-send')
      const second = Promise.withResolvers<never>()
      send.mockReturnValueOnce(second.promise)
      await act(() => control('collab-comment').onChangeText('second'))
      await press('collab-comment-send')
      const refresh = () =>
        act(async () => first.resolve({ ...issue, version: 4, title: 'Saved Issue' }))
      if (timing === 'before') await refresh()
      expect(JSON.stringify(renderer.toJSON())).not.toContain('Saved Issue')
      await act(async () => second.reject(new Error('Save failed')))
      if (timing === 'after') await refresh()
      expect(JSON.stringify(renderer.toJSON())).toContain('Saved Issue')
      expect(control('collab-comment').value).toBe('second')
      expect(detail).toHaveBeenCalledOnce()
    } finally {
      await act(() => renderer.unmount())
    }
  }
)

it.each(['save', 'execution'])(
  'keeps the newest Issue when an earlier refresh returns during the next %s',
  async phase => {
    const { renderer, control, press, finishComments, issue, get, send, executeTaskComment } =
      await mountDetail()
    try {
      await act(async () => finishComments())
      const first = Promise.withResolvers<typeof issue>()
      const second = Promise.withResolvers<void>()
      get
        .mockReturnValueOnce(first.promise)
        .mockResolvedValueOnce({ ...issue, version: 5, title: 'Latest Issue' })
      await act(() => control('collab-comment').onChangeText('first'))
      await press('collab-comment-send')
      expect(control('collab-comment').editable).toBe(true)
      if (phase === 'save') {
        const save = send.getMockImplementation()!
        send.mockImplementationOnce(() => second.promise.then(save))
      } else executeTaskComment.mockReturnValueOnce(second.promise.then(() => []))
      await act(() => control('collab-comment').onChangeText('second'))
      await press('collab-comment-send')
      await act(async () => first.resolve({ ...issue, version: 4, title: 'Previous Issue' }))
      expect(JSON.stringify(renderer.toJSON())).not.toContain('Previous Issue')
      await act(async () => second.resolve())
      expect(JSON.stringify(renderer.toJSON())).toContain('Latest Issue')
    } finally {
      await act(() => renderer.unmount())
    }
  }
)

it('confirms only requested routing fields and cancels without replaying the comment', async () => {
  const { renderer, control, press, finishComments, send, executeTaskComment } = await mountDetail()
  try {
    vi.mocked(showErrorAlert).mockClear()
    await act(async () => finishComments())
    installReactNativeAbortGlobals()
    const model = { runtime: 'codex' as const, provider: 'local', model_id: 'test' }
    const request = {
      runtime: 'codex',
      execution_policy: { mode: 'user_select' },
      model_policy: { mode: 'user_select' },
      cloud_models: [],
      cloud_only: false,
      environments: [
        {
          id: 'device',
          name: 'Mac',
          owner_type: 'user',
          status: 'online',
          models: [{ ...model, label: 'Test model' }],
        },
      ],
    }
    const accepted = vi.fn()
    executeTaskComment.mockImplementation(async (_, choose) => {
      accepted(await choose!(request))
      return []
    })
    await act(() => control('collab-comment').onChangeText('start'))
    await press('collab-comment-send')
    expect(control('collab-comment').value).toBe('')
    expect(control('collab-runner-confirm').disabled).toBe(true)
    await press('collab-runner-device-device')
    await press('collab-runner-model-' + runnerModelKey(model))
    await press('collab-runner-confirm')
    expect(accepted).toHaveBeenCalledWith({
      execution_policy: { mode: 'fixed', environment_id: 'device' },
      model: { ...model, source: 'native' },
    })
    await act(() => control('collab-comment').onChangeText('stop here'))
    await press('collab-comment-send')
    await press('collab-runner-cancel')
    expect(accepted).toHaveBeenCalledOnce()
    expect(control('collab-comment').value).toBe('')
    expect(send).toHaveBeenCalledTimes(2)
    expect(showErrorAlert).not.toHaveBeenCalled()
    executeTaskComment.mockImplementationOnce(async (_, choose) => {
      accepted(await choose!({ ...request, model_policy: { mode: 'fixed', model } }))
      return []
    })
    await act(() => control('collab-comment').onChangeText('fixed model'))
    await press('collab-comment-send')
    await press('collab-runner-device-device')
    await press('collab-runner-confirm')
    expect(accepted).toHaveBeenLastCalledWith({
      execution_policy: { mode: 'fixed', environment_id: 'device' },
    })
  } finally {
    await act(() => renderer.unmount())
    vi.unstubAllGlobals()
  }
})

it('restores an independent comment from creation when reopened through My Work', async () => {
  const scope = { drafts: createDrafts(), backend: 'account' }
  const value = {
    cloudReady: true,
    userId: 7,
    runtime: { devices: [] },
    service: {
      cloudProjects: createAsyncResource('projects', async () => []),
      detail: async () => ({
        id: 'i',
        title: 'Independent',
        cloud_project_id: '',
        status: 'pending',
        edit_context: { resources: [] },
      }),
      attachments: () => ({ invalidate: vi.fn(), dispose: vi.fn() }),
      comments: async () => [],
    },
  } as unknown as React.ContextType<typeof Context>
  const screen = (projectId?: string) => (
    <DraftContext.Provider value={scope}>
      <Context.Provider value={value}>
        <Detail
          {...({
            navigation: {},
            route: { params: { project: null, id: 'i', projectId } },
          } as unknown as Screen<'issue'>)}
        />
      </Context.Provider>
    </DraftContext.Provider>
  )
  let renderer!: ReactTestRenderer
  const input = () => renderer.root.findByProps({ testID: 'collab-comment' }).props
  try {
    await act(async () => {
      renderer = create(screen())
    })
    await act(() => input().onChangeText('unsent'))
    await act(() => renderer.update(screen('')))
    expect(input().value).toBe('unsent')
  } finally {
    await act(() => renderer.unmount())
  }
})

it('reveals the requested discussion once when its replies and variable-height rows arrive', async () => {
  const message = {
    taskId: 'i',
    projectId: 'p',
    sender: { type: 'user', id: '7', name: 'Me' },
    metadata: {},
    content: '讨论',
    createdAt: '2026-12-27T04:01:00Z',
  }
  const project = { id: 'p', project_store: 'local', access_role: 'Viewer' }
  const value = {
    localReady: true,
    userId: 7,
    runtime: { devices: [] },
    service: {
      localProjects: createAsyncResource('projects', async () => [project]),
      detail: async () => ({ id: 'i', title: '事项', cloud_project_id: 'p', status: 'pending' }),
      attachments: () => ({ invalidate: vi.fn(), dispose: vi.fn() }),
      comments: async () => [
        { ...message, taskId: 'another', messageId: 'wrong', sequenceNumber: 1 },
        { ...message, messageId: 'first', sequenceNumber: 2 },
        { ...message, messageId: 'root', sequenceNumber: 3 },
        { ...message, messageId: 'r1', rootMessageId: 'root', sequenceNumber: 4 },
        { ...message, messageId: 'r2', rootMessageId: 'root', sequenceNumber: 5 },
      ],
    },
  } as unknown as React.ContextType<typeof Context>
  const props = {
    navigation: {},
    route: { params: { id: 'i', project, rootCommentId: 'root' } },
  } as unknown as Screen<'issue'>
  let renderer!: ReactTestRenderer
  let frame!: () => void
  const schedule = vi.fn((callback: () => void) => {
    frame = callback
    return 1
  })
  vi.stubGlobal('requestAnimationFrame', schedule)
  vi.stubGlobal('cancelAnimationFrame', vi.fn())
  try {
    await act(async () => {
      renderer = create(
        <Context.Provider value={value}>
          <Detail {...props} />
        </Context.Provider>
      )
    })
    const control = (testID: string) => renderer.root.findByProps({ testID }).props
    const list = () => control('collab-detail')
    expect(control('collab-replies-root').accessibilityState.expanded).toBe(true)
    expect(control('collab-body-comment-r2').markdown).toBe('讨论')
    const scrollToEnd = vi.fn()
    const scrollToLocation = vi.fn().mockImplementationOnce(() => {
      list().onScrollToIndexFailed({ highestMeasuredFrameIndex: 1 })
    })
    list().ref.current = { scrollToLocation, getScrollResponder: () => ({ scrollToEnd }) }
    await act(() => frame())
    expect(scrollToEnd).toHaveBeenCalledOnce()
    list().onContentSizeChange()
    await act(() => frame())
    expect(scrollToLocation).toHaveBeenLastCalledWith(
      expect.objectContaining({ sectionIndex: 0, itemIndex: 2, viewOffset: 111 })
    )
    await act(() => control('collab-replies-root').onPress())
    expect(control('collab-replies-root').accessibilityState.expanded).toBe(false)
    schedule.mockClear()
    list().onContentSizeChange()
    expect(schedule).not.toHaveBeenCalled()
  } finally {
    await act(() => renderer?.unmount())
    vi.unstubAllGlobals()
  }
})

it('keeps an attachment request alive while the same reply is streaming', async () => {
  const openFile = vi.fn()
  const preview = { openFile } as unknown as MobileFilePreviewActions
  const file = {
    kind: 'issue-attachment' as const,
    id: 'file',
    name: 'data.zip',
    issueId: 'i',
    mimeType: 'application/zip',
  }
  let finish!: () => void
  const pending = new Promise<void>(resolve => {
    finish = resolve
  })
  const files = {
    open: async () => {
      await pending
      return file
    },
    invalidate: vi.fn(),
    dispose: vi.fn(),
  }
  const view = (text: string) => (
    <FilePreviewContext.Provider value={preview}>
      <IssueBody
        content={'[data.zip](wegent://attachments/file)\n' + text}
        files={files}
        id="reply"
      />
    </FilePreviewContext.Provider>
  )
  let tree!: ReactTestRenderer
  await act(() => {
    tree = create(view('a'))
  })
  try {
    await act(() => tree.root.findByProps({ testID: 'collab-file-reply-0' }).props.onPress())
    await act(() => tree.update(view('abc')))
    await act(async () => finish())
    expect(openFile).toHaveBeenCalledWith(file)
  } finally {
    await act(() => tree.unmount())
  }
})

it('only clears the submitted issue revision when a delayed receipt arrives', () => {
  const { issues } = createDrafts()
  const draft = { title: 'Before', description: '', requestId: 'request' }
  issues.set('project', draft)
  const acknowledge = issues.receipt('project')
  issues.set('project', { ...draft, title: 'After' })
  acknowledge()
  expect(issues.get('project')?.title).toBe('After')
  issues.receipt('project')()
  expect(issues.has('project')).toBe(false)
})

it('reuses the request only for an unchanged issue after an uncertain submission', () => {
  const { issues } = createDrafts()
  const newId = vi.fn().mockReturnValueOnce('first').mockReturnValueOnce('second')
  const fields = {
    title: 'Review',
    description: '',
    assignee: { kind: 'human' as const, id: 7, key: 'human:7', name: 'Me' },
  }
  const first = issues.remember('project', fields, newId)
  const confirmFirst = issues.receipt('project')
  const spaced = { ...fields, title: ' Review ', description: '  ' }
  expect(issues.remember('project', spaced, newId).requestId).toBe('first')
  expect(issues.get('project')).toMatchObject(spaced)
  expect(
    issues.remember('project', { ...fields, assignee: { ...fields.assignee } }, newId).requestId
  ).toBe(first.requestId)
  const next = issues.remember(
    'project',
    { ...fields, assignee: { kind: 'agent', id: 7, key: 'agent:7', name: 'Agent' } },
    newId
  )
  expect(next.requestId).toBe('second')
  confirmFirst()
  expect(issues.get('project')?.assignee?.key).toBe('agent:7')
})
