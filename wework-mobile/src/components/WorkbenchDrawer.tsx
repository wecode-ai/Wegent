import { useIsFocused } from '@react-navigation/native'
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
  type ComponentProps,
  type ReactNode,
} from 'react'
import {
  Animated,
  BackHandler,
  Keyboard,
  Platform,
  Pressable,
  StyleSheet,
  useWindowDimensions,
  View,
} from 'react-native'
import { leftEdgeSwipe } from './leftEdgeSwipe'
import { WorkbenchSidebar } from './WorkbenchSidebar'
import { DrawerContext } from './workspaceContext'

type Props = Omit<ComponentProps<typeof WorkbenchSidebar>, 'onDismiss'> & {
  accountScope: string
  children: ReactNode
}

type Phase = 'closed' | 'dragging' | 'open' | 'closing'

// A native Modal would take the touch away from the screen during the drag.
// Keep one overlay above both tab bars and attach its responder only to root pages.
export function WorkbenchDrawer({ children, accountScope, ...sidebar }: Props) {
  const focused = useIsFocused()
  const { width } = useWindowDimensions()
  const panelWidth = Math.min(width * 0.78, 360)
  const [progress] = useState(() => new Animated.Value(0))
  const [phase, setPhase] = useState<Phase>('closed')
  const close = useCallback(() => setPhase('closing'), [])
  const drawer = useMemo(() => {
    const open = () => {
      Keyboard.dismiss()
      setPhase('open')
    }
    const panHandlers = leftEdgeSwipe({
      width,
      begin: () => setPhase('dragging'),
      move: distance => progress.setValue(Math.min(1, distance / panelWidth)),
      finish: completed => (completed ? open() : close()),
    })
    return { open, panHandlers }
  }, [width, panelWidth, progress, close])

  useLayoutEffect(() => {
    progress.setValue(0)
    setPhase('closed')
  }, [accountScope, focused, progress])

  useLayoutEffect(() => {
    if (!focused || (phase !== 'open' && phase !== 'closing')) return
    const animation = Animated.spring(progress, {
      toValue: phase === 'open' ? 1 : 0,
      overshootClamping: true,
      speed: 26,
      useNativeDriver: true,
    })
    animation.start(({ finished }) => {
      if (finished && phase === 'closing') setPhase('closed')
    })
    return () => animation.stop()
  }, [focused, phase, progress])

  useEffect(() => {
    if (phase !== 'open' || Platform.OS !== 'android') return
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      close()
      return true
    })
    return () => subscription.remove()
  }, [phase, close])

  const visible = focused && phase !== 'closed'
  return (
    <DrawerContext.Provider value={drawer}>
      <View style={styles.page}>
        <View
          style={styles.page}
          accessibilityElementsHidden={visible}
          importantForAccessibility={visible ? 'no-hide-descendants' : 'auto'}
        >
          {children}
        </View>
        {visible && (
          <View
            accessibilityViewIsModal
            onAccessibilityEscape={close}
            pointerEvents={phase === 'open' ? 'auto' : 'box-only'}
            style={StyleSheet.absoluteFill}
          >
            <DrawerLayer
              {...sidebar}
              onDismiss={close}
              progress={progress}
              panelWidth={panelWidth}
            />
          </View>
        )}
      </View>
    </DrawerContext.Provider>
  )
}

// Keep the native animation nodes and account menu mounted across drag and release.
const DrawerLayer = memo(function DrawerLayer({
  progress,
  panelWidth,
  ...sidebar
}: ComponentProps<typeof WorkbenchSidebar> & { progress: Animated.Value; panelWidth: number }) {
  const translateX = useMemo(
    () => progress.interpolate({ inputRange: [0, 1], outputRange: [-panelWidth, 0] }),
    [progress, panelWidth]
  )
  return (
    <>
      <Animated.View style={[StyleSheet.absoluteFill, { opacity: progress }]}>
        <Pressable
          accessibilityLabel="关闭侧边栏"
          accessibilityRole="button"
          onPress={sidebar.onDismiss}
          style={styles.dismiss}
          testID="workbench-sidebar-dismiss"
        />
      </Animated.View>
      <Animated.View style={{ width: panelWidth, flex: 1, transform: [{ translateX }] }}>
        <WorkbenchSidebar {...sidebar} />
      </Animated.View>
    </>
  )
})

const styles = StyleSheet.create({
  page: { flex: 1 },
  dismiss: { flex: 1, backgroundColor: 'rgba(0,0,0,0.12)' },
})
