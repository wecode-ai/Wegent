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
import { flattenConversations } from '@/domain/work'
import { ConversationListScreen } from './ConversationListScreen'
import { WorkbenchDrawer } from './WorkbenchDrawer'
import { WorkbenchSidebar } from './WorkbenchSidebar'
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
vi.mock('expo-linear-gradient', () => ({ LinearGradient: 'LinearGradient' }))
vi.mock('react-native-reanimated', () => ({
  default: { View: 'ReanimatedView' },
  Easing: { out: (value: unknown) => value, cubic: 'cubic' },
  LinearTransition: {
    duration: () => ({ easing: () => ({}) }),
  },
}))
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: environment.safeAreaBottom, left: 0, right: 0 }),
}))
vi.mock('react-native', () => ({
  AccessibilityInfo: {
    addEventListener: () => ({ remove: vi.fn() }),
    isReduceMotionEnabled: async () => false,
  },
  Animated: {
    Value: class {
      constructor(public value: number) {}
      setValue(value: number) {
        this.value = value
      }
      stopAnimation() {}
      interpolate() {
        return this
      }
    },
    timing: () => ({ start: () => {}, stop: () => {} }),
    spring: (value: { value: number }, { toValue }: { toValue: number }) => ({
      start: (cb?: (result: { finished: boolean }) => void) => {
        value.value = toValue
        cb?.({ finished: true })
      },
      stop: () => {},
    }),
    sequence: () => ({ start: () => {}, stop: () => {} }),
    parallel: () => ({ start: () => {}, stop: () => {} }),
    View: 'AnimatedView',
  },
  Easing: { out: (value: unknown) => value, cubic: 'cubic', quad: 'quad' },
  LayoutAnimation: {
    configureNext: vi.fn(),
    Types: { easeInEaseOut: 'easeInEaseOut' },
    Properties: { opacity: 'opacity' },
  },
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
  Image: 'Image',
  ActivityIndicator: 'ActivityIndicator',
  Keyboard: { dismiss: vi.fn() },
  PanResponder: { create: (config: unknown) => ({ panHandlers: config }) },
  useWindowDimensions: () => ({ width: 390, height: 852 }),
  StyleSheet: {
    create: (styles: unknown) => styles,
    absoluteFillObject: {},
    flatten: (style: unknown) =>
      Array.isArray(style) ? Object.assign({}, ...style.flat(Infinity).filter(Boolean)) : style,
  },
  processColor: () => null,
  Modal: ({ visible, children }: { visible?: boolean; children?: React.ReactNode }) =>
    visible ? React.createElement('Modal', null, children) : null,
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
    renderItem: (value: { item: unknown; index: number }) => React.ReactNode
    ListHeaderComponent?: React.ReactNode
    ListEmptyComponent?: React.ReactNode
    testID?: string
  }) => (
    <View testID={testID}>
      {ListHeaderComponent}
      {!getItemCount(data) ? ListEmptyComponent : null}
      {Array.from({ length: Math.min(getItemCount(data), 20) }, (_, index) => {
        const item = getItem(data, index)
        return (
          <React.Fragment key={keyExtractor(item)}>{renderItem({ item, index })}</React.Fragment>
        )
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
vi.mock('@/services/devicePins', () => ({
  devicePinStore: async () => ({ pins: new Set<string>(), save: vi.fn() }),
}))
vi.mock('./ConversationMenuNative', () => ({ ConversationMenuNative: 'NativeMenu' }))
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
    const onSelectAllDevices = vi.fn()
    const onRefresh = vi.fn(async () => {})
    const onRefreshDevices = vi.fn(async () => {})
    const element = (
      <ConversationListScreen
        devicePinScope="user-a"
        failures={[]}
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
        onSelectConversation={vi.fn()}
        onNewConversation={onNewConversation}
        onNewProject={vi.fn()}
        onSettings={onSettings}
        {...overrides}
      />
    )
    const page = (patch: Partial<React.ComponentProps<typeof ConversationListScreen>> = {}) => {
      const list = React.cloneElement(element, patch)
      const { devicePinScope, allDevicesSelected, selectedDeviceId, showDeviceFilters, devices } =
        list.props
      return (
        <WorkbenchDrawer
          accountScope={devicePinScope}
          devicePinScope={devicePinScope}
          allDevicesSelected={allDevicesSelected}
          selectedDeviceId={selectedDeviceId}
          devices={showDeviceFilters === false ? undefined : devices}
          onRefreshDevices={onRefreshDevices}
          onSelectDevice={onSelectDevice}
          onSelectAllDevices={onSelectAllDevices}
          userLabel="Me"
          onSettings={onSettings}
          failures={[]}
          onRetryFailure={vi.fn()}
        >
          {list}
        </WorkbenchDrawer>
      )
    }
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
      onSelectAllDevices,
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

  it('separates the all-device task scope from offline-device visibility', async () => {
    const offline = { ...computer, id: 12, device_id: 'other', status: 'offline' as const }
    const { pressable, onSelectAllDevices, onSelectDevice } = await render([computer, offline])
    const sidebar = () => renderer.root.findByType(WorkbenchSidebar).props
    expect(sidebar().onSelectAllDevices).toBe(onSelectAllDevices)
    for (const visible of [false, true, false, true]) {
      expect(sidebar().devices).toEqual(visible ? [computer, offline] : [computer])
      await act(() => pressable('drawer-actions').props.onPress())
      const toggle = pressable('drawer-toggle-offline-devices')
      expect(toggle.props.accessibilityLabel).toBe(visible ? '仅显示在线设备' : '显示全部设备')
      await act(() => toggle.props.onPress())
      expect(sidebar().selectedDeviceId).toBe(computer.device_id)
      expect(sidebar().allDevicesSelected).toBe(false)
    }
    expect(onSelectAllDevices).not.toHaveBeenCalled()
    expect(onSelectDevice).not.toHaveBeenCalled()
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
    const icons = button.findAllByType('Icon' as never)
    expect(icons.length).toBeGreaterThanOrEqual(1)
    expect(icons.every(icon => icon.props.color === 'gray')).toBe(true)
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

  it('moves search into the header and restores the new-chat dock when dismissed', async () => {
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

  it('passes active device filtering state to the sidebar without dismissing the search keyboard', async () => {
    environment.keyboardVisible = true
    const otherDevice = { ...computer, id: 12, device_id: 'app-record-12' }
    const { onSelectDevice, pressable } = await render([computer, otherDevice])
    await act(() => pressable('drawer-search-toggle').props.onPress())
    const sidebar = renderer.root.findByType(WorkbenchSidebar)
    expect(sidebar.props.devices).toEqual([computer, otherDevice])
    expect(sidebar.props.devicePinScope).toBe('user-a')
    await act(() => sidebar.props.onSelectDevice('app-record-12'))
    expect(onSelectDevice).toHaveBeenCalledExactlyOnceWith('app-record-12')
    expect(Keyboard.dismiss).not.toHaveBeenCalled()
    expect(renderer.root.findByType('TextInput' as never).props.testID).toBe('conversation-search')
  })

  it('switches by full name from the sidebar without refreshing and keeps offline devices disabled', async () => {
    environment.platform = 'android'
    const name = 'Studio MacBook Pro with a long name'
    const { pressable, onSelectDevice, onSelectAllDevices, onRefreshDevices, onRefresh } =
      await render([
        computer,
        { ...computer, device_id: 'laptop', name },
        { ...computer, device_id: 'offline', status: 'offline' },
      ])
    const tap = (id: string) => act(() => pressable(id).props.onPress())
    await tap('drawer-close')
    expect(pressable('device-pin-laptop')).toBeUndefined()
    await tap('device-picker-trigger')
    await act(() => {
      expect([...environment.backHandlers].at(-1)?.()).toBe(true)
    })
    expect(pressable('device-option-laptop')).toBeUndefined()
    expect(onSelectDevice).not.toHaveBeenCalled()
    await tap('device-picker-trigger')
    expect(pressable('device-option-offline')).toBeUndefined()
    await tap('device-option-all')
    expect(onSelectAllDevices).toHaveBeenCalledExactlyOnceWith()
    expect(sidebarOpen()).toBe(false)
    await tap('drawer-close')
    expect(pressable('device-option-laptop')).toBeUndefined()
    await tap('device-picker-trigger')
    expect(pressable('device-option-laptop').props.accessibilityLabel).toBe(name)
    await tap('device-option-laptop')
    expect(onSelectDevice).toHaveBeenCalledExactlyOnceWith('laptop')
    expect(sidebarOpen()).toBe(false)
    await tap('drawer-actions')
    await tap('drawer-toggle-offline-devices')
    await tap('drawer-close')
    await tap('device-picker-trigger')
    expect(pressable('device-option-offline').props.disabled).toBe(true)
    expect(onSelectAllDevices).toHaveBeenCalledOnce()
    expect(onRefreshDevices).not.toHaveBeenCalled()
    expect(onRefresh).not.toHaveBeenCalled()
  })

  it('keeps active device selection synchronized with the sidebar across scope switches', async () => {
    const localDevice = { ...computer, id: 12, device_id: 'app-record-12', name: 'local-device' }
    const { rerender } = await render([computer, localDevice], [], [], {
      selectedDeviceId: localDevice.device_id,
    })
    expect(renderer.root.findByType(WorkbenchSidebar).props.selectedDeviceId).toBe('app-record-12')

    await rerender({ active: false })
    await rerender({ active: true })
    await rerender({ allDevicesSelected: true })
    const sidebar = renderer.root.findByType(WorkbenchSidebar)
    expect(sidebar.props.allDevicesSelected).toBe(true)
    expect(sidebar.props.selectedDeviceId).toBeNull()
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

      const reservedBottom = () => StyleSheet.flatten(viewport.props.style).paddingBottom
      expect(reservedBottom()).toBe(8)
      await act(() => pressable('drawer-search-toggle').props.onPress())
      const dockBottom = () =>
        StyleSheet.flatten(
          renderer.root.find(
            node =>
              node.type === ('View' as never) &&
              StyleSheet.flatten(node.props.style)?.bottom !== undefined
          ).props.style
        ).bottom
      expect(dockBottom()).toBe(8)
      environment.keyboardVisible = false
      await rerender()
      expect(dockBottom()).toBe(environment.safeAreaBottom)
      expect(reservedBottom()).toBe(environment.safeAreaBottom)
      const tabInset = platform === 'ios' ? 91 : 0
      await rerender({ bottomDockOffset: tabInset })
      expect(dockBottom()).toBe(tabInset)
      expect(reservedBottom()).toBe(tabInset)
      await act(() => pressable('drawer-search-toggle').props.onPress())
      expect(reservedBottom()).toBe(tabInset)
    }
  )

  it('opens the Wework sidebar even before a conversation is selected', async () => {
    const { onSettings, pressable } = await render([computer])
    await act(() => pressable('drawer-close').props.onPress())
    expect(sidebarOpen()).toBe(true)
    expect(renderer.root.findByType(WorkbenchSidebar).props.visible).toBe(true)
    await act(() => pressable('workbench-sidebar-settings').props.onPress())
    expect(renderer.root.findByType(WorkbenchSidebar).props.visible).toBe(false)
    expect(renderer.root.findAllByProps({ testID: 'workbench-sidebar' })).toHaveLength(0)
    expect(onSettings).toHaveBeenCalledOnce()
  })

  const edge = () => renderer.root.findByType('KeyboardAvoidingView' as never).props
  const sidebarOpen = () =>
    renderer.root.findAllByProps({ testID: 'workbench-sidebar' }).length === 1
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
    const oldAccount = await dragFromEdge()
    await rerender({ devicePinScope: 'user-b' })
    await act(() => oldAccount.onPanResponderRelease(touch(180), { vx: 0.7 }))
    expect(sidebarOpen()).toBe(false)
    await rerender()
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
        value={{
          active: collaboration ? 'collaboration' : 'home',
          pendingCount: '',
          count: '',
          select: vi.fn(),
          setCount: vi.fn(),
        }}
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
    const itemAt = (index: number) => {
      const { data, getItem } = renderer.root.findByType(VirtualizedList).props
      return getItem(data, index)
    }
    expect(count()).toBe(10003)
    // VirtualizedList shallow-compares items when its render window moves.
    const firstConversation = itemAt(3)
    expect(itemAt(3)).toBe(firstConversation)
    readTitle.mockClear()
    actions.mockClear()
    await rerender({ search: 'match', conversationActions: actions, refreshing: true })
    expect(readTitle).not.toHaveBeenCalled()
    await toggle('section-pinned-toggle')
    expect(count()).toBe(10004)
    expect(itemAt(3)).not.toBe(firstConversation)
    expect(itemAt(4)).toBe(firstConversation)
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
    expect(pressable('conversation-1')).toBeUndefined()
    await toggle('project-Repo')
    const projectKey = JSON.stringify([computer.device_id, workspace.workspacePath])
    const more = 'project-show-more-' + projectKey
    const less = 'project-show-less-' + projectKey
    expect(count()).toBe(11)
    expect(pressable('conversation-5')).toBeDefined()
    // A retained cell must finish revealing even when scrolling skips its next render.
    const enteringRows = renderer.root
      .findAllByType('AnimatedView' as never)
      .map(row => StyleSheet.flatten(row.props.style))
      .filter(style => style?.opacity?.value === 0)
    expect(enteringRows).toHaveLength(5)
    await act(() => renderer.root.findByType(VirtualizedList).props.onScrollBeginDrag())
    for (const style of enteringRows) {
      expect(style.opacity.value).toBe(1)
      expect(style.transform[0].translateY.value).toBe(0)
    }
    expect(pressable('conversation-6')).toBeUndefined()
    expect(pressable(less)).toBeUndefined()
    readTitle.mockClear()
    await rerender({ search: '', currentAddress: conversations[9999]!.address })
    expect(pressable('conversation-9999').props.accessibilityState.selected).toBe(true)
    expect(count()).toBe(12)
    await rerender({ search: '', currentAddress: null })
    expect(pressable('conversation-9999')).toBeUndefined()
    expect(count()).toBe(11)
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

  it('keeps pinned and ordinary projects closed until opened and restores choices after search', async () => {
    const snapshot = (pinned: boolean) => {
      const projects = ['First', 'Second'].map(name => {
        const workspacePath = '/repo/' + name
        const workspace: RuntimeDeviceWorkspace = {
          deviceId: computer.device_id,
          deviceName: computer.name,
          deviceStatus: 'online',
          available: true,
          workspacePath,
          tasks: [{ taskId: name, title: name, runtime: 'codex', workspacePath }],
        }
        if (name === 'First') {
          workspace.tasks.push({
            taskId: 'direct',
            title: 'Direct',
            runtime: 'codex',
            workspacePath,
            pinned: true,
          })
        }
        return {
          project: { key: name, name, pinned: name === 'First' || pinned },
          deviceWorkspaces: [workspace],
        }
      })
      return {
        workspaces: projects.map(projectWork => ({
          projectName: projectWork.project.name,
          projectWork,
          workspace: projectWork.deviceWorkspaces[0]!,
        })),
        conversations: flattenConversations({ projects, chats: [], totalTasks: 3 }),
      }
    }
    const { pressable, rerender } = await render([computer], [], [], snapshot(false))
    const toggle = (id: string) => act(() => pressable(id).props.onPress())
    const section = 'section-pinned-toggle'
    expect(pressable('project-Second')).toBeDefined()
    expect(pressable('conversation-Second')).toBeUndefined()
    await toggle('project-Second')
    expect(pressable('conversation-Second')).toBeDefined()
    await toggle(section)
    expect(pressable('project-First')).toBeDefined()
    expect(pressable('conversation-direct')).toBeDefined()
    expect(pressable('conversation-First')).toBeUndefined()
    await rerender(snapshot(true))
    expect(pressable('project-Second')).toBeDefined()
    expect(pressable('conversation-Second')).toBeDefined()
    await toggle('project-Second')
    for (const expanded of [true, false]) {
      await toggle('project-First')
      await toggle(section)
      expect(pressable('project-First')).toBeUndefined()
      await rerender({ ...snapshot(true), search: 'Second' })
      await toggle(section)
      expect(pressable('project-First')).toBeUndefined()
      expect(pressable('conversation-Second')).toBeDefined()
      await toggle('project-Second')
      await rerender({ ...snapshot(true), search: 'Second' })
      expect(pressable('conversation-Second')).toBeUndefined()
      await rerender(snapshot(true))
      expect(Boolean(pressable('conversation-First'))).toBe(expanded)
      expect(pressable('conversation-Second')).toBeUndefined()
      expect(renderer.root.findAllByProps({ testID: 'conversation-direct' })).toHaveLength(1)
    }
    await rerender(snapshot(false))
    expect(pressable('project-Second')).toBeDefined()
    expect(pressable('conversation-Second')).toBeUndefined()
    await toggle('project-Second')
    expect(pressable('project-Second').props.accessibilityState.expanded).toBe(true)
    await rerender({ devicePinScope: 'another-account' })
    expect(pressable('conversation-Second')).toBeUndefined()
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

  it('keeps the main list uncluttered by hosting device selection inside the sidebar', async () => {
    await render([computer])
    const list = renderer.root.findAll(
      node => node.type === ('View' as never) && node.props.testID === 'conversation-list'
    )[0]!
    expect(
      list.findAll(
        node => node.type === ('View' as never) && node.props.testID === 'device-carousel'
      )
    ).toHaveLength(0)
    expect(renderer.root.findByType(WorkbenchSidebar).props.devices).toEqual([computer])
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

  it('exposes the quick new-project button on the Projects section header and gates it on creatable devices', async () => {
    const onNewProject = vi.fn()
    const { pressable, rerender } = await render([computer], [], [], { onNewProject })
    const quickNew = pressable('section-projects-new-project')
    expect(quickNew.props.disabled).toBe(false)
    await act(() => quickNew.props.onPress())
    expect(onNewProject).toHaveBeenCalledOnce()

    await rerender({ devices: [{ ...computer, status: 'offline' }] })
    expect(pressable('section-projects-new-project').props.disabled).toBe(true)
  })
})
