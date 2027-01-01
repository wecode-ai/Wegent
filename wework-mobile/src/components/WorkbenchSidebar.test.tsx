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
import { Animated, ScrollView } from 'react-native'
import { DRAWER_DOCK_HORIZONTAL_INSET } from '@/domain/drawerLayout'
import type { DeviceInfo } from '@/types/runtime'
const scrollDeviceStrip = vi.hoisted(() => vi.fn())
import React from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WorkspaceContext } from './workspaceContext'
import { MobileWorkbenchTabs } from './MobileWorkbenchTabs'
import { MobileWorkbenchTabs as IosWorkbenchTabs } from './MobileWorkbenchTabs.ios'
import { WorkbenchDrawer } from './WorkbenchDrawer'
import { WorkbenchDockRow } from './WorkbenchGlassControls'
import { WorkbenchSidebar } from './WorkbenchSidebar'
import { WorkbenchAppsScreen } from './WorkbenchTabPages'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const navigation = vi.hoisted(() => ({
  platform: 'ios',
  focused: true,
  viewport: { width: 393, height: 852 },
  backHandlers: new Set<() => boolean>(),
}))
vi.mock('@react-navigation/native', () => ({
  useIsFocused: () => navigation.focused,
  useFocusEffect: (effect: React.EffectCallback) => React.useEffect(effect, [effect]),
}))
vi.mock('react-native-keyboard-controller', () => ({ useKeyboardState: () => false }))
vi.mock('react-native-reanimated', () => ({
  default: { View: 'AnimatedView' },
  FadeInDown: { duration: () => ({}) },
  ReduceMotion: { System: 'system' },
  useAnimatedStyle: (compute: () => unknown) => compute(),
  withSpring: (value: number) => value,
}))
vi.mock('expo-linear-gradient', () => ({ LinearGradient: 'LinearGradient' }))
vi.mock('@expo/vector-icons/Ionicons', () => ({ default: 'Icon' }))
vi.mock('react-native', () => ({
  Animated: {
    Value: class {
      value: number
      constructor(value: number) {
        this.value = value
      }
      setValue(value: number) {
        this.value = value
      }
      stopAnimation() {}
      interpolate() {
        return 0
      }
    },
    spring: vi.fn(() => ({
      start: (cb?: (result: { finished: boolean }) => void) => cb?.({ finished: true }),
      stop: () => {},
    })),
    View: 'AnimatedView',
  },
  BackHandler: {
    addEventListener: (_event: string, handler: () => boolean) => {
      navigation.backHandlers.add(handler)
      return { remove: () => navigation.backHandlers.delete(handler) }
    },
  },
  Image: 'Image',
  Keyboard: { dismiss: vi.fn() },
  Modal: 'Modal',
  PanResponder: { create: (config: unknown) => ({ panHandlers: config }) },
  Platform: {
    get OS() {
      return navigation.platform
    },
  },
  Pressable: 'Pressable',
  ScrollView: ({ ref, ...props }: { ref?: React.Ref<{ scrollTo: typeof scrollDeviceStrip }> }) => {
    React.useImperativeHandle(ref, () => ({ scrollTo: scrollDeviceStrip }))
    return React.createElement('View', props)
  },
  View: 'View',
  ActivityIndicator: 'ActivityIndicator',
  useWindowDimensions: () => navigation.viewport,
  StyleSheet: {
    create: (styles: unknown) => styles,
    hairlineWidth: 1,
    absoluteFillObject: { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0 },
  },
}))
vi.mock('react-native-paper', () => ({
  Portal: ({ children }: { children: React.ReactNode }) => children,
  Text: 'Text',
  useTheme: () => ({ colors: {} }),
}))
vi.mock('react-native-safe-area-context', () => ({
  SafeAreaView: 'SafeAreaView',
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}))
vi.mock('./ConversationMenuNative', () => ({ ConversationMenuNative: 'NativeMenu' }))
vi.mock('./LiquidGlass', () => ({
  LiquidGlassButton: 'LiquidGlassButton',
  LiquidGlassGroup: 'LiquidGlassGroup',
  LiquidGlassSurface: 'LiquidGlassSurface',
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

describe('sidebar connection retry', () => {
  let renderer: ReactTestRenderer
  afterEach(async () => {
    if (renderer) await act(() => renderer.unmount())
    storedPins.clear()
    scrollDeviceStrip.mockClear()
    navigation.platform = 'ios'
    navigation.focused = true
    vi.restoreAllMocks()
  })
  it.each([
    ['ios', IosWorkbenchTabs],
    ['android', MobileWorkbenchTabs],
  ] as const)(
    'switches devices on a Home long press without opening the drawer on %s',
    async (platform, Tabs) => {
      navigation.platform = platform
      const onSelectDevice = vi.fn()
      const onSelectAllDevices = vi.fn()
      const onRefreshDevices = vi.fn(async () => {})
      const devices: DeviceInfo[] = [
        computer,
        { ...computer, id: 12, device_id: 'laptop', execution_target_id: 'laptop', name: 'Laptop' },
        { ...computer, id: 13, device_id: 'away', execution_target_id: 'away', status: 'offline' },
      ]
      const page = (connected = true, scope = 'user-a') => (
        <WorkbenchDrawer
          accountScope={scope}
          devicePinScope={scope}
          userLabel="User"
          devices={connected ? devices : undefined}
          selectedDeviceId={null}
          allDevicesSelected={false}
          onSelectDevice={onSelectDevice}
          onSelectAllDevices={onSelectAllDevices}
          onRefreshDevices={onRefreshDevices}
          onSettings={vi.fn()}
          failures={[]}
          onRetryFailure={vi.fn()}
        >
          <Tabs
            renderHome={() => null}
            renderAssistant={() => null}
            renderApps={bottom => (
              <WorkbenchAppsScreen bottomDockOffset={bottom} onSettings={vi.fn()} />
            )}
          />
        </WorkbenchDrawer>
      )
      await act(() => {
        renderer = create(page())
      })
      const find = (testID: string) => renderer.root.findByProps({ testID }).props
      const tap = (id: string) => act(() => find(id).onPress())
      const home = () => find('workbench-tab-home')
      const hold = () =>
        act(() =>
          home().onLongPress({
            nativeEvent: { pageX: 104, pageY: 820, locationX: 30, locationY: 20 },
          })
        )
      const absent = (testID: string) =>
        expect(renderer.root.findAllByProps({ testID })).toHaveLength(0)
      const appDock = () => {
        const row = renderer.root.findByType(WorkbenchDockRow).findByType(Animated.View)
        const style = Object.assign({}, ...row.props.style.flat())
        return { ...style, opacity: style.opacity.value }
      }
      const expectBottomSheet = () => {
        const { left, right, bottom } = Object.assign({}, ...find('device-picker-sheet').style)
        expect(left).toBe(8)
        expect(right).toBe(left)
        expect(bottom).toBe(8)
        expect(find('device-picker-close').accessibilityLabel).toBe('关闭执行设备选择')
      }
      expect(find('workbench-tab-apps').onLongPress).toBeUndefined()
      expect(find('workbench-tab-assistant').onLongPress).toBeUndefined()
      await tap('workbench-tab-apps')
      const dock = appDock()
      expect(dock.opacity).toBe(1)
      expect(dock.left ?? dock.paddingHorizontal).toBe(DRAWER_DOCK_HORIZONTAL_INSET)
      await hold()
      expectBottomSheet()
      expect(appDock()).toEqual({ ...dock, opacity: 0 })
      absent('workbench-sidebar')
      absent('device-option-away')
      expect(find('device-option-app-record-11').accessibilityState.selected).toBe(true)
      expect(home().accessibilityState.selected).toBe(false)
      if (platform === 'android') {
        await act(() => {
          expect([...navigation.backHandlers].at(-1)?.()).toBe(true)
        })
      } else await tap('device-picker-backdrop')
      absent('device-picker-sheet')
      expect(appDock()).toEqual(dock)
      expect(find('workbench-tab-apps').accessibilityState.selected).toBe(true)
      expect(onSelectDevice).not.toHaveBeenCalled()
      await hold()
      await tap('device-picker-close')
      absent('device-picker-sheet')
      expect(appDock()).toEqual(dock)
      expect(find('workbench-tab-apps').accessibilityState.selected).toBe(true)
      expect(onSelectDevice).not.toHaveBeenCalled()
      expect(onSelectAllDevices).not.toHaveBeenCalled()
      await hold()
      await tap('device-option-laptop')
      expect(onSelectDevice).toHaveBeenCalledExactlyOnceWith('laptop')
      expect(home().accessibilityState.selected).toBe(true)
      absent('device-picker-sheet')
      await hold()
      await tap('device-option-all')
      expect(onSelectAllDevices).toHaveBeenCalledOnce()
      absent('device-picker-sheet')
      expect(onRefreshDevices).not.toHaveBeenCalled()

      await tap('workbench-tab-apps')
      await hold()
      expect(appDock().opacity).toBe(0)
      await act(() => renderer.update(page(false)))
      absent('device-picker-sheet')
      expect(appDock()).toEqual(dock)
      expect(home().accessibilityActions).toBeUndefined()
      // React Native needs the handler through release to suppress the ordinary tap.
      await hold()
      absent('device-picker-sheet')
      expect(find('workbench-tab-apps').accessibilityState.selected).toBe(true)
      await tap('workbench-tab-home')
      expect(home().accessibilityState.selected).toBe(true)
      await act(() => renderer.update(page()))
      absent('device-picker-sheet')
      await hold()
      const pinReads = vi.spyOn(storedPins, 'get')
      await act(() => renderer.update(page(true, 'user-b')))
      absent('device-picker-sheet')
      expect(pinReads).not.toHaveBeenCalled()
      await act(() => home().onAccessibilityAction({ nativeEvent: { actionName: 'switchDevice' } }))
      expectBottomSheet()
      expect(pinReads).toHaveBeenCalledOnce()
      expect(find('device-option-all')).toBeDefined()
      navigation.focused = false
      await act(() => renderer.update(page(true, 'user-b')))
      navigation.focused = true
      await act(() => renderer.update(page(true, 'user-b')))
      absent('device-picker-sheet')
      await tap('workbench-tab-assistant')
      await tap('workbench-tab-home')
      expect(home().accessibilityState.selected).toBe(true)
      absent('device-picker-sheet')
    }
  )
  it('switches the selected workspace, closes the drawer and hides a cleared count', async () => {
    const select = vi.fn()
    const onDismiss = vi.fn()
    const drawer = (
      active: 'home' | 'collaboration' | 'pending',
      count: string,
      pendingCount = ''
    ) => (
      <WorkspaceContext.Provider value={{ active, pendingCount, count, select, setCount: vi.fn() }}>
        <WorkbenchSidebar
          visible
          userLabel="Me"
          failures={[]}
          onSettings={vi.fn()}
          onDismiss={onDismiss}
          onRetryFailure={vi.fn()}
        />
      </WorkspaceContext.Provider>
    )
    await act(() => {
      renderer = create(drawer('home', '3+', '5'))
    })
    const item = (id: string) =>
      renderer.root.findByProps({ testID: 'workbench-sidebar-' + id }).props
    expect(item('collaboration').accessibilityLabel).toContain('3+')
    expect(item('home').accessibilityState.selected).toBe(true)
    await act(() => item('collaboration').onPress())
    expect(onDismiss).toHaveBeenCalledOnce()
    expect(select).toHaveBeenCalledWith('collaboration')
    expect(item('pending').accessibilityLabel).toContain('5')
    await act(() => item('pending').onPress())
    expect(select).toHaveBeenLastCalledWith('pending')
    await act(() => renderer.update(drawer('pending', '3+')))
    expect(item('pending').accessibilityLabel).toBe('待办')
    expect(item('pending').accessibilityState.selected).toBe(true)
    expect(item('collaboration').accessibilityLabel).toContain('3+')
    await act(() => renderer.update(drawer('collaboration', '')))
    expect(item('home').accessibilityState.selected).toBe(false)
    expect(item('collaboration').accessibilityState.selected).toBe(true)
    expect(item('collaboration').accessibilityLabel).toBe('协作')
    await act(() => item('home').onPress())
    expect(select).toHaveBeenLastCalledWith('home')
  })
  it('shows failures only as an alert badge, retries once per tap, and retains access to settings', async () => {
    const props = {
      userLabel: 'User',
      visible: true,
      onDismiss: vi.fn(),
      onSettings: vi.fn(),
      onRetryFailure: vi.fn(async (_failure: unknown) => {}),
      failures: [
        {
          id: 'cloud',
          label: '云端连接',
          error: 'private HTTP exception',
          phoneOwned: false,
          retrying: false,
          retry: vi.fn(),
        },
        {
          id: 'work:phone',
          label: '本机会话列表',
          error: 'private local error',
          phoneOwned: true,
          retrying: false,
          retry: vi.fn(),
        },
      ],
    }
    await act(() => {
      renderer = create(<WorkbenchSidebar {...props} />)
    })
    expect(
      renderer.root.findAllByProps({ testID: 'workbench-sidebar-connection-badge' })
    ).toHaveLength(1)
    expect(JSON.stringify(renderer.toJSON())).not.toContain('private HTTP exception')
    expect(props.onRetryFailure).not.toHaveBeenCalled()
    const menu = () => renderer.root.findByType('NativeMenu' as never)
    expect(menu().props.actions.map((item: { title: string }) => item.title)).toEqual([
      '云端连接',
      '本机会话列表',
    ])
    await act(() => menu().props.onSelect('work:phone'))
    expect(props.onRetryFailure).toHaveBeenCalledWith(props.failures[1])
    expect(props.onRetryFailure).toHaveBeenCalledOnce()
    expect(props.onDismiss).not.toHaveBeenCalled()
    expect(props.onSettings).not.toHaveBeenCalled()
    await act(() =>
      renderer.update(<WorkbenchSidebar {...props} failures={[...props.failures].reverse()} />)
    )
    await act(() => menu().props.onSelect('work:phone'))
    expect(props.onRetryFailure).toHaveBeenLastCalledWith(props.failures[1])
    await act(() =>
      renderer.update(
        <WorkbenchSidebar
          {...props}
          failures={props.failures.map((item, index) => ({ ...item, retrying: index === 1 }))}
        />
      )
    )
    expect(menu().props.actions[0].disabled).toBe(false)
    expect(menu().props.actions[1].disabled).toBe(true)
    expect(renderer.root.findAllByType('ActivityIndicator' as never)).toHaveLength(1)
    await act(() =>
      renderer.root.findByProps({ testID: 'workbench-sidebar-settings' }).props.onPress()
    )
    expect(props.onSettings).toHaveBeenCalledOnce()
    await act(() => renderer.update(<WorkbenchSidebar {...props} failures={[]} />))
    expect(
      renderer.root.findAllByProps({ testID: 'workbench-sidebar-connection-badge' })
    ).toHaveLength(0)
    expect(renderer.root.findAllByProps({ testID: 'workbench-sidebar-avatar' })).toHaveLength(0)
    await act(() =>
      renderer.root.findByProps({ testID: 'workbench-sidebar-settings' }).props.onPress()
    )
    expect(props.onSettings).toHaveBeenCalledTimes(2)
    expect(props.onRetryFailure).toHaveBeenCalledTimes(2)
  })

  it('leaves the opening gesture alone and blocks touches until the closing spring finishes', async () => {
    const props = {
      userLabel: 'User',
      onDismiss: vi.fn(),
      onSettings: vi.fn(),
      failures: [],
      onRetryFailure: vi.fn(),
    }
    const sidebar = (visible: boolean, dragging = false) => (
      <WorkbenchSidebar {...props} visible={visible} dragging={dragging} />
    )
    const layer = () =>
      renderer.root.find(
        node => typeof node.props.onMoveShouldSetPanResponderCapture === 'function'
      )
    await act(() => {
      renderer = create(sidebar(false, true))
    })
    expect(layer().props.pointerEvents).toBe('none')
    for (const reopen of [true, false]) {
      await act(() => renderer.update(sidebar(true)))
      expect(layer().props.pointerEvents).toBe('auto')
      let finish!: () => void
      vi.mocked(Animated.spring).mockReturnValueOnce({
        start: done => {
          finish = () => done?.({ finished: true })
        },
        stop: vi.fn(),
        reset: vi.fn(),
      })
      await act(() => renderer.update(sidebar(false)))
      expect(layer().props.pointerEvents).toBe('box-only')
      if (!reopen) await act(() => finish())
    }
    expect(renderer.toJSON()).toBeNull()
  })

  it('lists execution devices in the sidebar and closes after switching devices', async () => {
    const onSelectDevice = vi.fn()
    const onSelectAllDevices = vi.fn()
    const onDismiss = vi.fn()
    const devices = [
      {
        id: 1,
        device_id: 'app-record-1',
        name: 'local-device app',
        status: 'online' as const,
        device_type: 'app' as const,
        bind_shell: 'claudecode' as const,
      },
      {
        id: 2,
        device_id: 'cloud-2',
        name: 'example-executor-long-name',
        status: 'online' as const,
        device_type: 'cloud' as const,
        bind_shell: 'claudecode' as const,
      },
    ]
    await act(() => {
      renderer = create(
        <WorkbenchSidebar
          allDevicesSelected={false}
          devicePinScope="user-a"
          devices={devices}
          failures={[]}
          onDismiss={onDismiss}
          onRetryFailure={vi.fn(async () => {})}
          onSelectAllDevices={onSelectAllDevices}
          onSelectDevice={onSelectDevice}
          onSettings={vi.fn()}
          selectedDeviceId="app-record-1"
          userLabel="User"
          visible
        />
      )
    })
    await act(() => renderer.root.findByProps({ testID: 'device-picker-trigger' }).props.onPress())
    expect(renderer.root.findAllByProps({ testID: 'device-picker-close' })).toHaveLength(0)
    await act(() => renderer.root.findByProps({ testID: 'device-option-cloud-2' }).props.onPress())
    expect(onSelectDevice).toHaveBeenCalledWith('cloud-2')
    expect(onDismiss).toHaveBeenCalledTimes(1)
    await act(() => renderer.root.findByProps({ testID: 'device-picker-trigger' }).props.onPress())
    const all = renderer.root.findByProps({ testID: 'device-option-all' })
    expect(all.props.accessibilityLabel).toBe('显示所有设备任务')
    await act(() => all.props.onPress())
    expect(onSelectAllDevices).toHaveBeenCalledOnce()
    expect(onDismiss).toHaveBeenCalledTimes(2)
    const layer = renderer.root.findAll(
      node => typeof node.props.onMoveShouldSetPanResponderCapture === 'function'
    )[0]!
    expect(layer.props.onMoveShouldSetPanResponderCapture({}, { dx: -30, dy: 4 })).toBe(true)
    expect(layer.props.onMoveShouldSetPanResponderCapture({}, { dx: 30, dy: 4 })).toBe(false)
    await act(() => {
      layer.props.onPanResponderGrant({}, { dx: -14, dy: 0 })
      layer.props.onPanResponderMove({}, { dx: -130, dy: 2 })
      layer.props.onPanResponderRelease({}, { dx: -130, dy: 2, vx: -0.4 })
    })
    expect(onDismiss).toHaveBeenCalledTimes(3)
  })

  async function render(devices: DeviceInfo[], selectedDeviceId = computer.device_id) {
    const onSelectDevice = vi.fn()
    const element = (
      <WorkbenchSidebar
        visible
        devicePinScope="user-a"
        userLabel="User"
        devices={devices}
        selectedDeviceId={selectedDeviceId}
        onSelectDevice={onSelectDevice}
        onSelectAllDevices={vi.fn()}
        failures={[]}
        onRetryFailure={vi.fn()}
        onDismiss={vi.fn()}
        onSettings={vi.fn()}
      />
    )
    await act(() => {
      renderer = create(element)
    })
    const pressable = (testID: string) => renderer.root.findByProps({ testID })
    await act(() => pressable('device-picker-trigger').props.onPress())
    const rerender = (patch: Partial<React.ComponentProps<typeof WorkbenchSidebar>> = {}) =>
      act(() => renderer.update(React.cloneElement(element, patch)))
    return { onSelectDevice, pressable, rerender }
  }
  it('retains pending pins across a disconnect and serializes the next selection', async () => {
    const gate = Promise.withResolvers<void>()
    delayedWrite.mockReturnValueOnce(gate.promise)
    const { pressable, rerender } = await render([computer, { ...computer, device_id: 'b' }])
    await act(async () => {
      pressable('device-pin-b').props.onPress()
    })
    await rerender({ devices: undefined })
    await rerender()
    expect(pressable('device-pin-b').props.accessibilityState.selected).toBe(true)
    await act(async () => {
      pressable('device-pin-app-record-11').props.onPress()
    })
    await act(async () => gate.resolve())
    await rerender({ devices: undefined })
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
    await rerender()
    expect(order()).toEqual(pinned)
    await pin('c')
    expect(order()).toEqual([
      'device-option-all',
      'device-option-b',
      'device-option-app-record-11',
      'device-option-c',
    ])
  })

  it('reveals the restored device on opening and leaves deliberate vertical browsing alone', async () => {
    const other = { ...computer, id: 12, device_id: 'app-record-12' }
    const { pressable, rerender } = await render([computer, other], other.device_id)
    const strip = () =>
      renderer.root.findByProps({ testID: 'device-picker-sheet' }).findByType(ScrollView)
    const layout = (y: number, height: number) => ({ nativeEvent: { layout: { y, height } } })
    await act(() => pressable('device-pill-app-record-12').props.onLayout(layout(352, 144)))
    expect(scrollDeviceStrip).not.toHaveBeenCalled()
    await act(() => strip().props.onLayout(layout(0, 320)))
    expect(scrollDeviceStrip).toHaveBeenCalledExactlyOnceWith({ y: 176, animated: false })
    await act(() => strip().props.onScrollBeginDrag())
    await act(() => pressable('device-pill-app-record-12').props.onLayout(layout(360, 144)))
    expect(scrollDeviceStrip).toHaveBeenCalledTimes(1)
    expect(strip().findAllByProps({ testID: 'device-option-all' })).toHaveLength(0)
    await rerender({ allDevicesSelected: true })
    expect(pressable('device-option-all').props.accessibilityState.selected).toBe(true)
    expect(scrollDeviceStrip).toHaveBeenCalledTimes(1)
  })
})
