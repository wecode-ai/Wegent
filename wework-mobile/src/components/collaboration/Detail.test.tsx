import { InlineBack } from '../InlineBack'
import React from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { expect, it, vi } from 'vitest'
import { createCollaboration } from '@/services/collaboration'
import { FilePreviewContext, type MobileFilePreviewActions } from '../files/FilePreviewContext'
import { Context, type Screen } from './context'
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
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ bottom: 34 }) }))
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

it('renders provider attachments without exposing metadata, groups Issue discussions and gates task reads and titles', async () => {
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
    content: '修复完成',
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
  const service = createCollaboration(
    {
      get: async <T,>(url: string) => (await get(url)) as T,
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
    userId: 7,
    openTask,
    changed: vi.fn(),
    runtime: {
      api: { projectChat: () => ({ subscribe, send }), collaborationTask: async () => ({}) },
      devices: [{ device_id: 'pc', name: 'My Mac' }],
    },
  } as unknown as React.ContextType<typeof Context>
  const props = {
    navigation: { setOptions: vi.fn() },
    route: { params: { id: 'i', project } },
  } as unknown as Screen<'issue'>
  let renderer!: ReactTestRenderer
  await act(async () => {
    renderer = create(
      <FilePreviewContext.Provider value={{ openFile } as unknown as MobileFilePreviewActions}>
        <Context.Provider value={value}>
          <Detail {...props} />
        </Context.Provider>
      </FilePreviewContext.Provider>
    )
  })
  try {
    const control = (testID: string) => renderer.root.findByProps({ testID }).props
    const press = (testID: string) =>
      act(async () => {
        control(testID).onPress()
      })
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
    await press('collab-tasks')
    expect(renderer.root.findAllByProps({ testID: 'collab-task-one' })).toHaveLength(0)
    await press('collab-tasks')
    expect(get.mock.calls.filter(([url]) => url.endsWith('/tasks'))).toHaveLength(1)
  } finally {
    await act(() => renderer.unmount())
    expect(unsubscribe).toHaveBeenCalledOnce()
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
  const value = {
    userId: 7,
    runtime: { devices: [] },
    service: {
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
  const project = { id: 'p', project_store: 'local', access_role: 'Viewer' }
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
