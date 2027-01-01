import { useIsFocused } from '@react-navigation/native'
import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from 'react'
import { Animated, Keyboard, StyleSheet, useWindowDimensions, View } from 'react-native'
import { onlineDevicesFirst, selectedOnlineDeviceId } from '@/domain/deviceOrdering'
import { sidebarDrawerWidth } from '@/domain/drawerLayout'
import { leftEdgeSwipe } from './leftEdgeSwipe'
import { WorkbenchSidebar } from './WorkbenchSidebar'
import { DrawerContext, type DevicePickerRequest } from './workspaceContext'

type Props = Omit<
  ComponentProps<typeof WorkbenchSidebar>,
  | 'visible'
  | 'dragging'
  | 'deviceShortcut'
  | 'progress'
  | 'releaseVelocityRef'
  | 'onDismiss'
  | 'onClosed'
  | 'onRefreshDevices'
  | 'refreshingDevices'
> & {
  onOpen?: () => void
  accountScope: string
  children: ReactNode
  onRefreshDevices?: () => Promise<unknown>
}

type Phase = 'closed' | 'dragging' | 'open' | 'closing'

// Keep one gesture and spring above the workspaces. The native screens below
// attach the shared responder only when they own the left edge.
export function WorkbenchDrawer({
  children,
  onOpen,
  accountScope,
  devices,
  selectedDeviceId = null,
  allDevicesSelected,
  onRefreshDevices,
  ...sidebar
}: Props) {
  const focused = useIsFocused()
  const { width } = useWindowDimensions()
  const panelWidth = sidebarDrawerWidth(width)
  const [progress] = useState(() => new Animated.Value(0))
  const releaseVelocity = useRef(0)
  const dragging = useRef(false)
  const [phase, setPhase] = useState<Phase>('closed')
  const [picker, setPicker] = useState<
    (DevicePickerRequest & { scope: string; width: number }) | null
  >(null)
  // Keep the drawer context stable when only the glass dock needs to disappear.
  const [dockOpacity] = useState(() => new Animated.Value(1))
  useLayoutEffect(() => {
    dockOpacity.setValue(picker ? 0 : 1)
  }, [dockOpacity, picker])
  const canPick = Boolean(
    devices && sidebar.devicePinScope && sidebar.onSelectDevice && sidebar.onSelectAllDevices
  )
  const openPicker = useCallback(
    (request: DevicePickerRequest) => {
      Keyboard.dismiss()
      setPicker({ ...request, scope: accountScope, width })
    },
    [accountScope, width]
  )
  const dismissPicker = useCallback(() => setPicker(null), [])
  // Discard the shortcut before a different account can mount its pin store.
  if (
    picker &&
    (!focused ||
      !canPick ||
      phase !== 'closed' ||
      picker.scope !== accountScope ||
      picker.width !== width)
  ) {
    setPicker(null)
  }
  const close = useCallback(() => setPhase(old => (old === 'closed' ? old : 'closing')), [])
  const closed = useCallback(() => setPhase('closed'), [])
  const open = useCallback(() => {
    Keyboard.dismiss()
    setPhase('open')
    onOpen?.()
  }, [onOpen])
  const panHandlers = useMemo(
    () =>
      leftEdgeSwipe({
        width,
        begin: () => {
          dragging.current = true
          progress.stopAnimation()
          setPhase('dragging')
        },
        move: distance => {
          if (dragging.current) progress.setValue(Math.min(1, distance / panelWidth))
        },
        finish: (completed, velocity) => {
          if (!dragging.current) return
          dragging.current = false
          releaseVelocity.current = completed
            ? Math.max(0, velocity) * 2.5
            : Math.min(0, velocity) * 2
          if (completed) open()
          else close()
        },
      }),
    [width, panelWidth, progress, open, close]
  )
  const translateX = useMemo(
    () =>
      progress.interpolate({ inputRange: [0, 1], outputRange: [0, Math.round(panelWidth * 0.28)] }),
    [progress, panelWidth]
  )
  useLayoutEffect(() => {
    progress.setValue(0)
    dragging.current = false
    releaseVelocity.current = 0
    setPhase('closed')
  }, [accountScope, focused, progress])

  const [showAllDevices, setShowAllDevices] = useState(false)
  const [refreshingDevices, setRefreshingDevices] = useState(false)
  const pending = useRef<object | null>(null)
  useLayoutEffect(() => {
    pending.current = null
    setRefreshingDevices(false)
    setShowAllDevices(false)
  }, [accountScope])
  const refresh = useCallback(async () => {
    if (!onRefreshDevices || pending.current) return
    const request = {}
    pending.current = request
    setRefreshingDevices(true)
    try {
      await onRefreshDevices()
    } catch {
      // Discovery records its own source-specific retry in the sidebar.
    } finally {
      if (pending.current === request) {
        pending.current = null
        setRefreshingDevices(false)
      }
    }
  }, [onRefreshDevices])
  const drawer = useMemo(
    () => ({
      open,
      openDevicePicker: canPick ? openPicker : undefined,
      dockOpacity,
      panHandlers,
      showAllDevices,
      toggleOfflineDevices: () => setShowAllDevices(current => !current),
      refreshingDevices,
      refreshDevices: onRefreshDevices && refresh,
    }),
    [
      open,
      canPick,
      openPicker,
      dockOpacity,
      panHandlers,
      showAllDevices,
      refreshingDevices,
      onRefreshDevices,
      refresh,
    ]
  )
  const displayed = useMemo(
    () =>
      devices &&
      (showAllDevices
        ? onlineDevicesFirst(devices)
        : devices.filter(device => device.status !== 'offline')),
    [devices, showAllDevices]
  )
  const selected = useMemo(
    () =>
      !devices || allDevicesSelected ? null : selectedOnlineDeviceId(devices, selectedDeviceId),
    [devices, selectedDeviceId, allDevicesSelected]
  )

  const visible = focused && (phase !== 'closed' || !!picker)
  return (
    <DrawerContext.Provider value={drawer}>
      <View style={styles.page}>
        <Animated.View
          style={[styles.page, { transform: [{ translateX }] }]}
          accessibilityElementsHidden={visible}
          importantForAccessibility={visible ? 'no-hide-descendants' : 'auto'}
        >
          {children}
        </Animated.View>
        {focused && (
          <WorkbenchSidebar
            key={accountScope}
            {...sidebar}
            deviceShortcut={picker && { ...picker, onDismiss: dismissPicker }}
            devices={displayed}
            selectedDeviceId={selected}
            allDevicesSelected={allDevicesSelected}
            refreshingDevices={refreshingDevices}
            onRefreshDevices={drawer.refreshDevices}
            onDismiss={close}
            onClosed={closed}
            visible={phase === 'open'}
            dragging={phase === 'dragging'}
            progress={progress}
            releaseVelocityRef={releaseVelocity}
          />
        )}
      </View>
    </DrawerContext.Provider>
  )
}

const styles = StyleSheet.create({ page: { flex: 1 } })
