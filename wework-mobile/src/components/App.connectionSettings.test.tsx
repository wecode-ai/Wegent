vi.mock('@/components/ArchivedConversationsScreen', () => ({
  ArchivedConversationsScreen: 'ArchivedConversationsScreen',
}))
vi.mock('@expo/vector-icons/Ionicons', () => ({ default: 'Icon' }))
import React from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App from '../../App'
import { MobileWorkbenchTabs } from './MobileWorkbenchTabs'
import { MobileWorkbenchTabs as IosWorkbenchTabs } from './MobileWorkbenchTabs.ios'
import { WorkspaceContext } from './workspaceContext'
import { WorkbenchWorkspace } from './WorkbenchWorkspace'
import { WorkbenchAppsScreen } from './WorkbenchTabPages'
import { AssistantSessionProvider } from './AssistantSession'
import { MobileAssistantWorkspace } from './MobileAssistantWorkspace'
import { AssistantProfileForm } from './AssistantProfileForm'
import { useComposerDraft, type ComposerDraft } from '@/hooks/useComposerDraft'
import type { MobileRuntimeState } from '@/hooks/useMobileRuntime'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const logout = vi.hoisted(() => vi.fn())
const authState = vi.hoisted(() => ({
  current: {
    status: 'authenticated',
    config: {
      backendUrl: 'https://backend.example.com',
      apiBaseUrl: 'https://backend.example.com/api',
    } as object | null,
    user: { id: 1, full_name: 'Test account' } as object | null,
  },
}))
const runtime = vi.hoisted(() => ({
  api: undefined as { assistantAccount: () => Promise<unknown> } | undefined,
  work: { projects: [], chats: [] },
  taskRunningByKey: new Map<string, boolean>(),
  messages: [],
  currentAddress: null as { deviceId: string; taskId: string } | null,
  workspacePending: false,
  selectedWorkspace: null,
  devices: [],
  clearError: vi.fn(),
  refresh: vi.fn(),
  failures: [] as import('@/hooks/useRuntimeFailures').RuntimeFailureAction[],
  retryFailure: vi.fn(),
  cloudConnected: true,
  selectAllDevices: vi.fn(),
  connectionError: null as string | null,
  archiveConversation: vi.fn(),
  openConversation: vi.fn(),
  startNewConversation: vi.fn(),
  createProject: vi.fn(),
}))
const navigation = vi.hoisted(() => ({
  currentRouteKey: 'conversation-1',
  assistantActive: false,
  setOptions: vi.fn(),
  conversationRouteKey: 'conversation-1',
  goBack: vi.fn(),
  navigate: vi.fn(),
}))
vi.mock('@/auth/useWegentAuth', () => ({
  useWegentAuth: () => ({ ...authState.current, logout }),
}))
vi.mock('@/hooks/useMobileRuntime', () => ({
  useMobileRuntime: () => ({ ...runtime }),
}))
vi.mock('@/hooks/useLocalRuntime', () => ({
  useLocalRuntime: () => ({
    runtime: {},
    status: { state: 'stopped', supported: false },
    error: null,
  }),
}))
vi.mock('@/components/LocalRuntimeSettings', () => ({
  LocalRuntimeSettings: 'LocalRuntimeSettings',
}))
vi.mock('@/services/phoneLocalModels', () => ({ phoneLocalModels: {} }))
vi.mock('@/components/PhoneToolsScreen', () => ({ PhoneToolsScreen: 'PhoneToolsScreen' }))
vi.mock('@/components/SettingsScreen', () => ({
  SettingsScreen: 'SettingsScreen',
  LocalExecutionScreen: 'LocalExecutionScreen',
  BackendLoginScreen: 'BackendLoginScreen',
}))
vi.mock('@/components/PhoneModelsScreen', () => ({
  PhoneModelsScreen: 'PhoneModelsScreen',
  PhoneModelEditorScreen: 'PhoneModelEditorScreen',
  CodexAccountScreen: 'CodexAccountScreen',
}))
vi.mock('@/components/PhoneStandaloneModelEditorScreen', () => ({
  PhoneStandaloneModelEditorScreen: 'PhoneStandaloneModelEditorScreen',
}))
vi.mock('@/components/PhoneProviderScreen', () => ({ PhoneProviderScreen: 'PhoneProviderScreen' }))
vi.mock('@/components/PhoneProviderEditorScreen', () => ({
  PhoneProviderEditorScreen: 'PhoneProviderEditorScreen',
}))
vi.mock('@/components/PrivacyPolicyScreen', () => ({ PrivacyPolicyScreen: 'PrivacyPolicyScreen' }))
vi.mock('@/hooks/useMobileDiagnostics', () => ({ useMobileDiagnostics: vi.fn() }))
vi.mock('@/telemetry/mobileTelemetry', () => ({
  mobileTelemetry: { recordStartup: vi.fn(), choose: vi.fn(), recordScreen: vi.fn() },
}))
vi.mock('@/telemetry/useMobileTelemetry', () => ({
  useMobileTelemetryRuntime: () => ({
    ready: false,
    available: false,
    asked: false,
    enabled: false,
    saving: false,
    active: false,
    error: null,
  }),
}))
vi.mock('@/telemetry/useMobileTaskTelemetry', () => ({ useMobileTaskTelemetry: vi.fn() }))
vi.mock('@/hooks/useTaskNotifications', () => ({ useTaskNotifications: () => ({}) }))
vi.mock('@/components/TelemetryConsentDialog', () => ({
  TelemetryConsentDialog: 'TelemetryConsentDialog',
}))
vi.mock('@/theme', () => ({ lightTheme: {}, darkTheme: {} }))
vi.mock('expo-crypto', () => ({ randomUUID: () => 'assistant-test-id' }))
vi.mock('expo-secure-store', () => ({}))
vi.mock('@/services/assistantAvatars', () => ({ readAssistantAvatar: async () => 1 }))
vi.mock('@/components/assistantReport/AssistantReportScreen', () => ({
  default: (props: object) => React.createElement('AssistantReportScreen', props),
}))
vi.mock('@/components/AssistantConversationScreen', () => ({
  AssistantConversationScreen: function MockChat(props: { draft: ComposerDraft }) {
    return React.createElement('AssistantConversationScreen', {
      ...props,
      composer: useComposerDraft(props.draft),
    })
  },
}))
vi.mock('expo-status-bar', () => ({ StatusBar: 'StatusBar' }))
vi.mock('react-native', () => ({
  Animated: { View: 'AnimatedView' },
  ScrollView: 'ScrollView',
  View: 'View',
  Image: 'Image',
  Pressable: 'Pressable',
  TextInput: 'TextInput',
  Switch: 'Switch',
  BackHandler: { addEventListener: vi.fn(() => ({ remove: vi.fn() })) },
  Platform: { OS: 'ios' },
  Keyboard: { dismiss: vi.fn() },
  StyleSheet: { create: (styles: unknown) => styles },
  useColorScheme: () => 'light',
}))
vi.mock('react-native-reanimated', () => ({
  default: { View: 'AnimatedView' },
  ReduceMotion: { System: 'system' },
  useAnimatedStyle: (callback: () => unknown) => callback(),
  withSpring: (value: number) => value,
  withTiming: (value: number) => value,
}))
vi.mock('@/components/ConversationEdgeMask', () => ({
  ConversationEdgeMask: 'ConversationEdgeMask',
}))
vi.mock('react-native-safe-area-context', () => ({
  SafeAreaProvider: 'SafeAreaProvider',
  SafeAreaView: 'SafeAreaView',
  useSafeAreaInsets: () => ({ top: 62, bottom: 34, left: 0, right: 0 }),
}))
const keyboard = vi.hoisted(() => ({ visible: false }))
vi.mock('react-native-keyboard-controller', () => ({
  KeyboardProvider: 'KeyboardProvider',
  useKeyboardState: (select: (state: { isVisible: boolean }) => boolean) =>
    select({ isVisible: keyboard.visible }),
}))
vi.mock('@react-navigation/native', () => ({
  NavigationContainer: 'NavigationContainer',
  useIsFocused: () => true,
  useFocusEffect: (effect: Parameters<typeof React.useEffect>[0]) =>
    React.useEffect(effect, [effect]),
}))
vi.mock('@react-navigation/native-stack', () => ({
  createNativeStackNavigator: () => ({
    Navigator: ({
      children,
      layout,
      screenOptions,
    }: {
      children: React.ReactNode
      screenOptions: object
      layout?: (props: object) => React.ReactNode
    }) =>
      React.createElement(
        'Navigator',
        { screenOptions },
        layout
          ? layout({
              children,
              state: {
                routes: [
                  {
                    name: navigation.assistantActive ? 'assistantConversation' : 'conversationList',
                  },
                ],
                index: 0,
              },
            })
          : children
      ),
    Screen: ({
      children,
      name,
    }: {
      children: (value: object) => React.ReactNode
      name: string
    }) => {
      if (name === 'assistantConversation' && !navigation.assistantActive) return null
      const routeKey = name === 'conversation' ? navigation.conversationRouteKey : name
      return children({
        route: {
          params:
            name === 'localTools'
              ? { section: 'mcp' }
              : name === 'assistantConversation'
                ? { entry: 'assistant-test-id' }
                : name === 'provider' || name === 'modelEditor'
                  ? { providerId: 'service' }
                  : undefined,
        },
        navigation: {
          goBack: navigation.goBack,
          setOptions: navigation.setOptions,
          navigate: navigation.navigate,
          replace: navigation.navigate,
          isFocused: () => navigation.currentRouteKey === routeKey,
        },
      })
    },
  }),
}))
vi.mock('react-native-paper', () => {
  const Dialog = Object.assign(
    ({ children, ...props }: { children: React.ReactNode }) =>
      React.createElement('Dialog', props, children),
    {
      Title: 'DialogTitle',
      Content: 'DialogContent',
      Actions: 'DialogActions',
      ScrollArea: 'DialogScrollArea',
    }
  )
  return {
    Dialog,
    PaperProvider: 'PaperProvider',
    Portal: 'Portal',
    Snackbar: 'Snackbar',
    ActivityIndicator: 'ActivityIndicator',
    Text: 'Text',
    useTheme: () => ({ dark: false, colors: {} }),
  }
})
vi.mock('@/components/AuthorizationScreen', () => ({ AuthorizationScreen: 'AuthorizationScreen' }))
vi.mock('@/components/ConversationListScreen', () => ({
  ConversationListScreen: 'ConversationListScreen',
}))
vi.mock('@/components/ConversationScreen', () => ({ ConversationScreen: 'ConversationScreen' }))
vi.mock('@/components/LiquidGlass', () => ({
  LiquidGlassButton: 'LiquidGlassButton',
  LiquidGlassSurface: 'LiquidGlassSurface',
}))
vi.mock('@/components/WorkbenchDrawer', () => ({ WorkbenchDrawer: 'WorkbenchDrawer' }))
vi.mock('@/components/ModelPickerDialog', () => ({ ModelPickerScreen: 'ModelPickerScreen' }))
vi.mock('@/components/ProjectDialog', () => ({ ProjectDialog: 'ProjectDialog' }))
vi.mock('@/components/files/FilePreviewProvider', () => ({
  FilePreviewProvider: 'FilePreviewProvider',
}))

describe('local-first settings navigation', () => {
  let renderer: ReactTestRenderer
  beforeEach(async () => {
    runtime.cloudConnected = true
    vi.clearAllMocks()
    authState.current.config = {
      backendUrl: 'https://backend.example.com',
      apiBaseUrl: 'https://backend.example.com/api',
    }
    authState.current.user = { id: 1, full_name: 'Test account' }
    logout.mockReset()
    runtime.currentAddress = null
    await act(() => {
      renderer = create(<App />)
    })
  })
  afterEach(async () => {
    await act(() => renderer.unmount())
  })

  it.each([true, false])(
    'confirms creation and enters only a ready project (ready=%s)',
    async ready => {
      const previous = navigation.currentRouteKey
      navigation.currentRouteKey = 'conversationList'
      try {
        const list = renderer.root.findByType('ConversationListScreen' as never)
        await act(() => list.props.onNewProject())
        const dialog = renderer.root.findByType('ProjectDialog' as never)
        runtime.createProject.mockResolvedValueOnce({ name: 'Test project', ready })
        await act(async () =>
          dialog.props.onCreate({
            deviceId: 'remote',
            name: 'Test project',
            workspacePath: '/repo',
          })
        )
        expect(renderer.root.findByProps({ testID: 'project-created-notice' }).props.children).toBe(
          ready ? '项目「Test project」已创建' : '项目「Test project」已创建，请下拉刷新项目列表'
        )
        if (ready) expect(navigation.navigate).toHaveBeenCalledWith('conversation')
        else expect(navigation.navigate).not.toHaveBeenCalled()
      } finally {
        navigation.currentRouteKey = previous
      }
    }
  )

  it('retains the list under the native assistant chat and protects nested profile back', async () => {
    const assistantAccount = vi.fn(async () => ({
      definitions: [
        {
          roleId: '@primary',
          bot: {
            metadata: { displayName: '小助理' },
            spec: { execution_policy: { environment_id: 'desktop' } },
          },
          ghost: { spec: { systemPrompt: 'test' } },
        },
      ],
    }))
    runtime.api = { assistantAccount }
    const find = (testID: string) => renderer.root.findByProps({ testID })
    const chat = () => renderer.root.findByType('AssistantConversationScreen' as never)
    try {
      await act(() => renderer.update(<App />))
      expect(assistantAccount).not.toHaveBeenCalled()
      await act(() => find('workbench-tab-assistant').props.onPress())
      const list = find('workbench-assistant')
      const bar = find('workbench-tab-bar')
      await act(() => find('assistant-primary-conversation').props.onPress())
      expect(navigation.navigate).toHaveBeenCalledWith('assistantConversation', {
        entry: 'assistant-test-id',
      })
      navigation.assistantActive = true
      await act(() => renderer.update(<App />))
      expect(chat().props.assistant.name).toBe('小助理')
      expect(find('workbench-assistant')).toBe(list)
      expect(find('workbench-tab-bar')).toBe(bar)
      const primary = chat().props.assistant
      const files = [{ id: 42, filename: 'notes.txt' }]
      await act(() => {
        chat().props.composer.setMessage('未发送的消息')
        chat().props.composer.setAttachments(files)
      })
      await act(async () => chat().props.onReport())
      const report = renderer.root.findByType('AssistantReportScreen' as never)
      const handoffs = report.props.handoffs
      expect(report.props.assistant).toMatchObject({ id: '@primary', deviceId: 'desktop' })
      await act(() =>
        report.props.onSwitch({ ...report.props.assistant, id: 'editor', name: '编辑' })
      )
      await act(() => renderer.root.findByType('AssistantReportScreen' as never).props.onBack())
      expect(chat().props.assistant.id).toBe('editor')
      expect(chat().props.composer).toMatchObject({ message: '', attachments: [] })
      await act(() => chat().props.onReport())
      expect(renderer.root.findByType('AssistantReportScreen' as never).props.handoffs).toBe(
        handoffs
      )
      await act(() =>
        renderer.root.findByType('AssistantReportScreen' as never).props.onSwitch(primary)
      )
      await act(() => renderer.root.findByType('AssistantReportScreen' as never).props.onBack())
      expect(chat().props.composer).toMatchObject({ message: '未发送的消息', attachments: files })
      expect(find('workbench-assistant')).toBe(list)
      const acceptBeforeRebind = chat().props.onAccepted
      await act(() => chat().props.onSettings())
      expect(navigation.setOptions).toHaveBeenLastCalledWith({ gestureEnabled: false })
      await act(() => find('assistant-profile-back').props.onPress())
      expect(navigation.setOptions).toHaveBeenLastCalledWith({ gestureEnabled: true })
      expect(navigation.goBack).not.toHaveBeenCalled()
      const rebound = { ...chat().props.assistant, deviceId: 'another-device' }
      await act(() => chat().props.onSettings())
      await act(() => renderer.root.findByType(AssistantProfileForm).props.onBack(rebound))
      await act(() => acceptBeforeRebind({ address: { deviceId: 'desktop', taskId: 'old' } }))
      expect(chat().props.assistant.deviceId).toBe('another-device')
      expect(chat().props.composer).toMatchObject({ message: '', attachments: [] })
      expect(chat().props.item).toBeUndefined()
      await act(() => chat().props.onBack())
      expect(navigation.goBack).toHaveBeenCalledOnce()
      navigation.assistantActive = false
      await act(() => renderer.update(<App />))
      expect(find('workbench-assistant')).toBe(list)
      expect(assistantAccount).toHaveBeenCalledOnce()
    } finally {
      runtime.api = undefined
      navigation.assistantActive = false
    }
  })

  it('opens the full-screen settings from the unchanged conversation menu', async () => {
    const conversation = renderer.root.findByType('ConversationScreen' as never)
    await act(() => conversation.props.conversationActions.onSettings())
    expect(navigation.navigate).toHaveBeenCalledWith('settings')
    const settings = renderer.root.findByType('SettingsScreen' as never)
    expect(settings.props.auth.user.full_name).toBe('Test account')
    await act(() => settings.props.onModels())
    expect(navigation.navigate).toHaveBeenLastCalledWith('localModels')
    await act(() => settings.props.onLocalSettings('mcp'))
    expect(navigation.navigate).toHaveBeenLastCalledWith('localTools', { section: 'mcp' })
    await act(() => settings.props.onClose())
    expect(navigation.goBack).toHaveBeenCalledOnce()
  })

  it('navigates between provider connections, model details and their editors', async () => {
    const models = renderer.root.findByType('PhoneModelsScreen' as never)
    await act(() => models.props.onAddStandalone())
    expect(navigation.navigate).toHaveBeenLastCalledWith('standaloneModelEditor')
    await act(() => models.props.onEditStandalone('old-model'))
    expect(navigation.navigate).toHaveBeenLastCalledWith('standaloneModelEditor', {
      modelId: 'old-model',
    })
    await act(() => models.props.onAdd())
    expect(navigation.navigate).toHaveBeenLastCalledWith('providerEditor')
    await act(() => models.props.onEdit('service'))
    expect(navigation.navigate).toHaveBeenLastCalledWith('provider', { providerId: 'service' })
    const provider = renderer.root.findByType('PhoneProviderScreen' as never)
    await act(() => provider.props.onAddModel())
    expect(navigation.navigate).toHaveBeenLastCalledWith('modelEditor', { providerId: 'service' })
    await act(() => provider.props.onEditModel('model-a'))
    expect(navigation.navigate).toHaveBeenLastCalledWith('modelEditor', {
      providerId: 'service',
      modelId: 'model-a',
    })
    await act(() => provider.props.onEditConnection())
    expect(navigation.navigate).toHaveBeenLastCalledWith('providerEditor', {
      providerId: 'service',
    })
  })

  it('keeps Backend login optional and hides filters when using only this phone', async () => {
    runtime.cloudConnected = false
    authState.current.config = null
    authState.current.user = null
    await act(() => renderer.update(<App />))
    const list = renderer.root.findByType('ConversationListScreen' as never)
    expect(list.props.showDeviceFilters).toBe(false)
    const settings = renderer.root.findByType('SettingsScreen' as never)
    await act(() => settings.props.onBackend())
    expect(navigation.navigate).toHaveBeenCalledWith('backendLogin')
    await act(() => renderer.root.findByType(WorkbenchWorkspace).props.onLogin())
    expect(navigation.navigate).toHaveBeenLastCalledWith('settings', { screen: 'backendLogin' })
    expect(renderer.root.findAllByType('AuthorizationScreen' as never)).toHaveLength(0)
    expect(renderer.root.findByType('BackendLoginScreen' as never).props.auth.logout).toBe(logout)
  })

  it('shows device filters after Backend login', () => {
    expect(renderer.root.findByType('WorkbenchDrawer' as never).props.onSelectAllDevices).toBe(
      runtime.selectAllDevices
    )
    expect(
      renderer.root.findByType('ConversationListScreen' as never).props.showDeviceFilters
    ).toBe(true)
  })

  it('opens the bundled privacy page from settings and every model entry without Backend login', async () => {
    runtime.cloudConnected = false
    authState.current.config = null
    authState.current.user = null
    await act(() => renderer.update(<App />))
    for (const screen of [
      'SettingsScreen',
      'PhoneModelsScreen',
      'PhoneModelEditorScreen',
      'PhoneStandaloneModelEditorScreen',
      'PhoneProviderScreen',
      'PhoneProviderEditorScreen',
      'CodexAccountScreen',
    ]) {
      await act(() => renderer.root.findByType(screen as never).props.onPrivacy())
      expect(navigation.navigate).toHaveBeenLastCalledWith('privacyPolicy')
    }
    await act(() => renderer.root.findByType('PrivacyPolicyScreen' as never).props.onBack())
    expect(navigation.goBack).toHaveBeenCalledOnce()
    expect(logout).not.toHaveBeenCalled()
  })

  it('routes connection failures to the sidebar instead of the global alert on every screen', async () => {
    runtime.failures = [
      {
        id: 'cloud-connection',
        label: '云端连接',
        error: 'Network unavailable',
        phoneOwned: false,
        retrying: false,
        retry: vi.fn(),
      },
    ]
    await act(() => renderer.update(<App />))
    const list = renderer.root.findByType('ConversationListScreen' as never)
    expect(list.props.failures).toBe(runtime.failures)
    const drawer = renderer.root.findByType('WorkbenchDrawer' as never)
    expect(drawer.props.failures).toBe(runtime.failures)
    expect(drawer.props.onRetryFailure).toBe(runtime.retryFailure)
    expect(list.props.onRefresh).toBe(runtime.refresh)
    expect(renderer.root.findAll(node => node.props.error === 'Network unavailable')).toHaveLength(
      0
    )
    runtime.failures = []
  })
})

describe('conversation archive navigation', () => {
  let renderer: ReactTestRenderer
  const address = { deviceId: 'device', taskId: 'task' }
  const conversation = () => renderer.root.findByType('ConversationScreen' as never)
  const list = () => renderer.root.findByType('ConversationListScreen' as never)

  beforeEach(async () => {
    runtime.cloudConnected = true
    vi.clearAllMocks()
    runtime.currentAddress = address
    navigation.currentRouteKey = 'conversation-1'
    navigation.conversationRouteKey = 'conversation-1'
    navigation.goBack.mockImplementation(() => {
      navigation.currentRouteKey = 'conversationList'
    })
    navigation.navigate.mockImplementation(() => {
      navigation.currentRouteKey = navigation.conversationRouteKey
    })
    runtime.startNewConversation.mockImplementation(() => {
      runtime.currentAddress = null
    })
    runtime.openConversation.mockImplementation(item => {
      runtime.currentAddress = item.address
    })
    await act(() => {
      renderer = create(<App />)
    })
  })

  afterEach(async () => {
    await act(() => renderer.unmount())
  })

  async function beginArchive() {
    let complete!: () => void
    runtime.archiveConversation.mockReturnValue(
      new Promise<void>(resolve => {
        complete = resolve
      })
    )
    let pending!: Promise<void>
    await act(() => {
      pending = conversation().props.conversationActions.onArchive()
    })
    expect(runtime.archiveConversation).toHaveBeenCalledWith(address)
    return () =>
      act(async () => {
        complete()
        await pending
      })
  }

  it('does not open a standalone draft while the active project is being verified', async () => {
    runtime.workspacePending = true
    try {
      await act(() => renderer.update(<App />))
      expect(conversation().props.workspacePending).toBe(true)
      await act(() => conversation().props.onNewConversation())
      expect(runtime.startNewConversation).not.toHaveBeenCalled()
      expect(runtime.currentAddress).toBe(address)
    } finally {
      runtime.workspacePending = false
    }
  })

  it('returns to the list after the active archive clears its conversation', async () => {
    const complete = await beginArchive()
    runtime.currentAddress = null
    await act(() => renderer.update(<App />))
    await complete()
    expect(navigation.goBack).toHaveBeenCalledOnce()
  })

  it('keeps a new conversation opened in the same route while the old archive is pending', async () => {
    const complete = await beginArchive()
    await act(() => conversation().props.onNewConversation())
    expect(runtime.startNewConversation).toHaveBeenCalledOnce()
    expect(navigation.currentRouteKey).toBe('conversation-1')
    await complete()
    expect(navigation.goBack).not.toHaveBeenCalled()
  })

  it.each(['task', 'another-task'])(
    'keeps the next visit to %s after returning to the list',
    async taskId => {
      const complete = await beginArchive()
      await act(() => conversation().props.onBack())
      navigation.conversationRouteKey = 'conversation-2'
      await act(() => list().props.onSelectConversation({ address: { ...address, taskId } }))
      await complete()
      expect(navigation.goBack).toHaveBeenCalledOnce()
      expect(navigation.currentRouteKey).toBe('conversation-2')
    }
  )

  it('keeps a new conversation opened from the list after returning during archive', async () => {
    const complete = await beginArchive()
    await act(() => conversation().props.onBack())
    await act(() => list().props.onNewConversation())
    await complete()
    expect(navigation.goBack).toHaveBeenCalledOnce()
    expect(navigation.currentRouteKey).toBe('conversation-1')
  })

  it('does not pop another screen that is focused when the archive finishes', async () => {
    const complete = await beginArchive()
    navigation.currentRouteKey = 'modelPicker'
    await complete()
    expect(navigation.goBack).not.toHaveBeenCalled()
  })

  it('preserves archive failures without navigating', async () => {
    runtime.archiveConversation.mockRejectedValue(new Error('Device offline'))
    await act(async () => {
      await expect(conversation().props.conversationActions.onArchive()).rejects.toThrow(
        'Device offline'
      )
    })
    expect(navigation.goBack).not.toHaveBeenCalled()
  })
})

describe('conversation focus request ownership', () => {
  let renderer: ReactTestRenderer
  const conversation = () => renderer.root.findByType('ConversationScreen' as never)
  const list = () => renderer.root.findByType('ConversationListScreen' as never)
  const listeners = () =>
    renderer.root.findByProps({ name: 'conversation' }).props.listeners({
      navigation: {
        isFocused: () => navigation.currentRouteKey === navigation.conversationRouteKey,
      },
    })
  const transition = (closing = false) => listeners().transitionEnd({ data: { closing } })

  beforeEach(async () => {
    runtime.cloudConnected = true
    vi.clearAllMocks()
    runtime.currentAddress = null
    navigation.currentRouteKey = navigation.conversationRouteKey = 'conversation-1'
    runtime.startNewConversation.mockImplementation(() => {
      runtime.currentAddress = null
    })
    await act(() => {
      renderer = create(<App />)
    })
  })
  afterEach(async () => {
    await act(() => renderer.unmount())
  })

  it('uses native keyboard dismissal for every stack screen', () => {
    const stacks = renderer.root.findAllByType('Navigator' as never)
    expect(stacks).toHaveLength(2)
    for (const stack of stacks) expect(stack.props.screenOptions.keyboardHandlingEnabled).toBe(true)
  })

  it('publishes once after entry completes, consumes it, and never replays on the next entry', async () => {
    await act(() => list().props.onNewConversation())
    expect(conversation().props.composerFocusRequest).toBe(0)
    await act(() => transition())
    const first = conversation().props.composerFocusRequest
    expect(first).toBeGreaterThan(0)
    await act(() => conversation().props.onComposerFocusHandled(first))
    expect(conversation().props.composerFocusRequest).toBe(0)
    await act(() => transition())
    expect(conversation().props.composerFocusRequest).toBe(0)
    await act(() => list().props.onNewConversation())
    expect(conversation().props.composerFocusRequest).toBe(0)
    await act(() => transition())
    const second = conversation().props.composerFocusRequest
    expect(second).toBeGreaterThan(first)
    await act(() => conversation().props.onComposerFocusHandled(first))
    expect(conversation().props.composerFocusRequest).toBe(second)
  })

  it('expires requests on blur and cancelled transitions instead of focusing another page', async () => {
    await act(() => list().props.onNewConversation())
    await act(() => listeners().blur())
    await act(() => transition())
    expect(conversation().props.composerFocusRequest).toBe(0)
    await act(() => list().props.onNewConversation())
    await act(() => listeners().transitionStart({ data: { closing: true } }))
    await act(() => transition(true))
    await act(() => transition())
    expect(conversation().props.composerFocusRequest).toBe(0)
    await act(() => list().props.onNewConversation())
    navigation.currentRouteKey = 'settings'
    await act(() => transition())
    expect(conversation().props.composerFocusRequest).toBe(0)
  })

  it('focuses an explicit new conversation on the active page without waiting for a navigation event', async () => {
    await act(() => conversation().props.onNewConversation())
    const request = conversation().props.composerFocusRequest
    expect(request).toBeGreaterThan(0)
    await act(() => conversation().props.onComposerFocusHandled(request))
    await act(() => transition())
    expect(conversation().props.composerFocusRequest).toBe(0)
  })
})

it('keeps the home screen mounted and exposes the same tabs on assistant and apps', async () => {
  let renderer!: ReactTestRenderer
  await act(() => {
    renderer = create(<App />)
  })
  const element = (id: string) => renderer.root.findByProps({ testID: id })
  const list = () => renderer.root.findByType('ConversationListScreen' as never)
  const home = list()
  expect(element('workbench-tab-home').props.accessibilityState.selected).toBe(true)
  await act(() => element('workbench-tab-assistant').props.onPress())
  expect(element('workbench-assistant')).toBeDefined()
  expect(element('workbench-tab-assistant').props.accessibilityState.selected).toBe(true)
  expect(list()).toBe(home)
  expect(home.props.active).toBe(false)

  await act(() => element('workbench-tab-apps').props.onPress())
  expect(element('workbench-apps')).toBeDefined()
  expect(renderer.root.findAllByProps({ testID: 'workbench-app-meeting-recording' })).toHaveLength(
    0
  )
  expect(element('workbench-tab-apps').props.accessibilityState.selected).toBe(true)
  await act(() => element('workbench-apps-settings').props.onPress())
  expect(navigation.navigate).toHaveBeenCalledWith('settings')
  await act(() => element('workbench-tab-home').props.onPress())
  expect(list()).toBe(home)
  expect(home.props.active).toBe(true)

  keyboard.visible = true
  await act(() => renderer.update(<App />))
  expect(renderer.root.findAllByProps({ testID: 'workbench-tab-bar' })).toHaveLength(0)
  expect(home.props.bottomDockOffset).toBeUndefined()
  keyboard.visible = false
  await act(() => renderer.unmount())
})

it('pauses Android assistant directory reads while collaboration covers the tab', async () => {
  const assistantAccount = vi.fn(async () => ({ definitions: [] }))
  const render = (collaboration: boolean) => (
    <WorkspaceContext.Provider
      value={{
        active: collaboration ? 'collaboration' : 'home',
        pendingCount: '',
        select: vi.fn(),
        count: '',
        setCount: vi.fn(),
      }}
    >
      <AssistantSessionProvider scope="account" directoryVisible>
        <MobileWorkbenchTabs
          renderHome={() => null}
          renderApps={() => null}
          renderAssistant={() => (
            <MobileAssistantWorkspace
              userId={1}
              navigation={navigation}
              onOpenTask={() => {}}
              runtime={{ devices: [], api: { assistantAccount } } as unknown as MobileRuntimeState}
            />
          )}
        />
      </AssistantSessionProvider>
    </WorkspaceContext.Provider>
  )
  let renderer!: ReactTestRenderer
  await act(() => {
    renderer = create(render(false))
  })
  const find = (testID: string) => renderer.root.findByProps({ testID })
  try {
    await act(() => find('workbench-tab-assistant').props.onPress())
    const list = find('workbench-assistant')
    expect(assistantAccount).toHaveBeenCalledOnce()
    await act(() => renderer.update(render(true)))
    expect(assistantAccount).toHaveBeenCalledOnce()
    await act(() => renderer.update(render(false)))
    expect(find('workbench-assistant')).toBe(list)
    expect(assistantAccount).toHaveBeenCalledTimes(2)
  } finally {
    await act(() => renderer.unmount())
  }
})

it('keeps one iOS tab bar mounted and gives the three docks the same screen offset', async () => {
  let renderer!: ReactTestRenderer
  const renderHome = vi.fn<React.ComponentProps<typeof IosWorkbenchTabs>['renderHome']>(() => null)
  const renderAssistant = vi.fn((offset?: number) => (
    <MobileAssistantWorkspace
      onOpenTask={() => {}}
      userId={0}
      navigation={navigation}
      runtime={{ devices: [] } as unknown as MobileRuntimeState}
      bottomDockOffset={offset}
    />
  ))
  const renderApps = vi.fn((offset?: number) => (
    <WorkbenchAppsScreen bottomDockOffset={offset} onSettings={vi.fn()} />
  ))
  const render = () => (
    <AssistantSessionProvider scope="local" directoryVisible>
      <IosWorkbenchTabs
        renderHome={renderHome}
        renderAssistant={renderAssistant}
        renderApps={renderApps}
      />
    </AssistantSessionProvider>
  )
  try {
    await act(() => {
      renderer = create(render())
    })
    const find = (testID: string) => renderer.root.findByProps({ testID })
    const bar = find('workbench-tab-bar')
    const dockOffset = renderHome.mock.lastCall?.[1]
    expect(dockOffset).toEqual(expect.any(Number))
    expect(renderAssistant).toHaveBeenLastCalledWith(dockOffset)
    expect(renderApps).toHaveBeenLastCalledWith(dockOffset)
    const assistantControls = find('workbench-assistant').findByProps({ pointerEvents: 'box-none' })
    const appsControls = find('workbench-apps').findByProps({ pointerEvents: 'box-none' })
    expect(assistantControls.props.style).toEqual(appsControls.props.style)
    expect(assistantControls.props.style[0].position).toBe('absolute')
    await act(() => find('workbench-tab-apps').props.onPress())
    expect(find('workbench-tab-bar')).toBe(bar)
    expect(find('workbench-tab-apps').props.accessibilityState.selected).toBe(true)
    expect(renderHome).toHaveBeenLastCalledWith(false, dockOffset)
    await act(() => find('workbench-tab-assistant').props.onPress())
    await act(() => find('assistant-work-overview-entry').props.onPress())
    expect(find('assistant-work-overview')).toBeDefined()
    expect(renderer.root.findAllByProps({ testID: 'workbench-tab-bar' })).toHaveLength(0)
    await act(() => find('assistant-work-back').props.onPress())
    expect(find('workbench-tab-bar')).toBeDefined()
    await act(() => find('assistant-create').props.onPress())
    expect(renderer.root.findAllByProps({ testID: 'workbench-tab-bar' })).toHaveLength(0)
    await act(() => find('assistant-profile-back').props.onPress())
    expect(find('workbench-tab-bar')).toBeDefined()

    keyboard.visible = true
    await act(() => renderer.update(render()))
    expect(find('workbench-tab-bar')).toBeDefined()
    expect(renderHome).toHaveBeenLastCalledWith(false, undefined)
  } finally {
    keyboard.visible = false
    await act(() => renderer?.unmount())
  }
})

it('keeps the assistant draft after a failed exit save and retries before opening chat', async () => {
  const onBack = vi.fn()
  const onChat = vi.fn()
  const onSubmit = vi
    .fn()
    .mockRejectedValueOnce(new Error('Offline'))
    .mockResolvedValueOnce(undefined)
  let renderer!: ReactTestRenderer
  await act(() => {
    renderer = create(
      <AssistantProfileForm
        active
        assistant={{ id: '@primary', name: '助理', deviceId: 'device', ownerId: 1 }}
        avatar={1}
        devices={[]}
        defaultDeviceId="device"
        api={{} as React.ComponentProps<typeof AssistantProfileForm>['api']}
        onBack={onBack}
        onChat={onChat}
        onSubmit={onSubmit}
        bottomInset={0}
        topInset={0}
      />
    )
  })
  try {
    const find = (testID: string) => renderer.root.findAllByProps({ testID }).at(-1)!
    await act(() => find('assistant-profile-back').props.onPress())
    expect(onBack).toHaveBeenCalledOnce()
    expect(onSubmit).not.toHaveBeenCalled()
    onBack.mockClear()

    await act(() => find('assistant-profile-name').props.onChangeText('新名字'))
    await act(() => find('assistant-profile-back').props.onPress())
    expect(onBack).not.toHaveBeenCalled()
    expect(find('assistant-profile-name').props.value).toBe('新名字')
    await act(() => find('assistant-profile-chat').props.onPress())
    expect(onSubmit).toHaveBeenCalledTimes(2)
    expect(onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({ name: '新名字' }))
    expect(onChat).toHaveBeenCalledOnce()
  } finally {
    await act(() => renderer.unmount())
  }
})

it.each(['create', 'recover'])('moves the assistant device selection in %s mode', async mode => {
  const device = {
    id: 1,
    device_id: 'device-a',
    name: 'Device A',
    device_type: 'local',
    status: 'online',
    bind_shell: 'claudecode',
  } as const
  const onSubmit = vi.fn().mockResolvedValue(undefined)
  const onBack = vi.fn()
  const recovering = mode === 'recover'
  let renderer!: ReactTestRenderer
  await act(() => {
    renderer = create(
      <AssistantProfileForm
        active
        assistant={recovering ? { id: 'role', name: '助理', deviceId: '', ownerId: 1 } : undefined}
        allowDeviceRecovery={recovering}
        avatar={1}
        devices={[device, { ...device, id: 2, device_id: 'device-b', name: 'Device B' }]}
        defaultDeviceId="device-a"
        api={{} as React.ComponentProps<typeof AssistantProfileForm>['api']}
        onBack={onBack}
        onSubmit={onSubmit}
        bottomInset={0}
        topInset={0}
      />
    )
  })
  try {
    const find = (testID: string) => renderer.root.findAllByProps({ testID }).at(-1)!
    const selected = (id: string) => find(`assistant-profile-device-${id}`)
    expect(selected('device-a').props.accessibilityState.selected).toBe(!recovering)
    if (recovering) {
      await act(() => find('assistant-profile-back').props.onPress())
      expect(onBack).toHaveBeenCalledOnce()
      expect(onSubmit).not.toHaveBeenCalled()
    }
    await act(() => selected('device-b').props.onPress())
    expect(selected('device-a').props.accessibilityState.selected).toBe(false)
    expect(selected('device-b').props.accessibilityState.selected).toBe(true)
    expect(selected('device-b').findByProps({ name: 'checkmark' })).toBeDefined()
    await act(() => find('assistant-profile-name').props.onChangeText('助理'))
    await act(() =>
      find(recovering ? 'assistant-profile-back' : 'assistant-profile-save').props.onPress()
    )
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ deviceId: 'device-b' }))
  } finally {
    await act(() => renderer.unmount())
  }
})
