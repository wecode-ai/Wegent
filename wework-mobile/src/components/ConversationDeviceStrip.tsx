import Ionicons from '@expo/vector-icons/Ionicons'
import { memo, useCallback, useMemo, useRef } from 'react'
import {
  Pressable,
  ScrollView,
  StyleSheet,
  useWindowDimensions,
  View,
  type LayoutChangeEvent,
} from 'react-native'
import { ActivityIndicator, Text, useTheme } from 'react-native-paper'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { DRAWER_DOCK_HORIZONTAL_INSET } from '@/domain/drawerLayout'
import { useDevicePins } from '@/hooks/useDevicePins'
import { mobileTokens } from '@/mobileTokens'
import { isPhoneLocalDeviceId } from '@/services/localRuntime'
import type { DeviceInfo } from '@/types/runtime'
import { LiquidGlassSurface } from './LiquidGlass'

export type DevicePickerAnchor = { x: number; y: number } | { x: 'center'; y?: number }

interface ConversationDeviceTriggerProps {
  devices: DeviceInfo[]
  selectedDeviceId: string | null
  allDevicesSelected: boolean
  onPress: () => void
}

interface ConversationDeviceStripProps {
  pinScope: string
  anchor?: DevicePickerAnchor | null
  devices: DeviceInfo[]
  selectedDeviceId: string | null
  allDevicesSelected: boolean
  onSelectDevice: (deviceId: string) => void
  onSelectAllDevices: () => void
  onSelected: () => void
  onDismiss: () => void
  onRefreshDevices?: () => Promise<void>
  refreshingDevices?: boolean
}

const POPOVER_GAP = 10
const POPOVER_EDGE_INSET = 16
const POPOVER_MAX_WIDTH = 304
const POPOVER_MAX_HEIGHT = 360

function deviceIcon(device: DeviceInfo): keyof typeof Ionicons.glyphMap {
  if (isPhoneLocalDeviceId(device.device_id)) return 'phone-portrait-outline'
  if (device.device_type === 'cloud') return 'cloud-outline'
  return 'desktop-outline'
}

function deviceKindLabel(device: DeviceInfo): string {
  const status = device.status !== 'offline' ? '在线' : '离线'
  if (isPhoneLocalDeviceId(device.device_id)) return `${status} · 本机`
  if (device.device_type === 'cloud') return `${status} · 云端`
  return `${status} · 桌面端`
}

export const ConversationDeviceTrigger = memo(function ConversationDeviceTrigger({
  devices,
  selectedDeviceId,
  allDevicesSelected,
  onPress,
}: ConversationDeviceTriggerProps) {
  const { colors, dark } = useTheme()
  const tokens = mobileTokens(dark)
  const activeDevice = useMemo(
    () => (allDevicesSelected ? null : devices.find(item => item.device_id === selectedDeviceId)),
    [allDevicesSelected, devices, selectedDeviceId]
  )
  const onlineCount = useMemo(
    () => devices.filter(device => device.status !== 'offline').length,
    [devices]
  )
  const label = allDevicesSelected ? '全部设备' : (activeDevice?.name ?? '全部设备')
  const online = activeDevice ? activeDevice.status !== 'offline' : onlineCount > 0
  const iconName: keyof typeof Ionicons.glyphMap = activeDevice
    ? deviceIcon(activeDevice)
    : 'desktop-outline'

  return (
    <Pressable
      accessibilityLabel={`当前执行设备：${label}，点击切换`}
      accessibilityRole="button"
      onPress={onPress}
      style={({ pressed }) => [styles.triggerWrap, pressed && styles.pressed]}
      testID="device-picker-trigger"
    >
      <LiquidGlassSurface
        colorScheme={dark ? 'dark' : 'light'}
        fallbackStyle={{
          backgroundColor: colors.surface,
          borderColor: colors.outlineVariant,
        }}
        glassEffectStyle="regular"
        isInteractive
        style={styles.triggerPill}
      >
        <View style={styles.triggerIconWrap}>
          <Ionicons color={colors.onSurface} name={iconName} size={18} />
          <View
            style={[
              styles.triggerStatusDot,
              {
                backgroundColor: online ? tokens.onlineDot : colors.outline,
                borderColor: tokens.cardSurface,
              },
            ]}
          />
        </View>
        <Text numberOfLines={1} style={[styles.triggerLabel, { color: colors.onSurface }]}>
          {label}
        </Text>
        <Ionicons color={colors.onSurfaceVariant} name="chevron-expand" size={16} />
      </LiquidGlassSurface>
    </Pressable>
  )
})

export const ConversationDeviceStrip = memo(function ConversationDeviceStrip({
  pinScope,
  anchor = null,
  devices,
  selectedDeviceId,
  allDevicesSelected,
  onSelectDevice,
  onSelectAllDevices,
  onSelected,
  onDismiss,
  onRefreshDevices,
  refreshingDevices = false,
}: ConversationDeviceStripProps) {
  const { colors, dark } = useTheme()
  const tokens = mobileTokens(dark)
  const insets = useSafeAreaInsets()
  const { width: windowWidth, height: windowHeight } = useWindowDimensions()
  const selected = allDevicesSelected ? null : (selectedDeviceId ?? undefined)
  const selectDevice = useCallback(
    (id: string) => {
      onDismiss()
      onSelectDevice(id)
      onSelected()
    },
    [onDismiss, onSelectDevice, onSelected]
  )
  const onlineCount = useMemo(
    () => devices.filter(device => device.status !== 'offline').length,
    [devices]
  )

  const { pins, toggle, disabled } = useDevicePins(pinScope)
  const byId = useMemo(() => new Map(devices.map(device => [device.device_id, device])), [devices])
  const orderedDevices = useMemo(() => {
    if (!pins?.size) return devices
    const ordered: DeviceInfo[] = []
    for (const id of pins) {
      const device = byId.get(id)
      if (device) ordered.push(device)
    }
    return ordered.concat(devices.filter(device => !pins.has(device.device_id)))
  }, [byId, devices, pins])
  const scroll = useRef<ScrollView>(null)
  const viewport = useRef({ height: 0, selectedBottom: 0, browsing: false })
  const revealSelection = useCallback(() => {
    const { height, selectedBottom, browsing } = viewport.current
    if (!browsing && height && selectedBottom > height) {
      scroll.current?.scrollTo({ y: selectedBottom - height, animated: false })
    }
  }, [])
  const trackSelection = useCallback(
    (event: LayoutChangeEvent) => {
      const { y, height } = event.nativeEvent.layout
      viewport.current.selectedBottom = y + height
      revealSelection()
    },
    [revealSelection]
  )
  const togglePin = useCallback(
    (id: string) => {
      viewport.current.browsing = true
      return toggle?.(id)
    },
    [toggle]
  )

  const { x = POPOVER_EDGE_INSET, y = 0 } = anchor ?? {}
  const popoverWidth =
    x === 'center'
      ? windowWidth - DRAWER_DOCK_HORIZONTAL_INSET * 2
      : Math.min(POPOVER_MAX_WIDTH, Math.max(220, windowWidth - POPOVER_EDGE_INSET * 2))
  const left =
    x === 'center'
      ? DRAWER_DOCK_HORIZONTAL_INSET
      : Math.max(POPOVER_EDGE_INSET, Math.min(x, windowWidth - popoverWidth - POPOVER_EDGE_INSET))
  const bottom =
    y > 0
      ? Math.max(insets.bottom + 16, windowHeight - y + POPOVER_GAP)
      : Math.max(insets.bottom, 16) + 64
  const maxHeight = Math.max(
    180,
    Math.min(POPOVER_MAX_HEIGHT, windowHeight - bottom - insets.top - 24)
  )
  const selectedRowBg = dark ? 'rgba(255, 255, 255, 0.14)' : 'rgba(15, 23, 42, 0.08)'

  return (
    <View style={styles.overlayLayer} testID="device-carousel" onAccessibilityEscape={onDismiss}>
      <Pressable
        accessibilityLabel="关闭执行设备选择"
        accessibilityRole="button"
        onPress={onDismiss}
        style={[
          styles.backdrop,
          { backgroundColor: dark ? 'rgba(0, 0, 0, 0.24)' : 'rgba(15, 23, 42, 0.04)' },
        ]}
        testID="device-picker-backdrop"
      />
      <View
        accessibilityViewIsModal
        style={[
          styles.popoverPositioner,
          {
            left,
            bottom,
            width: popoverWidth,
            maxHeight,
          },
        ]}
        testID="device-picker-sheet"
      >
        <LiquidGlassSurface
          colorScheme={dark ? 'dark' : 'light'}
          fallbackStyle={{
            backgroundColor: dark ? 'rgba(28, 29, 34, 0.96)' : 'rgba(255, 255, 255, 0.96)',
            borderColor: dark ? 'rgba(255, 255, 255, 0.14)' : 'rgba(15, 23, 42, 0.08)',
          }}
          glassEffectStyle="regular"
          isInteractive
          style={[styles.glassMenu, { maxHeight }]}
        >
          <View style={styles.menuHeader}>
            <Text style={[styles.menuHeaderLabel, { color: colors.onSurfaceVariant }]}>
              {onlineCount > 0 ? `执行设备 · ${onlineCount} 台在线` : '执行设备 · 暂无在线'}
            </Text>
            {onRefreshDevices ? (
              <Pressable
                accessibilityLabel="刷新设备列表"
                accessibilityRole="button"
                disabled={refreshingDevices}
                hitSlop={8}
                onPress={() => void onRefreshDevices()}
                style={({ pressed }) => [
                  styles.refreshChip,
                  { backgroundColor: selectedRowBg },
                  pressed && styles.pressed,
                  refreshingDevices && styles.optionDisabled,
                ]}
                testID="device-picker-refresh"
              >
                {refreshingDevices ? (
                  <ActivityIndicator size={11} color={colors.onSurfaceVariant} />
                ) : (
                  <Ionicons color={colors.onSurfaceVariant} name="refresh-outline" size={13} />
                )}
                <Text style={[styles.refreshText, { color: colors.onSurfaceVariant }]}>刷新</Text>
              </Pressable>
            ) : null}
          </View>

          <View style={styles.allDevices}>
            <Pressable
              accessibilityLabel="显示所有设备任务"
              accessibilityRole="button"
              accessibilityState={{ selected: allDevicesSelected }}
              onPress={() => {
                onDismiss()
                onSelectAllDevices()
                onSelected()
              }}
              style={({ pressed }) => [
                styles.optionRow,
                allDevicesSelected && { backgroundColor: selectedRowBg },
                pressed && { backgroundColor: tokens.rowHighlight },
              ]}
              testID="device-option-all"
            >
              <View style={styles.optionIconSlot}>
                <Ionicons color={colors.onSurface} name="albums-outline" size={19} />
              </View>
              <View style={styles.optionCopy}>
                <Text
                  numberOfLines={1}
                  style={[
                    styles.optionTitle,
                    { color: colors.onSurface },
                    allDevicesSelected && styles.optionTitleSelected,
                  ]}
                >
                  全部设备
                </Text>
                <Text
                  numberOfLines={1}
                  style={[styles.optionSubtitle, { color: colors.onSurfaceVariant }]}
                >
                  查看所有在线设备
                </Text>
              </View>
              {allDevicesSelected ? (
                <Ionicons color={colors.onSurface} name="checkmark" size={18} />
              ) : null}
            </Pressable>

            {devices.length > 0 ? (
              <View style={[styles.divider, { backgroundColor: tokens.separator }]} />
            ) : null}
          </View>

          <ScrollView
            ref={scroll}
            onScrollBeginDrag={() => {
              viewport.current.browsing = true
            }}
            onLayout={event => {
              viewport.current.height = event.nativeEvent.layout.height
              revealSelection()
            }}
            bounces={false}
            contentContainerStyle={styles.menuContent}
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator={false}
            style={styles.deviceList}
          >
            {orderedDevices.map(device => (
              <DeviceOption
                key={device.device_id}
                device={device}
                selectedRowBg={selectedRowBg}
                isSelected={device.device_id === selected}
                pinned={pins?.has(device.device_id) ?? false}
                disabled={disabled}
                togglePin={togglePin}
                trackSelection={trackSelection}
                onSelectDevice={selectDevice}
              />
            ))}
          </ScrollView>
        </LiquidGlassSurface>
      </View>
    </View>
  )
})

const DeviceOption = memo(function DeviceOption({
  device,
  selectedRowBg,
  isSelected,
  pinned,
  disabled,
  togglePin,
  trackSelection,
  onSelectDevice,
}: {
  device: DeviceInfo
  selectedRowBg: string
  isSelected: boolean
  pinned: boolean
  disabled: boolean
  togglePin: (id: string) => void
  trackSelection: (event: LayoutChangeEvent) => void
  onSelectDevice: (id: string) => void
}) {
  const { colors, dark } = useTheme()
  const tokens = mobileTokens(dark)
  const online = device.status !== 'offline'
  return (
    <View
      style={styles.deviceRow}
      testID={`device-pill-${device.device_id}`}
      onLayout={isSelected ? trackSelection : undefined}
    >
      <Pressable
        accessibilityLabel={device.name}
        accessibilityRole="button"
        accessibilityState={{ selected: isSelected, disabled: !online }}
        disabled={!online}
        onPress={() => onSelectDevice(device.device_id)}
        style={({ pressed }) => [
          styles.optionRow,
          styles.deviceOption,
          isSelected && { backgroundColor: selectedRowBg },
          !online && styles.optionDisabled,
          pressed && { backgroundColor: tokens.rowHighlight },
        ]}
        testID={`device-option-${device.device_id}`}
      >
        <View style={styles.optionIconSlot}>
          <Ionicons color={colors.onSurface} name={deviceIcon(device)} size={19} />
          <View
            style={[
              styles.optionStatusDot,
              {
                backgroundColor: online ? tokens.onlineDot : colors.outline,
                borderColor: tokens.cardSurface,
              },
            ]}
          />
        </View>
        <View style={styles.optionCopy}>
          <Text
            style={[
              styles.optionTitle,
              { color: colors.onSurface },
              isSelected && styles.optionTitleSelected,
            ]}
          >
            {device.name}
          </Text>
          <Text
            numberOfLines={1}
            style={[styles.optionSubtitle, { color: colors.onSurfaceVariant }]}
          >
            {deviceKindLabel(device)}
          </Text>
        </View>
        {isSelected ? <Ionicons color={colors.onSurface} name="checkmark" size={18} /> : null}
      </Pressable>
      <Pressable
        accessibilityLabel={`${pinned ? '取消置顶' : '置顶'}设备 ${device.name}`}
        accessibilityRole="button"
        accessibilityState={{ disabled, selected: pinned }}
        disabled={disabled}
        onPress={() => togglePin(device.device_id)}
        style={({ pressed }) => [styles.pin, pressed && styles.pressed]}
        testID={`device-pin-${device.device_id}`}
      >
        <Ionicons
          name={pinned ? 'pin' : 'pin-outline'}
          size={18}
          color={pinned ? colors.primary : colors.onSurfaceVariant}
        />
      </Pressable>
    </View>
  )
})

const styles = StyleSheet.create({
  triggerWrap: {
    alignSelf: 'flex-start',
    maxWidth: '100%',
  },
  triggerPill: {
    height: 44,
    borderRadius: 22,
    paddingHorizontal: 13,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  triggerIconWrap: {
    width: 22,
    height: 22,
    alignItems: 'center',
    justifyContent: 'center',
  },
  triggerStatusDot: {
    position: 'absolute',
    top: -1,
    right: -2,
    width: 8,
    height: 8,
    borderRadius: 4,
    borderWidth: 1.5,
  },
  triggerLabel: {
    fontSize: 15,
    fontWeight: '600',
    letterSpacing: -0.2,
    flexShrink: 1,
  },
  overlayLayer: {
    position: 'absolute',
    inset: 0,
    zIndex: 20,
  },
  backdrop: {
    position: 'absolute',
    inset: 0,
  },
  popoverPositioner: {
    position: 'absolute',
    borderRadius: 24,
  },
  glassMenu: {
    borderRadius: 24,
    overflow: 'hidden',
  },
  menuHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingLeft: 14,
    paddingRight: 10,
    paddingTop: 11,
    paddingBottom: 6,
  },
  menuHeaderLabel: {
    fontSize: 12,
    fontWeight: '600',
    letterSpacing: 0.1,
  },
  refreshChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 10,
  },
  refreshText: {
    fontSize: 11.5,
    fontWeight: '600',
  },
  allDevices: { paddingHorizontal: 8 },
  deviceList: { flexGrow: 0, flexShrink: 1 },
  menuContent: {
    paddingHorizontal: 8,
    paddingBottom: 8,
    gap: 2,
  },
  divider: {
    height: StyleSheet.hairlineWidth,
    marginHorizontal: 10,
    marginVertical: 4,
  },
  deviceRow: { flexDirection: 'row', alignItems: 'center' },
  deviceOption: { flex: 1 },
  pin: { width: 48, height: 48, alignItems: 'center', justifyContent: 'center' },
  optionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 11,
    borderRadius: 14,
    paddingHorizontal: 10,
    paddingVertical: 9,
    minHeight: 50,
  },
  optionDisabled: {
    opacity: 0.45,
  },
  optionIconSlot: {
    width: 24,
    height: 24,
    alignItems: 'center',
    justifyContent: 'center',
  },
  optionStatusDot: {
    position: 'absolute',
    top: -1,
    right: -2,
    width: 7.5,
    height: 7.5,
    borderRadius: 4,
    borderWidth: 1.5,
  },
  optionCopy: {
    flex: 1,
    gap: 1,
  },
  optionTitle: {
    fontSize: 15,
    lineHeight: 20,
    fontWeight: '500',
    letterSpacing: -0.2,
  },
  optionTitleSelected: {
    fontWeight: '600',
  },
  optionSubtitle: {
    fontSize: 12,
    lineHeight: 16,
  },
  pressed: { opacity: 0.68 },
})
