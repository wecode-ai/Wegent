import { uploadedImagePreview } from '@/domain/mobileUploadPreview'
import { Alert, Platform } from 'react-native'
import { getDocumentAsync } from 'expo-document-picker'
import React from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createReplyPredictions } from '@/services/replyPredictions'
import { ChatComposer, resetComposerPhotoHintForTest } from './ChatComposer'
import { ConversationScreen } from './ConversationScreen'
import { worktreeDevice } from '@/testing/worktreeFixtures'
import { ComposerSurface } from './ComposerSurface'
import { useMobileFollowUp, type MobileFollowUp } from '@/hooks/mobileFollowUp'
import { RuntimeTaskLifecycleProjection } from '@/domain/runtimeTaskLifecycle'
import type { MobileFilePreviewActions } from './files/FilePreviewContext'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const preview = vi.hoisted(() => ({ current: null as MobileFilePreviewActions | null }))
vi.mock('./files/FilePreviewContext', () => ({ useMobileFilePreview: () => preview.current }))

const keyboard = vi.hoisted(() => ({ visible: false }))
const speech = vi.hoisted(() => {
  const listeners = new Map<string, (event?: unknown) => void>()
  return {
    abort: vi.fn(),
    androidTriggerOfflineModelDownload: vi.fn().mockResolvedValue({ status: 'download_success' }),
    emit: (name: string, event?: unknown) => listeners.get(name)?.(event),
    getSupportedLocales: vi.fn().mockResolvedValue({
      installedLocales: ['zh-CN'],
      locales: ['zh-CN'],
    }),
    isRecognitionAvailable: vi.fn(() => true),
    listeners,
    requestMicrophonePermissionsAsync: vi.fn().mockResolvedValue({ granted: true }),
    requestPermissionsAsync: vi.fn().mockResolvedValue({ granted: true }),
    start: vi.fn(),
    stop: vi.fn(),
    supportsOnDeviceRecognition: vi.fn(() => true),
  }
})
vi.mock('expo-speech-recognition', () => ({
  ExpoSpeechRecognitionModule: speech,
  useSpeechRecognitionEvent: (name: string, listener: (event?: unknown) => void) => {
    speech.listeners.set(name, listener)
  },
}))

vi.mock('@expo/ui/community/bottom-sheet', () => ({
  BottomSheet: 'BottomSheet',
}))
vi.mock('@expo/vector-icons/Ionicons', () => ({ default: 'Icon' }))
vi.mock('react-native-svg', () => ({ __esModule: true, default: 'Svg', Circle: 'Circle' }))
vi.mock('react-native-reanimated', () => {
  const Animated = {
    View: 'AnimatedView',
    createAnimatedComponent: (component: unknown) => component,
  }
  return {
    __esModule: true,
    default: Animated,
    useAnimatedProps: (factory: () => object) => factory(),
    useAnimatedStyle: (factory: () => object) => factory(),
    useSharedValue: (value: number) => ({ value }),
    withSpring: (value: number) => value,
  }
})
vi.mock('expo-secure-store', () => ({ getItemAsync: async () => null }))
vi.mock('expo-crypto', () => ({ randomUUID: () => 'prediction-id' }))
vi.mock('expo-document-picker', () => ({ getDocumentAsync: vi.fn() }))
const copyDetails = vi.hoisted(() => vi.fn().mockResolvedValue(true))
vi.mock('expo-clipboard', () => ({ setStringAsync: copyDetails }))
vi.mock('expo-image-picker', () => ({}))
vi.mock('react-native', () => ({
  Alert: { alert: vi.fn() },
  Animated: {
    View: 'AnimatedView',
    Value: class {
      interpolate() {
        return this
      }
    },
    loop: () => ({ start: vi.fn(), stop: vi.fn() }),
    timing: () => ({ start: vi.fn(), stop: vi.fn() }),
  },
  Easing: { linear: 'linear' },
  FlatList: ({
    data,
    renderItem,
  }: {
    data: { id: string }[]
    renderItem: (p: { item: { id: string }; index: number }) => React.ReactNode
  }) =>
    data.map((item, index) => (
      <React.Fragment key={item.id}>{renderItem({ item, index })}</React.Fragment>
    )),
  useWindowDimensions: () => ({ fontScale: 1 }),
  Image: 'Image',
  Keyboard: { dismiss: vi.fn(), isVisible: () => keyboard.visible },
  Platform: { OS: 'android', Version: 33 },
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  StyleSheet: { create: (styles: unknown) => styles },
  Text: 'NativeText',
  TextInput: 'TextInput',
  View: 'View',
}))
vi.mock('react-native-paper', () => ({
  Portal: 'Portal',
  TextInput: 'Editor',
  Button: 'Button',
  Dialog: Object.assign(({ children }: React.PropsWithChildren) => children, {
    Title: 'Title',
    Content: 'Content',
    Actions: 'Actions',
  }),
  Menu: Object.assign(({ children }: React.PropsWithChildren) => children, { Item: 'MenuItem' }),
  ActivityIndicator: 'ActivityIndicator',
  Text: 'Text',
  useTheme: () => ({
    dark: false,
    colors: {
      onSurface: '#111111',
      surface: '#ffffff',
      surfaceVariant: '#f3f3f3',
      onSurfaceVariant: '#777777',
      outlineVariant: '#eeeeee',
    },
  }),
}))
vi.mock('./LiquidGlass', () => ({
  LiquidGlassGroup: 'LiquidGlassGroup',
  LiquidGlassSurface: 'LiquidGlassSurface',
}))
vi.mock('./ComposerContextMenu', () => ({ ComposerContextMenu: 'ComposerContextMenu' }))

vi.mock('@react-navigation/native', () => ({
  useIsFocused: () => true,
  useNavigation: () => ({}),
  useFocusEffect: vi.fn(),
}))
vi.mock('@legendapp/list/keyboard', () => ({ useKeyboardChatComposerInset: () => ({}) }))
vi.mock('react-native-keyboard-controller', () => ({
  KeyboardGestureArea: 'KeyboardGestureArea',
  KeyboardStickyView: 'KeyboardStickyView',
}))
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0 }),
}))
vi.mock('./ConversationHeader', () => ({
  ConversationHeader: 'Header',
  CONVERSATION_HEADER_HEIGHT: 44,
}))
vi.mock('./ConversationMenu', () => ({ ConversationMenu: 'Menu' }))
vi.mock('./MessageList', () => ({
  MessageList: ({ configuration }: { configuration: React.ReactNode }) => configuration,
}))
vi.mock('./QuickModelSelector', () => ({ QuickModelSelector: 'QuickSelector' }))
vi.mock('./ConversationChangesPill', () => ({ ConversationChangesPill: 'Changes' }))
vi.mock('./ConversationAgentsPill', () => ({ ConversationAgentsPill: 'Agents' }))
vi.mock('./ConversationEdgeMask', () => ({ ConversationEdgeMask: 'Mask' }))
vi.mock('./ChoiceSheet', () => ({ ChoiceSheet: 'Choices' }))
vi.mock('./ConfirmActionSheet', () => ({ ConfirmActionSheet: 'Confirm' }))
vi.mock('./WorktreeBranchSheet', () => ({ WorktreeBranchSheet: 'Branches' }))

describe('ChatComposer', () => {
  let renderer: ReactTestRenderer
  const focus = vi.fn()
  const blur = vi.fn()
  afterEach(async () => {
    if (renderer) await act(() => renderer.unmount())
    focus.mockClear()
    blur.mockClear()
    vi.mocked(getDocumentAsync).mockReset()
    preview.current = null
    keyboard.visible = false
    speech.listeners.clear()
    speech.abort.mockClear()
    speech.requestPermissionsAsync.mockClear()
    speech.requestMicrophonePermissionsAsync.mockClear()
    speech.supportsOnDeviceRecognition.mockReset()
    speech.start.mockClear()
    speech.stop.mockClear()
  })

  const element = (testID: string) =>
    renderer.root.findAll(node => typeof node.type === 'string' && node.props.testID === testID)[0]!

  function composerProps(overrides: Partial<React.ComponentProps<typeof ChatComposer>>) {
    return {
      active: true,
      disabled: false,
      onFocusRequestHandled: vi.fn(),
      modelLabel: 'GPT-6 High',
      onLoadApps: vi.fn().mockResolvedValue([]),
      onClearPlanMode: vi.fn(),
      onSelectModel: vi.fn(),
      onSend: vi.fn().mockResolvedValue(true),
      onStop: vi.fn().mockResolvedValue(true),
      onSetPlanMode: vi.fn(),
      onUploadAttachment: vi.fn(),
      planModeActive: false,
      running: false,
      stopping: false,
      ...overrides,
    }
  }

  async function render(overrides: Partial<React.ComponentProps<typeof ChatComposer>> = {}) {
    const props = composerProps(overrides)
    await act(() => {
      renderer = create(<ChatComposer {...props} />, {
        createNodeMock: element =>
          element.type === 'TextInput'
            ? { focus, blur }
            : element.type === 'BottomSheet'
              ? { close: vi.fn() }
              : null,
      })
    })
    return props
  }

  const address = { deviceId: 'phone', taskId: 'chat', workspaceKind: 'chat' }
  it('fits a wrapped prediction tapped before focus and shrinks after editing', async () => {
    const suggestion = '再整体 review 几轮，看看还有没有遗漏或引入新问题，仅限手机版'
    const request = vi.fn().mockResolvedValue({ suggestion })
    const target = createReplyPredictions({ request }, null, () => '')
    const platform = Platform.OS
    Object.assign(Platform, { OS: 'ios' })
    try {
      const props = await render({ replyPrediction: target(address, 'turn') })
      const input = () => element('chat-input').props
      const style = () => Object.assign({}, ...input().style)
      const measure = (height: number) => {
        const probe = element('composer-draft-measure').props
        expect(probe.children).toBe(input().value)
        return act(() => probe.onLayout({ nativeEvent: { layout: { height } } }))
      }
      await act(() => element('composer-accept-prediction').props.onPress())
      expect(focus).toHaveBeenCalledOnce()
      expect(input().value).toBe(suggestion)
      await act(() => input().onFocus())
      await measure(58)
      expect(style().minHeight).toBe(58)
      await act(() => input().onBlur())
      expect(style().height).toBe(48)
      await act(() => input().onFocus())
      expect(input().value).toBe(suggestion)
      await measure(58)
      expect(style().minHeight).toBe(58)
      await act(() => input().onChangeText(suggestion.slice(0, -1)))
      expect(style().minHeight).toBe(58)
      await act(() => input().onChangeText(suggestion.repeat(4)))
      await measure(180)
      expect(style().minHeight).toBe(132)
      expect(input().scrollEnabled).toBe(true)
      await act(() => input().onChangeText('短'))
      await measure(35)
      expect(style().minHeight).toBe(44)
      expect(props.onSend).not.toHaveBeenCalled()
    } finally {
      Object.assign(Platform, { OS: platform })
    }
  })

  it.each(['space', 'tap'])('accepts once with %s and waits for explicit send', async method => {
    const request = vi.fn().mockResolvedValue({ suggestion: '  请继续  ' })
    const target = createReplyPredictions({ request }, null, () => '')
    const props = await render({ replyPrediction: target(address, 'turn') })
    const input = () => element('chat-input').props
    expect(input().value).toBe('')
    expect(element('composer-prediction').props.children).toBe('请继续')
    await act(() => input().onFocus())
    await act(() =>
      method === 'space'
        ? input().onChangeText(' ')
        : element('composer-accept-prediction').props.onPress()
    )
    expect(input().value).toBe('请继续')
    expect(props.onSend).not.toHaveBeenCalled()
    await act(() => input().onChangeText('请继续 验证'))
    await act(() => element('chat-send').props.onPress())
    expect(props.onSend).toHaveBeenCalledWith('请继续 验证', expect.anything())
    await act(() =>
      renderer.update(<ChatComposer {...props} replyPrediction={target(address, 'turn')} />)
    )
    expect(element('composer-prediction')).toBeUndefined()
    await act(() => input().onChangeText(' '))
    expect(input().value).toBe(' ')
    expect(request).toHaveBeenCalledOnce()
  })

  it('keeps one in-flight prediction through drafts and equivalent snapshots and ignores retired turns', async () => {
    let finish!: (result: { suggestion: string }) => void
    const request = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            finish = resolve
          })
      )
      .mockResolvedValueOnce({ cancelled: true })
      .mockResolvedValueOnce({ suggestion: '下一轮' })
    const target = createReplyPredictions({ request }, null, () => '')
    const props = await render({ replyPrediction: target(address, 'one') })
    const input = () => element('chat-input').props
    await act(() => input().onChangeText(' '))
    expect(input().value).toBe(' ')
    await act(() => input().onChangeText(''))
    await act(() =>
      renderer.update(<ChatComposer {...props} replyPrediction={target({ ...address }, 'one')} />)
    )
    expect(request).toHaveBeenCalledOnce()
    await act(() =>
      renderer.update(<ChatComposer {...props} replyPrediction={target(address, 'two')} />)
    )
    expect(request).toHaveBeenCalledWith(
      'runtime.text.cancel',
      {
        deviceId: address.deviceId,
        taskId: 'reply-prediction-prediction-id',
      },
      address.deviceId
    )
    await act(() => finish({ suggestion: '过期' }))
    expect(element('composer-prediction').props.children).toBe('下一轮')
    for (const value of ['ni', '你 ', '', '  原样粘贴', '　']) {
      await act(() => input().onChangeText(value))
      expect(input().value).toBe(value)
    }
    expect(props.onSend).not.toHaveBeenCalled()
  })

  it('isolates prediction failures and recovers on a new turn', async () => {
    const request = vi
      .fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue({ suggestion: '恢复' })
    const target = createReplyPredictions({ request }, null, () => '')
    const props = await render({ replyPrediction: target(address, 'one'), running: true })
    expect(request).not.toHaveBeenCalled()
    await act(() => renderer.update(<ChatComposer {...props} running={false} />))
    expect(element('chat-input').props.placeholder).toBe('跟进')
    await act(() =>
      renderer.update(
        <ChatComposer {...props} running={false} replyPrediction={target(address, 'two')} />
      )
    )
    expect(element('composer-prediction').props.children).toBe('恢复')
  })

  it('retains the draft and a single send control when the input expands', async () => {
    await render({ emptyContextPlaceholder: '向 Wework 提问' })
    expect(element('chat-input').props.placeholder).toBe('向 Wework 提问')
    await act(() => {
      element('chat-input').props.onChangeText('Review this project')
      element('chat-input').props.onFocus()
    })
    expect(element('chat-input').props.value).toBe('Review this project')
    expect(
      renderer.root.findAll(
        node => node.type === ('Pressable' as never) && node.props.testID === 'chat-send'
      )
    ).toHaveLength(1)
    await act(() => element('chat-input').props.onBlur())
    expect(element('chat-input').props.value).toBe('Review this project')
  })

  it('opens the model control with the current model announced by its icon', async () => {
    const props = await render()
    await act(() => element('chat-input').props.onFocus())
    expect(element('composer-model').props.accessibilityLabel).toContain('GPT-6 High')
    await act(() => element('composer-model').props.onPress())
    expect(props.onSelectModel).toHaveBeenCalledOnce()
  })

  it('allows attachment removal through its horizontal scroller while editing the draft', async () => {
    vi.mocked(getDocumentAsync).mockResolvedValueOnce({
      canceled: false,
      assets: [
        {
          name: 'notes.txt',
          uri: 'file:///notes.txt',
          mimeType: 'text/plain',
          size: 12,
          lastModified: 1,
        },
      ],
    })
    const props = await render({
      onUploadAttachment: vi.fn().mockResolvedValue({
        id: 7,
        filename: 'notes.txt',
        fileSize: 12,
        mimeType: 'text/plain',
      }),
    })
    await act(async () => {
      renderer.root.findByType('ComposerContextMenu' as never).props.onPickDocument()
    })
    await act(() => {
      element('chat-input').props.onFocus()
      element('chat-input').props.onChangeText('Keep this draft')
    })
    const strip = renderer.root.findByType('ScrollView' as never)
    expect(strip.props.horizontal).toBe(true)
    expect(strip.props.keyboardShouldPersistTaps).toBe('handled')
    await act(() => strip.findByProps({ testID: 'composer-attachment-remove-7' }).props.onPress())
    expect(renderer.root.findAllByProps({ testID: 'composer-attachment-remove-7' })).toHaveLength(0)
    expect(element('chat-input').props.value).toBe('Keep this draft')
    await act(() => element('chat-send').props.onPress())
    expect(props.onSend).toHaveBeenCalledWith('Keep this draft', {
      attachmentIds: [],
      attachments: [],
      pursueGoal: false,
    })
  })

  it('restores only the unsent draft of the same device, account and new entry after reconnect', async () => {
    const phone = {
      ...worktreeDevice,
      device_id: 'mobile-local:phone',
      device_type: 'local' as const,
      runtime_features: { schemaVersion: 1, embeddedRuntime: { version: 1 } } as const,
    }
    const onSend = vi.fn()
    const props = {
      ...composerProps({}),
      onSend,
      api: {
        getSubagentTranscript: vi.fn(),
        getWorktreeCapabilities: vi.fn(),
        preflightWorkspace: vi.fn(),
        listWorkspaceGitBranches: vi.fn(),
      },
      currentAddress: null,
      currentTitle: '',
      isNew: true,
      loading: false,
      beforeCursor: null,
      historyLoaded: false,
      loadingMoreMessagesBefore: false,
      messages: [],
      model: { name: 'device-model', type: 'runtime', provider: 'local', config: {} },
      modelOptions: {},
      permissionMode: 'workspace-write',
      selectedProjectId: null,
      selectedProjectName: null,
      selectedWorkspace: null,
      workspaces: [],
      sending: false,
      onBack: vi.fn(),
      onComposerFocusHandled: vi.fn(),
      onLoadMoreMessagesBefore: vi.fn(),
      onRefreshConversation: vi.fn(),
      refreshingConversation: false,
      onNewConversation: vi.fn(),
      onOpenAdvancedModel: vi.fn(),
      onSelectDevice: vi.fn(),
      onSelectWorkspace: vi.fn(),
      onSelectPermissionMode: vi.fn(),
      conversationActions: {
        onSettings: vi.fn(),
        threadId: null,
        canPin: false,
        pinned: false,
        onPin: vi.fn(),
        onRename: vi.fn(),
        onArchive: vi.fn(),
      },
    } satisfies Omit<
      React.ComponentProps<typeof ConversationScreen>,
      'devices' | 'backendSession' | 'entryRevision' | 'selectedDeviceId'
    >
    const screen = (connected: boolean, account = 'account-a', entry = 1) => (
      <ConversationScreen
        {...props}
        devices={connected ? [worktreeDevice, phone] : [phone]}
        selectedDeviceId={connected ? worktreeDevice.device_id : phone.device_id}
        backendSession={account}
        entryRevision={entry}
      />
    )
    const show = (...args: Parameters<typeof screen>) => act(() => renderer.update(screen(...args)))
    const input = () => element('new-chat-input').props
    await act(() => {
      renderer = create(screen(true))
    })
    const attach = async (firstId = 12) => {
      const assets = ['one.png', 'two.png'].map(name => ({
        name,
        uri: 'file:///' + name,
        mimeType: 'image/png',
        size: 12,
        lastModified: 1,
      }))
      vi.mocked(getDocumentAsync).mockResolvedValueOnce({ canceled: false, assets })
      for (const [index, asset] of assets.entries()) {
        vi.mocked(props.onUploadAttachment).mockResolvedValueOnce({
          id: firstId - index,
          filename: asset.name,
          fileSize: asset.size,
          mimeType: asset.mimeType,
        })
      }
      await act(async () => {
        renderer.root.findByType('ComposerContextMenu' as never).props.onPickDocument()
      })
    }
    await act(() => input().onChangeText('initial'))
    const offline = React.cloneElement(screen(true), { devices: [], selectedDeviceId: null })
    await act(() => renderer.update(offline))
    await act(() => input().onChangeText('For the computer'))
    expect(element('new-chat-send').props.disabled).toBe(true)
    await show(true)
    expect(input().value).toBe('For the computer')
    await attach()
    for (let cycle = 0; cycle < 2; cycle++) {
      await show(false)
      expect(input().value).toBe('')
      expect(element('new-chat-send')).toBeUndefined()
      await show(true)
      expect(input().value).toBe('For the computer')
      expect(element('composer-attachment-preview-12')).toBeDefined()
    }

    const provisional = (sending: boolean, entry = 1) =>
      React.cloneElement(screen(true, 'account-a', entry), {
        currentAddress: { deviceId: worktreeDevice.device_id, taskId: 'created' },
        sending,
        isNew: false,
      })
    let accept!: (accepted: boolean) => void
    const beginSend = async () => {
      onSend.mockImplementationOnce(
        () =>
          new Promise(resolve => {
            accept = resolve
          })
      )
      let pending!: Promise<void>
      await act(() => {
        pending = element('new-chat-send').props.onPress()
      })
      return async (accepted: boolean) => {
        await act(async () => {
          accept(accepted)
          await pending
        })
      }
    }
    const rejectCreation = await beginSend()
    expect(onSend).toHaveBeenCalledExactlyOnceWith(
      'For the computer',
      expect.objectContaining({ attachmentIds: [12, 11] })
    )
    await act(() => renderer.update(provisional(true)))
    expect(element('chat-input').props.value).toBe('For the computer')
    await rejectCreation(false)
    await show(true)
    expect(input().value).toBe('For the computer')

    const finishCreation = await beginSend()
    expect(onSend).toHaveBeenLastCalledWith(
      'For the computer',
      expect.objectContaining({ attachmentIds: [12, 11] })
    )
    await show(false)
    await act(() => input().onChangeText('Phone draft'))
    const stopped = React.cloneElement(screen(false), {
      devices: [{ ...phone, status: 'offline' as const }],
      selectedDeviceId: null,
    })
    await act(() => renderer.update(stopped))
    expect(input().value).toBe('Phone draft')
    await act(() => input().onChangeText('For the phone'))
    expect(element('new-chat-send').props.disabled).toBe(true)
    await show(false)
    await finishCreation(true)
    expect(input().value).toBe('For the phone')
    await show(true)
    expect(input().value).toBe('')

    expect(element('new-chat-send')).toBeUndefined()
    await attach()
    await act(() => input().onChangeText('Private'))
    await show(false)
    await show(false, 'account-b')
    expect(input().value).toBe('For the phone')
    await show(true, 'account-b')
    expect(input().value).toBe('')
    expect(element('new-chat-send')).toBeUndefined()
    await show(true)
    expect(input().value).toBe('')
    await attach()
    const delayed = await beginSend()
    await show(false)
    await show(true)
    await attach(22)
    await delayed(true)
    expect(element('composer-attachment-preview-12')).toBeUndefined()
    expect(element('composer-attachment-preview-22')).toBeDefined()
    await act(() => input().onChangeText('Old draft'))
    await show(false)
    await show(true, 'account-a', 2)
    expect(input().value).toBe('')
    expect(element('new-chat-send')).toBeUndefined()

    await attach()
    await act(() => input().onChangeText('Retired'))
    await act(() => element('new-chat-device').props.onPress())
    const choices = renderer.root.findByType('Choices' as never).props.choices
    await act(() =>
      choices.find((choice: { id: string }) => choice.id === phone.device_id).onPress()
    )
    await show(false, 'account-a', 2)
    await show(true, 'account-a', 2)
    expect(input().value).toBe('')

    expect(element('new-chat-send')).toBeUndefined()
    await show(true, 'account-a', 3)
    await act(() => input().onChangeText('Create'))
    const menu = renderer.root.findByType('ComposerContextMenu' as never).props
    const app = { id: 'docs', name: 'Docs', reference: '[$Docs](plugin://docs)' }
    await act(() => {
      menu.onSelectApp(app)
      menu.onSetGoal()
    })
    const other = React.cloneElement(screen(true, 'account-a', 3), {
      devices: [{ ...worktreeDevice, device_id: 'other' }],
      selectedDeviceId: 'other',
    })
    for (const alternate of [other, screen(false, 'account-a', 3)]) {
      await act(() => renderer.update(alternate))
      expect(element('composer-selected-app-docs')).toBeUndefined()
      expect(element('composer-goal-selection')).toBeUndefined()
      await show(true, 'account-a', 3)
      expect(element('composer-selected-app-docs')).toBeDefined()
      expect(element('composer-goal-selection')).toBeDefined()
    }
    const finish = await beginSend()
    expect(onSend).toHaveBeenLastCalledWith(
      'Create ' + app.reference,
      expect.objectContaining({ pursueGoal: true })
    )
    await act(() => renderer.update(provisional(true, 3)))
    expect(element('chat-input').props.value).toBe('Create')
    await finish(true)
    await act(() => renderer.update(provisional(false, 3)))
    expect(element('chat-input').props.value).toBe('')
    expect(element('composer-selected-app-docs')).toBeUndefined()
    expect(element('composer-goal-selection')).toBeUndefined()
    await act(() => element('chat-input').props.onChangeText('Follow up'))
    await act(() => renderer.update(provisional(false, 4)))
    expect(element('chat-input').props.value).toBe('Follow up')
  })

  it.each([true, false])('clears the draft only after an accepted send (%s)', async accepted => {
    const onSend = vi.fn().mockResolvedValue(accepted)
    await render({ onSend })
    await act(() => element('chat-input').props.onChangeText('Review this project'))
    await act(() => element('chat-send').props.onPress())
    expect(onSend).toHaveBeenCalledWith('Review this project', {
      attachmentIds: [],
      attachments: [],
      pursueGoal: false,
    })
    expect(element('chat-input').props.value).toBe(accepted ? '' : 'Review this project')
  })

  it.each([true, false])(
    'previews every uploaded attachment and preserves it after rejected sends (context=%s)',
    async enabled => {
      const openAttachment = vi.fn()
      if (enabled)
        preview.current = { target: null, openAttachment } as unknown as MobileFilePreviewActions
      vi.mocked(getDocumentAsync).mockResolvedValue({
        canceled: false,
        assets: [
          {
            name: 'notes.txt',
            uri: 'file:///notes.txt',
            mimeType: 'text/plain',
            size: 12,
            lastModified: 1,
          },
          {
            name: 'image.png',
            uri: 'file:///image.png',
            mimeType: 'image/png',
            size: 30,
            lastModified: 1,
          },
          // A picker can also repeat an upload ID within a single batch.
          {
            name: 'image.png',
            uri: 'file:///image.png',
            mimeType: 'image/png',
            size: 30,
            lastModified: 1,
          },
        ],
      })
      const props = await render({
        onSend: vi.fn().mockResolvedValue(false),
        onUploadAttachment: vi.fn().mockImplementation(async asset => ({
          id: asset.name === 'notes.txt' ? 7 : 8,
          filename: asset.name,
          fileSize: asset.size,
          mimeType: asset.mimeType,
        })),
      })
      const pickDocuments = () =>
        renderer.root.findByType('ComposerContextMenu' as never).props.onPickDocument()
      await act(pickDocuments)
      // Picking the same upload IDs again must keep a single preview for each file.
      await act(pickDocuments)
      for (const id of [7, 8]) {
        expect(element(`composer-attachment-preview-${id}`).props.disabled).toBe(!enabled)
        if (enabled) await act(() => element(`composer-attachment-preview-${id}`).props.onPress())
      }
      if (enabled)
        expect(openAttachment.mock.calls.map(([attachment]) => attachment.filename)).toEqual([
          'notes.txt',
          'image.png',
        ])
      await act(() => element('chat-input').props.onChangeText('Review both'))
      await act(() => element('chat-send').props.onPress())
      expect(props.onSend).toHaveBeenCalledWith(
        'Review both',
        expect.objectContaining({
          attachmentIds: [7, 8],
          attachments: [
            expect.objectContaining({
              id: 7,
              filename: 'notes.txt',
              file_size: 12,
              mime_type: 'text/plain',
              status: 'ready',
            }),
            expect.objectContaining({
              id: 8,
              filename: 'image.png',
              file_size: 30,
              mime_type: 'image/png',
              local_preview_url: 'file:///image.png',
            }),
          ],
        })
      )
      expect(element('composer-attachment-preview-7')).toBeDefined()
      expect(element('composer-attachment-preview-8')).toBeDefined()
      expect(renderer.root.findAllByProps({ testID: 'composer-attachment-order-8' })).toHaveLength(
        0
      )
      const picked = vi.mocked(props.onSend).mock.calls[0]![1].attachments[1]!
      expect(picked).not.toHaveProperty('previewUri')
      expect(uploadedImagePreview(picked)).toBe('file:///image.png')
      expect(uploadedImagePreview({ ...picked })).toBeUndefined()
      expect(vi.mocked(props.onSend).mock.calls[0]?.[1].attachments[0]).not.toHaveProperty(
        'local_path'
      )
    }
  )

  it('shows 1-based sequence badges, one-time hint, and reorders staged images before send', async () => {
    resetComposerPhotoHintForTest()
    vi.mocked(getDocumentAsync).mockResolvedValueOnce({
      canceled: false,
      assets: [
        { uri: 'file:///a.png', name: 'a.png', size: 10, mimeType: 'image/png', lastModified: 1 },
        { uri: 'file:///b.png', name: 'b.png', size: 20, mimeType: 'image/png', lastModified: 2 },
      ],
    })
    const props = await render({
      onUploadAttachment: vi.fn().mockImplementation(async asset => ({
        id: asset.name === 'a.png' ? 21 : 22,
        filename: asset.name,
        fileSize: asset.size,
        mimeType: asset.mimeType,
      })),
    })
    await act(() => renderer.root.findByType('ComposerContextMenu' as never).props.onPickDocument())
    expect(element('composer-photo-reorder-hint')).toBeDefined()
    expect(element('composer-attachment-order-21').findByType('Text' as never).props.children).toBe(
      1
    )
    expect(element('composer-attachment-order-22').findByType('Text' as never).props.children).toBe(
      2
    )
    expect(JSON.stringify(renderer.toJSON())).not.toContain('长按或拖动缩略图调整发送顺序')

    await act(() => element('composer-attachment-preview-21').props.onLongPress())
    expect(renderer.root.findAllByProps({ testID: 'composer-photo-reorder-hint' })).toHaveLength(0)
    await act(() => element('composer-attachment-move-right-21').props.onPress())
    expect(element('composer-attachment-order-22').findByType('Text' as never).props.children).toBe(
      1
    )
    expect(element('composer-attachment-order-21').findByType('Text' as never).props.children).toBe(
      2
    )
    await act(() => element('chat-input').props.onChangeText('按顺序发'))
    await act(() => element('chat-send').props.onPress())
    expect(props.onSend).toHaveBeenCalledWith(
      '按顺序发',
      expect.objectContaining({ attachmentIds: [22, 21] })
    )
  })

  it('isolates pending and completed attachments across repeated draft switches', async () => {
    const file = {
      uri: 'file:///a.png',
      name: 'a.png',
      mimeType: 'image/png',
      size: 2,
      lastModified: 1,
    }
    vi.mocked(getDocumentAsync).mockResolvedValue({ canceled: false, assets: [file] })
    const image = { id: 12, filename: file.name, mimeType: file.mimeType, fileSize: file.size }
    const upload = vi.fn().mockResolvedValue(image)
    const props = await render({ conversationKey: 'a', draftEntry: 0, onUploadAttachment: upload })
    vi.mocked(Alert.alert).mockClear()
    const pick = () =>
      renderer.root.findByType('ComposerContextMenu' as never).props.onPickDocument()
    let entry = 0
    const switchTo = (key: string) =>
      act(() =>
        renderer.update(<ChatComposer {...props} draftEntry={++entry} conversationKey={key} />)
      )
    for (const id of [10, 11]) {
      let finish!: () => void
      upload.mockImplementationOnce(
        () =>
          new Promise((resolve, reject) => {
            finish = () =>
              id === 10 ? resolve({ ...image, id }) : reject(new Error('retired upload'))
          })
      )
      let pending!: Promise<void>
      await act(async () => {
        pending = pick()
      })
      await act(() => element('chat-input').props.onChangeText('private draft'))
      await switchTo('b')
      expect(element('chat-input').props.value).toBe('')
      expect(element('composer-attachment').props.disabled).toBe(false)
      await act(() => pick())
      await switchTo('a')
      await act(async () => {
        finish()
        await pending
      })
      expect(element('chat-send')).toBeUndefined()
      expect(element('composer-attachment-preview-12')).toBeUndefined()
      expect(Alert.alert).not.toHaveBeenCalled()
    }
    await act(() => pick())
    await act(() => element('chat-send').props.onPress())
    expect(props.onSend).toHaveBeenCalledWith('', expect.objectContaining({ attachmentIds: [12] }))
  })

  it('cancels both old uploads without starting queued files or blocking another draft', async () => {
    const file = { uri: 'file:///a.png', name: 'a.png', mimeType: 'image/png', lastModified: 1 }
    vi.mocked(getDocumentAsync)
      .mockResolvedValueOnce({ canceled: false, assets: [file, file, file] })
      .mockResolvedValueOnce({ canceled: false, assets: [file] })
    const releases: Array<() => void> = []
    const upload = vi.fn(
      (_asset: { signal?: AbortSignal }) =>
        new Promise<{ id: number; filename: string; fileSize: number; mimeType: string }>(
          resolve => {
            const id = releases.length + 1
            releases.push(() =>
              resolve({ id, filename: file.name, fileSize: 1, mimeType: file.mimeType })
            )
          }
        )
    )
    const props = await render({ conversationKey: 'a', onUploadAttachment: upload })
    const pick = () =>
      renderer.root.findByType('ComposerContextMenu' as never).props.onPickDocument()
    let old!: Promise<void>
    await act(async () => {
      old = pick()
    })
    expect(upload).toHaveBeenCalledTimes(2)
    await act(() => renderer.update(<ChatComposer {...props} conversationKey="b" />))
    for (const [asset] of upload.mock.calls) expect(asset.signal?.aborted).toBe(true)
    let fresh!: Promise<void>
    await act(async () => {
      fresh = pick()
    })
    expect(upload).toHaveBeenCalledTimes(3)
    await act(async () => {
      releases[2]!()
      await fresh
    })
    await act(async () => {
      releases[0]!()
      releases[1]!()
      await old
    })
    expect(upload).toHaveBeenCalledTimes(3)
    await act(() => element('chat-send').props.onPress())
    expect(props.onSend).toHaveBeenCalledWith('', expect.objectContaining({ attachmentIds: [3] }))
  })

  it('shows the send button and submits attachment-only messages without text', async () => {
    vi.mocked(getDocumentAsync).mockResolvedValueOnce({
      canceled: false,
      assets: [
        {
          uri: 'file:///only-photo.png',
          name: 'only-photo.png',
          mimeType: 'image/png',
          size: 20,
          lastModified: 1,
        },
      ],
    })
    const props = await render({
      onUploadAttachment: vi.fn().mockResolvedValue({
        id: 41,
        filename: 'only-photo.png',
        fileSize: 20,
        mimeType: 'image/png',
      }),
    })
    expect(renderer.root.findAllByProps({ testID: 'chat-send' })).toHaveLength(0)
    await act(() => renderer.root.findByType('ComposerContextMenu' as never).props.onPickDocument())
    expect(element('chat-send').props.disabled).toBe(false)
    await act(() => element('chat-send').props.onPress())
    expect(props.onSend).toHaveBeenCalledWith(
      '',
      expect.objectContaining({
        attachmentIds: [41],
        pursueGoal: false,
      })
    )
  })

  it('retains an image after rejected guidance and sends it when the queued turn starts', async () => {
    const api = {
      guideTask: vi.fn().mockResolvedValue({ accepted: false, error: 'busy' }),
      sendMessage: vi.fn().mockResolvedValue({ accepted: true }),
    }
    const host = {
      api,
      lifecycle: new RuntimeTaskLifecycleProjection(),
      publish: vi.fn(),
      dispatch: vi.fn(),
    }
    const props = composerProps({
      onUploadAttachment: vi.fn().mockResolvedValue({
        id: 41,
        filename: 'photo.png',
        fileSize: 12,
        mimeType: 'image/png',
      }),
    })
    vi.mocked(getDocumentAsync).mockResolvedValueOnce({
      canceled: false,
      assets: [
        { uri: 'file:///photo.png', name: 'photo.png', mimeType: 'image/png', lastModified: 1 },
      ],
    })
    const target = { ...address, runtime: 'codex' }
    function Session({ running }: { running: boolean }) {
      const { followUp } = useMobileFollowUp({
        ...host,
        captureReceipt: owner => action => {
          host.dispatch(owner, action)
          return true
        },
        address: target,
        current: { current: target },
        historyLoaded: true,
        running,
        selection: { modelName: 'm', options: {} },
        preference: 'queue',
        backendIdentity: 'account',
        ownsLocal: () => false,
        readMessages: () => [],
      })
      return <ChatComposer {...props} running={running} followUp={followUp} />
    }
    await act(() => {
      renderer = create(<Session running />)
    })
    await act(() => renderer.root.findByType('ComposerContextMenu' as never).props.onPickDocument())
    await act(() =>
      element('chat-send').props.onLongPress({ nativeEvent: { pageX: 20, pageY: 40 } })
    )
    await act(() => element('chat-guide').props.onPress())
    expect(api.guideTask).toHaveBeenCalledExactlyOnceWith(target, '', expect.any(String), {
      attachmentIds: [41],
    })
    expect(element('composer-attachment-preview-41')).toBeDefined()
    await act(() => element('chat-send').props.onPress())
    expect(element('follow-up-row-prediction-id').props.accessibilityLabel).toContain('photo.png')
    expect(api.sendMessage).not.toHaveBeenCalled()
    await act(() => renderer.update(<Session running={false} />))
    expect(api.sendMessage).toHaveBeenCalledExactlyOnceWith(
      target,
      'Attached files:\n- photo.png',
      expect.any(String),
      expect.anything(),
      { attachmentIds: [41] }
    )
    expect(host.dispatch).toHaveBeenCalledWith(
      target,
      expect.objectContaining({
        message: expect.objectContaining({
          content: '',
          attachments: [expect.objectContaining({ id: 41 })],
        }),
      })
    )
    expect(props.onSend).not.toHaveBeenCalled()
  })

  it('clears photo reorder mode when an image is removed and does not re-enter on re-add', async () => {
    vi.mocked(getDocumentAsync)
      .mockResolvedValueOnce({
        canceled: false,
        assets: [
          {
            uri: 'file:///a.jpg',
            name: 'a.jpg',
            mimeType: 'image/jpeg',
            size: 10,
            lastModified: 1,
          },
          {
            uri: 'file:///b.jpg',
            name: 'b.jpg',
            mimeType: 'image/jpeg',
            size: 12,
            lastModified: 2,
          },
        ],
      })
      .mockResolvedValueOnce({
        canceled: false,
        assets: [
          {
            uri: 'file:///c.jpg',
            name: 'c.jpg',
            mimeType: 'image/jpeg',
            size: 14,
            lastModified: 3,
          },
        ],
      })
    const onUploadAttachment = vi
      .fn()
      .mockResolvedValueOnce({ id: 31, filename: 'a.jpg', fileSize: 10, mimeType: 'image/jpeg' })
      .mockResolvedValueOnce({ id: 32, filename: 'b.jpg', fileSize: 12, mimeType: 'image/jpeg' })
      .mockResolvedValueOnce({ id: 33, filename: 'c.jpg', fileSize: 14, mimeType: 'image/jpeg' })
    await render({ onUploadAttachment })

    await act(async () =>
      renderer.root.findByType('ComposerContextMenu' as never).props.onPickDocument()
    )
    await act(() => element('composer-attachment-preview-31').props.onLongPress())
    expect(element('composer-attachment-move-right-31')).toBeTruthy()

    await act(() => element('composer-attachment-remove-32').props.onPress())
    await act(async () =>
      renderer.root.findByType('ComposerContextMenu' as never).props.onPickDocument()
    )
    expect(
      renderer.root.findAllByProps({ testID: 'composer-attachment-move-right-31' })
    ).toHaveLength(0)
  })

  it('keeps the running draft on rejection and clears it after a single accepted follow-up', async () => {
    const submit = vi.fn().mockRejectedValueOnce(new Error('busy')).mockResolvedValue('已加入队列')
    const props = await render({ running: true, followUp: { canGuide: true, submit } })
    expect(element('chat-guide')).toBeUndefined()
    await act(() => element('chat-input').props.onChangeText('继续检查'))
    expect(element('chat-stop')).toBeUndefined()
    expect(element('chat-guide')).toBeUndefined()
    await act(() =>
      element('chat-send').props.onLongPress({ nativeEvent: { pageX: 200, pageY: 400 } })
    )
    await act(() => element('chat-guide').props.onPress())
    expect(element('chat-input').props.value).toBe('继续检查')
    await act(async () => {
      const press = element('chat-send').props.onPress
      await Promise.all([press(), press()])
    })
    expect(submit.mock.calls).toEqual([
      ['guide', '继续检查', []],
      ['queue', '继续检查', []],
    ])
    expect(element('chat-input').props.value).toBe('')
    expect(element('chat-follow-up-receipt')).toBeUndefined()
    expect(element('chat-stop')).toBeDefined()
    expect(props.onStop).not.toHaveBeenCalled()
  })

  it('steers the first queued message without opening a sheet or changing the stop button', async () => {
    const items = [
      { id: 'first', status: 'queued' as const, content: 'first', createdAt: '2026-01-01' },
    ]
    const queue = {
      subscribe: () => () => {},
      getSnapshot: () => items,
      startEdit: vi.fn(),
      finishEdit: vi.fn(),
      cancel: vi.fn(),
      expedite: vi.fn().mockResolvedValue(undefined),
    }
    await render({ running: true, followUp: { canGuide: true, submit: vi.fn(), queue } })
    expect(element('chat-stop')).toBeDefined()
    expect(element('follow-up-quick-interrupt').props.accessibilityLabel).toBe('立即发送')
    expect(element('follow-up-quick-cancel')).toBeDefined()
    await act(() => element('follow-up-quick-guide').props.onPress())
    expect(queue.expedite).toHaveBeenCalledExactlyOnceWith('first', 'guide')
    expect(element('follow-up-list')).toBeUndefined()
    await act(() => element('follow-up-quick-more').props.onPress())
    expect(element('follow-up-more-first')).toBeDefined()
  })

  it('copies only the selected failure details without resending or editing the message', async () => {
    const items = [
      { id: 'first', status: 'queued' as const, content: 'draft', createdAt: '2026-01-01' },
      {
        id: 'second',
        status: 'failed' as const,
        content: 'private message',
        error: 'denied Bearer private-secret\ninterrupt · HTTP 403',
        createdAt: '2026-01-01',
      },
    ]
    const queue = {
      subscribe: () => () => {},
      getSnapshot: () => items,
      startEdit: vi.fn(),
      finishEdit: vi.fn(),
      cancel: vi.fn(),
      expedite: vi.fn(),
    }
    await render({ running: true, followUp: { canGuide: true, submit: vi.fn(), queue } })
    await act(() => element('follow-up-row-first').props.onPress())
    expect(element('follow-up-error-first-copy-details')).toBeUndefined()
    const copy = () => element('follow-up-error-second-copy-details')
    expect(copy().props.accessibilityLabel).toBe('复制错误详情')
    expect(JSON.stringify(renderer.toJSON())).not.toContain('private-secret')
    expect(copyDetails).not.toHaveBeenCalled()
    await act(() => copy().props.onPress())
    expect(copyDetails).toHaveBeenCalledExactlyOnceWith(
      'denied Bearer [已隐藏]\ninterrupt · HTTP 403'
    )
    expect(copy().props.accessibilityLabel).toContain('已复制')
    expect(queue.expedite).not.toHaveBeenCalled()
    expect(queue.cancel).not.toHaveBeenCalled()
    expect(queue.startEdit).not.toHaveBeenCalled()
  })

  it('never flushes a paused remote edit under a different account', async () => {
    const host = {
      api: { sendMessage: vi.fn().mockResolvedValue({ accepted: true }), guideTask: vi.fn() },
      lifecycle: new RuntimeTaskLifecycleProjection(),
      publish: vi.fn(),
      captureReceipt: () => vi.fn(),
    }
    let actions: MobileFollowUp
    function Session({ account, running }: { account: string; running: boolean }) {
      const { followUp } = useMobileFollowUp({
        ...host,
        address,
        current: { current: address },
        historyLoaded: true,
        selection: { modelName: 'm', options: {} },
        preference: 'queue',
        running,
        backendIdentity: account,
        ownsLocal: () => false,
        readMessages: () => [],
      })
      actions = followUp!
      return (
        <ComposerSurface
          queue={actions.queue}
          running={running}
          canGuide
          stopping={false}
          expanded={false}
          voiceActive={false}
        >
          {null}
        </ComposerSurface>
      )
    }
    await act(() => {
      renderer = create(<Session account="a" running />)
    })
    await act(async () => {
      await actions.submit('queue', 'private draft', [])
    })
    const id = actions!.queue!.getSnapshot()[0]!.id
    await act(() => element('follow-up-row-' + id).props.onPress())
    await act(() => element('follow-up-edit').props.onPress())
    await act(() => renderer.update(<Session account="a" running={false} />))
    expect(host.api.sendMessage).not.toHaveBeenCalled()
    await act(() => renderer.update(<Session account="b" running={false} />))
    expect(host.api.sendMessage).not.toHaveBeenCalled()
    expect(actions!.queue!.getSnapshot()).toHaveLength(0)
  })

  it.each(['save', 'cancel', 'switch'] as const)(
    'preserves the composer draft and releases the paused queue on %s',
    async action => {
      const items = [
        {
          id: 'first',
          status: 'queued' as const,
          content: 'original\nsecond line',
          createdAt: '2026-01-01',
        },
        { id: 'second', status: 'queued' as const, content: 'previous', createdAt: '2026-01-01' },
      ]
      const queue = {
        subscribe: () => () => {},
        getSnapshot: () => items,
        startEdit: vi.fn(() => true),
        finishEdit: vi.fn(),
        cancel: vi.fn(),
        expedite: vi.fn(),
      }
      const props = await render({
        running: true,
        followUp: { canGuide: true, submit: vi.fn(), queue },
      })
      await act(() => element('chat-input').props.onChangeText('independent'))
      expect(element('follow-up-edit')).toBeUndefined()
      await act(() => element('follow-up-row-first').props.onPress())
      expect(element('follow-up-more-first').props.accessibilityLabel).not.toContain('second line')
      await act(() => element('follow-up-full-text').props.onPress())
      expect(element('follow-up-more-first').props.accessibilityLabel).toContain('second line')
      await act(() => element('follow-up-more-second').props.onPress())
      expect(element('follow-up-guide')).toBeDefined()
      expect(element('follow-up-interrupt')).toBeDefined()
      await act(() => element('follow-up-edit').props.onPress())
      expect(queue.startEdit).toHaveBeenCalledWith('second', 1)
      expect(element('follow-up-edit-input')).toBeUndefined()
      if (action === 'switch') {
        await act(() =>
          renderer.update(<ChatComposer {...props} followUp={undefined} conversationKey="other" />)
        )
        expect(queue.finishEdit.mock.calls).toEqual([['second']])
        expect(element('follow-up-editor')).toBeUndefined()
        return
      }
      await act(() => renderer.update(<ChatComposer {...props} running={false} />))
      expect(queue.finishEdit).not.toHaveBeenCalled()
      const sheet = renderer.root.find(node => String(node.type) === 'BottomSheet')
      await act(() => sheet.props.onDismiss())
      expect(element('follow-up-edit-input').props.value).toBe('previous')
      expect(element('follow-up-edit-save').props.disabled).toBe(true)
      await act(() => element('follow-up-edit-input').props.onChangeText('updated'))
      await act(() => element('follow-up-edit-' + action).props.onPress())
      expect(queue.finishEdit.mock.calls).toEqual([
        ['second', action === 'save' ? 'updated' : undefined],
      ])
      expect(element('chat-input').props.value).toBe('independent')
    }
  )

  it.each(['guide', 'send-only'] as const)(
    'uses %s for the running primary send action',
    async behavior => {
      const submit = vi.fn().mockResolvedValue('已发送引导')
      await render({ running: true, followUp: { canGuide: true, behavior, submit } })
      await act(() => element('chat-input').props.onChangeText('继续'))
      expect(Boolean(element('chat-send').props.onLongPress)).toBe(behavior === 'guide')
      await act(() => element('chat-send').props.onPress())
      expect(submit).toHaveBeenCalledWith('guide', '继续', [])
      expect(element('chat-follow-up-receipt')).toBeDefined()
      expect(element('chat-stop')).toBeDefined()
    }
  )

  it('allows stopping and ignores a late queue receipt after switching conversations', async () => {
    let finish!: (status: string) => void
    const submit = () =>
      new Promise<string>(resolve => {
        finish = resolve
      })
    const props = await render({
      conversationKey: 'first',
      running: true,
      followUp: { canGuide: false, submit },
    })
    await act(() => element('chat-input').props.onChangeText('later'))
    expect(element('chat-guide')).toBeUndefined()
    await act(() => {
      void element('chat-send').props.onPress()
    })
    expect(element('chat-stop').props.disabled).toBe(false)
    await act(() => renderer.update(<ChatComposer {...props} conversationKey="second" />))
    expect(element('chat-input').props.editable).toBe(true)
    await act(() => element('chat-input').props.onChangeText('new draft'))
    await act(() => finish('queued'))
    expect(element('chat-input').props.value).toBe('new draft')
    expect(element('chat-follow-up-receipt')).toBeUndefined()
  })

  it('keeps stopping in the existing action slot and disables repeated cancellation', async () => {
    const props = await render({ running: true })
    expect(element('chat-stop').props.disabled).toBe(false)
    await act(() => element('chat-stop').props.onPress())
    expect(props.onStop).toHaveBeenCalledOnce()
    await act(() => renderer.update(<ChatComposer {...props} stopping />))
    expect(element('chat-stop').props.disabled).toBe(true)
    expect(element('chat-stop').props.accessibilityState.disabled).toBe(true)
  })

  it('focuses a requested new conversation once without stealing focus on model changes', async () => {
    const props = await render()
    expect(focus).not.toHaveBeenCalled()
    await act(() => renderer.update(<ChatComposer {...props} focusRequest={1} />))
    expect(focus).toHaveBeenCalledOnce()
    expect(props.onFocusRequestHandled).toHaveBeenCalledExactlyOnceWith(1)
    await act(() => element('chat-input').props.onChangeText('Keep this draft'))
    await act(() =>
      renderer.update(<ChatComposer {...props} focusRequest={1} modelLabel="Other" />)
    )
    expect(focus).toHaveBeenCalledOnce()
    expect(props.onFocusRequestHandled).toHaveBeenCalledOnce()
    expect(element('chat-input').props.value).toBe('Keep this draft')
    await act(() => renderer.update(<ChatComposer {...props} focusRequest={2} />))
    expect(focus).toHaveBeenCalledTimes(2)
    expect(props.onFocusRequestHandled).toHaveBeenLastCalledWith(2)
  })

  it('expires delivered focus requests when disabled instead of reopening the keyboard later', async () => {
    const props = await render({ disabled: true, focusRequest: 1 })
    expect(focus).not.toHaveBeenCalled()
    expect(props.onFocusRequestHandled).toHaveBeenCalledExactlyOnceWith(1)
    await act(() => renderer.update(<ChatComposer {...props} disabled={false} />))
    expect(focus).not.toHaveBeenCalled()
    await act(() => renderer.update(<ChatComposer {...props} disabled={false} focusRequest={2} />))
    expect(focus).toHaveBeenCalledOnce()
  })

  it('expires requests on an inactive screen and releases only its own input', async () => {
    const props = await render({ focusRequest: 1 })
    await act(() => {
      element('chat-input').props.onChangeText('Keep this draft')
      element('chat-input').props.onFocus()
    })
    expect(blur).not.toHaveBeenCalled()
    await act(() => renderer.update(<ChatComposer {...props} active={false} focusRequest={2} />))
    expect(blur).toHaveBeenCalledOnce()
    expect(props.onFocusRequestHandled).toHaveBeenLastCalledWith(2)
    expect(focus).toHaveBeenCalledOnce()
    expect(element('chat-input').props.value).toBe('Keep this draft')
    await act(() => renderer.update(<ChatComposer {...props} focusRequest={2} />))
    expect(focus).toHaveBeenCalledOnce()
    expect(blur).toHaveBeenCalledOnce()
    // Native blur can arrive after the outgoing screen has already detached.
    expect(element('chat-input').props.scrollEnabled).toBe(false)
    await act(() => element('chat-input').props.onFocus())
    expect(element('chat-input').props.scrollEnabled).toBe(true)
    await act(() => renderer.update(<ChatComposer {...props} focusRequest={3} />))
    expect(focus).toHaveBeenCalledTimes(2)
  })

  it.each([
    { active: true, disabled: false, focuses: true },
    { active: false, disabled: false, focuses: false },
    { active: true, disabled: true, focuses: false },
  ])('focuses a goal selection synchronously only for an available composer (%j)', async state => {
    const props = await render(state)
    await act(() => renderer.root.findByType('ComposerContextMenu' as never).props.onSetGoal())
    expect(focus).toHaveBeenCalledTimes(state.focuses ? 1 : 0)
    expect(element('chat-input').props.placeholder).toBe('Wework 应该往哪个方向努力？')
    await act(() => renderer.update(<ChatComposer {...props} active disabled={false} />))
    expect(focus).toHaveBeenCalledTimes(state.focuses ? 1 : 0)
  })

  it('keeps a dismissed keyboard closed when starting voice input', async () => {
    keyboard.visible = false
    await render()
    await act(async () => element('composer-voice-mic').props.onPress())
    expect(focus).not.toHaveBeenCalled()
  })

  it('keeps an open keyboard open when starting voice input', async () => {
    keyboard.visible = true
    await render()
    await act(async () => element('composer-voice-mic').props.onPress())
    expect(focus).toHaveBeenCalled()
  })
  it('starts local dictation and appends the final transcript', async () => {
    const props = await render()
    await act(() => element('chat-input').props.onFocus())
    await act(async () => element('composer-voice-mic').props.onPress())
    expect(speech.requestPermissionsAsync).toHaveBeenCalledOnce()
    expect(speech.start).toHaveBeenCalledWith(
      expect.objectContaining({
        lang: 'zh-CN',
        requiresOnDeviceRecognition: true,
      })
    )
    await act(() => speech.emit('start'))
    expect(element('composer-voice-bar')).toBeTruthy()
    await act(() => speech.emit('volumechange', { value: 6 }))
    expect(element('composer-voice-waveform')).toBeTruthy()
    await act(() =>
      speech.emit('result', {
        isFinal: true,
        results: [{ confidence: 1, segments: [], transcript: '你好' }],
      })
    )
    expect(element('composer-voice-bar')).toBeTruthy()
    await act(() => element('composer-voice-stop').props.onPress())
    await act(() => speech.emit('end'))
    expect(element('chat-input').props.value).toBe('你好')
    expect(renderer.root.findAllByProps({ testID: 'composer-voice-bar' })).toHaveLength(0)
    expect(props.onSend).not.toHaveBeenCalled()
  })

  it('stops recording and sends once the final transcript arrives', async () => {
    const props = await render()
    await act(() => element('chat-input').props.onFocus())
    await act(async () => element('composer-voice-mic').props.onPress())
    await act(() => speech.emit('start'))
    await act(() => element('composer-voice-stop').props.onPress())
    expect(speech.stop).toHaveBeenCalledOnce()
    expect(element('composer-voice-spinner')).toBeTruthy()
    await act(() => element('composer-voice-send').props.onPress())
    await act(() =>
      speech.emit('result', {
        isFinal: true,
        results: [{ confidence: 1, segments: [], transcript: '发出去' }],
      })
    )
    await act(() => speech.emit('end'))
    expect(props.onSend).toHaveBeenCalledWith(
      '发出去',
      expect.objectContaining({ pursueGoal: false })
    )
  })

  it('starts Mandarin offline even when the default iOS recognizer lacks offline support', async () => {
    const platform = Platform.OS
    Object.assign(Platform, { OS: 'ios' })
    speech.supportsOnDeviceRecognition.mockReturnValue(false)
    try {
      await render()
      await act(async () => element('composer-voice-mic').props.onPress())
      expect(speech.start).toHaveBeenCalledWith(
        expect.objectContaining({ lang: 'zh-CN', requiresOnDeviceRecognition: true })
      )
      await act(() => speech.emit('error', { error: 'language-not-supported' }))
      expect(element('composer-voice-error').props.children).toBe('当前设备不支持中文离线语音识别')
      expect(speech.start).toHaveBeenCalledOnce()
    } finally {
      Object.assign(Platform, { OS: platform })
    }
  })

  it('keeps the latest iOS dictation segment when stop ends without a final result', async () => {
    const platform = Platform.OS
    Object.assign(Platform, { OS: 'ios' })
    try {
      await render()
      await act(() => element('chat-input').props.onFocus())
      await act(async () => element('composer-voice-mic').props.onPress())
      expect(speech.requestMicrophonePermissionsAsync).toHaveBeenCalledOnce()
      await act(() => speech.emit('start'))
      for (const transcript of ['你', '你好']) {
        await act(() => speech.emit('result', { isFinal: false, results: [{ transcript }] }))
      }
      await act(() => element('composer-voice-stop').props.onPress())
      await act(() => speech.emit('end'))
      expect(element('chat-input').props.value).toBe('你好')
    } finally {
      Object.assign(Platform, { OS: platform })
    }
  })

  it('shows the transcript error state and retries', async () => {
    await render()
    await act(() => element('chat-input').props.onFocus())
    await act(async () => element('composer-voice-mic').props.onPress())
    await act(() => speech.emit('start'))
    await act(() => speech.emit('error', { error: 'no-speech', message: '' }))
    await act(() => speech.emit('end'))
    expect(element('composer-voice-error').props.children).toBe('没有识别到语音')
    expect(element('composer-voice-retry')).toBeTruthy()
    speech.start.mockClear()
    await act(async () => element('composer-voice-retry').props.onPress())
    expect(speech.start).toHaveBeenCalledOnce()
  })

  it('discards a late speech result after leaving the sending draft', async () => {
    const props = await render({ conversationKey: 'a' })
    await act(async () => element('composer-voice-mic').props.onPress())
    await act(() => speech.emit('start'))
    await act(() => element('composer-voice-stop').props.onPress())
    await act(() => element('composer-voice-send').props.onPress())
    await act(() => renderer.update(<ChatComposer {...props} conversationKey="b" />))
    await act(() => speech.emit('result', { isFinal: true, results: [{ transcript: 'old' }] }))
    await act(() => speech.emit('end'))
    expect(props.onSend).not.toHaveBeenCalled()
    expect(element('chat-input').props.value).toBe('')
  })

  it('cancels local dictation without changing the draft', async () => {
    await render()
    await act(() => element('chat-input').props.onFocus())
    await act(async () => element('composer-voice-mic').props.onPress())
    await act(() => speech.emit('start'))
    await act(() => element('composer-voice-cancel').props.onPress())
    expect(speech.abort).toHaveBeenCalledOnce()
    expect(renderer.root.findAllByProps({ testID: 'composer-voice-bar' })).toHaveLength(0)
    expect(element('chat-input').props.value).toBe('')
  })
})
