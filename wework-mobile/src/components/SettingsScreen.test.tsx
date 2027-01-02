import { createRequire, Module } from 'node:module'
import React from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { SettingsScreen, BackendLoginScreen, LocalExecutionScreen } from './SettingsScreen'
import { CodexAccountScreen } from './CodexAccountScreen'
import { PhoneStandaloneModelEditorScreen } from './PhoneStandaloneModelEditorScreen'
import { PrivacyPolicyScreen } from './PrivacyPolicyScreen'
import policies from '@/content/mobilePrivacyPolicy.json'
import type { WegentAuthState } from '@/auth/useWegentAuth'
import type { LocalRuntime } from '@/services/localRuntime'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const stored = vi.hoisted(() => ({ raw: null as string | null, id: 0 }))
const environment = vi.hoisted(() => ({ platform: 'ios' }))
const privacy = vi.hoisted(() => ({
  open: vi.fn(async () => undefined),
  confirm: vi.fn<(action: () => Promise<void>) => void>(action => {
    void action()
  }),
}))
vi.mock('@/services/privacyPolicy', () => ({
  MODEL_DATA_SHARING_NOTICE: '消息、附件和任务文件会发送给所选模型服务。',
  openPrivacyPolicy: privacy.open,
  confirmModelDataSharing: privacy.confirm,
}))
vi.mock('expo-clipboard', () => ({ setStringAsync: vi.fn() }))
vi.mock('expo-web-browser', () => ({ openBrowserAsync: vi.fn() }))
vi.mock('expo-crypto', () => ({ randomUUID: () => `model-${++stored.id}` }))
vi.mock('expo-secure-store', () => ({
  getItemAsync: async () => stored.raw,
  setItemAsync: async (_key: string, raw: string) => {
    stored.raw = raw
  },
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 'device-only',
}))
vi.mock('@/services/phoneModelProviders', () => ({
  phoneModelProviders: {
    runtimeConfiguration: vi.fn(async () => ({ models: [], catalogByModel: new Map() })),
    providers: vi.fn(async () => ({ revision: 'empty', providers: [] })),
    subscribe: () => () => {},
  },
}))
vi.mock('@expo/vector-icons/Ionicons', () => ({ default: 'Icon' }))
vi.mock('react-native-svg', () => ({
  __esModule: true,
  default: 'Svg',
  Circle: 'Circle',
  Defs: 'Defs',
  Ellipse: 'Ellipse',
  Pattern: 'Pattern',
  RadialGradient: 'RadialGradient',
  Rect: 'Rect',
  Stop: 'Stop',
}))
vi.mock('react-native', () => ({
  Platform: {
    get OS() {
      return environment.platform
    },
  },
  View: 'View',
  Image: 'Image',
  FlatList: ({
    ListHeaderComponent,
    ListFooterComponent,
    data,
    renderItem,
  }: {
    ListHeaderComponent: React.ReactNode
    ListFooterComponent: React.ReactNode
    data: unknown[]
    renderItem: (info: { item: unknown; index: number }) => React.ReactNode
  }) => (
    <>
      {ListHeaderComponent}
      {data.map((item, index) => (
        <React.Fragment key={index}>{renderItem({ item, index })}</React.Fragment>
      ))}
      {ListFooterComponent}
    </>
  ),
  KeyboardAvoidingView: 'KeyboardAvoidingView',
  TextInput: 'TextInput',
  Switch: 'Switch',
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  ActivityIndicator: 'ActivityIndicator',
  StyleSheet: { create: (value: unknown) => value, hairlineWidth: 0.5 },
}))
vi.mock('react-native-paper', () => ({
  ActivityIndicator: 'ActivityIndicator',
  Button: 'Button',
  Text: 'Text',
  TextInput: 'TextInput',
  useTheme: () => ({ colors: {} }),
}))
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 59, bottom: 34 }),
}))
vi.mock('react-native-keyboard-controller', () => ({
  KeyboardAwareScrollView: 'KeyboardAwareScrollView',
}))
vi.mock('./LiquidGlass', () => ({ LiquidGlassSurface: 'Glass' }))
vi.mock('./ConversationMenuNative', () => ({ ConversationMenuNative: 'Menu' }))
vi.mock('@react-navigation/native', () => ({
  useNavigation: () => ({}),
  usePreventRemove: vi.fn(),
}))
vi.mock('./LocalRuntimeSettings', () => ({ LocalRuntimeSettings: 'LocalRuntimeSettings' }))
vi.mock('./DiagnosticsSettings', () => ({ DiagnosticsSettings: 'DiagnosticsSettings' }))
vi.mock('./TelemetryPrivacySettings', () => ({
  TelemetryPrivacySettings: 'TelemetryPrivacySettings',
}))
vi.mock('./errors/ErrorNotice', () => ({ ErrorNotice: 'ErrorNotice' }))
vi.mock('@/services/errorAlerts', () => ({ confirmNativeAction: vi.fn(), showErrorAlert: vi.fn() }))

const status = {
  supported: true,
  state: 'running' as const,
  background: 'notRequested' as const,
  generation: 1,
}
function auth(user: WegentAuthState['user'] = null): WegentAuthState {
  return {
    user,
    config: user
      ? {
          backendUrl: 'https://backend',
          apiBaseUrl: 'https://backend/api',
          accessToken: 'token',
          socketBaseUrl: 'https://backend',
          socketPath: '/socket.io',
        }
      : null,
    backend: null,
    backendUrl: '',
    status: user ? 'authenticated' : 'unauthenticated',
    error: null,
    login: vi.fn(),
    logout: vi.fn().mockResolvedValue(undefined),
    cancelLogin: vi.fn(),
    refresh: vi.fn(),
    setBackendUrl: vi.fn(),
  }
}
describe('full-page local settings', () => {
  let renderer: ReactTestRenderer
  beforeAll(() => {
    // Node cannot load the native image asset required by the authorization screen.
    const assets = createRequire(import.meta.url)
    const logo = assets.resolve('../../assets/wework-logo-transparent.png')
    if (assets.cache[logo]) return
    const image = new Module(logo)
    image.loaded = true
    assets.cache[logo] = image
    return () => {
      delete assets.cache[logo]
    }
  })
  const control = (testID: string) =>
    renderer.root.findAll(node => typeof node.type === 'string' && node.props.testID === testID)[0]!
  beforeEach(() => {
    stored.raw = null
    stored.id = 0
    environment.platform = 'ios'
    privacy.open.mockClear()
    privacy.confirm.mockClear()
  })
  afterEach(async () => {
    if (renderer) await act(() => renderer.unmount())
  })
  it.each(['ios', 'android'])(
    'keeps settings actions reachable with platform keyboard dismissal on %s',
    async platform => {
      environment.platform = platform
      const onClose = vi.fn()
      const onModels = vi.fn()
      const onLocalSettings = vi.fn()
      const onBackend = vi.fn()
      const onPrivacy = vi.fn()
      await act(() => {
        renderer = create(
          <SettingsScreen
            auth={auth()}
            status={status}
            localError={null}
            devices={[]}
            cloudConnected={false}
            onClose={onClose}
            onModels={onModels}
            onLocalSettings={onLocalSettings}
            onBackend={onBackend}
            onExecution={vi.fn()}
            onPrivacy={onPrivacy}
          />
        )
      })
      expect(control('settings-page-scroll').props.keyboardDismissMode).toBe(
        platform === 'ios' ? 'interactive' : 'on-drag'
      )
      expect(control('settings-page-scroll').props.keyboardShouldPersistTaps).toBe('handled')
      expect(renderer.root.findAllByType('Dialog' as never)).toHaveLength(0)
      expect(control('settings-backend')).toBeUndefined()
      expect(control('settings-reply-prediction')).toBeUndefined()
      await act(() => control('settings-tab-general').props.onPress())
      expect(control('settings-models')).toBeUndefined()
      const prediction = () => control('settings-reply-prediction').props
      expect(prediction().value).toBe(true)
      await act(() => prediction().onValueChange(false))
      expect(prediction().value).toBe(false)
      expect(stored.raw).toBe('false')
      await act(() => prediction().onValueChange(true))
      await act(() => control('settings-privacy-policy').props.onPress())
      await act(() => control('settings-tab-phone').props.onPress())
      for (const section of ['environment', 'skills', 'mcp']) {
        await act(() => control('settings-' + section).props.onPress())
        expect(onLocalSettings).toHaveBeenLastCalledWith(section)
      }
      await act(() => control('settings-models').props.onPress())
      await act(() => control('settings-tab-remote').props.onPress())
      expect(control('settings-skills')).toBeUndefined()
      await act(() => control('settings-backend').props.onPress())
      await act(() => control('close-settings').props.onPress())
      expect(onModels).toHaveBeenCalledOnce()
      expect(onBackend).toHaveBeenCalledOnce()
      expect(onClose).toHaveBeenCalledOnce()
      expect(onPrivacy).toHaveBeenCalledOnce()
      expect(privacy.open).not.toHaveBeenCalled()
    }
  )
  it('only exposes the authenticated remote inventory and revokes it on disconnect', async () => {
    const props = {
      auth: auth({ id: 2, user_name: 'cloud-user' }),
      status,
      localError: null,
      devices: ['mobile-local:one', 'remote-pc'].map((device_id, id) => ({
        id,
        device_id,
        name: device_id,
        status: 'online' as const,
        device_type: 'local' as const,
        bind_shell: 'claudecode' as const,
      })),
      onLocalSettings: vi.fn(),
      onModels: vi.fn(),
      onBackend: vi.fn(),
      onPrivacy: vi.fn(),
      onClose: vi.fn(),
      onExecution: vi.fn(),
    }
    await act(() => {
      renderer = create(<SettingsScreen {...props} cloudConnected />)
    })
    const labels = () =>
      renderer.root.findAllByType('Text' as never).map(node => node.props.children)
    expect(labels()).not.toContain('cloud-user')
    await act(() => control('settings-tab-remote').props.onPress())
    expect(labels()).toContain('remote-pc')
    expect(labels()).not.toContain('mobile-local:one')
    await act(() => renderer.update(<SettingsScreen {...props} cloudConnected={false} />))
    expect(labels()).not.toContain('remote-pc')
    expect(control('settings-backend')).toBeDefined()
  })
  it('keeps device authorization pending until the matching event and presents accounts without waiting for models', async () => {
    const account = { id: 'one', accountType: 'chatgpt', email: 'one@example.com', planType: 'pro' }
    let snapshot = { accounts: [] as (typeof account)[], activeAccountId: null as string | null }
    let finish!: (event: Record<string, unknown>) => void
    const request = vi.fn().mockResolvedValue({
      type: 'chatgptDeviceCode',
      loginId: 'login',
      processGeneration: 4,
      userCode: 'ABCD',
      verificationUrl: 'https://auth.openai.com/codex/device',
    })
    const runtime = {
      accountScope: 'phone',
      subscribeAccount: () => () => {},
      accounts: () => snapshot,
      readAccounts: async (refresh: boolean) => {
        if (refresh) snapshot = { accounts: [account], activeAccountId: account.id }
        return snapshot
      },
      onEvent: (f: typeof finish) => {
        finish = f
        return () => {}
      },
      request,
    } as unknown as LocalRuntime
    const onChanged = vi.fn(() => new Promise<void>(() => {}))
    await act(() => {
      renderer = create(
        <CodexAccountScreen
          runtime={runtime}
          status={{ ...status, accountScope: 'phone' }}
          error={null}
          onExecution={vi.fn()}
          onChanged={onChanged}
          onBack={vi.fn()}
          onRetry={vi.fn()}
          onPrivacy={vi.fn()}
        />
      )
    })
    privacy.confirm.mockImplementationOnce(() => undefined)
    await act(() => control('codex-device-login').props.onPress())
    expect(request).not.toHaveBeenCalled()
    await act(() => control('codex-device-login').props.onPress())
    expect(control('codex-device-code').props.children).toBe('ABCD')
    expect(control('codex-account-login')).toBeUndefined()
    await act(() =>
      finish({
        event: 'runtime.codex.auth.login.completed',
        payload: { loginId: 'login', processGeneration: 4, success: true },
      })
    )
    expect(control('codex-account-one').props.accessibilityState.checked).toBe(true)
    expect(control('codex-device-code')).toBeUndefined()
    expect(onChanged).toHaveBeenCalledOnce()
  })

  it.each(['zh', 'en'] as const)(
    'reads the complete %s privacy policy offline with native scrolling',
    async language => {
      const onBack = vi.fn()
      await act(() => {
        renderer = create(<PrivacyPolicyScreen onBack={onBack} />)
      })
      await act(() => control(`privacy-language-${language}`).props.onPress())
      const policy = policies[language]
      const text = renderer.root.findAllByType('Text' as never)
      for (const paragraph of [
        ...policy.introduction,
        ...policy.sections.flatMap(section => section.paragraphs),
      ]) {
        const node = text.find(value => value.props.children === paragraph)
        expect(node?.props.selectable).toBe(true)
      }
      for (const heading of [policy.title, ...policy.sections.map(section => section.title)]) {
        expect(text.find(value => value.props.children === heading)?.props.accessibilityRole).toBe(
          'header'
        )
      }
      expect(control('settings-page-scroll')).toBeDefined()
      expect(privacy.open).not.toHaveBeenCalled()
      await act(() => control('privacy-public-version').props.onPress())
      expect(privacy.open).toHaveBeenCalledExactlyOnceWith(language)
      await act(() => control('settings-back').props.onPress())
      expect(onBack).toHaveBeenCalledOnce()
    }
  )

  it('keeps the address field mounted while entering and replacing a first server URL', async () => {
    const session = auth()
    const onClose = vi.fn()
    function Login() {
      const [backendUrl, setBackendUrl] = React.useState('')
      return (
        <BackendLoginScreen auth={{ ...session, backendUrl, setBackendUrl }} onClose={onClose} />
      )
    }
    await act(() => {
      renderer = create(<Login />)
    })
    const field = control('backend-address')
    for (const value of ['h', 'https://example.com', '', 'https://other.example.com/api']) {
      await act(() => control('backend-address').props.onChangeText(value))
      expect(control('backend-address')).toBe(field)
      expect(field.props.value).toBe(value)
    }
    expect(session.login).not.toHaveBeenCalled()
  })

  it('summarizes a restored address until the user chooses to edit it', async () => {
    const session = auth()
    const onClose = vi.fn()
    await act(() => {
      renderer = create(
        <BackendLoginScreen auth={{ ...session, status: 'initializing' }} onClose={onClose} />
      )
    })
    const restored = { ...session, backendUrl: 'https://example.com' }
    await act(() => renderer.update(<BackendLoginScreen auth={restored} onClose={onClose} />))
    expect(control('backend-address')).toBeUndefined()
    await act(() => control('authorization-server-change').props.onPress())
    expect(control('backend-address').props.value).toBe(restored.backendUrl)
  })

  it('closes optional Backend authorization by cancelling only that login', async () => {
    const session = auth()
    const onClose = vi.fn()
    await act(() => {
      renderer = create(<BackendLoginScreen auth={session} onClose={onClose} />)
    })
    await act(() => control('backend-login-close').props.onPress())
    expect(session.cancelLogin).toHaveBeenCalledOnce()
    expect(onClose).toHaveBeenCalledOnce()
    expect(session.logout).not.toHaveBeenCalled()
  })
  it('logs out of Backend without taking ownership of the local runtime', async () => {
    const session = auth({ id: 2, user_name: 'cloud-user' })
    const onClose = vi.fn()
    await act(() => {
      renderer = create(<BackendLoginScreen auth={session} onClose={onClose} />)
    })
    await act(() => control('disconnect-backend').props.onPress())
    expect(session.logout).toHaveBeenCalledOnce()
    expect(onClose).toHaveBeenCalledOnce()
  })
  it('shows every preserved environment while the local capability awaits a choice', async () => {
    const select = vi.fn().mockResolvedValue(undefined)
    const profiles = [
      { accountScope: 'a'.repeat(64), modifiedAt: 1000 },
      { accountScope: 'b'.repeat(64), modifiedAt: 2000 },
    ]
    await act(() => {
      renderer = create(
        <LocalExecutionScreen
          runtime={null}
          status={status}
          error={new Error('choose')}
          onRetry={vi.fn()}
          onBack={vi.fn()}
          onChanged={vi.fn()}
          profiles={profiles}
          onSelectProfile={select}
          selectingProfile={false}
        />
      )
    })
    await act(() => control(`local-profile-${profiles[1].accountScope}`).props.onPress())
    expect(select).toHaveBeenCalledWith(profiles[1].accountScope)
  })
  it.each(['ios', 'android'])(
    'keeps the model form and retry reachable across keyboard dismissal on %s',
    async platform => {
      environment.platform = platform
      const runtime = {
        status,
        request: vi
          .fn()
          .mockRejectedValueOnce(new Error('runtime unavailable'))
          .mockResolvedValue({}),
      } as unknown as LocalRuntime
      const onBack = vi.fn()
      await act(() => {
        renderer = create(
          <PhoneStandaloneModelEditorScreen
            runtime={runtime}
            onBack={onBack}
            onChanged={vi.fn()}
            onPrivacy={vi.fn()}
          />
        )
      })
      expect(control('settings-form-scroll').type).toBe('KeyboardAwareScrollView')
      expect(control('settings-form-scroll').props.keyboardDismissMode).toBe(
        platform === 'ios' ? 'interactive' : 'on-drag'
      )
      expect(control('settings-form-scroll').props.keyboardShouldPersistTaps).toBe('handled')
      await act(() => control('local-model-modelId').props.onChangeText('test-model'))
      await act(() => control('local-model-save').props.onPress())
      expect(onBack).not.toHaveBeenCalled()
      expect(control('local-model-modelId').props.value).toBe('test-model')
      expect(control('local-model-error')).toBeDefined()
      await act(() => control('local-model-save').props.onPress())
      expect(JSON.parse(stored.raw!)).toHaveLength(1)
      expect(onBack).toHaveBeenCalledOnce()
    }
  )

  it('preserves the draft and stored models when sharing confirmation is cancelled', async () => {
    const runtime = { status, request: vi.fn().mockResolvedValue({}) } as unknown as LocalRuntime
    const onBack = vi.fn()
    const onPrivacy = vi.fn()
    privacy.confirm.mockImplementationOnce(() => undefined)
    await act(() => {
      renderer = create(
        <PhoneStandaloneModelEditorScreen
          runtime={runtime}
          onBack={onBack}
          onChanged={vi.fn()}
          onPrivacy={onPrivacy}
        />
      )
    })
    await act(() => control('local-model-modelId').props.onChangeText('test-model'))
    await act(() => control('local-model-save').props.onPress())
    expect(stored.raw).toBeNull()
    expect(runtime.request).not.toHaveBeenCalled()
    expect(onBack).not.toHaveBeenCalled()
    expect(control('local-model-modelId').props.value).toBe('test-model')
    await act(() => control('local-model-privacy-read').props.onPress())
    expect(onPrivacy).toHaveBeenCalledOnce()
    expect(stored.raw).toBeNull()
  })

  it('does not navigate again if the editor was closed while a save was synchronizing', async () => {
    let complete!: () => void
    const pending = new Promise<void>(resolve => {
      complete = resolve
    })
    const runtime = {
      status,
      request: vi.fn().mockReturnValueOnce(pending).mockResolvedValue({}),
    } as unknown as LocalRuntime
    const onBack = vi.fn()
    await act(() => {
      renderer = create(
        <PhoneStandaloneModelEditorScreen
          runtime={runtime}
          onBack={onBack}
          onChanged={vi.fn()}
          onPrivacy={vi.fn()}
        />
      )
    })
    await act(() => control('local-model-modelId').props.onChangeText('test-model'))
    await act(() => control('local-model-save').props.onPress())
    await act(() => renderer.unmount())
    await act(() => complete())
    expect(onBack).not.toHaveBeenCalled()
    expect(JSON.parse(stored.raw!)).toHaveLength(1)
  })
})
