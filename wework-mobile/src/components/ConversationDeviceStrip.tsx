import { useDevicePins } from '@/hooks/useDevicePins'
import Ionicons from '@expo/vector-icons/Ionicons'
import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Pressable, ScrollView, StyleSheet, View, type LayoutRectangle } from 'react-native'
import { Text, useTheme, type MD3Theme } from 'react-native-paper'
import type { DeviceInfo } from '@/types/runtime'

interface ConversationDeviceStripProps {
  pinScope: string
  active: boolean
  devices: DeviceInfo[]
  selectedDeviceId: string | null
  allDevicesSelected: boolean
  onSelectDevice: (deviceId: string) => void
  onSelectAllDevices: () => void
}

export const ConversationDeviceStrip = memo(function ConversationDeviceStrip({
  active,
  pinScope,
  devices,
  selectedDeviceId,
  allDevicesSelected,
  onSelectDevice,
  onSelectAllDevices,
}: ConversationDeviceStripProps) {
  const { colors } = useTheme()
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
  const styles = useMemo(() => createStyles(colors), [colors])
  const scroll = useRef<ScrollView>(null)
  const geometry = useRef({ offset: 0, contentWidth: 0 })
  const frames = useRef(new Map<string | null, Pick<LayoutRectangle, 'x' | 'width'>>())
  const [viewportWidth, setViewportWidth] = useState(0)
  const selected = allDevicesSelected ? null : (selectedDeviceId ?? undefined)

  const revealSelection = useCallback(() => {
    if (!active || selected === undefined || viewportWidth <= 0) return
    const frame = frames.current.get(selected)
    if (!frame) return
    const { offset, contentWidth } = geometry.current
    const end = frame.x + frame.width
    if (contentWidth <= viewportWidth || end > contentWidth) return

    // Match the PC tab strip's nearest-edge alignment for an obscured selection.
    const current = Math.max(0, Math.min(offset, contentWidth - viewportWidth))
    const start = Math.max(0, frame.x)
    const next =
      start < current || frame.width > viewportWidth
        ? start
        : Math.max(current, end - viewportWidth)
    if (Math.abs(next - current) < 1) return
    scroll.current?.scrollTo({ x: next, animated: false })
    geometry.current.offset = next
  }, [active, selected, viewportWidth])

  useLayoutEffect(revealSelection, [revealSelection])

  const recordFrame = useCallback(
    (id: string | null, { x, width }: LayoutRectangle) => {
      const previous = frames.current.get(id)
      if (previous?.x === x && previous.width === width) return
      frames.current.set(id, { x, width })
      if (id === selected) revealSelection()
    },
    [selected, revealSelection]
  )

  return (
    <ScrollView
      contentContainerStyle={styles.strip}
      horizontal
      keyboardShouldPersistTaps="handled"
      onContentSizeChange={width => {
        if (geometry.current.contentWidth === width) return
        geometry.current.contentWidth = width
        revealSelection()
      }}
      onLayout={event => setViewportWidth(event.nativeEvent.layout.width)}
      onScroll={event => {
        geometry.current.offset = event.nativeEvent.contentOffset.x
      }}
      ref={scroll}
      scrollEventThrottle={16}
      showsHorizontalScrollIndicator={false}
      style={styles.scroller}
      testID="device-carousel"
    >
      <Pressable
        accessibilityLabel="显示所有设备任务"
        accessibilityRole="button"
        accessibilityState={{ selected: allDevicesSelected }}
        onLayout={event => recordFrame(null, event.nativeEvent.layout)}
        onPress={onSelectAllDevices}
        style={[styles.allPill, allDevicesSelected && styles.selectedPill]}
        testID="device-option-all"
      >
        <Text style={[styles.deviceText, allDevicesSelected && styles.selectedText]}>全部</Text>
      </Pressable>
      {orderedDevices.map(device => (
        <DevicePill
          key={device.device_id}
          device={device}
          pinned={pins?.has(device.device_id) ?? false}
          disabled={disabled}
          toggle={toggle}
          isSelected={device.device_id === selected}
          viewportWidth={viewportWidth}
          recordFrame={recordFrame}
          onSelectDevice={onSelectDevice}
          styles={styles}
        />
      ))}
    </ScrollView>
  )
})

const DevicePill = memo(function DevicePill({
  device,
  pinned,
  disabled,
  toggle,
  isSelected,
  viewportWidth,
  recordFrame,
  onSelectDevice,
  styles,
}: {
  device: DeviceInfo
  pinned: boolean
  disabled: boolean
  toggle: ((id: string) => void) | undefined
  isSelected: boolean
  viewportWidth: number
  recordFrame: (id: string, rect: LayoutRectangle) => void
  onSelectDevice: (id: string) => void
  styles: ReturnType<typeof createStyles>
}) {
  const { colors } = useTheme()
  const online = device.status !== 'offline'
  return (
    <View
      testID={`device-pill-${device.device_id}`}
      onLayout={event => recordFrame(device.device_id, event.nativeEvent.layout)}
      style={[
        styles.devicePill,
        viewportWidth > 0 && { maxWidth: Math.min(280, viewportWidth) },
        isSelected && styles.selectedPill,
      ]}
    >
      <Pressable
        accessibilityLabel={device.name}
        accessibilityRole="button"
        accessibilityState={{ selected: isSelected, disabled: !online }}
        disabled={!online}
        onPress={() => onSelectDevice(device.device_id)}
        style={styles.selectDevice}
        testID={`device-option-${device.device_id}`}
      >
        <View style={[styles.statusDot, online ? styles.onlineDot : styles.offlineDot]} />
        <Ionicons
          color={isSelected ? colors.onBackground : colors.onSurfaceVariant}
          name="laptop-outline"
          size={19}
        />
        <Text numberOfLines={1} style={[styles.deviceText, isSelected && styles.selectedText]}>
          {device.name}
        </Text>
      </Pressable>
      <Pressable
        accessibilityLabel={`${pinned ? '取消置顶' : '置顶'}设备 ${device.name}`}
        accessibilityRole="button"
        accessibilityState={{ disabled, selected: pinned }}
        disabled={disabled}
        onPress={() => toggle?.(device.device_id)}
        style={styles.pin}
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

function createStyles(colors: MD3Theme['colors']) {
  return StyleSheet.create({
    scroller: { flexGrow: 0, height: 60 },
    strip: {
      paddingHorizontal: 16,
      paddingTop: 10,
      paddingBottom: 6,
      gap: 8,
      alignItems: 'center',
    },
    allPill: {
      minHeight: 44,
      paddingHorizontal: 16,
      borderRadius: 24,
      alignItems: 'center',
      justifyContent: 'center',
    },
    devicePill: {
      borderRadius: 24,
      maxWidth: 280,
      minHeight: 44,
      flexDirection: 'row',
      alignItems: 'center',
    },
    pin: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
    selectDevice: {
      flexShrink: 1,
      minHeight: 44,
      paddingLeft: 14,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
    },
    selectedPill: { backgroundColor: colors.surfaceVariant },
    statusDot: { width: 6, height: 6, borderRadius: 3 },
    onlineDot: { backgroundColor: '#20be8b' },
    offlineDot: { backgroundColor: '#ff535f' },
    deviceText: { flexShrink: 1, color: colors.onSurfaceVariant, fontSize: 17 },
    selectedText: { color: colors.onBackground, fontWeight: '500' },
  })
}
