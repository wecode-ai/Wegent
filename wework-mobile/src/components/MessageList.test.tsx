import { submittedAttachment } from '@/domain/mobileUploadPreview'
import * as Clipboard from 'expo-clipboard'
import { chatReducer } from '@/domain/chatReducer'
import { buildMessageDisplaySegments, projectAssistantTimeline } from '@/domain/messagePresentation'
import { projectMobileRuntimeTranscript } from '@/domain/runtimeTranscript'
import { hydrateRuntimeTranscript } from '@/domain/runtimeTranscriptHydration'
import { createPreviewOverlay } from '@/domain/transcriptRows'
import { KeyboardAwareLegendList } from '@legendapp/list/keyboard'
import type { LegendListRef } from '@legendapp/list/react-native'
import React, { type ComponentProps, type ReactNode, type RefObject } from 'react'
import { Keyboard, Platform, StyleSheet, View } from 'react-native'
import { ActivityIndicator } from 'react-native-paper'
import type { SharedValue } from 'react-native-reanimated'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { requestUserInputPayloadKey } from '@/domain/requestUserInput'
import { useMobileTranscript } from '@/hooks/useMobileTranscript'
import { useMobileUserInput } from '@/hooks/useMobileUserInput'
import type { RuntimeApi } from '@/services/runtimeApi'
import type { ChatMessage } from '@/types/runtime'
import { MessageList } from './MessageList'
import type { MobileFilePreviewActions } from './files/FilePreviewContext'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const preview = vi.hoisted(() => ({ current: null as MobileFilePreviewActions | null }))
vi.mock('./files/FilePreviewContext', () => ({ useMobileFilePreview: () => preview.current }))

const boundary = vi.hoisted(() => ({
  list: vi.fn(),
  useKeyboardScrollToEnd: vi.fn(),
  scrollMessageToEnd: vi.fn(async () => {}),
  timeline: vi.fn(),
}))

interface ListBoundaryProps {
  data: { id: string }[]
  renderItem: (value: { item: { id: string }; index: number; data: { id: string }[] }) => ReactNode
  ListHeaderComponent?: ReactNode
  ListFooterComponent?: ReactNode
  ListEmptyComponent?: ReactNode
  testID?: string
}

vi.mock('@expo/vector-icons/Ionicons', () => ({ default: 'Icon' }))
vi.mock('expo-clipboard', () => ({ setStringAsync: vi.fn() }))
vi.mock('react-native', () => ({
  Modal: () => null,
  ActivityIndicator: 'ActivityIndicator',
  TextInput: 'TextInput',
  Keyboard: { dismiss: vi.fn() },
  Platform: { OS: 'ios' },
  StyleSheet: {
    create: (styles: unknown) => styles,
    flatten: (style: unknown) =>
      Array.isArray(style) ? Object.assign({}, ...style.flat(Infinity).filter(Boolean)) : style,
  },
  View: 'View',
  Image: 'Image',
  ScrollView: 'ScrollView',
  Pressable: 'Pressable',
}))
vi.mock('@legendapp/list/keyboard', () => ({
  KeyboardAwareLegendList: (props: ListBoundaryProps) => {
    boundary.list(props)
    return (
      <View testID={props.testID}>
        {props.ListHeaderComponent}
        {!props.data.length ? props.ListEmptyComponent : null}
        {props.data.map((item, index) => (
          <React.Fragment key={item.id}>
            {props.renderItem({ item, index, data: props.data })}
          </React.Fragment>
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
  Portal: 'Portal',
  TextInput: 'TextInput',
  Button: 'Button',
  Dialog: Object.assign(({ children }: React.PropsWithChildren) => children, {
    Title: 'Title',
    Content: 'Content',
    Actions: 'Actions',
  }),
  Text: 'Text',
  ActivityIndicator: 'ActivityIndicator',
  useTheme: () => ({ colors: { surfaceVariant: 'gray', onSurfaceVariant: 'gray' } }),
}))
vi.mock('./AssistantMarkdown', () => ({ AssistantMarkdown: 'AssistantMarkdown' }))
vi.mock('./MessageContextMenu', () => ({ MessageContextMenu: 'MessageContextMenu' }))
vi.mock('expo-crypto', () => ({ randomUUID: () => 'reply' }))
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0 }),
}))
vi.mock('react-native-keyboard-controller', () => ({
  KeyboardAwareScrollView: 'KeyboardAwareScrollView',
}))
vi.mock('./ModelControlSurface', () => ({ ModelControlSurface: 'ModelControlSurface' }))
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

  it('previews, copies filenames and corrects guidance without a text bubble', async () => {
    const file = {
      id: 1,
      filename: 'notes.txt',
      file_size: 5,
      mime_type: 'text/plain',
      status: 'ready' as const,
      file_extension: '.txt',
      created_at: '',
    }
    const image = {
      ...file,
      id: 2,
      filename: 'photo.png',
      mime_type: 'image/png',
      file_extension: '.png',
    }
    const messages = chatReducer([], {
      type: 'replace',
      messages: [
        {
          role: 'user',
          id: 'files',
          content: 'Attached files:\n- notes.txt\n- photo.png',
          attachments: [file, image],
          runtimeGuidance: true,
        },
        { role: 'assistant', id: 'reply', content: 'Done', status: 'done' },
      ],
    })
    const openAttachment = vi.fn()
    preview.current = { target: null, openAttachment } as unknown as MobileFilePreviewActions
    const followUp = { canGuide: true, submit: vi.fn(), correct: vi.fn() }
    await render(messages, { running: false, followUp })
    const menu = () => renderer!.root.findByType('MessageContextMenu' as never).props
    const press = (id: number) =>
      act(() =>
        button('message-attachment-files-' + id).props.onLongPress({
          nativeEvent: { pageX: 10, pageY: 15 },
        })
      )
    await act(() => button('message-attachment-files-2').props.onPress())
    expect(openAttachment).toHaveBeenCalledExactlyOnceWith(image)
    await press(2)
    await act(() => menu().onCopy())
    expect(Clipboard.setStringAsync).toHaveBeenLastCalledWith('photo.png')
    await press(1)
    expect(menu().correction.label).toBe('修改并继续')
    await act(() => menu().correction.open())
    expect(renderer!.root.findByProps({ testID: 'follow-up-edit-input' }).props.value).toBe('')
    const save = renderer!.root.findByProps({ testID: 'follow-up-edit-save' })
    expect(save.props.disabled).toBe(false)
    await act(() => save.props.onPress())
    expect(followUp.correct).toHaveBeenCalledExactlyOnceWith(messages[0], '', false)
    expect(openAttachment).toHaveBeenCalledOnce()
  })

  it('shows empty history only after a successful read, without cloud onboarding on failure', async () => {
    await render([], { historyLoaded: false, running: false })
    expect(renderer!.root.findAllByProps({ testID: 'conversation-empty-history' })).toHaveLength(0)
    expect(JSON.stringify(renderer!.toJSON())).not.toMatch(/从这里开始|云端项目|暂无消息/)
    const failure = { error: '设备已不可用，请刷新设备列表', retry: vi.fn(), retrying: false }
    await render([], { historyLoaded: false, historyFailure: failure })
    expect(JSON.stringify(renderer!.toJSON())).toContain(failure.error)
    await act(() => button('conversation-history-error-retry').props.onPress())
    expect(failure.retry).toHaveBeenCalledOnce()
    await render([], { historyLoaded: false, historyFailure: { ...failure, retrying: true } })
    expect(renderer!.root.findAllByType(ActivityIndicator)).toHaveLength(1)
    expect(
      renderer!.root.findAllByProps({ testID: 'conversation-history-error-retry' })
    ).toHaveLength(0)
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

  it('isolates answers, skips and drafts when a reconnect reuses the question IDs', async () => {
    const address = { current: { deviceId: 'device', taskId: 'task' } }
    const replies = Array.from({ length: 3 }, () => Promise.withResolvers<{ accepted: boolean }>())
    const respondToUserInput = vi
      .fn()
      .mockReturnValueOnce(replies[0]!.promise)
      .mockReturnValueOnce(replies[2]!.promise)
    const cancelTask = vi.fn().mockReturnValueOnce(replies[1]!.promise)
    const getTranscript = vi.fn()
    const api = { getTranscript, respondToUserInput, cancelTask } as unknown as RuntimeApi
    let chat!: ReturnType<typeof useMobileTranscript>
    function Conversation() {
      chat = useMobileTranscript(api, address, cause => {
        throw new Error(cause)
      })
      const input = useMobileUserInput({
        api,
        currentAddress: address,
        messages: chat.messages,
        readMessages: chat.readMessages,
        captureReceipt: chat.captureReceipt,
        readTurn: () => ({ running: true }),
        modelSelection: null,
        captureTurnStart: () => vi.fn(),
      })
      return (
        <MessageList
          dataKey="task"
          listRef={listRef}
          keyboardOffset={0}
          contentInsetEndAdjustment={contentInsetEndAdjustment}
          beforeCursor={null}
          messages={chat.messages}
          loading={false}
          historyLoaded
          loadingMoreBefore={false}
          running
          onLoadMoreBefore={loadMoreBefore}
          topInset={0}
          onRequestUserInputSubmit={input.respondToUserInput}
          onRequestUserInputSkip={input.skipUserInput}
        />
      )
    }
    async function reconnect(threadId: string) {
      getTranscript.mockResolvedValueOnce(
        projectMobileRuntimeTranscript({
          taskId: 'task',
          workspacePath: '/work',
          runtime: 'codex',
          threadId,
          running: true,
          messages: [],
          turns: [
            {
              id: 'turn',
              status: 'inProgress',
              items: [
                {
                  id: 'item',
                  type: 'block',
                  block: {
                    id: 'item',
                    type: 'tool',
                    tool_name: 'request_user_input',
                    status: 'pending',
                    timestamp: 100,
                    render_payload: {
                      kind: 'request_user_input',
                      requestId: 0,
                      interactionScope: 'turn',
                      questions: [
                        {
                          id: 'choice',
                          question: 'Pick for ' + threadId,
                          options: [{ label: 'One' }, { label: 'Two' }],
                        },
                      ],
                    },
                  },
                },
              ],
            },
          ],
        })
      )
      await act(async () => {
        await chat.reloadTranscript(address.current, 'reconnect')
      })
    }
    const control = (name: string) =>
      renderer!.root.findByProps({ testID: 'request-user-input-inline-' + name }).props
    const press = async (name: string) => {
      await act(() => {
        control(name).onPress()
      })
    }
    await act(() => {
      renderer = create(<Conversation />)
    })
    await act(() => {
      chat.activate(address.current)
    })
    try {
      await reconnect('a')
      await press('option-choice-1')
      await reconnect('a')
      expect(control('option-choice-1').accessibilityState.checked).toBe(true)
      const prior = list().extraData
      await press('submit')
      expect(control('submit').disabled).toBe(true)
      await reconnect('b')
      expect(control('submit').disabled).toBe(false)
      expect(control('option-choice-0').accessibilityState.checked).toBe(true)
      await expect(
        prior.onRequestUserInputSkip({ requestId: 0, interactionScope: 'turn' })
      ).rejects.toThrow('会话已切换')
      expect(cancelTask).not.toHaveBeenCalled()
      await press('skip')
      expect(cancelTask).toHaveBeenCalledTimes(1)
      await reconnect('a')
      await press('submit')
      expect(respondToUserInput).toHaveBeenCalledTimes(2)
      await reconnect('b')
      for (const receipt of replies.reverse()) {
        await act(async () => {
          receipt.resolve({ accepted: true })
          await receipt.promise
        })
        expect(control('submit').disabled).toBe(false)
      }
    } finally {
      await act(async () => {
        for (const receipt of replies) receipt.resolve({ accepted: true })
      })
    }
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

  it('tracks non-tail activity through interleaved replies and completion without a running snapshot', async () => {
    let state = chatReducer([], { type: 'replace', messages: [] })
    for (const [subtaskId, name, active] of [
      ['one', 'response.output_text.delta', true],
      ['two', 'response.output_text.delta', true],
      ['two', 'response.completed', true],
      ['one', 'response.completed', false],
      ['three', 'response.output_text.delta', true],
      ['three', 'response.completed', false],
    ] as const) {
      state = chatReducer(state, {
        type: 'stream',
        event: { name, payload: { subtaskId, data: { delta: 'hello' } } },
      })
      await render(state, { running: false })
      expect(list().maintainScrollAtEnd).toMatchObject({ on: { itemLayout: active } })
    }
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
        expect(list().maintainScrollAtEnd).toMatchObject({
          animated: false,
          on: { itemLayout: true },
        })
      }
      await render(
        [user, { ...assistant, content: 'First line\n\nSecond line\n\nDone', status: 'completed' }],
        {
          running: false,
        }
      )

      expect(boundary.scrollMessageToEnd).not.toHaveBeenCalled()
      expect(list().maintainScrollAtEnd).toMatchObject({
        animated: false,
        on: { itemLayout: false },
      })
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
      paddingBottom: 20,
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

  it.each([8, 128, 512])(
    'updates only changed reply segments with a preview and %i tools',
    async count => {
      const overlay = createPreviewOverlay([user])
      const tools = Array.from({ length: count }, (_, index) => {
        const block = {
          id: 'tool-' + index,
          type: 'tool',
          tool_name: 'bash',
          status: 'done',
        } as const
        return [
          { id: 'text-' + index, type: 'assistant_text' as const, content: 'part' + index },
          { id: block.id, type: 'block' as const, block },
        ]
      }).flat()
      const page = projectMobileRuntimeTranscript({
        taskId: 'task',
        workspacePath: '/work',
        runtime: 'codex',
        messages: [],
        running: true,
        turns: [
          {
            id: 'turn',
            status: 'inProgress',
            items: [
              ...tools,
              {
                id: 'progress',
                type: 'block',
                block: { id: 'progress', type: 'text', status: 'streaming', content: 'Checking' },
              },
              { id: 'final', type: 'assistant_text', content: 'Reply' },
            ],
          },
        ],
      })
      let live = hydrateRuntimeTranscript([], page, [], false).messages
      const paint = () => render(overlay.rows(live), { historyLoaded: false })
      await paint()
      const { segments } = projectAssistantTimeline(live[0]!)
      expect(segments).toHaveLength(count * 2 + 1)
      let reads = 0
      for (const segment of segments.slice(0, -2)) {
        const kind = segment.kind
        Object.defineProperty(segment, 'kind', {
          get() {
            reads++
            return kind
          },
        })
      }
      for (const delta of ['!', '?']) {
        for (const [name, data] of [
          ['response.block.updated', { block_id: 'progress', updates: { content_delta: delta } }],
          ['response.output_text.delta', { itemId: 'final', delta }],
        ] as const) {
          live = chatReducer(live, {
            type: 'stream',
            event: { name, payload: { subtaskId: 'turn', data } },
          })
          await paint()
          expect(reads).toBe(0)
        }
        const tail = renderer!.root.findAllByType('AssistantMarkdown' as never).slice(-2)
        const suffix = delta === '!' ? '!' : '!?'
        expect(tail.map(row => row.props.children)).toEqual(['Checking' + suffix, 'Reply' + suffix])
      }
    }
  )

  it.each([8, 128, 512])(
    'keeps completed reply copying independent of child edits and %i tools',
    async count => {
      const overlay = createPreviewOverlay([user])
      let live: ChatMessage[] = []
      const dispatch = (name: string, data: Record<string, unknown>) => {
        live = chatReducer(live, {
          type: 'stream',
          event: { name, payload: { subtaskId: 'turn', data } },
        })
      }
      const update = (block_id: string, updates: Record<string, unknown>) =>
        dispatch('response.block.updated', { block_id, updates })
      dispatch('response.completed', {
        blocks: [
          ...Array.from({ length: count }, (_, i) => ({
            id: 'tool-' + i,
            type: 'tool',
            tool_name: 'bash',
            status: 'done',
          })),
          { id: 'first', type: 'text', content: '  First ', status: 'done' },
          { id: 'last', type: 'text', content: ' Last ', status: 'done' },
          { id: 'agent', type: 'subagent', agent_thread_id: 'child', status: 'streaming' },
          {
            id: 'note',
            type: 'text',
            parent_tool_use_id: 'agent',
            content: 'Private',
            status: 'streaming',
          },
        ],
      })
      const initial = overlay.rows(live)
      const paint = () => render(overlay.rows(live), { historyLoaded: false })
      await paint()
      expect(initial.map(row => row.content)).toEqual(['Hello', ''])
      const copyId = 'message-assistant-copy-' + live[0]!.id
      const copy = async (text: string) => {
        vi.mocked(Clipboard.setStringAsync).mockClear().mockResolvedValueOnce(true)
        await act(async () => button(copyId).props.onPress())
        expect(Clipboard.setStringAsync).toHaveBeenCalledExactlyOnceWith(text)
      }
      let reads = 0
      for (const block of live[0]!.blocks!) {
        if (block.type !== 'tool') continue
        Object.defineProperty(block, 'type', {
          get() {
            reads++
            return 'tool'
          },
        })
      }
      for (const suffix of ['!', '!!']) {
        update('note', { content_delta: '!' })
        await paint()
        expect(live[0]!.blocks!.at(-1)).toMatchObject({ content: 'Private' + suffix })
        await copy('First\n\nLast')
        expect(reads).toBe(0)
      }
      update('last', { content: ' Revised ' })
      await paint()
      await copy('First\n\nRevised')
      update('first', { content: ' ' })
      update('last', { content: '' })
      await paint()
      expect(renderer!.root.findAllByProps({ testID: copyId })).toHaveLength(0)
      for (const text of [' Answer ', 'Updated']) {
        dispatch('response.output_text.done', { item_id: 'reply', text })
        await paint()
        await copy(text.trim())
      }
      await render(initial, { historyLoaded: false })
      await copy('First\n\nLast')
    }
  )

  it.each([8, 128, 512])(
    'retains %i completed parent rows while a child keeps streaming',
    async count => {
      const overlay = createPreviewOverlay([user])
      let live: ChatMessage[] = []
      const dispatch = (name: string, data: Record<string, unknown>) => {
        live = chatReducer(live, {
          type: 'stream',
          event: { name, payload: { subtaskId: 'turn', data } },
        })
        return render(overlay.rows(live), { historyLoaded: false })
      }
      await dispatch('response.completed', {
        blocks: [
          ...Array.from({ length: count }, (_, i) => ({
            id: 'row-' + i,
            type: 'text',
            content: 'Step ' + i,
            status: 'done',
          })),
          { id: 'agent', type: 'subagent', agent_thread_id: 'child', status: 'streaming' },
          {
            id: 'note',
            type: 'text',
            parent_tool_use_id: 'agent',
            content: 'A',
            status: 'streaming',
          },
        ],
      })
      const initial = live[0]!
      const { blocks, interleaved } = projectAssistantTimeline(initial)
      expect(interleaved).toBe(false)
      const rows = buildMessageDisplaySegments(blocks, '')[0]!.rows
      expect(rows).toHaveLength(count)
      let reads = 0
      rows.forEach((row, index) => {
        Object.defineProperty(rows, index, {
          get() {
            reads++
            return row
          },
        })
      })
      for (const expected of ['A!', 'A!!']) {
        await dispatch('response.block.updated', {
          block_id: 'note',
          updates: { status: 'streaming', content_delta: '!' },
        })
        expect(boundary.timeline.mock.lastCall![0].message).toBe(live[0])
        expect(live[0]!.blocks!.at(-1)).toMatchObject({ content: expected })
        expect(live[0]!.status).toBe('completed')
        expect(reads).toBe(0)
      }
      const toggle = 'completed-processing-toggle-' + initial.id
      await dispatch('response.output_text.done', { item_id: 'answer', text: 'Done' })
      await dispatch('response.block.updated', { block_id: 'note', updates: { status: 'done' } })
      expect(renderer!.root.findAllByProps({ testID: toggle })).toHaveLength(0)
      await dispatch('response.block.updated', { block_id: 'agent', updates: { status: 'done' } })
      expect(button(toggle).props.accessibilityState.expanded).toBe(false)
      await act(() => button(toggle).props.onPress())
      expect(reads).toBe(0)
      await dispatch('response.block.updated', {
        block_id: 'row-0',
        updates: { content: 'Revised' },
      })
      expect(button(toggle).props.accessibilityState.expanded).toBe(true)
      expect(renderer!.root.findAllByType('AssistantMarkdown' as never)[0]!.props.children).toBe(
        'Revised'
      )
      expect(rows[0]).toMatchObject({ block: { content: 'Step 0' } })
      expect(initial.blocks!.at(-1)).toMatchObject({ content: 'A' })
    }
  )

  it('keeps preview row keys stable while painting live edits and retiring recycled cells', async () => {
    const overlay = createPreviewOverlay([user, { ...assistant, id: 'cached', content: 'Cached' }])
    const delta = (messages: ChatMessage[], turn: string, text: string) =>
      chatReducer(messages, {
        type: 'stream',
        event: {
          name: 'response.output_text.delta',
          payload: { subtaskId: turn, data: { itemId: 'text', delta: text } },
        },
      })
    let live = delta(delta([], 'first', 'A'), 'second', 'B')
    const initial = overlay.rows(live)
    await render(initial, { historyLoaded: false })
    const order = list().data
    boundary.timeline.mockClear()
    for (const [turn, text] of [
      ['first', '1'],
      ['second', '2'],
      ['first', '3'],
      ['second', '4'],
    ]) {
      live = delta(live, turn, text)
      await render(overlay.rows(live), { historyLoaded: false })
      expect(list().data).toBe(order)
    }
    expect(boundary.timeline.mock.calls.map(([props]) => props.message.content)).toEqual([
      'A1',
      'B2',
      'A13',
      'B24',
    ])
    expect(initial.map(message => message.content)).toEqual(['Hello', 'Cached', 'A', 'B'])
    expect(boundary.scrollMessageToEnd).not.toHaveBeenCalled()
    await render([user])
    expect(list().renderItem({ item: order[3], data: order, index: 3 })).toBeNull()
  })

  it('leaves assistant long presses to native selection while retaining tap dismissal', async () => {
    await render([{ ...assistant, content: 'Select part of this response' }])
    const body = button('message-assistant')
    expect(body.props.onLongPress).toBeUndefined()
    await act(() => body.props.onPress())
    expect(Keyboard.dismiss).toHaveBeenCalledOnce()
  })

  it('waits for a user scroll when the latest page already fills the screen', async () => {
    const onLoadMoreBefore = vi.fn(async () => {})
    const layout = {
      dataKey: 'device:task:1',
      isAtStart: true,
      contentLength: 180,
      scrollLength: 600,
      listen: () => () => {},
    }
    listRef.current = { getState: () => layout } as unknown as LegendListRef
    await render([user, assistant], { beforeCursor: 'older', onLoadMoreBefore })
    await act(() => list().onContentSizeChange(320, 180))
    expect(onLoadMoreBefore).not.toHaveBeenCalled()
    layout.contentLength = 1200
    await act(() => list().onReady())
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

  it('aligns attachments by message role and does not infer cache status from local_preview_url', async () => {
    const image = {
      id: 99,
      filename: 'shot.png',
      file_size: 42,
      mime_type: 'image/png',
      status: 'ready' as const,
      file_extension: '.png',
      created_at: '2026-12-22T00:00:00Z',
      local_preview_url: '/remote/pc/shot.png',
    }
    await render([
      { ...user, attachments: [image] },
      { ...assistant, attachments: [image] },
    ])
    const userWrap = renderer!.root.findByProps({ testID: 'message-attachments-user' })
    const assistantWrap = renderer!.root.findByProps({ testID: 'message-attachments-assistant' })
    expect(userWrap.props.style).toEqual(
      expect.arrayContaining([expect.objectContaining({ alignItems: 'flex-end' })])
    )
    expect(assistantWrap.props.style).toEqual(
      expect.arrayContaining([expect.objectContaining({ alignItems: 'flex-start' })])
    )
    expect(JSON.stringify(renderer!.toJSON())).not.toMatch(/已缓存|待加载|未加载/)
  })

  it('paginates stacked image attachments and reflects real leased MobileFileStore cache state', async () => {
    const first = {
      id: 101,
      filename: 'first.png',
      file_size: 40,
      mime_type: 'image/png',
      status: 'ready' as const,
      file_extension: '.png',
      created_at: '2026-12-22T00:00:00Z',
    }
    const second = {
      id: 102,
      filename: 'second.png',
      file_size: 50,
      mime_type: 'image/png',
      status: 'ready' as const,
      file_extension: '.png',
      created_at: '2026-12-22T00:00:01Z',
    }
    const cache = new Map<number, string>([[101, 'file:///cache/first.png']])
    const listeners = new Map<number, Set<() => void>>()
    const notify = (id: number) => {
      for (const listener of [...(listeners.get(id) ?? [])]) listener()
    }
    const releases = new Map<number, ReturnType<typeof vi.fn>>()
    const openAttachment = vi.fn()
    const invalidateAttachmentCache = vi.fn()
    const cachedAttachmentUri = vi.fn(
      (attachment: { id: number }) => cache.get(attachment.id) ?? null
    )
    const subscribeAttachmentCache = vi.fn((attachment: { id: number }, listener: () => void) => {
      const set = listeners.get(attachment.id) ?? new Set<() => void>()
      set.add(listener)
      listeners.set(attachment.id, set)
      return () => {
        set.delete(listener)
      }
    })
    const acquireCachedAttachment = vi.fn((attachment: { id: number; filename: string }) => {
      const uri = cache.get(attachment.id)
      if (!uri) return null
      const release = vi.fn()
      releases.set(attachment.id, release)
      return {
        document: {
          name: attachment.filename,
          path: attachment.filename,
          mimeType: 'image/png',
          size: 40,
          uri,
          kind: 'binary' as const,
        },
        release,
      }
    })
    preview.current = {
      target: null,
      openBrowser: vi.fn(),
      openChangesBrowser: vi.fn(),
      openVisualization: vi.fn(),
      visualizationResource: vi.fn(),
      loadChanges: vi.fn(),
      openFile: vi.fn(),
      openLink: vi.fn(),
      openWorkspaceFile: vi.fn(),
      openAttachment,
      acquireImage: vi.fn(),
      cachedAttachmentUri,
      subscribeAttachmentCache,
      acquireCachedAttachment,
      invalidateAttachmentCache,
      openChanges: vi.fn(),
    }
    await render([{ ...user, attachments: [first, second] }])
    expect(acquireCachedAttachment).toHaveBeenCalledTimes(1)
    expect(
      renderer!.root
        .findByProps({ testID: 'message-image-cache-state-user-101' })
        .findByType('Text' as never).props.children
    ).toBe('已缓存')
    expect(
      renderer!.root.findByProps({ testID: 'message-image-cached-user-101' }).props.source
    ).toEqual({ uri: 'file:///cache/first.png' })

    // Re-rendering with cloned attachment objects must not release or re-acquire the active lease.
    await render([{ ...user, attachments: [{ ...first }, { ...second }] }])
    expect(acquireCachedAttachment).toHaveBeenCalledTimes(1)
    expect(releases.get(101)).not.toHaveBeenCalled()

    // Paging to an uncached image releases the previous lease and shows uncached immediately.
    await act(() => button('message-image-next-user').props.onPress())
    expect(releases.get(101)).toHaveBeenCalledOnce()
    expect(
      renderer!.root
        .findByProps({ testID: 'message-image-cache-state-user-102' })
        .findByType('Text' as never).props.children
    ).toBe('未加载')
    expect(renderer!.root.findAllByProps({ testID: 'message-image-cached-user-102' })).toHaveLength(
      0
    )

    // Reactive cache population updates the visible image and acquires a disk lease.
    await act(() => {
      cache.set(102, 'file:///cache/second.png')
      notify(102)
    })
    expect(
      renderer!.root
        .findByProps({ testID: 'message-image-cache-state-user-102' })
        .findByType('Text' as never).props.children
    ).toBe('已缓存')
    expect(
      renderer!.root.findByProps({ testID: 'message-image-cached-user-102' }).props.source
    ).toEqual({ uri: 'file:///cache/second.png' })

    // Image decode failure releases the lease, invalidates the broken cached file, and falls back to placeholder.
    await act(() =>
      renderer!.root.findByProps({ testID: 'message-image-cached-user-102' }).props.onError()
    )
    expect(releases.get(102)).toHaveBeenCalledOnce()
    expect(invalidateAttachmentCache).toHaveBeenCalledWith(second, 'file:///cache/second.png')
    expect(
      renderer!.root
        .findByProps({ testID: 'message-image-cache-state-user-102' })
        .findByType('Text' as never).props.children
    ).toBe('未加载')

    await act(() => button('message-attachment-user-102').props.onPress())
    expect(openAttachment).toHaveBeenCalledWith(second)
  })

  it('omits the empty user text bubble for image-only messages and auto-loads previewable images', async () => {
    const image = {
      id: 201,
      filename: 'shot.png',
      file_size: 40,
      mime_type: 'image/png',
      status: 'ready' as const,
      file_extension: '.png',
      created_at: '2026-12-23T00:00:00Z',
    }
    const desktopOnly = {
      id: -1,
      filename: 'local.png',
      file_size: 40,
      mime_type: 'image/png',
      status: 'ready' as const,
      file_extension: '.png',
      created_at: '2026-12-23T00:00:00Z',
      local_path: '/Users/me/.wework/local.png',
    }
    const cache = new Map<number, string>()
    const listeners = new Map<number, Set<() => void>>()
    const notify = (id: number) => {
      for (const listener of [...(listeners.get(id) ?? [])]) listener()
    }
    const acquireAttachmentImage = vi.fn(async (attachment: { id: number; filename: string }) => {
      const uri = `file:///cache/${attachment.filename}`
      cache.set(attachment.id, uri)
      notify(attachment.id)
      return {
        document: {
          name: attachment.filename,
          path: attachment.filename,
          mimeType: 'image/png',
          size: 40,
          uri,
          kind: 'binary' as const,
        },
        release: vi.fn(),
      }
    })
    preview.current = {
      target: null,
      openBrowser: vi.fn(),
      openChangesBrowser: vi.fn(),
      openVisualization: vi.fn(),
      visualizationResource: vi.fn(),
      loadChanges: vi.fn(),
      openFile: vi.fn(),
      openLink: vi.fn(),
      openWorkspaceFile: vi.fn(),
      openAttachment: vi.fn(),
      acquireImage: vi.fn(),
      isAttachmentPreviewable: attachment => attachment.id > 0,
      cachedAttachmentUri: attachment => cache.get(attachment.id) ?? null,
      subscribeAttachmentCache: (attachment, listener) => {
        const set = listeners.get(attachment.id) ?? new Set<() => void>()
        set.add(listener)
        listeners.set(attachment.id, set)
        return () => set.delete(listener)
      },
      acquireAttachmentImage,
      openChanges: vi.fn(),
    }

    const submitted = submittedAttachment({ ...image, previewUri: 'file:///photo.png' })
    await render([{ ...user, id: 'img-only', content: '   ', attachments: [submitted] }])
    const picked = renderer!.root.findByProps({ testID: 'message-image-cached-img-only-201' })
    expect(picked.props.source).toEqual({ uri: 'file:///photo.png' })
    expect(acquireAttachmentImage).not.toHaveBeenCalled()
    await act(() => picked.props.onError())
    await render([{ ...user, id: 'img-only', content: '   ', attachments: [image] }])
    // Outer user container keeps message-img-only without rendering an empty Pressable bubble.
    expect(renderer!.root.findByProps({ testID: 'message-img-only' }).type).toBe('View')
    expect(acquireAttachmentImage).toHaveBeenCalledTimes(1)
    expect(
      renderer!.root.findByProps({ testID: 'message-image-cached-img-only-201' }).props.source
    ).toEqual({ uri: 'file:///cache/shot.png' })

    // Unpreviewable desktop-local attachment does not trigger remote fetch and labels clearly.
    await render([{ ...user, id: 'desktop-img', content: '', attachments: [desktopOnly] }])
    expect(acquireAttachmentImage).toHaveBeenCalledTimes(1)
    expect(
      renderer!.root
        .findByProps({ testID: 'message-image-cache-state-desktop-img--1' })
        .findByType('Text' as never).props.children
    ).toBe('仅桌面端可见')
  })

  it('halts automatic re-downloads when a freshly fetched image fails to decode and invalidates cache', async () => {
    const corruptImage = {
      id: 301,
      filename: 'broken.svg',
      file_size: 40,
      mime_type: 'image/svg+xml',
      status: 'ready' as const,
      file_extension: '.svg',
      created_at: '2026-12-23T00:00:00Z',
    }
    const cache = new Map<number, string>()
    const listeners = new Map<number, Set<() => void>>()
    const notify = (id: number) => {
      for (const listener of [...(listeners.get(id) ?? [])]) listener()
    }
    let attempt = 0
    const acquireAttachmentImage = vi.fn(async (attachment: { id: number; filename: string }) => {
      attempt += 1
      const uri = `file:///cache/run-${attempt}/${attachment.filename}`
      cache.set(attachment.id, uri)
      notify(attachment.id)
      return {
        document: {
          name: attachment.filename,
          path: attachment.filename,
          mimeType: 'image/svg+xml',
          size: 40,
          uri,
          kind: 'binary' as const,
        },
        release: vi.fn(),
      }
    })
    const invalidateAttachmentCache = vi.fn((attachment: { id: number }, uri: string) => {
      if (cache.get(attachment.id) !== uri) return
      cache.delete(attachment.id)
      notify(attachment.id)
    })
    preview.current = {
      target: { deviceId: 'pc-1', path: '/repo', taskId: 'task-1' },
      openBrowser: vi.fn(),
      openChangesBrowser: vi.fn(),
      openVisualization: vi.fn(),
      visualizationResource: vi.fn(),
      loadChanges: vi.fn(),
      openFile: vi.fn(),
      openLink: vi.fn(),
      openWorkspaceFile: vi.fn(),
      openAttachment: vi.fn(),
      acquireImage: vi.fn(),
      isAttachmentPreviewable: () => true,
      cachedAttachmentUri: attachment => cache.get(attachment.id) ?? null,
      subscribeAttachmentCache: (attachment, listener) => {
        const set = listeners.get(attachment.id) ?? new Set<() => void>()
        set.add(listener)
        listeners.set(attachment.id, set)
        return () => set.delete(listener)
      },
      acquireAttachmentImage,
      invalidateAttachmentCache,
      openChanges: vi.fn(),
    }

    await render([{ ...user, id: 'broken-img', content: '', attachments: [corruptImage] }])
    expect(acquireAttachmentImage).toHaveBeenCalledTimes(1)
    expect(
      renderer!.root.findByProps({ testID: 'message-image-cached-broken-img-301' }).props.source
    ).toEqual({ uri: 'file:///cache/run-1/broken.svg' })

    // Decode failure evicts the broken cache file AND must not trigger a re-download loop.
    await act(() =>
      renderer!.root.findByProps({ testID: 'message-image-cached-broken-img-301' }).props.onError()
    )
    expect(invalidateAttachmentCache).toHaveBeenCalledWith(
      corruptImage,
      'file:///cache/run-1/broken.svg'
    )
    expect(acquireAttachmentImage).toHaveBeenCalledTimes(1)
    expect(
      renderer!.root
        .findByProps({ testID: 'message-image-cache-state-broken-img-301' })
        .findByType('Text' as never).props.children
    ).toBe('未加载')
  })
})
