import { useDevicePins } from '@/hooks/useDevicePins'
import Ionicons from '@expo/vector-icons/Ionicons'
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  BackHandler,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
  VirtualizedList,
  type LayoutRectangle,
} from 'react-native'
import { conversationListLayout as layout } from '@/domain/drawerLayout'
import { Text, useTheme, type MD3Theme } from 'react-native-paper'
import type { DeviceInfo } from '@/types/runtime'

interface ConversationDeviceStripProps {
  pinScope: string
  active: boolean
  devices: DeviceInfo[]
  selectedDeviceId: string | null
  allDevicesSelected: boolean
  onRevealDeviceBar: () => void
  onSelectDevice: (deviceId: string) => void
  onSelectAllDevices: () => void
}

export const ConversationDeviceStrip = memo(function ConversationDeviceStrip({
  active,
  pinScope,
  devices,
  selectedDeviceId,
  allDevicesSelected,
  onRevealDeviceBar,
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
  const [expanded, setExpanded] = useState(false)
  const selected = allDevicesSelected ? null : selectedDeviceId
  const showPicker = expanded && active && devices.length > 0
  const selectDevice = useCallback(
    (id: string) => {
      setExpanded(false)
      onSelectDevice(id)
    },
    [onSelectDevice]
  )
  useEffect(() => {
    if (!showPicker) {
      setExpanded(false)
      return
    }
    if (Platform.OS !== 'android') return
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      onRevealDeviceBar()
      setExpanded(false)
      return true
    })
    return () => subscription.remove()
  }, [showPicker, onRevealDeviceBar])

  return (
    <View>
      <View style={styles.bar}>
        <Pressable
          accessibilityLabel="显示所有设备任务"
          accessibilityRole="button"
          accessibilityState={{ selected: allDevicesSelected }}
          onPress={() => {
            setExpanded(false)
            onSelectAllDevices()
          }}
          style={styles.target}
          testID="device-option-all"
        >
          <View style={[styles.pill, allDevicesSelected && styles.selectedPill]}>
            <Text style={[styles.deviceText, allDevicesSelected && styles.selectedText]}>全部</Text>
          </View>
        </Pressable>
        <DeviceCarousel
          active={active}
          devices={orderedDevices}
          selected={selected}
          pins={pins}
          onSelectDevice={selectDevice}
          styles={styles}
        />
        {devices.length > 0 ? (
          <Pressable
            accessibilityLabel="查看和置顶设备"
            accessibilityRole="button"
            accessibilityState={{ expanded: showPicker }}
            onPress={() => setExpanded(current => !current)}
            style={styles.target}
            testID="device-picker-toggle"
          >
            <Ionicons
              name={showPicker ? 'chevron-up' : 'chevron-down'}
              color={colors.onSurfaceVariant}
              size={18}
            />
          </Pressable>
        ) : null}
      </View>
      {showPicker ? (
        <VirtualizedList<DeviceInfo>
          data={orderedDevices}
          getItem={(data, index) => data[index]}
          getItemCount={data => data.length}
          keyExtractor={device => device.device_id}
          windowSize={3}
          style={styles.picker}
          testID="device-picker"
          renderItem={({ item, index }) => {
            const id = item.device_id
            const pinned = pins?.has(id) ?? false
            const offline = item.status === 'offline'
            return (
              <View style={[styles.row, index > 0 && styles.divider]}>
                <Pressable
                  accessibilityLabel={item.name}
                  accessibilityRole="button"
                  accessibilityState={{ selected: id === selected, disabled: offline }}
                  disabled={offline}
                  onPress={() => {
                    onRevealDeviceBar()
                    selectDevice(id)
                  }}
                  style={({ pressed }) => [styles.choose, pressed && styles.pressed]}
                  testID={`device-picker-option-${id}`}
                >
                  <View
                    style={[styles.statusDot, offline ? styles.offlineDot : styles.onlineDot]}
                  />
                  <Text variant="bodyMedium" style={[styles.name, offline && styles.muted]}>
                    {item.name}
                  </Text>
                  {id === selected ? (
                    <Ionicons name="checkmark" size={18} color={colors.primary} />
                  ) : null}
                </Pressable>
                <Pressable
                  accessibilityLabel={`${pinned ? '取消置顶' : '置顶'}设备 ${item.name}`}
                  accessibilityRole="button"
                  accessibilityState={{ disabled, selected: pinned }}
                  disabled={disabled}
                  onPress={() => toggle?.(id)}
                  style={({ pressed }) => [styles.target, pressed && styles.pressed]}
                  testID={`device-pin-${id}`}
                >
                  <Ionicons
                    name={pinned ? 'pin' : 'pin-outline'}
                    size={18}
                    color={pinned ? colors.primary : colors.onSurfaceVariant}
                  />
                </Pressable>
              </View>
            )
          }}
        />
      ) : null}
    </View>
  )
})

type DeviceStyles = ReturnType<typeof createStyles>

const DeviceCarousel = memo(function DeviceCarousel({
  active,
  devices,
  selected,
  pins,
  onSelectDevice,
  styles,
}: Pick<ConversationDeviceStripProps, 'active' | 'devices' | 'onSelectDevice'> & {
  selected: string | null
  pins?: ReadonlySet<string>
  styles: DeviceStyles
}) {
  const scroll = useRef<ScrollView>(null)
  const geometry = useRef({ offset: 0, contentWidth: 0 })
  const frames = useRef(new Map<string, Pick<LayoutRectangle, 'x' | 'width'>>())
  const [viewportWidth, setViewportWidth] = useState(0)

  const revealSelection = useCallback(() => {
    if (!active || selected === null || viewportWidth <= 0) return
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
    (id: string, { x, width }: LayoutRectangle) => {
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
      {devices.map(device => (
        <DevicePill
          key={device.device_id}
          device={device}
          pinned={pins?.has(device.device_id) ?? false}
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
  isSelected,
  viewportWidth,
  recordFrame,
  onSelectDevice,
  styles,
}: {
  device: DeviceInfo
  pinned: boolean
  isSelected: boolean
  viewportWidth: number
  recordFrame: (id: string, rect: LayoutRectangle) => void
  onSelectDevice: (id: string) => void
  styles: DeviceStyles
}) {
  const { colors } = useTheme()
  const online = device.status !== 'offline'
  return (
    <View
      testID={`device-pill-${device.device_id}`}
      onLayout={event => recordFrame(device.device_id, event.nativeEvent.layout)}
      style={viewportWidth > 0 && { maxWidth: viewportWidth }}
    >
      <Pressable
        accessibilityLabel={device.name}
        accessibilityRole="button"
        accessibilityState={{ selected: isSelected, disabled: !online }}
        accessibilityValue={pinned ? { text: '已置顶' } : undefined}
        disabled={!online}
        onPress={() => onSelectDevice(device.device_id)}
        style={({ pressed }) => [styles.target, pressed && styles.pressed]}
        testID={`device-option-${device.device_id}`}
      >
        <View style={[styles.pill, isSelected && styles.selectedPill]}>
          <View style={[styles.statusDot, online ? styles.onlineDot : styles.offlineDot]} />
          <Text numberOfLines={1} style={[styles.deviceText, isSelected && styles.selectedText]}>
            {device.name}
          </Text>
          {pinned ? <Ionicons name="pin" size={12} color={colors.onSurfaceVariant} /> : null}
        </View>
      </Pressable>
    </View>
  )
})

function createStyles(colors: MD3Theme['colors']) {
  return StyleSheet.create({
    bar: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingHorizontal: layout.gutter,
      gap: layout.gutter,
    },
    scroller: { flex: 1 },
    strip: { gap: layout.gutter, alignItems: 'center' },
    target: {
      minHeight: layout.actionSize,
      minWidth: layout.actionSize,
      alignItems: 'center',
      justifyContent: 'center',
    },
    pill: {
      minHeight: 28,
      maxWidth: '100%',
      borderRadius: 24,
      paddingHorizontal: layout.horizontalPadding,
      flexDirection: 'row',
      alignItems: 'center',
      gap: layout.gutter,
    },
    selectedPill: { backgroundColor: colors.surfaceVariant },
    statusDot: { width: 6, height: 6, borderRadius: 3 },
    onlineDot: { backgroundColor: '#20be8b' },
    offlineDot: { backgroundColor: '#ff535f' },
    deviceText: { flexShrink: 1, color: colors.onSurfaceVariant, fontSize: 14, lineHeight: 20 },
    selectedText: { color: colors.onBackground, fontWeight: '500' },
    picker: {
      backgroundColor: colors.surface,
      marginHorizontal: layout.leadingInset,
      marginTop: layout.gutter,
      marginBottom: layout.projectGap,
      paddingLeft: layout.leadingInset,
      paddingRight: layout.gutter,
      borderRadius: 16,
    },
    row: { flexDirection: 'row', alignItems: 'center' },
    divider: { borderTopWidth: StyleSheet.hairlineWidth, borderColor: colors.outlineVariant },
    choose: {
      flexDirection: 'row',
      flex: 1,
      minHeight: layout.actionSize,
      alignItems: 'center',
      gap: layout.iconGap,
      paddingVertical: layout.gutter,
    },
    name: { flex: 1, color: colors.onSurface },
    muted: { color: colors.onSurfaceVariant },
    pressed: { opacity: 0.65 },
  })
}
