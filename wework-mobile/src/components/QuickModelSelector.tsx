import Ionicons from '@expo/vector-icons/Ionicons'
import { BlurView } from 'expo-blur'
import * as Haptics from 'expo-haptics'
import { LinearGradient } from 'expo-linear-gradient'
import { useEffect, useRef, useState } from 'react'
import { Platform, Pressable, StyleSheet, View, type GestureResponderEvent } from 'react-native'
import { Text, useTheme } from 'react-native-paper'
import Animated, {
  FadeInDown,
  FadeOut,
  interpolate,
  interpolateColor,
  useAnimatedStyle,
  useDerivedValue,
  useSharedValue,
  withRepeat,
  withSequence,
  withSpring,
  withTiming,
} from 'react-native-reanimated'

import { reasoningLabel } from '@/domain/modelSelection'
import { mobileTokens } from '@/mobileTokens'
import { ModelControlSurface } from './ModelControlSurface'

interface QuickModelSelectorProps {
  effort: string | undefined
  efforts: string[]
  label: string
  sourceLabel: string
  supportsPersistent?: boolean
  onOpenAdvanced: () => void
  onSelectEffort: (effort: string) => void
  onTogglePersistent?: () => void
}

interface QuickModelDismissLayerProps {
  onDismiss: () => void
}

const trackHeight = 64
const thumbSize = 44
const trackInset = 32
const fillInset = 8
const dotSize = 10
const springConfig = { damping: 20, stiffness: 240, mass: 0.8 }

const STANDARD_BLUE = '#3B82F6'
const ULTRA_GRADIENT_LIGHT = ['#2563EB', '#A855F7'] as const
const ULTRA_GRADIENT_DARK = ['#3B82F6', '#C084FC'] as const
const PERSISTENT_GRADIENT_LIGHT = ['#532D8D', '#7C3AED', '#A855F7'] as const
const PERSISTENT_GRADIENT_DARK = ['#4C1D95', '#7C3AED', '#C084FC'] as const

const SPARKLES = [
  { left: '22%', top: '28%', size: 4, phaseOffset: 0 },
  { left: '46%', top: '66%', size: 5, phaseOffset: 0.25 },
  { left: '68%', top: '30%', size: 4, phaseOffset: 0.5 },
  { left: '84%', top: '60%', size: 3.5, phaseOffset: 0.75 },
] as const

export function QuickModelDismissLayer({ onDismiss }: QuickModelDismissLayerProps) {
  const theme = useTheme()
  return (
    <Animated.View
      entering={FadeInDown.duration(160)}
      exiting={FadeOut.duration(120)}
      style={styles.dismissLayer}
    >
      <BlurView
        intensity={26}
        tint={theme.dark ? 'dark' : 'light'}
        {...(Platform.OS === 'android'
          ? { experimentalBlurMethod: 'dimezisBlurView' as const }
          : {})}
        style={StyleSheet.absoluteFill}
      />
      <View
        pointerEvents="none"
        style={[
          StyleSheet.absoluteFill,
          { backgroundColor: theme.dark ? 'rgba(0,0,0,0.24)' : 'rgba(0,0,0,0.06)' },
        ]}
      />
      <Pressable
        accessibilityLabel="关闭模型选择"
        accessibilityRole="button"
        onPress={onDismiss}
        style={StyleSheet.absoluteFill}
        testID="quick-model-backdrop"
      />
    </Animated.View>
  )
}

export function QuickModelSelector({
  effort,
  efforts,
  label,
  sourceLabel,
  supportsPersistent = false,
  onOpenAdvanced,
  onSelectEffort,
  onTogglePersistent,
}: QuickModelSelectorProps) {
  const theme = useTheme()
  const tokens = mobileTokens(theme.dark)
  const [width, setWidth] = useState(0)
  const [dragIndex, setDragIndex] = useState<number | null>(null)
  const [dragOverPersistent, setDragOverPersistent] = useState(false)
  const [pullingPersistent, setPullingPersistent] = useState(false)
  const dragOriginX = useRef(0)
  const dragOverPersistentRef = useRef(false)
  const persistentSwipeStartX = useRef<number | null>(null)
  const persistentSwipedRef = useRef(false)
  const hasPersistentStep = supportsPersistent && Boolean(onTogglePersistent)
  const isPersistent = hasPersistentStep && effort === 'persistent' && dragIndex === null
  const previewPersistent = isPersistent || dragOverPersistent
  const resolvedIndex = isPersistent
    ? Math.max(0, efforts.length - 1)
    : Math.max(0, efforts.indexOf(effort ?? ''))
  const selectedIndex = dragIndex ?? resolvedIndex
  const displayedEffort = previewPersistent ? 'persistent' : (efforts[selectedIndex] ?? effort)
  const isUltra = displayedEffort === 'ultra'
  const selectedIndexRef = useRef(selectedIndex)
  selectedIndexRef.current = selectedIndex
  const effortsKey = efforts.join('|')
  const visualSteps = efforts.length
  const progress = useSharedValue(
    isPersistent ? 1 : efforts.length > 1 ? selectedIndex / (efforts.length - 1) : 0
  )
  const persistentPull = useSharedValue(0)
  const pulse = useSharedValue(0)
  const sparklePhase = useSharedValue(0)
  const trackWidth = useSharedValue(0)
  const thumbX = useDerivedValue(
    () => trackInset + progress.value * Math.max(0, trackWidth.value - trackInset * 2)
  )
  const fillWidth = useDerivedValue(() => {
    if (previewPersistent) return Math.max(0, trackWidth.value - fillInset * 2)
    return progress.value <= 0.001 ? 0 : Math.max(0, thumbX.value + thumbSize / 2 - fillInset)
  })
  const thumbStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: thumbX.value - thumbSize / 2 }],
  }))
  const fillStyle = useAnimatedStyle(() => ({ width: fillWidth.value }))
  const persistentButtonAnimatedStyle = useAnimatedStyle(() => ({
    transform: [{ scale: interpolate(persistentPull.value, [0, 1], [1, 1.09]) }],
  }))
  const persistentChargeFillStyle = useAnimatedStyle(() => ({
    opacity: interpolate(persistentPull.value, [0, 0.15, 1], [0, 0.4, 1]),
    transform: [{ scale: interpolate(persistentPull.value, [0, 1], [0.55, 1]) }],
  }))
  const pulseStyle = useAnimatedStyle(() => ({
    opacity: interpolate(pulse.value, [0, 0.4, 1], [0, 0.36, 0]),
    transform: [{ scaleX: interpolate(pulse.value, [0, 1], [0.7, 1]) }],
  }))

  useEffect(() => {
    if (dragIndex !== null) return
    const target = isPersistent
      ? 1
      : efforts.length > 1
        ? Math.max(0, efforts.indexOf(effort ?? '')) / (efforts.length - 1)
        : 0
    progress.value = withSpring(target, springConfig)
  }, [dragIndex, effort, effortsKey, isPersistent, progress])

  useEffect(() => {
    pulse.value = 0
    pulse.value = withTiming(1, { duration: 480 })
  }, [displayedEffort, pulse])

  useEffect(() => {
    if (isUltra || previewPersistent) {
      sparklePhase.value = 0
      sparklePhase.value = withRepeat(
        withSequence(withTiming(1, { duration: 900 }), withTiming(0, { duration: 900 })),
        -1,
        false
      )
    } else {
      sparklePhase.value = 0
    }
  }, [previewPersistent, isUltra, sparklePhase])

  const accessibleIndex = previewPersistent ? efforts.length : selectedIndex
  const adjustEffort = (action: string) => {
    if (dragIndex !== null || (action !== 'increment' && action !== 'decrement')) return
    const index = accessibleIndex + (action === 'increment' ? 1 : -1)
    if (index === efforts.length && hasPersistentStep) {
      onTogglePersistent?.()
      return
    }
    const next = efforts[index]
    if (next && next !== effort) {
      onSelectEffort(next)
      void Haptics.selectionAsync().catch(() => undefined)
    }
  }

  const selectAt = (locationX: number) => {
    if (!efforts.length || width <= trackInset * 2) return
    if (hasPersistentStep && locationX > width - 4) {
      const pull = Math.max(0, Math.min(1, (locationX - (width - 4)) / 36))
      const last = efforts.length - 1
      if (selectedIndexRef.current !== last) {
        selectedIndexRef.current = last
        setDragIndex(last)
      }
      persistentPull.value = pull
      progress.value = 1
      setPullingPersistent(pull > 0.05)
      const entered = pull >= 0.55
      if (entered !== dragOverPersistentRef.current) {
        dragOverPersistentRef.current = entered
        setDragOverPersistent(entered)
        void Haptics.selectionAsync().catch(() => undefined)
      }
      return
    }
    if (dragOverPersistentRef.current || pullingPersistent) {
      dragOverPersistentRef.current = false
      setDragOverPersistent(false)
      setPullingPersistent(false)
      persistentPull.value = withSpring(0, springConfig)
    }
    const ratio = Math.max(0, Math.min(1, (locationX - trackInset) / (width - trackInset * 2)))
    progress.value = ratio
    const index = Math.round(ratio * (efforts.length - 1))
    if (index !== selectedIndexRef.current) {
      selectedIndexRef.current = index
      setDragIndex(index)
      // With a persistent step, dragging previews both fixed levels and the mode until release.
      if (!hasPersistentStep) onSelectEffort(efforts[index]!)
      void Haptics.selectionAsync().catch(() => undefined)
    }
  }

  const startDrag = (event: GestureResponderEvent) => {
    dragOriginX.current = event.nativeEvent.pageX - event.nativeEvent.locationX
    dragOverPersistentRef.current = false
    setDragOverPersistent(false)
    setPullingPersistent(false)
    persistentPull.value = 0
    setDragIndex(selectedIndexRef.current)
    selectAt(event.nativeEvent.locationX)
  }

  const moveDrag = (event: GestureResponderEvent) => {
    selectAt(event.nativeEvent.pageX - dragOriginX.current)
  }

  const finishDrag = (commit: boolean) => {
    const persistent = dragOverPersistentRef.current
    dragOverPersistentRef.current = false
    setDragOverPersistent(false)
    setPullingPersistent(false)
    setDragIndex(null)
    persistentPull.value = withSpring(0, springConfig)
    if (!commit) {
      const current =
        effort === 'persistent' ? efforts.length - 1 : Math.max(0, efforts.indexOf(effort ?? ''))
      selectedIndexRef.current = current
      progress.value = withSpring(
        efforts.length > 1 ? current / (efforts.length - 1) : 0,
        springConfig
      )
      return
    }
    if (persistent) {
      if (supportsPersistent && effort !== 'persistent') onTogglePersistent?.()
      return
    }
    const next = efforts[selectedIndexRef.current]
    if (hasPersistentStep && next && next !== effort) onSelectEffort(next)
  }

  const effortTextColor = previewPersistent
    ? theme.dark
      ? '#BE95FA'
      : '#6D28D9'
    : isUltra
      ? theme.dark
        ? '#C084FC'
        : '#9333EA'
      : STANDARD_BLUE
  const thumbBorderColor = previewPersistent
    ? theme.dark
      ? '#C084FC'
      : '#6D28D9'
    : isUltra
      ? theme.dark
        ? '#C084FC'
        : '#A855F7'
      : STANDARD_BLUE
  const gradientColors = previewPersistent
    ? theme.dark
      ? PERSISTENT_GRADIENT_DARK
      : PERSISTENT_GRADIENT_LIGHT
    : theme.dark
      ? ULTRA_GRADIENT_DARK
      : ULTRA_GRADIENT_LIGHT

  return (
    <Animated.View
      entering={FadeInDown.duration(180)}
      exiting={FadeOut.duration(120)}
      style={styles.container}
      testID="quick-model-selector"
    >
      <Pressable
        accessibilityLabel={`高级模型设置，当前 ${sourceLabel} ${label} ${reasoningLabel(displayedEffort)}`}
        accessibilityRole="button"
        onPress={onOpenAdvanced}
        style={({ pressed }) => [styles.summaryButton, pressed && styles.pressed]}
        testID="quick-model-advanced"
      >
        <Text
          numberOfLines={1}
          style={[styles.modelLabel, { color: theme.colors.onSurface }]}
          testID="quick-model-name"
          variant="titleLarge"
        >
          {label}
        </Text>
        <Text
          style={[styles.effortLabel, { color: effortTextColor }]}
          testID="quick-model-effort"
          variant="titleLarge"
        >
          {reasoningLabel(displayedEffort)}
        </Text>
        <Ionicons color={theme.colors.onSurfaceVariant} name="chevron-forward" size={20} />
      </Pressable>
      <View style={styles.controlsRow}>
        <ModelControlSurface style={styles.track} testID="quick-model-track">
          {efforts.length ? (
            <View
              accessible
              accessibilityActions={[
                { name: 'increment', label: '提高智能等级' },
                { name: 'decrement', label: '降低智能等级' },
              ]}
              accessibilityLabel="智能等级"
              accessibilityRole="adjustable"
              accessibilityValue={{
                min: 1,
                max: efforts.length + (hasPersistentStep ? 1 : 0),
                now: accessibleIndex + 1,
                text: reasoningLabel(displayedEffort),
              }}
              onAccessibilityAction={event => adjustEffort(event.nativeEvent.actionName)}
              onLayout={event => {
                const nextWidth = event.nativeEvent.layout.width
                setWidth(nextWidth)
                trackWidth.value = nextWidth
              }}
              onMoveShouldSetResponder={() => true}
              onResponderGrant={startDrag}
              onResponderMove={moveDrag}
              onResponderRelease={() => finishDrag(true)}
              onResponderTerminate={() => finishDrag(false)}
              onResponderTerminationRequest={() => false}
              onStartShouldSetResponder={() => true}
              pointerEvents="box-only"
              style={styles.trackContent}
              testID="quick-reasoning-slider"
            >
              <Animated.View style={[styles.fill, { backgroundColor: STANDARD_BLUE }, fillStyle]}>
                {isUltra || previewPersistent ? (
                  <LinearGradient
                    colors={gradientColors}
                    end={{ x: 1, y: 0.5 }}
                    start={{ x: 0, y: 0.5 }}
                    style={StyleSheet.absoluteFill}
                  />
                ) : null}
                <Animated.View pointerEvents="none" style={[styles.accentPulse, pulseStyle]} />
                {isUltra || previewPersistent
                  ? SPARKLES.map((sparkle, index) => (
                      <SparkleParticle
                        key={index}
                        left={sparkle.left}
                        phase={sparklePhase}
                        phaseOffset={sparkle.phaseOffset}
                        size={sparkle.size}
                        top={sparkle.top}
                      />
                    ))
                  : null}
              </Animated.View>
              <View style={styles.dots}>
                {Array.from({ length: visualSteps }, (_, index) => (
                  <SliderDot
                    activeColor="rgba(255,255,255,0.52)"
                    count={visualSteps}
                    inactiveColor={theme.dark ? '#8e8e93' : '#b0b0b5'}
                    index={index}
                    key={index}
                    progress={progress}
                  />
                ))}
              </View>
              {width && !previewPersistent ? (
                <Animated.View
                  style={[
                    styles.thumb,
                    { borderColor: thumbBorderColor, backgroundColor: tokens.cardSurface },
                    thumbStyle,
                  ]}
                />
              ) : null}
            </View>
          ) : (
            <View
              accessibilityLabel="当前模型没有智能档位"
              accessibilityRole="text"
              style={styles.unavailableTrack}
              testID="quick-reasoning-unavailable"
            >
              <Text style={{ color: theme.colors.onSurfaceVariant }} variant="bodyLarge">
                当前模型没有智能档位
              </Text>
            </View>
          )}
        </ModelControlSurface>
        {supportsPersistent && onTogglePersistent ? (
          <Animated.View style={persistentButtonAnimatedStyle}>
            <Pressable
              accessibilityLabel={isPersistent ? '关闭持续模式' : '启用持续模式'}
              accessibilityRole="button"
              accessibilityState={{ selected: previewPersistent }}
              onPress={() => {
                if (persistentSwipedRef.current) {
                  // Press and touch-end can arrive in either order. Only touch-end commits the swipe.
                  if (persistentSwipeStartX.current === null) persistentSwipedRef.current = false
                  return
                }
                void Haptics.selectionAsync().catch(() => undefined)
                onTogglePersistent()
              }}
              onTouchCancel={() => {
                persistentSwipeStartX.current = null
                persistentSwipedRef.current = false
              }}
              onTouchEnd={() => {
                if (
                  persistentSwipeStartX.current !== null &&
                  persistentSwipedRef.current &&
                  isPersistent
                ) {
                  void Haptics.selectionAsync().catch(() => undefined)
                  onTogglePersistent()
                }
                persistentSwipeStartX.current = null
              }}
              onTouchMove={event => {
                if (!isPersistent || persistentSwipeStartX.current === null) return
                const dx = event.nativeEvent.pageX - persistentSwipeStartX.current
                persistentSwipedRef.current = dx < -22
              }}
              onTouchStart={event => {
                persistentSwipeStartX.current = event.nativeEvent.pageX
                persistentSwipedRef.current = false
              }}
              style={({ pressed }) => [
                styles.persistentButton,
                {
                  backgroundColor: previewPersistent
                    ? theme.dark
                      ? '#7C3AED'
                      : '#532D8D'
                    : tokens.cardSurface,
                  borderColor: previewPersistent
                    ? theme.dark
                      ? '#C084FC'
                      : '#7C3AED'
                    : tokens.cardBorder,
                },
                pressed && styles.pressed,
              ]}
              testID="quick-persistent-toggle"
            >
              {!previewPersistent ? (
                <Animated.View
                  pointerEvents="none"
                  style={[
                    styles.persistentChargeFill,
                    { backgroundColor: theme.dark ? '#7C3AED' : '#532D8D' },
                    persistentChargeFillStyle,
                  ]}
                />
              ) : null}
              <Ionicons
                color={previewPersistent ? '#ffffff' : theme.colors.onSurfaceVariant}
                name="infinite-outline"
                size={24}
              />
            </Pressable>
          </Animated.View>
        ) : null}
      </View>
      {supportsPersistent ? (
        <Text
          style={[styles.persistentHint, { color: theme.colors.onSurfaceVariant }]}
          testID="quick-persistent-hint"
          variant="bodySmall"
        >
          {dragOverPersistent
            ? '松开以开启持续模式'
            : pullingPersistent
              ? '继续右拖进入持续模式'
              : isPersistent
                ? '点击 ∞ 或向左拖动，返回普通思考等级'
                : '右拖至 ∞ 或点击右侧 ∞ 开启持续模式'}
        </Text>
      ) : null}
    </Animated.View>
  )
}

function SparkleParticle({
  left,
  phase,
  phaseOffset,
  size,
  top,
}: {
  left: `${number}%`
  phase: { value: number }
  phaseOffset: number
  size: number
  top: `${number}%`
}) {
  const animatedStyle = useAnimatedStyle(() => {
    const shifted = (phase.value + phaseOffset) % 1
    return {
      opacity: interpolate(shifted, [0, 0.5, 1], [0.25, 1, 0.35]),
      transform: [
        { scale: interpolate(shifted, [0, 0.5, 1], [0.75, 1.35, 0.85]) },
        { translateY: interpolate(shifted, [0, 0.5, 1], [1.5, -2, 1.5]) },
      ],
    }
  })
  return (
    <Animated.View
      pointerEvents="none"
      style={[
        styles.sparkle,
        { left, top, width: size, height: size, borderRadius: size / 2 },
        animatedStyle,
      ]}
    />
  )
}

function SliderDot({
  activeColor,
  count,
  inactiveColor,
  index,
  progress,
}: {
  activeColor: string
  count: number
  inactiveColor: string
  index: number
  progress: { value: number }
}) {
  const dotStyle = useAnimatedStyle(() => {
    const position = progress.value * Math.max(0, count - 1)
    const active = Math.max(0, Math.min(1, position - index + 0.5))
    return {
      backgroundColor: interpolateColor(active, [0, 1], [inactiveColor, activeColor]),
      opacity: interpolate(active, [0, 1], [0.9, 1]),
      transform: [{ scale: interpolate(active, [0, 1], [1, 1.08]) }],
    }
  })
  return <Animated.View style={[styles.dot, dotStyle]} testID={`quick-visual-dot-${index}`} />
}

const styles = StyleSheet.create({
  dismissLayer: { position: 'absolute', inset: 0 },
  container: { paddingHorizontal: 20, paddingBottom: 14 },
  summaryButton: {
    alignSelf: 'center',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    maxWidth: '100%',
    minHeight: 44,
    marginBottom: 14,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  modelLabel: {
    flexShrink: 1,
    fontWeight: '600',
    textAlign: 'center',
  },
  effortLabel: { flexShrink: 0, fontWeight: '600' },
  pressed: { opacity: 0.55, transform: [{ scale: 0.96 }] },
  controlsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  track: {
    flex: 1,
    height: trackHeight,
    borderRadius: trackHeight / 2,
    borderWidth: 1,
    borderColor: 'rgba(60,60,67,0.12)',
    shadowColor: '#000000',
    shadowOffset: { width: 0, height: 8 },
    shadowOpacity: 0.08,
    shadowRadius: 18,
    overflow: 'hidden',
  },
  trackContent: { flex: 1, justifyContent: 'center' },
  unavailableTrack: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    opacity: 0.62,
  },
  fill: {
    position: 'absolute',
    left: fillInset,
    top: fillInset,
    bottom: fillInset,
    borderRadius: (trackHeight - fillInset * 2) / 2,
    overflow: 'hidden',
  },
  accentPulse: {
    position: 'absolute',
    inset: 0,
    backgroundColor: 'rgba(255,255,255,0.45)',
  },
  sparkle: {
    position: 'absolute',
    backgroundColor: '#ffffff',
  },
  dots: {
    paddingHorizontal: trackInset - dotSize / 2,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  dot: { width: dotSize, height: dotSize, borderRadius: dotSize / 2 },
  thumb: {
    position: 'absolute',
    top: (trackHeight - thumbSize) / 2,
    width: thumbSize,
    height: thumbSize,
    borderRadius: thumbSize / 2,
    borderWidth: 3,
    backgroundColor: '#ffffff',
    shadowColor: '#000000',
    shadowOffset: { width: 0, height: 3 },
    shadowOpacity: 0.16,
    shadowRadius: 6,
  },
  persistentButton: {
    width: trackHeight,
    height: trackHeight,
    borderRadius: trackHeight / 2,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
    shadowColor: '#000000',
    shadowOffset: { width: 0, height: 6 },
    shadowOpacity: 0.1,
    shadowRadius: 14,
  },
  persistentChargeFill: {
    position: 'absolute',
    inset: 0,
    borderRadius: trackHeight / 2,
  },
  persistentHint: {
    marginTop: 8,
    textAlign: 'center',
    fontSize: 12.5,
    lineHeight: 17,
  },
})
