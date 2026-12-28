const delayedWrite = vi.hoisted(() => vi.fn<() => Promise<void>>())
const storedPins = vi.hoisted(() => new Map<string, string>())
vi.mock('expo-crypto', () => ({
  CryptoDigestAlgorithm: { SHA256: 'sha256' },
  digestStringAsync: async (_: string, scope: string) => scope,
}))
vi.mock('expo-secure-store', () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 'local',
  getItemAsync: async (key: string) => storedPins.get(key) ?? null,
  setItemAsync: async (key: string, value: string) => {
    await delayedWrite()
    storedPins.set(key, value)
  },
}))
vi.mock('./ConversationMenu', () => ({
  ConversationMenu: (props: {
    renderRow?: (input: object) => React.ReactNode
    onArchive: () => void
  }) =>
    React.createElement(
      'ConversationMenu',
      props,
      props.renderRow?.({ disabled: false, onArchive: props.onArchive, onLongPress: vi.fn() })
    ),
}))
vi.mock('./SwipeArchiveRow', () => ({
  SwipeArchiveRow: (props: {
    children: (onPress: () => void) => React.ReactNode
    onPress: () => void
  }) => React.createElement('SwipeRow', props, props.children(props.onPress)),
}))
vi.mock('./ProjectMenu', () => ({ ProjectMenu: 'ProjectMenu' }))
import React from 'react'
import { VirtualizedList, Keyboard, ScrollView, StyleSheet, View } from 'react-native'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ConversationItem, DeviceInfo, RuntimeDeviceWorkspace } from '@/types/runtime'
import { ConversationListScreen } from './ConversationListScreen'
import { WorkbenchDrawer } from './WorkbenchDrawer'
import { WorkspaceContext } from './workspaceContext'
import { CollaborationViewport } from './collaboration/CollaborationViewport'
import { setDiagnosticRecording } from '@/services/mobileDiagnostics'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const environment = vi.hoisted(() => ({
  platform: 'ios',
  backHandlers: new Set<() => boolean>(),
  keyboardVisible: false,
  safeAreaBottom: 34,
  scrollDeviceStrip: vi.fn(),
}))

vi.mock('@expo/vector-icons/Ionicons', () => ({ default: 'Icon' }))
vi.mock('@react-navigation/native', () => ({ useIsFocused: () => true }))
vi.mock('expo-glass-effect', () => ({
  isLiquidGlassAvailable: () => false,
  isGlassEffectAPIAvailable: () => false,
}))
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: environment.safeAreaBottom, left: 0, right: 0 }),
}))
vi.mock('react-native', () => ({
  ActivityIndicator: 'NativeActivityIndicator',
  Platform: {
    get OS() {
      return environment.platform
    },
  },
  BackHandler: {
    addEventListener: (_event: string, handler: () => boolean) => {
      environment.backHandlers.add(handler)
      return { remove: () => environment.backHandlers.delete(handler) }
    },
  },
  Keyboard: { dismiss: vi.fn() },
  useWindowDimensions: () => ({ width: 390 }),
  PanResponder: { create: (panHandlers: object) => ({ panHandlers }) },
  Animated: {
    View: 'AnimatedView',
    Value: class {
      value = 0
      setValue(value: number) {
        this.value = value
      }
      interpolate() {
        return this
      }
    },
    spring: (value: { value: number }, { toValue }: { toValue: number }) => ({
      start: (end: (result: { finished: boolean }) => void) => {
        value.value = toValue
        end({ finished: true })
      },
      stop: vi.fn(),
    }),
  },
  StyleSheet: {
    create: (styles: unknown) => styles,
    absoluteFillObject: {},
    flatten: (style: unknown) =>
      Array.isArray(style) ? Object.assign({}, ...style.flat(Infinity).filter(Boolean)) : style,
  },
  processColor: () => null,
  View: 'View',
  TextInput: 'TextInput',
  Pressable: 'Pressable',
  RefreshControl: 'RefreshControl',
  ScrollView: ({
    ref,
    ...props
  }: {
    ref?: React.Ref<{ scrollTo: typeof environment.scrollDeviceStrip }>
  }) => {
    React.useImperativeHandle(ref, () => ({ scrollTo: environment.scrollDeviceStrip }))
    return React.createElement('View', props)
  },
  VirtualizedList: ({
    data,
    getItem,
    getItemCount,
    keyExtractor,
    renderItem,
    ListHeaderComponent,
    ListEmptyComponent,
    testID,
  }: {
    data: unknown
    getItem: (data: unknown, index: number) => unknown
    getItemCount: (data: unknown) => number
    keyExtractor: (item: unknown) => string
    renderItem: (value: { item: unknown }) => React.ReactNode
    ListHeaderComponent?: React.ReactNode
    ListEmptyComponent?: React.ReactNode
    testID?: string
  }) => (
    <View testID={testID}>
      {ListHeaderComponent}
      {!getItemCount(data) ? ListEmptyComponent : null}
      {Array.from({ length: Math.min(getItemCount(data), 20) }, (_, index) => {
        const item = getItem(data, index)
        return <React.Fragment key={keyExtractor(item)}>{renderItem({ item })}</React.Fragment>
      })}
    </View>
  ),
}))
vi.mock('react-native-paper', () => ({
  ActivityIndicator: 'ActivityIndicator',
  Portal: 'Portal',
  Text: 'Text',
  useTheme: () => ({
    dark: false,
    colors: { primary: 'blue', onSurfaceVariant: 'gray', elevation: { level2: 'white' } },
  }),
}))
vi.mock('./collaboration/controls', () => ({ styles: { page: {} } }))
vi.mock('./WorkbenchSidebar', () => ({ WorkbenchSidebar: 'WorkbenchSidebar' }))
vi.mock('react-native-keyboard-controller', () => ({
  KeyboardAvoidingView: 'KeyboardAvoidingView',
  useKeyboardState: (selector: (state: { isVisible: boolean }) => unknown) =>
    selector({ isVisible: environment.keyboardVisible }),
}))

const computer: DeviceInfo = {
  id: 11,
  device_id: 'app-record-11',
  execution_target_id: 'app-record-11',
  name: 'My only computer',
  device_type: 'app',
  bind_shell: 'claudecode',
  status: 'online',
  runtime_features: {
    schemaVersion: 4,
    remoteTaskAccess: { version: 1, enabled: true, taskCreation: true },
  },
}

describe('new conversation controls', () => {
  let renderer: ReactTestRenderer
  afterEach(async () => {
    if (renderer) await act(() => renderer.unmount())
    setDiagnosticRecording(false)
    storedPins.clear()
    environment.platform = 'ios'
    environment.keyboardVisible = false
    vi.clearAllMocks()
    vi.restoreAllMocks()
  })

  async function render(
    devices: DeviceInfo[],
    workspaces: Array<{ projectName: string; workspace: RuntimeDeviceWorkspace }> = [],
    conversations: ConversationItem[] = [],
    overrides: Partial<React.ComponentProps<typeof ConversationListScreen>> = {}
  ) {
    const onNewConversation = vi.fn()
    const onSearch = vi.fn()
    const onSettings = vi.fn()
    const onSelectDevice = vi.fn()
    const onRefresh = vi.fn(async () => {})
    const onRefreshDevices = vi.fn(async () => {})
    const element = (
      <ConversationListScreen
        failures={[]}
        devicePinScope="user-a"
        devices={devices}
        conversations={conversations}
        workspaces={workspaces}
        currentAddress={null}
        selectedDeviceId="app-record-11"
        allDevicesSelected={false}
        search=""
        loading={false}
        refreshing={false}
        onSearch={onSearch}
        onRefresh={onRefresh}
        onRefreshDevices={onRefreshDevices}
        onSelectDevice={onSelectDevice}
        onSelectAllDevices={vi.fn()}
        onSelectConversation={vi.fn()}
        onNewConversation={onNewConversation}
        onNewProject={vi.fn()}
        onSettings={onSettings}
        {...overrides}
      />
    )
    const page = (patch: Partial<React.ComponentProps<typeof ConversationListScreen>> = {}) => (
      <WorkbenchDrawer
        accountScope="user-a"
        userLabel="Me"
        onSettings={onSettings}
        failures={[]}
        onRetryFailure={vi.fn()}
      >
        {React.cloneElement(element, patch)}
      </WorkbenchDrawer>
    )
    await act(() => {
      renderer = create(page())
    })
    const rerender = (patch: Partial<React.ComponentProps<typeof ConversationListScreen>> = {}) =>
      act(() => renderer.update(page(patch)))
    const pressable = (testID: string) =>
      renderer.root.findAll(
        node => node.type === ('Pressable' as React.ElementType) && node.props.testID === testID
      )[0]!
    return {
      onNewConversation,
      onSearch,
      onSettings,
      onSelectDevice,
      onRefresh,
      onRefreshDevices,
      pressable,
      rerender,
    }
  }

  it('finishes list diagnostics only after a real snapshot is committed without loading', async () => {
    const output = vi.spyOn(console, 'info').mockImplementation(() => undefined)
    setDiagnosticRecording(true)
    const { rerender } = await render([computer])
    const completed = () =>
      output.mock.calls.filter(
        ([event, details]) =>
          event === '[MobileLifecycle]' &&
          details.operation === 'conversation-list' &&
          details.phase === 'complete'
      )
    expect(completed()).toHaveLength(0)
    await rerender({ loading: true, snapshotReady: true })
    expect(completed()).toHaveLength(0)
    await rerender({ loading: false, snapshotReady: true })
    expect(completed()).toHaveLength(1)
    expect(completed()[0]?.[1]).toMatchObject({ conversations: 0, snapshotReady: 1, loading: 0 })
  })

  it('does not attach list layout diagnostics while recording is disabled', async () => {
    setDiagnosticRecording(false)
    await render([computer])
    expect(renderer.root.findAllByType(VirtualizedList).every(list => !list.props.onLayout)).toBe(
      true
    )
  })

  it('refreshes the device inventory independently without refreshing conversations', async () => {
    const { pressable, onRefresh, onRefreshDevices } = await render([computer])
    let finish!: () => void
    onRefreshDevices.mockImplementation(
      () =>
        new Promise<void>(resolve => {
          finish = resolve
        })
    )
    await act(() => pressable('drawer-actions').props.onPress())
    await act(() => {
      pressable('drawer-refresh-devices').props.onPress()
      pressable('drawer-refresh-devices').props.onPress()
    })
    expect(onRefreshDevices).toHaveBeenCalledOnce()
    expect(onRefresh).not.toHaveBeenCalled()
    expect(pressable('drawer-refresh-devices').props.disabled).toBe(true)
    expect(pressable('drawer-settings').props.disabled).toBe(false)
    await act(() => finish())
    expect(pressable('drawer-refresh-devices').props.disabled).toBe(false)
  })

  it('opens a new conversation with only the opted-in computer present', async () => {
    const { onNewConversation, pressable } = await render([computer])
    const button = pressable('drawer-new-conversation')
    expect(button.props.disabled).toBe(false)
    expect(button.props.accessibilityState.disabled).toBe(false)
    await act(() => button.props.onPress())
    expect(onNewConversation).toHaveBeenCalledOnce()
  })

  it.each([
    { ...computer, status: 'offline' as const },
    {
      ...computer,
      runtime_features: {
        schemaVersion: 4,
        remoteTaskAccess: { version: 1 as const, enabled: false, taskCreation: true },
      },
    },
    {
      ...computer,
      runtime_features: {
        schemaVersion: 4,
        remoteTaskAccess: { version: 1 as const, enabled: true },
      },
    },
  ])('disables and dims new chat when unavailable: %j', async device => {
    const { pressable } = await render([device])
    const button = pressable('drawer-new-conversation')
    expect(button.props.disabled).toBe(true)
    const icon = button.findByType('Icon' as never)
    expect(icon.props.color).toBe('gray')
  })

  it('allows both project creation and new chat on the opted-in computer', async () => {
    const workspace: RuntimeDeviceWorkspace = {
      deviceId: 'app-record-11',
      deviceName: 'My only computer',
      deviceStatus: 'online',
      workspacePath: '/repo',
      available: true,
      tasks: [],
    }
    const { onNewConversation, pressable } = await render(
      [computer],
      [{ projectName: 'Project', workspace }]
    )
    const button = pressable('workspace-new-app-record-11-/repo')
    expect(button.props.disabled).toBe(false)
    await act(() => button.props.onPress())
    expect(onNewConversation).toHaveBeenCalledWith(workspace)
    await act(() => pressable('drawer-actions').props.onPress())
    expect(pressable('drawer-new-project').props.disabled).toBe(false)
  })

  it('restores the quick chat prompt when header search is dismissed', async () => {
    const { onSearch, onNewConversation, pressable } = await render([computer])
    expect(renderer.root.findAllByProps({ testID: 'conversation-search' })).toHaveLength(0)
    await act(() => pressable('drawer-search-toggle').props.onPress())
    const search = renderer.root.findByType('TextInput' as never)
    expect(search.props.autoFocus).toBe(true)
    expect(renderer.root.findAllByProps({ testID: 'drawer-new-conversation' })).toHaveLength(0)
    await act(() => search.props.onChangeText('project'))
    expect(onSearch).toHaveBeenLastCalledWith('project')
    await act(() => pressable('drawer-search-toggle').props.onPress())
    expect(onSearch).toHaveBeenLastCalledWith('')
    const quickChat = pressable('drawer-new-conversation')
    expect(quickChat.findByType('Text' as never).children).toEqual(['向 Wework 提问'])
    await act(() => quickChat.props.onPress())
    expect(onNewConversation).toHaveBeenCalledExactlyOnceWith()
    expect(Keyboard.dismiss).toHaveBeenCalledOnce()
  })

  it('allows device filtering through its horizontal list while the search keyboard is open', async () => {
    environment.keyboardVisible = true
    const otherDevice = { ...computer, id: 12, device_id: 'app-record-12' }
    const { onSelectDevice, pressable } = await render([computer, otherDevice])
    await act(() => pressable('drawer-search-toggle').props.onPress())
    const deviceStrip = renderer.root.findByType(ScrollView)
    expect(deviceStrip.props.horizontal).toBe(true)
    expect(deviceStrip.props.keyboardShouldPersistTaps).toBe('handled')
    await act(() => pressable('device-option-app-record-12').props.onPress())
    expect(onSelectDevice).toHaveBeenCalledExactlyOnceWith('app-record-12')
    expect(Keyboard.dismiss).not.toHaveBeenCalled()
    expect(renderer.root.findByType('TextInput' as never).props.testID).toBe('conversation-search')
  })

  it('switches by full name without refreshing devices and keeps offline entries disabled', async () => {
    environment.platform = 'android'
    const name = 'Studio MacBook Pro with a long name'
    const onSelectAllDevices = vi.fn()
    const { pressable, onSelectDevice, onRefreshDevices, onRefresh, rerender } = await render(
      [
        computer,
        { ...computer, device_id: 'laptop', name },
        { ...computer, device_id: 'offline', status: 'offline' },
      ],
      [],
      [],
      { onSelectAllDevices }
    )
    const expand = () => act(() => pressable('device-picker-toggle').props.onPress())
    expect(pressable('device-pin-laptop')).toBeUndefined()
    await expand()
    await act(() => {
      expect([...environment.backHandlers].at(-1)?.()).toBe(true)
    })
    expect(pressable('device-picker-option-laptop')).toBeUndefined()
    expect(onSelectDevice).not.toHaveBeenCalled()
    await expand()
    expect(pressable('device-picker-option-offline')).toBeUndefined()
    await act(() => pressable('device-option-all').props.onPress())
    expect(onSelectAllDevices).toHaveBeenCalledExactlyOnceWith()
    expect(pressable('device-picker-option-laptop')).toBeUndefined()
    expect(pressable('device-option-offline')).toBeUndefined()
    await expand()
    expect(pressable('device-picker-option-laptop').props.accessibilityLabel).toBe(name)
    await act(() => pressable('device-picker-option-laptop').props.onPress())
    expect(onSelectDevice).toHaveBeenCalledExactlyOnceWith('laptop')
    expect(pressable('device-picker-option-laptop')).toBeUndefined()
    await act(() => pressable('drawer-actions').props.onPress())
    await act(() => pressable('drawer-toggle-offline-devices').props.onPress())
    await expand()
    expect(pressable('device-picker-option-offline').props.disabled).toBe(true)
    expect(pressable('device-option-offline').props.disabled).toBe(true)
    expect(onSelectAllDevices).toHaveBeenCalledOnce()
    await rerender({ active: false })
    await rerender({ active: true })
    expect(pressable('device-picker-option-laptop')).toBeUndefined()
    expect(onRefreshDevices).not.toHaveBeenCalled()
    expect(onRefresh).not.toHaveBeenCalled()
  })

  it('retains pending pins across a disconnect and serializes the next selection', async () => {
    const gate = Promise.withResolvers<void>()
    delayedWrite.mockReturnValueOnce(gate.promise)
    const { pressable, rerender } = await render([computer, { ...computer, device_id: 'b' }])
    await act(() => pressable('device-picker-toggle').props.onPress())
    await act(async () => {
      pressable('device-pin-b').props.onPress()
    })
    await rerender({ showDeviceFilters: false })
    await rerender()
    await act(() => pressable('device-picker-toggle').props.onPress())
    expect(pressable('device-pin-b').props.accessibilityState.selected).toBe(true)
    await act(async () => {
      pressable('device-pin-app-record-11').props.onPress()
    })
    await act(async () => gate.resolve())
    await rerender({ showDeviceFilters: false })
    await rerender()
    expect([...storedPins.values()]).toEqual([JSON.stringify(['b', 'app-record-11'])])
  })

  it('pins multiple devices in order without changing selection, restores them and isolates accounts', async () => {
    const devices = [computer, { ...computer, device_id: 'b' }, { ...computer, device_id: 'c' }]
    const { pressable, onSelectDevice, rerender } = await render(devices)
    const order = () =>
      renderer.root
        .findAllByType('Pressable' as never)
        .map(row => row.props.testID)
        .filter(id => id?.startsWith('device-option-'))
    const pin = (id: string) =>
      act(async () => {
        await pressable('device-pin-' + id).props.onPress()
      })
    await act(() => pressable('device-picker-toggle').props.onPress())
    await act(async () => {
      pressable('device-pin-c').props.onPress()
      pressable('device-pin-b').props.onPress()
    })
    const initial = [
      'device-option-all',
      'device-option-app-record-11',
      'device-option-b',
      'device-option-c',
    ]
    const pinned = [
      'device-option-all',
      'device-option-c',
      'device-option-b',
      'device-option-app-record-11',
    ]
    expect(order()).toEqual(pinned)
    expect(onSelectDevice).not.toHaveBeenCalled()
    expect(pressable('device-option-app-record-11').props.accessibilityState.selected).toBe(true)
    await rerender({ devicePinScope: 'user-b' })
    expect(order()).toEqual(initial)
    expect(pressable('device-pin-c')).toBeUndefined()
    await rerender()
    expect(order()).toEqual(pinned)
    await act(() => pressable('device-picker-toggle').props.onPress())
    await pin('c')
    expect(order()).toEqual([
      'device-option-all',
      'device-option-b',
      'device-option-app-record-11',
      'device-option-c',
    ])
  })

  it('reveals the restored device and leaves deliberate horizontal browsing alone', async () => {
    const localDevice = { ...computer, id: 12, device_id: 'app-record-12', name: 'local-device' }
    const { pressable, rerender } = await render([computer, localDevice], [], [], {
      selectedDeviceId: localDevice.device_id,
    })
    const strip = () => renderer.root.findByType(ScrollView)
    const scroll = (x: number) => strip().props.onScroll({ nativeEvent: { contentOffset: { x } } })
    const layout = (x: number, width: number) => ({ nativeEvent: { layout: { x, width } } })
    await act(() => {
      strip().props.onLayout(layout(0, 320))
      renderer.root
        .findByProps({ testID: 'device-pill-app-record-11' })
        .props.onLayout(layout(84, 260))
      renderer.root
        .findByProps({ testID: 'device-pill-app-record-12' })
        .props.onLayout(layout(352, 144))
    })
    expect(environment.scrollDeviceStrip).not.toHaveBeenCalled()
    await act(() => strip().props.onContentSizeChange(520, 60))
    expect(environment.scrollDeviceStrip).toHaveBeenCalledExactlyOnceWith({
      x: 176,
      animated: false,
    })

    await act(() => scroll(0))
    expect(environment.scrollDeviceStrip).toHaveBeenCalledOnce()
    await rerender({ active: false })
    await rerender({ active: true })
    expect(environment.scrollDeviceStrip).toHaveBeenLastCalledWith({ x: 176, animated: false })

    expect(strip().findAllByProps({ testID: 'device-option-all' })).toHaveLength(0)
    await rerender({ allDevicesSelected: true })
    expect(environment.scrollDeviceStrip).toHaveBeenCalledTimes(2)
    expect(pressable('device-option-all').props.accessibilityState.selected).toBe(true)
  })

  it.each(['ios', 'android'])(
    'keeps search and its results inside one keyboard-resized viewport on %s',
    async platform => {
      environment.platform = platform
      environment.keyboardVisible = true
      const { pressable, rerender } = await render([computer])
      await act(() => pressable('drawer-search-toggle').props.onPress())

      const viewport = renderer.root.findByType('KeyboardAvoidingView' as never)
      expect(viewport.props.behavior).toBe('height')
      expect(viewport.props.automaticOffset).toBe(true)
      expect(viewport.props.enabled).toBe(true)
      expect(viewport.findByType('TextInput' as never).props.testID).toBe('conversation-search')
      expect(viewport.findAllByProps({ testID: 'conversation-list' }).length).toBeGreaterThan(0)
      const results = viewport
        .findAllByType(VirtualizedList)
        .find(node => node.props.testID === 'conversation-list')!
      expect(results.props.keyboardDismissMode).toBe(platform === 'ios' ? 'interactive' : 'on-drag')
      expect(results.props.keyboardShouldPersistTaps).toBe('handled')
      expect(renderer.root.findAllByType('KeyboardAvoidingView' as never)).toHaveLength(1)

      await act(() => pressable('drawer-search-toggle').props.onPress())
      const reservedBottom = () => StyleSheet.flatten(viewport.props.style).paddingBottom
      expect(reservedBottom()).toBe(8)
      environment.keyboardVisible = false
      await rerender()
      expect(reservedBottom()).toBe(environment.safeAreaBottom)
      const tabInset = platform === 'ios' ? 91 : 0
      await rerender({ bottomDockOffset: tabInset })
      expect(reservedBottom()).toBe(tabInset)
      await act(() => pressable('drawer-search-toggle').props.onPress())
      expect(reservedBottom()).toBe(tabInset)
    }
  )

  it('opens the Wework sidebar even before a conversation is selected', async () => {
    const { onSettings, pressable } = await render([computer])
    await act(() => pressable('drawer-close').props.onPress())
    const sidebar = renderer.root.findByType('WorkbenchSidebar' as never)
    await act(() => {
      sidebar.props.onDismiss()
      sidebar.props.onSettings()
    })
    expect(renderer.root.findAllByType('WorkbenchSidebar' as never)).toHaveLength(0)
    expect(onSettings).toHaveBeenCalledOnce()
  })

  const edge = () => renderer.root.findByType('KeyboardAvoidingView' as never).props
  const sidebarOpen = () => renderer.root.findAllByType('WorkbenchSidebar' as never).length === 1
  const touch = (pageX: number) => ({ nativeEvent: { pageX, touches: [{}] } })
  async function dragFromEdge() {
    const pan = edge()
    expect(pan.onStartShouldSetPanResponderCapture(touch(10))).toBe(false)
    expect(
      pan.onMoveShouldSetPanResponderCapture(null, {
        dx: 12,
        dy: 2,
        numberActiveTouches: 1,
      })
    ).toBe(true)
    await act(() => pan.onPanResponderGrant(touch(22)))
    await act(() => pan.onPanResponderMove(null, { moveX: 90, numberActiveTouches: 1 }))
    const scrim = renderer.root.findByProps({ testID: 'workbench-sidebar-dismiss' }).parent!
    expect(scrim.props.style[1].opacity.value).toBeCloseTo(80 / (390 * 0.78))
    return pan
  }

  it('tracks an edge drag, cancels interruptions and opens the home sidebar on release', async () => {
    const { rerender, pressable } = await render([computer])
    const interrupted = await dragFromEdge()
    await act(() => interrupted.onPanResponderTerminate())
    expect(sidebarOpen()).toBe(false)
    const short = await dragFromEdge()
    await act(() => short.onPanResponderRelease(touch(60), { vx: 0 }))
    expect(sidebarOpen()).toBe(false)
    const multi = await dragFromEdge()
    await act(() => multi.onPanResponderStart(null, { numberActiveTouches: 2 }))
    await act(() => multi.onPanResponderRelease(touch(220), { vx: 0.7 }))
    expect(sidebarOpen()).toBe(false)
    const swipe = await dragFromEdge()
    await act(() => swipe.onPanResponderRelease(touch(165), { vx: 0 }))
    expect(sidebarOpen()).toBe(true)
    await act(() => pressable('workbench-sidebar-dismiss').props.onPress())
    expect(sidebarOpen()).toBe(false)
    await act(() => pressable('drawer-actions').props.onPress())
    expect(edge().onPanResponderGrant).toBeUndefined()
    await act(() => pressable('drawer-actions-backdrop').props.onPress())
    await rerender({ active: false })
    expect(edge().onPanResponderGrant).toBeUndefined()
  })

  it('opens from collaboration overview, leaves detail navigation alone and handles Android back', async () => {
    environment.platform = 'android'
    const page = (screen: 'overview' | 'project', collaboration = true) => (
      <WorkspaceContext.Provider
        value={{ collaboration, count: '', select: vi.fn(), setCount: vi.fn() }}
      >
        <WorkbenchDrawer
          accountScope="a"
          userLabel="Me"
          failures={[]}
          onSettings={vi.fn()}
          onRetryFailure={vi.fn()}
        >
          <CollaborationViewport screen={screen}>{null}</CollaborationViewport>
        </WorkbenchDrawer>
      </WorkspaceContext.Provider>
    )
    await act(() => {
      renderer = create(page('overview'))
    })
    const swipe = await dragFromEdge()
    await act(() => swipe.onPanResponderRelease(touch(92), { vx: 0.8 }))
    expect(sidebarOpen()).toBe(true)
    await act(() => {
      expect([...environment.backHandlers].at(-1)?.()).toBe(true)
    })
    expect(sidebarOpen()).toBe(false)
    await act(() => renderer.update(page('project')))
    expect(edge().onPanResponderGrant).toBeUndefined()
    await act(() => renderer.update(page('overview', false)))
    expect(edge().onPanResponderGrant).toBeUndefined()
  })

  it('expands large sections without rereading offscreen tasks or rebuilding unchanged menus', async () => {
    const readTitle = vi.fn(() => 'match')
    const conversations = Array.from({ length: 10000 }, (_, index): ConversationItem => ({
      address: { deviceId: computer.device_id, taskId: String(index) },
      sourceWorkspacePath: '/repo',
      get title() {
        return readTitle()
      },
      deviceName: computer.name,
      projectName: 'Repo',
      updatedAt: 1,
      running: false,
      pinned: index === 0,
    }))
    const actions = vi.fn(() => ({
      threadId: null,
      canPin: false,
      pinned: false,
      onPin: vi.fn(),
      onRename: vi.fn(),
      onArchive: vi.fn(),
      onSettings: vi.fn(),
    }))
    const workspace: RuntimeDeviceWorkspace = {
      deviceId: computer.device_id,
      deviceName: computer.name,
      deviceStatus: 'online',
      workspacePath: '/repo',
      available: true,
      tasks: [],
    }
    const { pressable, rerender } = await render(
      [computer],
      [{ projectName: 'Repo', workspace }],
      conversations,
      {
        search: 'match',
        conversationActions: actions,
      }
    )
    const toggle = (id: string) => act(() => pressable(id).props.onPress())
    const count = () => {
      const list = renderer.root.findByType(VirtualizedList)
      return list.props.getItemCount(list.props.data)
    }
    expect(count()).toBe(10003)
    readTitle.mockClear()
    actions.mockClear()
    await rerender({ search: 'match', conversationActions: actions, refreshing: true })
    expect(readTitle).not.toHaveBeenCalled()
    await toggle('section-pinned-toggle')
    expect(count()).toBe(10004)
    expect(pressable('conversation-0')).toBeDefined()
    expect(actions).toHaveBeenCalledTimes(1)
    await toggle('project-Repo')
    expect(count()).toBe(5)
    await toggle('section-projects-toggle')
    expect(count()).toBe(4)
    await toggle('section-projects-toggle')
    expect(count()).toBe(5)
    await toggle('project-Repo')
    expect(count()).toBe(10004)
    expect(pressable('conversation-1')).toBeDefined()
    expect(readTitle.mock.calls.length).toBeLessThan(100)

    await rerender({ search: '', conversationActions: actions })
    const projectKey = JSON.stringify([computer.device_id, workspace.workspacePath])
    const more = 'project-show-more-' + projectKey
    const less = 'project-show-less-' + projectKey
    expect(count()).toBe(11)
    expect(pressable('conversation-5')).toBeDefined()
    expect(pressable('conversation-6')).toBeUndefined()
    expect(pressable(less)).toBeUndefined()
    readTitle.mockClear()
    await toggle(more)
    expect(count()).toBe(21)
    expect(pressable('conversation-15')).toBeDefined()
    expect(pressable('conversation-16')).toBeUndefined()
    await toggle(more)
    expect(count()).toBe(31)
    expect(readTitle.mock.calls.length).toBeLessThan(100)

    await rerender({ search: 'match' })
    expect(count()).toBe(10004)
    await rerender({ search: '', conversations: conversations.slice(0, 16) })
    expect(count()).toBe(21)
    expect(pressable(more)).toBeUndefined()
    await toggle(less)
    expect(count()).toBe(11)
    expect(pressable('conversation-6')).toBeUndefined()
    await rerender({ search: '', conversations: conversations.slice(0, 6) })
    expect(count()).toBe(10)
    expect(pressable(more)).toBeUndefined()
    expect(pressable(less)).toBeUndefined()
    await rerender({ search: 'unmatched' })
    expect(count()).toBe(4)
    expect(pressable('conversation-0')).toBeUndefined()
  })

  it('shows pinned conversations after expansion and clears their running status on completion', async () => {
    const pinned: ConversationItem = {
      address: { deviceId: computer.device_id, taskId: 'pinned-task' },
      sourceWorkspacePath: '/chat',
      title: 'Pinned',
      deviceName: computer.name,
      projectName: null,
      updatedAt: 10,
      running: true,
      pinned: true,
    }
    const { pressable, rerender } = await render([computer], [], [pinned])
    expect(renderer.root.findAllByProps({ testID: 'conversation-pinned-task' })).toHaveLength(0)
    await act(() => pressable('section-pinned-toggle').props.onPress())
    expect(pressable('conversation-pinned-task')).toBeDefined()
    expect(renderer.root.findAllByProps({ testID: 'conversation-pinned-task' })).toHaveLength(1)
    expect(pressable('conversation-pinned-task').props.accessibilityValue.text).toBe('运行中')
    await rerender({ conversations: [{ ...pinned, running: false }] })
    expect(pressable('conversation-pinned-task').props.accessibilityValue).toBeUndefined()
  })

  it('closes transient home controls before Android handles system back', async () => {
    environment.platform = 'android'
    const { onSearch, pressable } = await render([computer])
    await act(() => pressable('drawer-search-toggle').props.onPress())
    let handler = [...environment.backHandlers][0]!
    await act(() => {
      expect(handler()).toBe(true)
    })
    expect(onSearch).toHaveBeenLastCalledWith('')
    expect(environment.backHandlers.size).toBe(0)
    await act(() => pressable('drawer-actions').props.onPress())
    handler = [...environment.backHandlers][0]!
    await act(() => {
      expect(handler()).toBe(true)
    })
    expect(renderer.root.findAllByProps({ testID: 'drawer-actions-menu' })).toHaveLength(0)
    expect(environment.backHandlers.size).toBe(0)
  })

  it('scrolls the device strip with the conversation list instead of pinning it above the list', async () => {
    await render([computer])
    const list = renderer.root.findAll(
      node => node.type === ('View' as never) && node.props.testID === 'conversation-list'
    )[0]!
    expect(
      list.findAll(
        node => node.type === ('View' as never) && node.props.testID === 'device-carousel'
      )
    ).toHaveLength(1)
  })
  it('allows one revealed archive row and closes it on native scrolling or a scope change', async () => {
    const conversations: ConversationItem[] = ['first', 'second'].map(taskId => ({
      address: { deviceId: computer.device_id, taskId },
      sourceWorkspacePath: '/repo',
      title: taskId,
      deviceName: computer.name,
      projectName: null,
      updatedAt: 1,
      running: false,
    }))
    const actions = {
      threadId: 'thread',
      canPin: true,
      pinned: false,
      onPin: vi.fn(),
      onRename: vi.fn(),
      onArchive: vi.fn(),
      onSettings: vi.fn(),
    }
    const state = await render([computer], [], conversations, {
      conversationActions: () => actions,
    })
    const rows = () => renderer.root.findAllByType('SwipeRow' as never)
    expect(rows()).toHaveLength(2)
    await act(() => rows()[0]!.props.onOpen())
    expect(rows().map(row => row.props.open)).toEqual([true, false])
    await act(() => {
      rows()[1]!.props.onSwipeStart()
      rows()[1]!.props.onOpen()
    })
    expect(rows().map(row => row.props.open)).toEqual([false, true])
    await act(() => renderer.root.findByType(VirtualizedList).props.onScrollBeginDrag())
    expect(rows().every(row => !row.props.open)).toBe(true)
    await act(() => rows()[0]!.props.onOpen())
    await state.rerender({ search: 'first' })
    expect(rows().every(row => !row.props.open)).toBe(true)
    expect(renderer.root.findAllByProps({ name: 'ellipsis-horizontal' })).toHaveLength(0)
  })
})
