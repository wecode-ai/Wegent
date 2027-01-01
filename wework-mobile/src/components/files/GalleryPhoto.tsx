import { useRef } from 'react'
import { type GestureResponderEvent, Image, StyleSheet, View } from 'react-native'
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated'
import type { LoadedMobileFile } from '@/types/files'
import { imageSwipeStep } from '../../../preview/imageSwipe'

const fit = { scale: 1, x: 0, y: 0 }

function focalPoint({ nativeEvent: { touches } }: GestureResponderEvent) {
  const a = touches[0]!
  const b = touches[1] ?? a
  return {
    x: (a.locationX + b.locationX) / 2,
    y: (a.locationY + b.locationY) / 2,
    span: Math.hypot(b.pageX - a.pageX, b.pageY - a.pageY),
  }
}

function clamp(value: number, overflow: number) {
  const limit = Math.max(0, overflow / 2)
  return Math.max(-limit, Math.min(limit, value))
}

// Display the leased raster directly. A page turn must not copy it to another
// directory, launch a local HTTP server or boot the document WebView.
export function GalleryPhoto({
  document,
  onStep,
  onReady,
  onError,
}: {
  document: LoadedMobileFile
  onStep: (delta: -1 | 1) => void
  onReady?: () => void
  onError: (message: string) => void
}) {
  const viewport = useRef({ width: 0, height: 0, aspect: 0 })
  const position = useRef(fit)
  const start = useRef<{
    point: ReturnType<typeof focalPoint>
    origin: typeof fit
    pan: boolean
    moved: boolean
  } | null>(null)
  const motion = useSharedValue(fit)
  const style = useAnimatedStyle(() => ({
    transform: [
      { translateX: motion.value.x },
      { translateY: motion.value.y },
      { scale: motion.value.scale },
    ],
  }))

  function reset() {
    start.current = null
    position.current = fit
    motion.value = fit
  }
  function zoom() {
    position.current = position.current.scale > 1 ? fit : { ...fit, scale: 2 }
    motion.value = withTiming(position.current, { duration: 160 })
  }
  function begin(event: GestureResponderEvent) {
    const point = focalPoint(event)
    const origin = position.current
    const multi = event.nativeEvent.touches.length > 1
    if (multi) motion.value = origin
    start.current = { point, origin, pan: origin.scale > 1 || multi, moved: multi }
  }
  function move(event: GestureResponderEvent) {
    if (!start.current) return
    const { point, origin, pan } = start.current
    const current = focalPoint(event)
    const dx = current.x - point.x
    const dy = current.y - point.y
    if (Math.hypot(dx, dy) >= 6) start.current.moved = true
    if (!pan) {
      if (Math.abs(dy) > Math.max(8, Math.abs(dx))) return cancel()
      motion.value = { ...fit, x: dx }
      return
    }
    if (point.span && !current.span) return
    const { width, height, aspect } = viewport.current
    if (!aspect) return
    const scale = point.span
      ? Math.min(4, Math.max(1, (origin.scale * current.span) / point.span))
      : origin.scale
    const ratio = scale / origin.scale
    // Keep the original pinch focal point under the fingers, within the painted image.
    const x = origin.x * ratio + dx + (point.x - width / 2) * (1 - ratio)
    const y = origin.y * ratio + dy + (point.y - height / 2) * (1 - ratio)
    position.current = {
      scale,
      x: clamp(x, Math.min(width, height * aspect) * scale - width),
      y: clamp(y, Math.min(height, width / aspect) * scale - height),
    }
    motion.value = position.current
  }
  function cancel() {
    start.current = null
    motion.value = withTiming(position.current, { duration: 140 })
  }
  function finish({ nativeEvent }: GestureResponderEvent) {
    if (!start.current) return
    const { point, pan, moved } = start.current
    const dx = nativeEvent.locationX - point.x
    const dy = nativeEvent.locationY - point.y
    start.current = null
    if (point.span) return
    if (!moved && Math.hypot(dx, dy) < 6) return zoom()
    cancel()
    const delta = imageSwipeStep(dx, dy)
    if (!pan && delta) onStep(delta)
  }
  return (
    <View
      testID="file-preview-gallery-photo"
      style={styles.stage}
      accessible
      accessibilityRole="imagebutton"
      accessibilityLabel={document.name}
      accessibilityHint="左右滑动切换，轻点或双指缩放"
      onAccessibilityTap={zoom}
      onLayout={({ nativeEvent: { layout } }) => {
        viewport.current.width = layout.width
        viewport.current.height = layout.height
        reset()
      }}
      onStartShouldSetResponder={() => true}
      onResponderStart={begin}
      onResponderMove={move}
      onResponderRelease={finish}
      onResponderTerminate={cancel}
    >
      <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, style]}>
        <Image
          source={{ uri: document.uri }}
          resizeMode="contain"
          style={StyleSheet.absoluteFill}
          onLoad={({ nativeEvent: { source } }) => {
            viewport.current.aspect = source.width / source.height
            onReady?.()
          }}
          onError={({ nativeEvent }) => onError(nativeEvent.error)}
        />
      </Animated.View>
    </View>
  )
}
const styles = StyleSheet.create({ stage: { flex: 1, overflow: 'hidden' } })
