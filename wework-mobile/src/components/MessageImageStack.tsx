import Ionicons from '@expo/vector-icons/Ionicons'
import { memo, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  type GestureResponderEvent,
  Image,
  PanResponder,
  Pressable,
  type PressableProps,
  StyleSheet,
  useWindowDimensions,
  View,
} from 'react-native'
import { ActivityIndicator, useTheme } from 'react-native-paper'
import Animated, {
  cancelAnimation,
  type SharedValue,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated'
import { scheduleOnRN } from 'react-native-worklets'
import type { Attachment } from '@/types/runtime'
import { useMobileFilePreview, type AttachmentPreviewActions } from './files/FilePreviewContext'
import { attachmentKey, useAttachmentThumbnail } from './files/useAttachmentThumbnail'
import { useGallerySelection, useGalleryWindow } from './useGalleryViewport'

interface StackProps {
  row: { id: string }
  images: Attachment[]
  fromUser?: boolean
  onLongPress?: (event: GestureResponderEvent, filename: string) => void
}

export const MessageImageStack = memo(function MessageImageStack(props: StackProps) {
  const files = useMobileFilePreview()
  const scope =
    files?.attachmentScopeKey ?? JSON.stringify([files?.target?.deviceId, files?.target?.taskId])
  const { width: screen } = useWindowDimensions()
  const width = Math.min(136, Math.round((screen - 32) * 0.33))
  const height = Math.round((width * 4) / 3)
  // This direct child reports coordinates relative to its LegendList row.
  const { row } = props
  const { start, end, setOffset } = useGalleryWindow(row.id, 1, height, 0)
  const visible = start < end
  const pinGroup = visible && props.images.length > 1
  const previous = useRef(row)
  const preview = useMemo(
    () => files?.forGallery?.(row, pinGroup, previous.current) ?? files,
    [files, pinGroup, row]
  )
  useLayoutEffect(() => {
    previous.current = row
  }, [row])
  return (
    <View
      style={[styles.row, !props.fromUser && styles.assistant]}
      onLayout={event => setOffset(event.nativeEvent.layout.y)}
      testID={`message-attachments-${row.id}`}
    >
      <Stack
        key={scope}
        scope={scope}
        {...props}
        width={width}
        height={height}
        visible={visible}
        preview={preview}
      />
    </View>
  )
})

function Stack({
  scope,
  images,
  row: { id: messageId },
  fromUser,
  onLongPress,
  width,
  height,
  visible,
  preview,
}: StackProps & {
  scope: string
  width: number
  height: number
  visible: boolean
  preview: AttachmentPreviewActions | null
}) {
  const count = images.length
  const [selected, select] = useGallerySelection(messageId, scope)
  const index = selected < count ? selected : 0
  const [direction, setDirection] = useState(0)
  const progress = useSharedValue(0)
  const settling = useRef(false)
  const responder = useMemo(() => {
    let start = 0
    let step = 0
    let cancelled = false
    const finish = (commit: boolean) => {
      settling.current = true
      const next = commit ? (index + step + count) % count : index
      const complete = () => {
        settling.current = false
        select(next)
        setDirection(0)
      }
      progress.value = withTiming(commit ? 1 : 0, { duration: commit ? 225 : 140 }, finished => {
        if (finished) scheduleOnRN(complete)
      })
    }
    const move = (x: number) => {
      progress.value = Math.min(0.48, Math.max(0, (step * (start - x)) / (width * 3.1)))
    }
    return PanResponder.create({
      onStartShouldSetPanResponderCapture: ({ nativeEvent }) => {
        start = nativeEvent.pageX
        cancelled = settling.current || nativeEvent.touches.length !== 1
        return false
      },
      onMoveShouldSetPanResponderCapture: (_, { dx, dy, numberActiveTouches }) => {
        if (numberActiveTouches !== 1 || (Math.abs(dy) > 8 && Math.abs(dy) > Math.abs(dx)))
          cancelled = true
        return !cancelled && Math.abs(dx) > 6 && Math.abs(dx) > Math.abs(dy) * 1.5
      },
      onPanResponderGrant: ({ nativeEvent }) => {
        step = nativeEvent.pageX < start ? 1 : -1
        setDirection(step)
        move(nativeEvent.pageX)
      },
      onPanResponderStart: (_, { numberActiveTouches }) => {
        if (numberActiveTouches > 1) cancelled = true
      },
      onPanResponderMove: (_, { moveX, numberActiveTouches }) => {
        if (numberActiveTouches !== 1) cancelled = true
        if (!cancelled) move(moveX)
      },
      onPanResponderRelease: ({ nativeEvent }, { vx }) => {
        const distance = step * (start - nativeEvent.pageX)
        finish(!cancelled && (distance > width / 4 || (distance > 15 && -step * vx > 0.5)))
      },
      onPanResponderTerminate: () => finish(false),
    }).panHandlers
  }, [count, index, progress, width])

  useLayoutEffect(() => {
    settling.current = false
    setDirection(0)
    progress.value = 0
    return () => cancelAnimation(progress)
  }, [responder, progress, visible])

  const active = images[index]!
  const first = direction === -1 ? (index + count - 1) % count : index
  const open = () => {
    if (settling.current) return
    if (count === 1) preview?.openAttachment(active)
    else preview?.openAttachment(active, { images, index, onSelect: select })
  }
  const id = `${messageId}-${active.id}`
  const button: PressableProps = {
    accessibilityRole: 'button',
    accessibilityLabel: preview ? `预览 ${active.filename}` : active.filename,
    accessibilityHint: [count > 1 && '左右滑动切换图片', onLongPress && '长按打开消息菜单']
      .filter(Boolean)
      .join('，'),
    accessibilityActions:
      count > 1
        ? [
            { name: 'increment', label: '下一张' },
            { name: 'decrement', label: '上一张' },
          ]
        : undefined,
    onAccessibilityAction: ({ nativeEvent }) => {
      if (nativeEvent.actionName === 'increment') select((index + 1) % count)
      if (nativeEvent.actionName === 'decrement') select((index + count - 1) % count)
    },
    delayLongPress: 350,
    disabled: !preview && !onLongPress,
    onLongPress: onLongPress ? event => onLongPress(event, active.filename) : undefined,
    onPress: open,
    testID: `message-attachment-${id}`,
  }
  return (
    <View
      {...(count > 1 && responder)}
      style={{ width, height, marginRight: count > 1 ? Math.round(width * 0.14) : 0 }}
      testID={`message-image-stack-${messageId}`}
    >
      {Array.from({ length: Math.min(count, 3) }, (_, layer) => {
        const position = (first + layer) % count
        const image = images[position]!
        return (
          <ImageCard
            key={`${position}:${attachmentKey(image)}`}
            image={image}
            id={`${messageId}-${image.id}`}
            preview={visible ? preview : null}
            button={position === index ? button : undefined}
            width={width}
            layer={layer}
            progress={progress}
            reverse={direction === -1}
            fromUser={fromUser}
            count={count}
            visible={visible}
          />
        )
      })}
    </View>
  )
}

function ImageCard({
  image,
  id,
  button,
  preview,
  width,
  layer,
  progress,
  reverse,
  fromUser,
  count,
  visible,
}: {
  image: Attachment
  button?: PressableProps
  id: string
  preview: AttachmentPreviewActions | null
  width: number
  layer: number
  progress: SharedValue<number>
  reverse: boolean
  fromUser?: boolean
  count: number
  visible: boolean
}) {
  const { colors } = useTheme()
  const { uri, onError, loading, status } = useAttachmentThumbnail(image, preview, layer < 2)
  const motion = useAnimatedStyle(() => {
    // On the return trip the previous card slides out from behind the current one.
    const t = reverse ? 1 - progress.value : progress.value
    const lift = layer === 0 ? Math.sin(t * Math.PI) : 0
    const depth = Math.min(1, lift * 1.8)
    const back =
      layer === 0
        ? count === 2
          ? Math.max(0, 2 * t - 1)
          : 0
        : layer === 1
          ? Math.max(0, 1 - 2 * t)
          : 1
    const tail = layer === 2 ? 1 - t : 0
    const side = fromUser ? 1 : -1
    return {
      zIndex: layer === 0 ? (t < 0.5 ? 4 : count === 2 ? 2 : 0) : 4 - layer,
      transform: [
        { translateX: width * (0.058 * back + 0.042 * tail - side * 1.02 * lift) },
        { translateY: width * (0.015 * back + 0.012 * tail + 0.02 * depth) },
        { rotate: `${3.2 * back + 2.8 * tail - side * 12 * depth}deg` },
        { scale: 1 - 0.024 * back - 0.041 * tail - 0.23 * depth },
      ],
    }
  })
  const content = (
    <View style={styles.content} testID={status ? `message-image-cache-state-${id}` : undefined}>
      {visible && uri ? (
        <Image
          source={{ uri }}
          resizeMode="cover"
          resizeMethod="resize"
          style={StyleSheet.absoluteFill}
          onError={onError}
          testID={`message-image-cached-${id}`}
        />
      ) : loading ? (
        <ActivityIndicator size="small" />
      ) : (
        <Ionicons
          testID={`message-image-placeholder-${id}`}
          color={colors.onSurfaceVariant}
          name="image-outline"
          size={22}
        />
      )}
    </View>
  )
  return (
    <Animated.View
      pointerEvents={button ? 'auto' : 'none'}
      style={[styles.card, { backgroundColor: colors.surfaceVariant }, motion]}
    >
      <Pressable
        {...button}
        disabled={!button || button.disabled}
        accessible={!!button}
        style={StyleSheet.absoluteFill}
        accessibilityValue={status ? { text: status } : undefined}
      >
        {content}
      </Pressable>
    </Animated.View>
  )
}

const styles = StyleSheet.create({
  row: { alignItems: 'flex-end', paddingVertical: 4 },
  assistant: { marginTop: 8, alignItems: 'flex-start' },
  card: {
    ...StyleSheet.absoluteFill,
    borderRadius: 20,
    overflow: 'hidden',
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(128,128,128,0.22)',
  },
  content: { ...StyleSheet.absoluteFill, alignItems: 'center', justifyContent: 'center' },
})
