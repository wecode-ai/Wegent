import { InterfaceIcon } from './InterfaceIcon'
import workbenchLogo from '../../assets/wework-logo-transparent.png'
import { useWorkspace, type DevicePickerRequest, type WorkspaceName } from './workspaceContext'
import Ionicons from '@expo/vector-icons/Ionicons'
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type MutableRefObject,
} from 'react'
import {
  ActivityIndicator,
  Animated,
  BackHandler,
  Image,
  PanResponder,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  useWindowDimensions,
  View,
} from 'react-native'
import { Text, useTheme } from 'react-native-paper'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import {
  ConversationDeviceStrip,
  ConversationDeviceTrigger,
  type DevicePickerAnchor,
} from './ConversationDeviceStrip'
import { ConversationMenuNative } from './ConversationMenuNative'
import { LiquidGlassButton, LiquidGlassGroup, LiquidGlassSurface } from './LiquidGlass'
import { sidebarDrawerWidth } from '@/domain/drawerLayout'
import type { RuntimeFailureAction } from '@/hooks/useRuntimeFailures'
import { mobileTokens } from '@/mobileTokens'
import type { DeviceInfo } from '@/types/runtime'

interface WorkbenchSidebarProps {
  visible: boolean
  quota?: ReactNode
  dragging?: boolean
  progress?: Animated.Value
  releaseVelocityRef?: MutableRefObject<number>
  userLabel: string
  onDismiss: () => void
  onClosed?: () => void
  onSettings: () => void
  failures: RuntimeFailureAction[]
  onRetryFailure: (failure: RuntimeFailureAction) => Promise<void>
  devicePinScope?: string
  deviceShortcut?: (DevicePickerRequest & { onDismiss: () => void }) | null
  devices?: DeviceInfo[]
  selectedDeviceId?: string | null
  allDevicesSelected?: boolean
  onSelectDevice?: (deviceId: string) => void
  onSelectAllDevices?: () => void
  onRefreshDevices?: () => Promise<void>
  refreshingDevices?: boolean
}

const SIDEBAR_SPRING = {
  stiffness: 320,
  damping: 32,
  mass: 1,
  overshootClamping: true,
  useNativeDriver: true,
} as const

export function WorkbenchSidebar({
  visible,
  quota,
  dragging = false,
  progress: externalProgress,
  releaseVelocityRef,
  userLabel,
  onDismiss,
  onClosed,
  onSettings,
  failures,
  onRetryFailure,
  devicePinScope,
  deviceShortcut,
  devices,
  selectedDeviceId = null,
  allDevicesSelected = false,
  onSelectDevice,
  onSelectAllDevices,
  onRefreshDevices,
  refreshingDevices = false,
}: WorkbenchSidebarProps) {
  const workspace = useWorkspace()
  const choose = (name: WorkspaceName) => {
    onDismiss()
    workspace?.select(name)
  }
  const theme = useTheme()
  const tokens = mobileTokens(theme.dark)
  const insets = useSafeAreaInsets()
  const { width: windowWidth } = useWindowDimensions()
  const drawerWidth = sidebarDrawerWidth(windowWidth)
  const [internalProgress] = useState(() => new Animated.Value(visible ? 1 : 0))
  const progress = externalProgress ?? internalProgress
  const [rendered, setRendered] = useState(visible || dragging)
  const [deviceSheetOpen, setDeviceSheetOpen] = useState(false)
  const [deviceAnchor, setDeviceAnchor] = useState<DevicePickerAnchor | null>(null)
  const deviceDockRef = useRef<View>(null)
  const closeDragOrigin = useRef(0)

  if ((visible || dragging) && !rendered) {
    setRendered(true)
  }

  useEffect(() => {
    if (!visible) setDeviceSheetOpen(false)
  }, [visible])

  useEffect(() => {
    if (dragging) return
    const velocity = releaseVelocityRef?.current ?? 0
    if (releaseVelocityRef) releaseVelocityRef.current = 0
    if (visible) {
      setRendered(true)
      const anim = Animated.spring(progress, {
        ...SIDEBAR_SPRING,
        toValue: 1,
        velocity,
      })
      anim.start()
      return () => anim.stop()
    }
    if (!rendered) return
    const anim = Animated.spring(progress, {
      ...SIDEBAR_SPRING,
      toValue: 0,
      velocity,
    })
    anim.start(({ finished }) => {
      if (finished) {
        setRendered(false)
        onClosed?.()
      }
    })
    return () => anim.stop()
  }, [dragging, onClosed, progress, releaseVelocityRef, rendered, visible])

  const closeDeviceSheet = useCallback(() => setDeviceSheetOpen(false), [])
  const dismissPicker = deviceShortcut?.onDismiss ?? closeDeviceSheet
  const pickerOpen = !!deviceShortcut || (visible && deviceSheetOpen)
  useEffect(() => {
    if (Platform.OS !== 'android' || (!visible && !pickerOpen)) return
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      if (pickerOpen) dismissPicker()
      else onDismiss()
      return true
    })
    return () => subscription.remove()
  }, [pickerOpen, dismissPicker, onDismiss, visible])

  const openDevicePicker = () => {
    if (deviceDockRef.current?.measureInWindow) {
      deviceDockRef.current.measureInWindow((x, y, _width, height) => {
        setDeviceAnchor(height > 0 ? { x, y } : null)
        setDeviceSheetOpen(true)
      })
      return
    }
    setDeviceAnchor(null)
    setDeviceSheetOpen(true)
  }

  const closeSwipeResponder = useMemo(
    () =>
      PanResponder.create({
        onMoveShouldSetPanResponderCapture: (_, gesture) =>
          !deviceSheetOpen &&
          visible &&
          gesture.dx < -12 &&
          Math.abs(gesture.dx) > Math.abs(gesture.dy) * 1.4,
        onPanResponderGrant: (_, gesture) => {
          progress.stopAnimation()
          closeDragOrigin.current = gesture.dx
        },
        onPanResponderMove: (_, gesture) => {
          const delta = Math.min(0, gesture.dx - closeDragOrigin.current)
          progress.setValue(Math.max(0, Math.min(1, 1 + delta / drawerWidth)))
        },
        onPanResponderRelease: (_, gesture) => {
          const delta = Math.min(0, gesture.dx - closeDragOrigin.current)
          const current = Math.max(0, Math.min(1, 1 + delta / drawerWidth))
          if (current < 0.72 || (delta < -16 && gesture.vx < -0.3)) {
            if (releaseVelocityRef) releaseVelocityRef.current = gesture.vx * 2.5
            onDismiss()
            return
          }
          Animated.spring(progress, {
            ...SIDEBAR_SPRING,
            toValue: 1,
            velocity: Math.max(0, gesture.vx) * 2,
          }).start()
        },
        onPanResponderTerminate: () => {
          Animated.spring(progress, {
            ...SIDEBAR_SPRING,
            toValue: 1,
          }).start()
        },
        onPanResponderTerminationRequest: () => true,
      }),
    [deviceSheetOpen, drawerWidth, onDismiss, progress, releaseVelocityRef, visible]
  )

  const canPick = devices && devicePinScope && onSelectDevice && onSelectAllDevices
  const picker =
    pickerOpen && canPick ? (
      <ConversationDeviceStrip
        key={devicePinScope}
        pinScope={devicePinScope}
        allDevicesSelected={allDevicesSelected}
        anchor={deviceShortcut ? deviceShortcut.anchor : deviceAnchor}
        devices={devices}
        onDismiss={dismissPicker}
        onRefreshDevices={onRefreshDevices}
        onSelectAllDevices={onSelectAllDevices}
        onSelectDevice={onSelectDevice}
        onSelected={deviceShortcut?.onSelected ?? onDismiss}
        refreshingDevices={refreshingDevices}
        selectedDeviceId={selectedDeviceId}
      />
    ) : null

  if (!rendered && !visible && !dragging) return picker

  const selectedStyle = { backgroundColor: tokens.cardSurface, borderColor: tokens.cardBorder }
  const glassFallback = {
    backgroundColor: theme.colors.surface,
    borderColor: theme.colors.outlineVariant,
  }
  const panelTranslateX = progress.interpolate({
    inputRange: [0, 1],
    outputRange: [-drawerWidth, 0],
  })

  return (
    <View
      accessibilityViewIsModal
      onAccessibilityEscape={pickerOpen ? dismissPicker : onDismiss}
      pointerEvents={visible ? 'auto' : dragging ? 'none' : 'box-only'}
      style={styles.layer}
      {...closeSwipeResponder.panHandlers}
    >
      <Animated.View
        style={[
          styles.dismissOverlay,
          {
            backgroundColor: theme.dark ? 'rgba(0, 0, 0, 0.48)' : 'rgba(15, 23, 42, 0.22)',
            opacity: progress,
          },
        ]}
      >
        <Pressable
          accessibilityLabel="关闭侧边栏"
          accessibilityRole="button"
          onPress={onDismiss}
          style={styles.dismissTouch}
          testID="workbench-sidebar-dismiss"
        />
      </Animated.View>
      <Animated.View
        style={[
          styles.panel,
          {
            width: drawerWidth,
            backgroundColor: tokens.canvasMist,
            paddingTop: insets.top + 8,
            paddingBottom: Math.max(insets.bottom, 16),
            shadowOpacity: theme.dark ? 0.45 : 0.14,
            transform: [{ translateX: panelTranslateX }],
          },
        ]}
        testID="workbench-sidebar"
      >
        <View style={styles.header}>
          <Text style={[styles.title, { color: theme.colors.onBackground }]}>Wework</Text>
          <LiquidGlassButton
            accessibilityLabel="关闭侧边栏"
            colorScheme={theme.dark ? 'dark' : 'light'}
            contentStyle={styles.glassCircleContent}
            fallbackStyle={glassFallback}
            onPress={onDismiss}
            style={styles.glassCircle}
            testID="workbench-sidebar-close"
          >
            <Ionicons name="close" size={22} color={theme.colors.onBackground} />
          </LiquidGlassButton>
        </View>
        <ScrollView
          bounces={false}
          contentContainerStyle={styles.bodyContent}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
          style={styles.body}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ selected: (workspace?.active ?? 'home') === 'home' }}
            onPress={() => choose('home')}
            style={[styles.entry, (workspace?.active ?? 'home') === 'home' && selectedStyle]}
            testID="workbench-sidebar-home"
          >
            <Image source={workbenchLogo} style={styles.logo} />
            <Text variant="bodyLarge" style={styles.entryTitle}>
              Wework
            </Text>
          </Pressable>
          {workspace &&
            (['collaboration', 'pending'] as const).map(name => {
              const collaboration = name === 'collaboration'
              const selected = workspace.active === name
              const title = collaboration ? '协作' : '待办'
              const count = collaboration ? workspace.count : workspace.pendingCount
              const action = collaboration ? '待我处理' : '待处理'
              return (
                <Pressable
                  key={name}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  accessibilityLabel={count ? title + '，' + action + ' ' + count + ' 项' : title}
                  onPress={() => choose(name)}
                  style={[styles.entry, selected && selectedStyle]}
                  testID={'workbench-sidebar-' + name}
                >
                  <InterfaceIcon
                    name={collaboration ? 'people-outline' : 'checkbox-outline'}
                    size={24}
                    color={theme.dark ? '#66aeff' : '#1466d4'}
                  />
                  <Text variant="bodyLarge" style={[styles.entryTitle, styles.body]}>
                    {title}
                  </Text>
                  {!!count && (
                    <Text
                      style={{
                        paddingHorizontal: 7,
                        paddingVertical: 2,
                        borderRadius: 14,
                        overflow: 'hidden',
                        backgroundColor: theme.colors.surfaceVariant,
                        color: theme.colors.onSurfaceVariant,
                      }}
                    >
                      {count}
                    </Text>
                  )}
                </Pressable>
              )
            })}
        </ScrollView>
        {visible && quota}
        <View collapsable={false} ref={deviceDockRef} style={styles.bottomDock}>
          <LiquidGlassGroup spacing={8} style={styles.bottomDockGroup}>
            {canPick ? (
              <View style={styles.deviceTriggerSlot}>
                <ConversationDeviceTrigger
                  allDevicesSelected={allDevicesSelected}
                  devices={devices}
                  onPress={openDevicePicker}
                  selectedDeviceId={selectedDeviceId}
                />
              </View>
            ) : (
              <Pressable
                accessibilityLabel="设置"
                accessibilityRole="button"
                onPress={() => {
                  onDismiss()
                  onSettings()
                }}
                style={styles.accountFallback}
                testID="workbench-sidebar-account-settings"
              >
                <Text numberOfLines={1} style={styles.accountName} variant="bodyLarge">
                  {userLabel || 'Wework'}
                </Text>
              </Pressable>
            )}
            <View style={styles.bottomActions}>
              {failures.length ? (
                <ConversationMenuNative
                  actions={failures.map(failure => ({
                    id: failure.id,
                    title: failure.label,
                    icon: 'arrow.clockwise',
                    disabled: failure.retrying,
                    section: 'settings',
                  }))}
                  colorScheme={theme.dark ? 'dark' : 'light'}
                  disabled={false}
                  onSelect={id => {
                    const failure = failures.find(item => item.id === id)
                    if (failure) void onRetryFailure(failure)
                  }}
                  title="选择重试项目"
                  width={44}
                  height={44}
                  testID="workbench-sidebar-retry-menu"
                  triggerTestID="workbench-sidebar-avatar"
                  accessibilityLabel="查看连接与读取状态，选择重试项目"
                >
                  <View style={styles.avatarTouchArea}>
                    <LiquidGlassSurface
                      colorScheme={theme.dark ? 'dark' : 'light'}
                      fallbackStyle={glassFallback}
                      style={styles.glassCircle}
                    >
                      <Ionicons color={theme.colors.error} name="alert-circle-outline" size={21} />
                    </LiquidGlassSurface>
                    <View
                      pointerEvents="none"
                      style={[
                        styles.connectionBadge,
                        {
                          backgroundColor: theme.colors.error,
                          borderColor: tokens.canvasMist,
                        },
                      ]}
                      testID="workbench-sidebar-connection-badge"
                    >
                      {failures.some(failure => failure.retrying) ? (
                        <ActivityIndicator size={11} color={theme.colors.onError} />
                      ) : (
                        <Ionicons name="alert" size={11} color={theme.colors.onError} />
                      )}
                    </View>
                  </View>
                </ConversationMenuNative>
              ) : null}
              <LiquidGlassButton
                accessibilityLabel="设置"
                colorScheme={theme.dark ? 'dark' : 'light'}
                contentStyle={styles.glassCircleContent}
                fallbackStyle={glassFallback}
                onPress={() => {
                  onDismiss()
                  onSettings()
                }}
                style={styles.glassCircle}
                testID="workbench-sidebar-settings"
              >
                <Ionicons color={theme.colors.onSurface} name="settings-outline" size={20} />
              </LiquidGlassButton>
            </View>
          </LiquidGlassGroup>
        </View>
      </Animated.View>
      {picker}
    </View>
  )
}

const styles = StyleSheet.create({
  layer: { position: 'absolute', inset: 0, zIndex: 40 },
  dismissOverlay: { position: 'absolute', inset: 0 },
  dismissTouch: { flex: 1 },
  panel: {
    flex: 1,
    borderTopRightRadius: 30,
    borderBottomRightRadius: 30,
    paddingHorizontal: 16,
    shadowColor: '#000000',
    shadowRadius: 24,
    shadowOffset: { width: 8, height: 0 },
    elevation: 16,
  },
  header: {
    minHeight: 46,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingLeft: 6,
    marginBottom: 18,
  },
  title: { fontSize: 22, fontWeight: '700', letterSpacing: -0.45 },
  entry: {
    minHeight: 50,
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'transparent',
    paddingHorizontal: 14,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  logo: { width: 24, height: 24, resizeMode: 'contain' },
  entryTitle: { fontSize: 15.5, fontWeight: '600', letterSpacing: -0.15 },
  body: { flex: 1 },
  bodyContent: { gap: 4, paddingBottom: 16 },
  bottomDock: {
    marginTop: 8,
  },
  bottomDockGroup: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  deviceTriggerSlot: {
    flex: 1,
    minWidth: 0,
  },
  bottomActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    flexShrink: 0,
  },
  accountFallback: {
    flex: 1,
    minHeight: 44,
    justifyContent: 'center',
    paddingHorizontal: 6,
  },
  glassCircle: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  glassCircleContent: {
    width: '100%',
    height: '100%',
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatarTouchArea: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  connectionBadge: {
    position: 'absolute',
    right: -1,
    bottom: -1,
    width: 17,
    height: 17,
    borderRadius: 9,
    borderWidth: 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  accountName: { fontSize: 15, fontWeight: '500' },
})
