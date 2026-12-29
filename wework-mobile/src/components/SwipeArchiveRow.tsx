import Ionicons from '@expo/vector-icons/Ionicons'
import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import {
  Animated,
  PanResponder,
  Pressable,
  StyleSheet,
  useWindowDimensions,
  View,
} from 'react-native'
import { Text, useTheme } from 'react-native-paper'

interface SwipeProps {
  open: boolean
  disabled: boolean
  selected?: boolean
  backgroundColor?: string
  selectedBackgroundColor?: string
  grouped?: boolean
  onOpen: () => void
  onClose: () => void
  onSwipeStart: () => void
  onPress: () => void
  testID: string
  children: (onPress: () => void) => ReactElement
}

export function SwipeArchiveRow({ onArchive, ...props }: SwipeProps & { onArchive: () => void }) {
  const theme = useTheme()
  return (
    <SwipeActionRow
      {...props}
      width={88}
      actions={
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="归档"
          disabled={props.disabled || !props.open}
          accessibilityState={{ disabled: props.disabled || !props.open }}
          onPress={() => {
            if (!props.disabled && props.open) {
              props.onClose()
              onArchive()
            }
          }}
          style={[styles.archive, { backgroundColor: theme.colors.error }]}
          testID={props.testID + '-archive'}
        >
          <Ionicons name="archive-outline" size={20} color={theme.colors.onError} />
          <Text variant="labelLarge" style={{ color: theme.colors.onError }}>
            归档
          </Text>
        </Pressable>
      }
    />
  )
}

export function SwipeActionRow(props: SwipeProps & { actions: ReactElement; width: number }) {
  const theme = useTheme()
  const { fontScale } = useWindowDimensions()
  const width = Math.ceil(props.width * Math.max(1, fontScale))
  const [offset] = useState(() => new Animated.Value(0))
  const start = useRef(0)
  const pristine = useRef(true)
  useEffect(() => {
    const toValue = props.open && !props.disabled ? -width : 0
    if (pristine.current && toValue === 0) return
    pristine.current = false
    const animation = Animated.spring(offset, {
      toValue,
      useNativeDriver: true,
      overshootClamping: true,
      speed: 24,
      bounciness: 0,
    })
    animation.start()
    return () => animation.stop()
  }, [offset, props.open, props.disabled, width])
  const responder = useMemo(
    () =>
      PanResponder.create({
        onMoveShouldSetPanResponder: (_, gesture) =>
          !props.disabled &&
          Math.abs(gesture.dx) > 12 &&
          Math.abs(gesture.dx) > Math.abs(gesture.dy) * 1.5 &&
          (props.open || gesture.dx < 0),
        onPanResponderGrant: () => {
          pristine.current = false
          offset.stopAnimation()
          start.current = props.open ? -width : 0
          props.onSwipeStart()
        },
        onPanResponderMove: (_, gesture) => {
          offset.setValue(Math.min(0, Math.max(-width, start.current + gesture.dx)))
        },
        onPanResponderRelease: (_, gesture) => {
          const position = Math.min(0, Math.max(-width, start.current + gesture.dx))
          const reveal = gesture.vx < -0.5 || (gesture.vx <= 0.5 && position < -width * 0.4)
          // Always settle, including when the controlled open value has not changed.
          Animated.spring(offset, {
            toValue: reveal ? -width : 0,
            useNativeDriver: true,
            overshootClamping: true,
          }).start()
          if (reveal) props.onOpen()
          else props.onClose()
        },
        onPanResponderTerminate: () => {
          Animated.spring(offset, { toValue: 0, useNativeDriver: true }).start()
          props.onClose()
        },
        onPanResponderTerminationRequest: () => true,
      }),
    [offset, props.disabled, props.open, props.onOpen, props.onClose, props.onSwipeStart, width]
  )
  return (
    <View
      style={[styles.row, props.grouped && styles.groupedRow]}
      testID={props.testID}
      {...responder.panHandlers}
    >
      <View
        style={[styles.actions, { width }]}
        accessibilityElementsHidden={!props.open}
        importantForAccessibility={props.open ? 'auto' : 'no-hide-descendants'}
        pointerEvents={props.open ? 'auto' : 'none'}
      >
        {props.actions}
      </View>
      <Animated.View
        style={{
          transform: [{ translateX: offset }],
          backgroundColor: props.selected
            ? (props.selectedBackgroundColor ?? theme.colors.surfaceVariant)
            : (props.backgroundColor ?? theme.colors.background),
        }}
      >
        {props.children(() => {
          if (props.open) props.onClose()
          else props.onPress()
        })}
      </Animated.View>
    </View>
  )
}
const styles = StyleSheet.create({
  row: { width: '100%', overflow: 'hidden', borderRadius: 12 },
  groupedRow: { borderRadius: 0 },
  actions: { position: 'absolute', top: 0, right: 0, bottom: 0, justifyContent: 'center' },
  archive: {
    flex: 1,
    maxHeight: 40,
    borderRadius: 12,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingHorizontal: 12,
  },
})
