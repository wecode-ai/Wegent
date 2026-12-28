import { chatReducer } from '@/domain/chatReducer'
import { KeyboardAwareLegendList } from '@legendapp/list/keyboard'
import type { LegendListRef } from '@legendapp/list/react-native'
import * as Clipboard from 'expo-clipboard'
import React, { type ComponentProps, type ReactNode, type RefObject } from 'react'
import { Image, Keyboard, Platform, StyleSheet, View } from 'react-native'
import { ActivityIndicator } from 'react-native-paper'
import type { SharedValue } from 'react-native-reanimated'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { composerAttachment } from '@/domain/composerAttachment'
import { requestUserInputPayloadKey } from '@/domain/requestUserInput'
import type { ChatMessage } from '@/types/runtime'
import { MessageList } from './MessageList'
import type { MobileFilePreviewActions } from './files/FilePreviewContext'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const preview = vi.hoisted(() => ({ current: null as MobileFilePreviewActions | null }))
vi.mock('./files/FilePreviewContext', () => ({ useMobileFilePreview: () => preview.current }))

const boundary = vi.hoisted(() => ({
  window: { width: 390, fontScale: 1 },
  list: vi.fn(),
  useKeyboardScrollToEnd: vi.fn(),
  scrollMessageToEnd: vi.fn(async () => {}),
  timeline: vi.fn(),
}))

interface ListBoundaryProps {
  data: { id: string }[]
  renderItem: (value: { item: { id: string }; index: number }) => ReactNode
  ListHeaderComponent?: ReactNode
  ListFooterComponent?: ReactNode
  ListEmptyComponent?: ReactNode
  testID?: string
}

vi.mock('@expo/vector-icons/Ionicons', () => ({ default: 'Icon' }))
vi.mock('expo-clipboard', () => ({ setStringAsync: vi.fn() }))
vi.mock('react-native', () => ({
  useWindowDimensions: () => boundary.window,
  Keyboard: { dismiss: vi.fn() },
  Platform: { OS: 'ios' },
  StyleSheet: {
    create: (styles: unknown) => styles,
    flatten: (style: unknown) =>
      Array.isArray(style) ? Object.assign({}, ...style.flat(Infinity).filter(Boolean)) : style,
  },
  View: 'View',
  FlatList: ({ data, renderItem, ...props }: ListBoundaryProps) => (
    <View {...props}>
      {data.map((item, index) => (
        <React.Fragment key={item.id}>{renderItem({ item, index })}</React.Fragment>
      ))}
    </View>
  ),
  ScrollView: 'ScrollView',
  Image: 'Image',
  ActivityIndicator: 'ActivityIndicator',
  Pressable: 'Pressable',
  RefreshControl: 'RefreshControl',
}))
vi.mock('@legendapp/list/keyboard', () => ({
  KeyboardAwareLegendList: (props: ListBoundaryProps) => {
    boundary.list(props)
    return (
      <View testID={props.testID}>
        {props.ListHeaderComponent}
        {!props.data.length ? props.ListEmptyComponent : null}
        {props.data.map((item, index) => (
          <React.Fragment key={item.id}>{props.renderItem({ item, index })}</React.Fragment>
        ))}
        {props.ListFooterComponent}
      </View>
    )
  },
  useKeyboardScrollToEnd: (options: unknown) => {
    boundary.useKeyboardScrollToEnd(options)
    return { freeze: { value: false }, scrollMessageToEnd: boundary.scrollMessageToEnd }
  },
}))
vi.mock('react-native-paper', () => ({
  Text: 'Text',
  ActivityIndicator: 'ActivityIndicator',
  useTheme: () => ({ colors: { surfaceVariant: 'gray', onSurfaceVariant: 'gray' } }),
}))
vi.mock('./AssistantMarkdown', () => ({ AssistantMarkdown: 'AssistantMarkdown' }))
vi.mock('./MessageContextMenu', () => ({ MessageContextMenu: 'MessageContextMenu' }))
vi.mock('./RequestUserInputCard', () => ({ RequestUserInputCard: 'RequestUserInputCard' }))
vi.mock('./ProcessingTimeline', async importOriginal => {
  const actual = await importOriginal<typeof import('./ProcessingTimeline')>()
  return {
    ProcessingTimeline: (props: ComponentProps<typeof actual.ProcessingTimeline>) => {
      boundary.timeline(props)
      return <actual.ProcessingTimeline {...props} />
    },
  }
})

type RenderOptions = Partial<Omit<ComponentProps<typeof MessageList>, 'messages'>>

describe('conversation waiting, streaming and native list integration (PC contract)', () => {
  let renderer: ReactTestRenderer | null = null
  let listRef: RefObject<LegendListRef | null>
  let contentInsetEndAdjustment: SharedValue<number>
  const user: ChatMessage = {
    id: 'user',
    role: 'user',
    content: 'Hello',
    status: 'completed',
    createdAt: 1,
  }
  const assistant: ChatMessage = {
    id: 'assistant',
    role: 'assistant',
    content: '',
    status: 'streaming',
    createdAt: 2,
  }

  beforeEach(() => {
    vi.clearAllMocks()
    boundary.window = { width: 390, fontScale: 1 }
    Platform.OS = 'ios'
    listRef = { current: null }
    contentInsetEndAdjustment = { value: 80 } as SharedValue<number>
  })
  afterEach(async () => {
    if (renderer) await act(() => renderer!.unmount())
    renderer = null
    preview.current = null
  })

  async function render(messages: ChatMessage[], options: RenderOptions = {}) {
    const element = (
      <MessageList
        dataKey="device:task:1"
        listRef={listRef}
        keyboardOffset={8}
        contentInsetEndAdjustment={contentInsetEndAdjustment}
        beforeCursor={null}
        messages={messages}
        loading={false}
        historyLoaded
        loadingMoreBefore={false}
        running
        onLoadMoreBefore={loadMoreBefore}
        topInset={0}
        {...options}
      />
    )
    await act(() => {
      if (renderer) renderer.update(element)
      else renderer = create(element)
    })
  }

  const loadMoreBefore = async () => {}

  it('offers a correction only for the latest settled guidance, or appends while running', async () => {
    const messages = chatReducer([], {
      type: 'replace',
      messages: [
        { role: 'user', id: 'older', content: 'old', runtimeGuidance: true },
        { role: 'user', id: 'last', content: 'new', runtimeGuidance: true },
        { role: 'assistant', id: 'reply', content: 'Done', status: 'done' },
      ],
    })
    const followUp = { canGuide: true, submit: vi.fn(), correct: vi.fn() }
    const action = async (id: string) => {
      await act(() =>
        button('message-' + id).props.onLongPress({ nativeEvent: { pageX: 20, pageY: 40 } })
      )
      return renderer!.root.findByType('MessageContextMenu' as never).props.correction?.label
    }
    await render(messages, { running: false, followUp })
    expect(await action('older')).toBeUndefined()
    expect(await action('last')).toBe('修改并继续')
    await render(messages, { running: true, followUp })
    expect(await action('last')).toBe('追加纠正')
  })

  it('shows empty history only after a successful read, without cloud onboarding on failure', async () => {
    await render([], { historyLoaded: false, running: false })
    expect(renderer!.root.findAllByProps({ testID: 'conversation-empty-history' })).toHaveLength(0)
    expect(JSON.stringify(renderer!.toJSON())).not.toMatch(/从这里开始|云端项目|暂无消息/)
    await render([], { historyLoaded: false, loading: true, running: false })
    expect(renderer!.root.findAllByType(ActivityIndicator)).toHaveLength(1)
    await render([], { historyLoaded: true, running: false })
    expect(renderer!.root.findAllByProps({ testID: 'conversation-empty-history' })).toHaveLength(1)
    expect(JSON.stringify(renderer!.toJSON())).toContain('暂无消息')
  })
  const button = (testID: string) =>
    renderer!.root.findAll(
      node => node.type === ('Pressable' as never) && node.props.testID === testID
    )[0]!
  const list = () => boundary.list.mock.lastCall![0]
  const listInstance = () => renderer!.root.findByType(KeyboardAwareLegendList)

  it.each(['ios', 'android'] as const)(
    'dismisses on body taps and platform scroll gestures on %s',
    async platform => {
      Platform.OS = platform
      await render([user, { ...assistant, content: 'Reply' }])
      expect(list().keyboardDismissMode).toBe(platform === 'ios' ? 'interactive' : 'on-drag')
      expect(list().applyWorkaroundForContentInsetHitTestBug).toBe(platform === 'ios')
      expect(list().alwaysBounceVertical).toBe(true)
      expect(list().keyboardShouldPersistTaps).toBe('handled')
      await act(() => button('message-user').props.onPress())
      await act(() => button('message-assistant').props.onPress())
      expect(Keyboard.dismiss).toHaveBeenCalledTimes(2)
      await act(() =>
        button('message-user').props.onLongPress({ nativeEvent: { pageX: 20, pageY: 40 } })
      )
      expect(renderer!.root.findByType('MessageContextMenu' as never).props.anchor).toEqual({
        x: 20,
        y: 40,
      })
    }
  )
  it('folds only after a sixth visual line, keeps the full copy and toggles through streaming updates', async () => {
    const message = { ...user, content: '自动换行的长消息'.repeat(14) }
    const bubble = () => button('message-user')
    const body = () => bubble().findByProps({ children: message.content })
    const layout = async (count: number) => {
      await act(() => body().props.onTextLayout({ nativeEvent: { lines: Array(count) } }))
    }
    await render([message, assistant])
    await layout(5)
    expect(bubble().props.accessibilityState).toBeUndefined()
    expect(bubble().findAllByProps({ children: '展开' })).toHaveLength(0)

    boundary.window.fontScale = 1.2
    await render([message, assistant])
    await layout(6)
    expect(body().props.numberOfLines).toBe(5)
    expect(bubble().props.accessibilityState).toEqual({ expanded: false })
    expect(bubble().findByProps({ children: '展开' })).toBeDefined()
    await act(() => bubble().props.onLongPress({ nativeEvent: { pageX: 20, pageY: 40 } }))
    await act(() => renderer!.root.findByType('MessageContextMenu' as never).props.onCopy())
    expect(Clipboard.setStringAsync).toHaveBeenCalledWith(message.content)
    expect(body().props.numberOfLines).toBe(5)

    await act(() => bubble().props.onPress())
    await render([message, { ...assistant, content: '正在回复' }])
    expect(body().props.numberOfLines).toBeUndefined()
    expect(bubble().props.accessibilityState).toEqual({ expanded: true })
    expect(bubble().findByProps({ children: '收起' })).toBeDefined()
    boundary.window.width = 420
    await render([message, assistant])
    await layout(6)
    expect(body().props.numberOfLines).toBeUndefined()
    await act(() => bubble().props.onPress())
    expect(body().props.numberOfLines).toBe(5)

    boundary.window.width = 850
    await render([message, assistant])
    await layout(4)
    expect(bubble().props.accessibilityState).toBeUndefined()
  })

  const indicators = () =>
    renderer!.root.findAll(
      node =>
        node.type === ('Text' as React.ElementType) && node.props.testID === 'thinking-indicator'
    )

  it.each(['user', 'assistant'] as const)(
    'opens complete historical attachments for %s messages without requiring the current workspace',
    async role => {
      const attachment = {
        id: 42,
        filename: 'report.pdf',
        file_size: 42,
        mime_type: 'application/pdf',
        status: 'ready' as const,
        file_extension: '.pdf',
        created_at: '',
        workspace_file: {
          device_id: 'original-device',
          workspace_path: '/original',
          path: 'report.pdf',
        },
      }
      const openAttachment = vi.fn()
      preview.current = { target: null, openAttachment } as unknown as MobileFilePreviewActions
      await render([{ ...user, role, attachments: [attachment] }])
      await act(() => button(`message-attachment-${user.id}-42`).props.onPress())
      expect(openAttachment).toHaveBeenCalledWith(attachment)
      preview.current = null
      await render([{ ...user, role, attachments: [attachment] }])
      expect(button(`message-attachment-${user.id}-42`).props.disabled).toBe(true)
    }
  )

  it('keeps ten files in send order and opens each original even if a picker thumbnail expires', async () => {
    const openAttachment = vi.fn()
    const acquireImage = vi.fn()
    preview.current = {
      target: null,
      openAttachment,
      acquireImage,
    } as unknown as MobileFilePreviewActions
    const attachments = Array.from({ length: 10 }, (_, id) => {
      const name = `IMG_${5286 + id}.png`
      const mimeType = 'image/png'
      return composerAttachment(
        { id, filename: name, fileSize: 100, mimeType },
        { name, mimeType, uri: `file:///picker/${name}` }
      )
    })
    const messages = chatReducer([], {
      type: 'optimistic-user',
      id: user.id,
      content: '看',
      createdAt: 1,
      attachments,
    })
    await render(messages)
    const strip = renderer!.root.findByProps({ testID: 'message-attachments-user' })
    expect(strip.props.horizontal).toBe(true)
    expect(strip.props.keyboardShouldPersistTaps).toBe('handled')
    expect(strip.findAllByType('Text' as never)).toHaveLength(0)
    const tiles = strip.findAllByProps({ accessibilityRole: 'button' })
    expect(tiles.map(tile => tile.props.accessibilityLabel)).toEqual(
      attachments.map(file => `预览 ${file.filename}`)
    )
    const image = tiles[0].findByType(Image)
    expect(image.props.source.uri).toBe(attachments[0].local_preview_url)
    await act(() => image.props.onError())
    expect(tiles[0].findByType('Icon' as never).props.name).toBe('image-outline')
    expect(tiles[1].findByType(Image).props.source.uri).toBe(attachments[1].local_preview_url)
    expect(acquireImage).not.toHaveBeenCalled()
    for (const tile of tiles) await act(() => tile.props.onPress())
    expect(openAttachment.mock.calls.map(([file]) => file)).toEqual(attachments)
  })

  it('keeps attachment-only guidance editable without loading device URLs from history', async () => {
    const attachment = {
      id: 1,
      filename: 'photo.png',
      file_size: 123,
      mime_type: 'image/png',
      file_extension: '.png',
      status: 'ready' as const,
      created_at: '',
      local_preview_url: 'file:///other-device/photo.png',
    }
    const followUp = { canGuide: true, submit: vi.fn(), correct: vi.fn() }
    await render([{ ...user, content: '', runtimeGuidance: true, attachments: [attachment] }], {
      followUp,
    })
    const row = renderer!.root.findByProps({ testID: 'message-user' })
    expect(row.findAllByType('Text' as never)).toHaveLength(0)
    expect(row.findAllByType(Image)).toHaveLength(0)
    const file = button('message-attachment-user-1')
    await act(() => file.props.onLongPress({ nativeEvent: { pageX: 12, pageY: 20 } }))
    expect(renderer!.root.findByType('MessageContextMenu' as never).props.correction.label).toBe(
      '追加纠正'
    )
  })

  it.each([true, false])(
    'opens genuine change artifacts, and ordinary file summaries only when a workspace exists (source=%s)',
    async hasSource => {
      const source = {
        version: 1 as const,
        status: 'active' as const,
        artifact_id: 'diff',
        device_id: 'storage',
        workspace_path: '/original',
        file_count: 1,
        additions: 1,
        deletions: 0,
        files: [
          {
            path: 'a.ts',
            change_type: 'modified' as const,
            additions: 1,
            deletions: 0,
            binary: false,
          },
        ],
      }
      const openChanges = vi.fn()
      const openWorkspaceFile = vi.fn()
      preview.current = {
        target: { deviceId: 'current', path: '/work' },
        openChanges,
        openWorkspaceFile,
      } as unknown as MobileFilePreviewActions
      const message = {
        ...assistant,
        status: 'completed' as const,
        fileChanges: {
          fileCount: 1,
          additions: 1,
          deletions: 0,
          files: [
            {
              path: 'a.ts',
              changeType: 'modified' as const,
              additions: 1,
              deletions: 0,
              binary: false,
            },
          ],
          ...(hasSource ? { source } : {}),
        },
      }
      await render([message])
      await act(() => button('file-changes-toggle').props.onPress())
      await act(() => button('message-file-preview-a.ts').props.onPress())
      if (hasSource) expect(openChanges).toHaveBeenCalledWith(source, 'a.ts')
      else expect(openWorkspaceFile).toHaveBeenCalledWith('a.ts')
      preview.current = { ...preview.current, target: null }
      await render([{ ...message }])
      expect(button('message-file-preview-a.ts').props.disabled).toBe(!hasSource)
    }
  )

  it.each(['new', 'existing'])(
    'shows thinking before the first event in a %s conversation',
    async kind => {
      const history: ChatMessage[] =
        kind === 'existing'
          ? [{ ...assistant, id: 'previous', content: 'Previous reply', status: 'completed' }]
          : []
      await render([...history, user])
      expect(indicators()).toHaveLength(1)
      expect(indicators()[0].props.children).toBe('思考中')
      await render([...history, user], { running: false })
      expect(indicators()).toHaveLength(0)
    }
  )

  it('replaces waiting with each text delta instead of waiting for completion', async () => {
    await render([user, assistant])
    expect(indicators()).toHaveLength(1)
    await render([user, { ...assistant, content: '你' }])
    expect(indicators()).toHaveLength(0)
    expect(renderer!.root.findByType('AssistantMarkdown' as never).props.children).toBe('你')
    await render([user, { ...assistant, content: '你好' }])
    expect(renderer!.root.findByType('AssistantMarkdown' as never).props.children).toBe('你好')
  })

  it('shows reasoning while streaming, then hides it on completion', async () => {
    await render([user, { ...assistant, streamingThinkingContent: 'Checking the request' }])
    expect(indicators()).toHaveLength(1)
    expect(indicators()[0].props.children).toContain('Checking the request')
    await render([user, { ...assistant, content: 'Done', status: 'completed' }], { running: false })
    expect(indicators()).toHaveLength(0)
  })

  it.each(['user-history', 'assistant-only'])(
    'asks the keyboard-aware list to reveal an appended user message after %s',
    async kind => {
      const finished: ChatMessage = { ...assistant, content: 'Done', status: 'completed' }
      const history = kind === 'user-history' ? [user, finished] : [finished]
      const followup = { ...user, id: 'followup', content: 'Continue', createdAt: 3 }
      await render(history, { running: false })
      expect(boundary.scrollMessageToEnd).not.toHaveBeenCalled()

      await render([...history, followup])
      expect(boundary.scrollMessageToEnd).toHaveBeenCalledExactlyOnceWith({
        animated: true,
        closeKeyboard: false,
      })
      expect(boundary.useKeyboardScrollToEnd).toHaveBeenLastCalledWith({ listRef })

      await render([...history, followup, { ...assistant, id: 'next-assistant' }])
      expect(boundary.scrollMessageToEnd).toHaveBeenCalledOnce()
    }
  )

  it('does not take over scrolling when older user messages are prepended', async () => {
    await render([assistant], { beforeCursor: 'older' })
    const older = { ...user, id: 'older-user', createdAt: 0 }
    await render([older, assistant], { beforeCursor: 'older' })
    await render([{ ...older, id: 'oldest-user', createdAt: -1 }, older, assistant])

    expect(boundary.scrollMessageToEnd).not.toHaveBeenCalled()
    expect(list().maintainVisibleContentPosition).toBeTruthy()
  })

  it('reveals a user turn when its assistant placeholder arrives in the same update', async () => {
    const history: ChatMessage[] = [user, { ...assistant, status: 'completed', content: 'Done' }]
    await render(history, { running: false })
    await render([
      ...history,
      { ...user, id: 'followup', createdAt: 3 },
      { ...assistant, id: 'next-assistant', createdAt: 4 },
    ])

    expect(boundary.scrollMessageToEnd).toHaveBeenCalledExactlyOnceWith({
      animated: true,
      closeKeyboard: false,
    })
  })

  it('lets the list position asynchronously loaded history without treating it as a send', async () => {
    await render([], { loading: true, running: false })
    await render([user, { ...assistant, content: 'Saved reply', status: 'completed' }], {
      running: false,
    })

    expect(boundary.scrollMessageToEnd).not.toHaveBeenCalled()
    expect(list().initialScrollAtEnd).toBe(true)
  })

  it('keeps the keyboard list mounted across draft, loading and populated datasets', async () => {
    const configuration = <View testID="new-chat-configuration" />
    await render([], { running: false, configuration, topInset: 116 })
    const mountedList = listInstance()
    expect(list().data).toEqual([{ kind: 'configuration', id: 'new-conversation-configuration' }])
    expect(renderer!.root.findAllByProps({ testID: 'new-chat-configuration' })).toHaveLength(1)
    expect(list().alignItemsAtEnd).toBe(true)
    expect(list().initialScrollAtEnd).toBe(true)
    expect(list().extraData).toMatchObject({ configuration, loading: false })
    const configurationStyle = StyleSheet.flatten(list().contentContainerStyle)
    expect(configurationStyle).toMatchObject({ paddingTop: 116, paddingBottom: 20 })
    expect(configurationStyle).not.toHaveProperty('flexGrow')
    expect(configurationStyle).not.toHaveProperty('paddingHorizontal')
    expect(boundary.timeline).not.toHaveBeenCalled()

    await render([], {
      dataKey: 'device:other-task:1',
      loading: true,
      running: false,
      configuration,
    })
    expect(listInstance()).toBe(mountedList)
    expect(list().extraData).toMatchObject({ configuration, loading: true })
    expect(renderer!.root.findAllByType('ActivityIndicator' as never)).toHaveLength(1)
    expect(renderer!.root.findAllByProps({ testID: 'new-chat-configuration' })).toHaveLength(0)

    const messages: ChatMessage[] = [
      user,
      { ...assistant, content: 'Saved reply', status: 'completed' },
    ]
    await render(messages, {
      dataKey: 'device:other-task:1',
      running: false,
    })
    expect(listInstance()).toBe(mountedList)
    expect(renderer!.root.findAllByType('ActivityIndicator' as never)).toHaveLength(0)
    expect(list().dataKey).toBe('device:other-task:1')
    expect(list().data).toBe(messages)
    expect(list().alignItemsAtEnd).toBe(false)
    expect(boundary.scrollMessageToEnd).not.toHaveBeenCalled()

    await render([], { dataKey: 'new:device:1', running: false, configuration })
    expect(listInstance()).toBe(mountedList)
    expect(list().data).toHaveLength(1)
    expect(renderer!.root.findAllByProps({ testID: 'new-chat-configuration' })).toHaveLength(1)
    expect(list().alignItemsAtEnd).toBe(true)
  })

  it('reveals the first user message when it replaces the configuration row', async () => {
    const configuration = <View testID="new-chat-configuration" />
    await render([], { running: false, configuration })
    const mountedList = listInstance()
    await render([user])

    expect(listInstance()).toBe(mountedList)
    expect(list().data).toEqual([user])
    expect(list().alignItemsAtEnd).toBe(false)
    expect(renderer!.root.findAllByProps({ testID: 'new-chat-configuration' })).toHaveLength(0)
    expect(boundary.scrollMessageToEnd).toHaveBeenCalledExactlyOnceWith({
      animated: true,
      closeKeyboard: false,
    })
  })

  it('invalidates the list render cache when configuration changes with stable data', async () => {
    const initial = <View testID="initial-configuration" />
    await render([], { running: false, configuration: initial })
    const configurationData = list().data
    const extraData = list().extraData
    const updated = <View testID="updated-configuration" />
    await render([], { running: false, configuration: updated })

    expect(list().data).toBe(configurationData)
    expect(list().extraData).not.toBe(extraData)
    expect(list().extraData.configuration).toBe(updated)
    expect(renderer!.root.findAllByProps({ testID: 'initial-configuration' })).toHaveLength(0)
    expect(renderer!.root.findAllByProps({ testID: 'updated-configuration' })).toHaveLength(1)
  })

  it('passes pending input identities and handlers through list extraData', async () => {
    const payload = { kind: 'request_user_input' as const, requestId: 'question-1', questions: [] }
    const pending: ChatMessage = {
      ...assistant,
      blocks: [
        {
          id: 'question',
          subtaskId: 'turn-one',
          type: 'tool',
          toolName: 'request_user_input',
          createdAt: 2,
          status: 'pending',
          renderPayload: payload,
        },
      ],
    }
    const handlers = {
      onRequestUserInputSubmit: vi.fn(async () => true),
      onRequestUserInputSkip: vi.fn(async () => true),
    }
    await render([user, pending], handlers)
    expect(list().extraData).toMatchObject(handlers)
    expect(list().extraData.pendingInputKeys).toEqual(
      new Set([requestUserInputPayloadKey(payload)])
    )

    const answeredMessages = [user, pending, { ...user, id: 'answer', createdAt: 3 }]
    await render(answeredMessages, handlers)
    expect(list().extraData.pendingInputKeys).toEqual(new Set())
    expect(boundary.timeline.mock.lastCall![0].pendingInputKeys).toEqual(new Set())

    const onRequestUserInputSubmit = vi.fn(async () => false)
    await render(answeredMessages, { ...handlers, onRequestUserInputSubmit })
    expect(list().data).toBe(answeredMessages)
    expect(list().extraData.onRequestUserInputSubmit).toBe(onRequestUserInputSubmit)
  })

  it.each([true, false])(
    'follows streaming row growth immediately when running=%s',
    async running => {
      await render([user, assistant], { running })
      for (const content of [
        'First line',
        'First line\n\nSecond line',
        'First line\n\nSecond line\n\nDone',
      ]) {
        await render([user, { ...assistant, content }], { running })
        expect(list().maintainScrollAtEnd).toMatchObject({ animated: false })
      }
      await render(
        [user, { ...assistant, content: 'First line\n\nSecond line\n\nDone', status: 'completed' }],
        {
          running: false,
        }
      )

      expect(boundary.scrollMessageToEnd).not.toHaveBeenCalled()
      expect(list().maintainScrollAtEnd).toMatchObject({ animated: false })
      expect(list().onContentSizeChange).toBeUndefined()
    }
  )

  it('passes the measured composer inset and keyboard offset to the same list ref', async () => {
    await render([user, assistant], { keyboardOffset: 12, topInset: 116 })
    expect(list().ref).toBe(listRef)
    expect(list().keyboardOffset).toBe(12)
    expect(list().contentInsetEndAdjustment).toBe(contentInsetEndAdjustment)
    expect(StyleSheet.flatten(list().contentContainerStyle)).toMatchObject({
      paddingTop: 116,
      paddingBottom: 10,
    })

    contentInsetEndAdjustment.value = 160
    await render([user, assistant], { keyboardOffset: 0, topInset: 116 })
    expect(list().contentInsetEndAdjustment).toBe(contentInsetEndAdjustment)
    expect(list().contentInsetEndAdjustment.value).toBe(160)
    expect(list().keyboardOffset).toBe(0)
    expect(boundary.scrollMessageToEnd).not.toHaveBeenCalled()
  })

  it('resets message and menu state by dataset key without remounting the keyboard list', async () => {
    const history: ChatMessage[] = [
      user,
      { ...assistant, content: 'First answer', status: 'completed' },
    ]
    await render(history)
    const mountedList = listInstance()
    const message = renderer!.root.findByProps({ testID: 'message-user' })
    await act(() => message.props.onLongPress({ nativeEvent: { pageX: 20, pageY: 40 } }))
    expect(renderer!.root.findByType('MessageContextMenu' as never).props.anchor).toEqual({
      x: 20,
      y: 40,
    })

    const loadedUser = { ...user, id: 'loaded-user', createdAt: 5 }
    await render([...history, loadedUser], { dataKey: 'device:other-task:1' })
    expect(listInstance()).toBe(mountedList)
    expect(list().dataKey).toBe('device:other-task:1')
    expect(renderer!.root.findByType('MessageContextMenu' as never).props.anchor).toBeNull()
    expect(boundary.scrollMessageToEnd).not.toHaveBeenCalled()
    await render([...history, loadedUser], { dataKey: 'device:other-task:2' })
    expect(listInstance()).toBe(mountedList)
    expect(boundary.scrollMessageToEnd).not.toHaveBeenCalled()

    await render([...history, loadedUser, { ...user, id: 'fresh-send', createdAt: 6 }], {
      dataKey: 'device:other-task:2',
    })
    expect(boundary.scrollMessageToEnd).toHaveBeenCalledOnce()
  })

  it('keeps unchanged historical messages out of streaming rerenders', async () => {
    const history: ChatMessage = {
      ...assistant,
      id: 'history',
      content: 'Previous reply',
      status: 'completed',
    }
    const currentUser = { ...user, id: 'current-user', createdAt: 3 }
    await render([user, history, currentUser, assistant])
    boundary.timeline.mockClear()

    for (const content of ['A', 'An answer', 'An answer with more text']) {
      await render([user, history, currentUser, { ...assistant, content }])
    }

    expect(boundary.timeline.mock.calls.map(([props]) => props.message.id)).toEqual([
      'assistant',
      'assistant',
      'assistant',
    ])
  })

  it('leaves assistant long presses to native selection while retaining tap dismissal', async () => {
    await render([{ ...assistant, content: 'Select part of this response' }])
    const body = button('message-assistant')
    expect(body.props.onLongPress).toBeUndefined()
    await act(() => body.props.onPress())
    expect(Keyboard.dismiss).toHaveBeenCalledOnce()
  })

  it('loads only nearby generated files in a long reply and releases them on scroll', async () => {
    const release = vi.fn()
    const acquireImage = vi.fn(async () => ({ document: { uri: 'file:///image.png' }, release }))
    preview.current = { target: null, acquireImage } as unknown as MobileFilePreviewActions
    const layout = {
      scroll: 0,
      scrollLength: 580,
      positionByKey: () => 0,
      listen: () => () => {},
      listenToPosition: () => () => {},
    }
    listRef.current = { getState: () => layout } as unknown as LegendListRef
    const blocks = Array.from({ length: 40 }, (_, i) => ({
      type: 'tool' as const,
      toolName: 'image_generation',
      id: String(i),
      subtaskId: 'turn',
      createdAt: i,
      status: 'done' as const,
      renderPayload: {
        source: {
          type: 'workspace_file',
          deviceId: 'pc',
          workspacePath: '/repo',
          path: i + '.png',
        },
      },
    }))
    await render([{ ...assistant, blocks }])
    const gallery = renderer!.root.findByProps({ testID: 'generated-image-gallery' })
    await act(() => gallery.props.onLayout({ nativeEvent: { layout: { y: 0 } } }))
    expect(acquireImage).toHaveBeenCalledTimes(3)
    layout.scroll = 290 * 38
    await act(() => list().onScroll({}))
    expect(release).toHaveBeenCalledTimes(3)
    expect(acquireImage).toHaveBeenCalledTimes(6)
    expect(button('generated-image-preview-39')).toBeDefined()
  })

  it('refreshes the latest page from the top without paginating or scrolling to a remote send', async () => {
    const onRefresh = vi.fn(async () => {})
    const onLoadMoreBefore = vi.fn(async () => {})
    listRef.current = {
      getState: () => ({ scroll: 0, isAtStart: true, listen: () => () => {} }),
    } as unknown as LegendListRef
    const options = { onRefresh, onLoadMoreBefore, beforeCursor: 'older', topInset: 116 }
    await render([user, assistant], options)
    await act(() => list().onUserScroll())
    await act(() => list().onStartReached())
    await act(() => list().refreshControl.props.onRefresh())
    expect(onRefresh).toHaveBeenCalledOnce()
    expect(onLoadMoreBefore).not.toHaveBeenCalled()
    await render([user, assistant], { ...options, refreshing: true })
    expect(list().refreshControl.props.refreshing).toBe(true)
    expect(list().refreshControl.props.progressViewOffset).toBe(116)
    await render([user, assistant, { ...user, id: 'remote' }], { onRefresh })
    expect(list().refreshControl.props.refreshing).toBe(false)
    expect(boundary.scrollMessageToEnd).not.toHaveBeenCalled()
    await act(() => list().refreshControl.props.onRefresh())
    expect(onRefresh).toHaveBeenCalledTimes(2)
    const sent = chatReducer([user, assistant], {
      type: 'optimistic-user',
      id: 'local',
      content: 'Follow up',
      createdAt: 3,
    })
    await render(sent, { onRefresh, refreshing: true })
    await render(sent, { onRefresh })
    expect(boundary.scrollMessageToEnd).toHaveBeenCalledOnce()
    await render([], { onRefresh, configuration: <View /> })
    expect(list().refreshControl).toBeUndefined()
  })

  it('waits for a user scroll when the latest page already fills the screen', async () => {
    const onLoadMoreBefore = vi.fn(async () => {})
    listRef.current = {
      getState: () => ({
        isAtStart: true,
        contentLength: 700,
        scrollLength: 600,
        listen: () => () => {},
      }),
    } as unknown as LegendListRef
    await render([user, assistant], { beforeCursor: 'older', onLoadMoreBefore })
    await act(() => list().onStartReached())
    expect(onLoadMoreBefore).not.toHaveBeenCalled()

    await act(() => list().onUserScroll())
    expect(onLoadMoreBefore).toHaveBeenCalledOnce()

    await render([user, assistant], {
      dataKey: 'device:other-task:1',
      beforeCursor: 'older',
      onLoadMoreBefore,
    })
    await act(() => list().onStartReached())
    expect(onLoadMoreBefore).toHaveBeenCalledOnce()
  })

  it('fills a short latest page once per cursor, including pages without visible messages', async () => {
    const onLoadMoreBefore = vi.fn(async () => {})
    const layout = {
      dataKey: 'device:task:1',
      contentLength: 180,
      scrollLength: 0,
      listen: () => () => {},
    }
    listRef.current = { getState: () => layout } as unknown as LegendListRef
    const tail = [{ ...assistant, content: 'Short reply' }]
    await render(tail, { beforeCursor: 'older-1', onLoadMoreBefore })
    expect(onLoadMoreBefore).not.toHaveBeenCalled()

    layout.scrollLength = 600
    await act(() => list().onReady())
    expect(onLoadMoreBefore).toHaveBeenCalledOnce()
    await act(() => list().onContentSizeChange(320, 180))
    expect(onLoadMoreBefore).toHaveBeenCalledOnce()

    await render(tail, { beforeCursor: 'older-2', onLoadMoreBefore })
    expect(onLoadMoreBefore).toHaveBeenCalledTimes(2)

    layout.contentLength = 620
    await render([user, ...tail], { beforeCursor: 'older-3', onLoadMoreBefore })
    expect(onLoadMoreBefore).toHaveBeenCalledTimes(2)
    expect(boundary.scrollMessageToEnd).not.toHaveBeenCalled()
  })

  it('waits until the user reaches the start before loading previous pages', async () => {
    const onLoadMoreBefore = vi.fn(async () => {})
    listRef.current = {
      getState: () => ({ isAtStart: false, listen: () => () => {} }),
    } as unknown as LegendListRef
    await render([user, assistant], { beforeCursor: 'older', onLoadMoreBefore })
    await act(() => list().onUserScroll())
    expect(onLoadMoreBefore).not.toHaveBeenCalled()

    await act(() => list().onStartReached())
    expect(onLoadMoreBefore).toHaveBeenCalledOnce()
  })

  it('does not let an old conversation page request release the new conversation loading lock', async () => {
    let finishOldRequest!: () => void
    let finishNewRequest!: () => void
    const oldRequest = new Promise<void>(resolve => {
      finishOldRequest = resolve
    })
    const newRequest = new Promise<void>(resolve => {
      finishNewRequest = resolve
    })
    const onLoadMoreBefore = vi
      .fn()
      .mockImplementationOnce(() => oldRequest)
      .mockImplementationOnce(() => newRequest)
      .mockResolvedValue(undefined)
    const options = { beforeCursor: 'older', onLoadMoreBefore }
    await render([user, assistant], options)
    await act(() => list().onUserScroll())
    let oldLoad!: Promise<void>
    await act(() => {
      oldLoad = list().onStartReached()
    })
    expect(onLoadMoreBefore).toHaveBeenCalledOnce()

    await render([user, assistant], { ...options, dataKey: 'device:other-task:1' })
    await act(() => list().onStartReached())
    expect(onLoadMoreBefore).toHaveBeenCalledOnce()
    await act(() => list().onUserScroll())
    let newLoad!: Promise<void>
    await act(() => {
      newLoad = list().onStartReached()
    })
    expect(onLoadMoreBefore).toHaveBeenCalledTimes(2)

    await act(async () => {
      finishOldRequest()
      await oldLoad
    })
    await act(() => list().onStartReached())
    expect(onLoadMoreBefore).toHaveBeenCalledTimes(2)

    await act(async () => {
      finishNewRequest()
      await newLoad
    })
    await act(() => list().onStartReached())
    expect(onLoadMoreBefore).toHaveBeenCalledTimes(3)
  })

  it('loads previous pages only while more history is available and no load is active', async () => {
    const onLoadMoreBefore = vi.fn(async () => {})
    await render([user, assistant], { beforeCursor: 'older', onLoadMoreBefore })
    await act(() => list().onUserScroll())
    await act(() => list().onStartReached())
    expect(onLoadMoreBefore).toHaveBeenCalledOnce()

    await render([user, assistant], {
      beforeCursor: 'older',
      loadingMoreBefore: true,
      onLoadMoreBefore,
    })
    await act(() => list().onStartReached())
    expect(onLoadMoreBefore).toHaveBeenCalledOnce()
    expect(renderer!.root.findAllByProps({ testID: 'older-messages-loader' })).toHaveLength(1)

    await render([user, assistant], { beforeCursor: null, onLoadMoreBefore })
    await act(() => list().onStartReached())
    expect(onLoadMoreBefore).toHaveBeenCalledOnce()
    expect(boundary.scrollMessageToEnd).not.toHaveBeenCalled()
  })
})
