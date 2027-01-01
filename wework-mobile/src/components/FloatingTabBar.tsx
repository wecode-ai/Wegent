import { useState, type ReactNode } from 'react'
import { Pressable, StyleSheet, View, type PressableProps } from 'react-native'
import Animated, { ReduceMotion, useAnimatedStyle, withSpring } from 'react-native-reanimated'
import { useTheme } from 'react-native-paper'
import { DRAWER_EDGE_INSET } from '@/domain/drawerLayout'
import { ConversationEdgeMask } from './ConversationEdgeMask'
import { LiquidGlassSurface } from './LiquidGlass'

const spring = {
  damping: 25,
  stiffness: 300,
  overshootClamping: true,
  reduceMotion: ReduceMotion.System,
}

export function floatingTabLayout(safeBottom: number, labelled = false) {
  const bottom = Math.max(DRAWER_EDGE_INSET, safeBottom - 3)
  const height = labelled ? 52 : 42
  return {
    bottom,
    height,
    width: labelled ? 88 : 68,
    gap: labelled ? 8 : 20,
    contentInset: bottom + height + 18,
  }
}

export function FloatingTabBar<T extends { id: string; label: string }>({
  layout,
  items,
  selected,
  onSelect,
  tabActions,
  renderItem,
  testIDPrefix,
}: {
  layout: ReturnType<typeof floatingTabLayout>
  items: readonly T[]
  selected: number
  onSelect: (item: T, index: number) => void
  tabActions?: (item: T) => PressableProps | undefined
  renderItem: (item: T, active: boolean) => ReactNode
  testIDPrefix: string
}) {
  const { colors, dark } = useTheme()
  const [pressed, setPressed] = useState<number | null>(null)
  const { bottom, width, height, gap, contentInset } = layout
  const stride = width + gap
  const indicator = useAnimatedStyle(() => ({
    transform: [
      { translateX: withSpring((pressed ?? selected) * stride, spring) },
      { scaleX: withSpring(pressed === null ? 1 : 1.14, spring) },
      { scaleY: withSpring(pressed === null ? 1 : 1.07, spring) },
    ],
  }))

  return (
    <>
      <View pointerEvents="none" style={[StyleSheet.absoluteFill, styles.mask]}>
        <ConversationEdgeMask edge="bottom" height={contentInset} />
      </View>
      <View
        accessibilityRole="tablist"
        style={[styles.bar, { bottom, columnGap: gap }]}
        testID={testIDPrefix + '-bar'}
      >
        <Animated.View
          pointerEvents="none"
          style={[styles.indicator, { width, height }, indicator]}
        >
          <LiquidGlassSurface
            colorScheme={dark ? 'dark' : 'light'}
            fallbackStyle={{ backgroundColor: dark ? '#2b2b2b' : colors.primaryContainer }}
            isInteractive={false}
            style={{ flex: 1, borderRadius: height / 2 }}
          >
            {null}
          </LiquidGlassSurface>
        </Animated.View>
        {items.map((item, index) => {
          const active = index === selected
          return (
            <Pressable
              key={item.id}
              {...tabActions?.(item)}
              accessibilityLabel={item.label}
              accessibilityRole="tab"
              accessibilityState={{ selected: active }}
              onPressIn={() => setPressed(index)}
              onPressOut={() => setPressed(null)}
              onPress={() => {
                if (!active) onSelect(item, index)
              }}
              style={[styles.tab, { width, height: height + 2 }]}
              testID={testIDPrefix + '-' + item.id}
            >
              {renderItem(item, active)}
            </Pressable>
          )
        })}
      </View>
    </>
  )
}

const styles = StyleSheet.create({
  mask: { zIndex: 2 },
  bar: { zIndex: 3, position: 'absolute', alignSelf: 'center', flexDirection: 'row' },
  indicator: { position: 'absolute', top: 1, left: 0 },
  tab: { alignItems: 'center', justifyContent: 'center', gap: 2 },
})
