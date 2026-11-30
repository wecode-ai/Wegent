import { DRAWER_EDGE_INSET } from '@/domain/drawerLayout'
import { useState, type ReactNode } from 'react'
import { Image, Keyboard, Pressable, StyleSheet, View } from 'react-native'
import Animated, { ReduceMotion, useAnimatedStyle, withSpring } from 'react-native-reanimated'
import { useKeyboardState } from 'react-native-keyboard-controller'
import { useTheme } from 'react-native-paper'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { ConversationEdgeMask } from './ConversationEdgeMask'
import { LiquidGlassSurface } from './LiquidGlass'
import {
  WorkbenchTabActiveContext,
  WorkbenchTabBarVisibilityContext,
  workbenchTabs,
  type MobileWorkbenchTabsProps,
} from './workbenchTabItems'

const tabWidth = 68
const tabHeight = 42
const tabGap = 20
const tabStride = tabWidth + tabGap
const spring = {
  damping: 25,
  stiffness: 300,
  overshootClamping: true,
  reduceMotion: ReduceMotion.System,
}

export function MobileWorkbenchTabs({
  renderHome,
  renderAssistant,
  renderApps,
}: MobileWorkbenchTabsProps) {
  const [selected, setSelected] = useState(0)
  const [assistantDetail, setAssistantDetail] = useState(false)
  const hideTabBar = selected === 1 && assistantDetail
  const [pressed, setPressed] = useState<number | null>(null)
  const { bottom } = useSafeAreaInsets()
  const keyboardVisible = useKeyboardState(state => state.isVisible)
  const { colors, dark } = useTheme()
  const navBottom = Math.max(DRAWER_EDGE_INSET, bottom - 3)
  const dockBottom = navBottom + tabHeight + 18
  const indicator = useAnimatedStyle(() => ({
    transform: [
      { translateX: withSpring((pressed ?? selected) * tabStride, spring) },
      { scaleX: withSpring(pressed === null ? 1 : 1.14, spring) },
      { scaleY: withSpring(pressed === null ? 1 : 1.07, spring) },
    ],
  }))

  return (
    <View style={[styles.page, { backgroundColor: colors.background }]}>
      <TabPage active={selected === 0} backgroundColor={colors.background}>
        {renderHome(selected === 0, keyboardVisible ? undefined : dockBottom)}
      </TabPage>
      <TabPage active={selected === 1} backgroundColor={dark ? '#151515' : colors.surface}>
        <WorkbenchTabBarVisibilityContext.Provider value={setAssistantDetail}>
          {renderAssistant(dockBottom)}
        </WorkbenchTabBarVisibilityContext.Provider>
      </TabPage>
      <TabPage active={selected === 2} backgroundColor={colors.background}>
        {renderApps(dockBottom)}
      </TabPage>
      {!hideTabBar && (
        <>
          <View pointerEvents="none" style={[StyleSheet.absoluteFill, styles.mask]}>
            <ConversationEdgeMask edge="bottom" height={dockBottom} />
          </View>
          <View
            accessibilityRole="tablist"
            style={[styles.bar, { bottom: navBottom }]}
            testID="workbench-tab-bar"
          >
            <Animated.View pointerEvents="none" style={[styles.indicator, indicator]}>
              <LiquidGlassSurface
                colorScheme={dark ? 'dark' : 'light'}
                fallbackStyle={{ backgroundColor: dark ? '#2b2b2b' : colors.primaryContainer }}
                isInteractive={false}
                style={styles.indicatorGlass}
              >
                {null}
              </LiquidGlassSurface>
            </Animated.View>
            {workbenchTabs.map((tab, index) => {
              const active = index === selected
              return (
                <Pressable
                  key={tab.id}
                  accessibilityLabel={tab.label}
                  accessibilityRole="tab"
                  accessibilityState={{ selected: active }}
                  onPressIn={() => setPressed(index)}
                  onPressOut={() => setPressed(null)}
                  onPress={() => {
                    if (active) return
                    Keyboard.dismiss()
                    setSelected(index)
                  }}
                  style={styles.tab}
                  testID={`workbench-tab-${tab.id}`}
                >
                  <Image
                    accessible={false}
                    source={active ? tab.selectedIcon : tab.icon}
                    style={[styles.icon, { tintColor: active ? colors.onBackground : '#858585' }]}
                  />
                </Pressable>
              )
            })}
          </View>
        </>
      )}
    </View>
  )
}

function TabPage({
  active,
  backgroundColor,
  children,
}: {
  active: boolean
  backgroundColor?: string
  children: ReactNode
}) {
  return (
    <WorkbenchTabActiveContext.Provider value={active}>
      <View
        accessibilityElementsHidden={!active}
        pointerEvents={active ? 'auto' : 'none'}
        style={[StyleSheet.absoluteFill, { zIndex: active ? 1 : 0, backgroundColor }]}
      >
        {children}
      </View>
    </WorkbenchTabActiveContext.Provider>
  )
}

const styles = StyleSheet.create({
  page: { flex: 1 },
  mask: { zIndex: 2 },
  bar: {
    zIndex: 3,
    position: 'absolute',
    alignSelf: 'center',
    flexDirection: 'row',
    columnGap: tabGap,
  },
  indicator: { position: 'absolute', top: 1, left: 0, width: tabWidth, height: tabHeight },
  indicatorGlass: { flex: 1, borderRadius: tabHeight / 2 },
  tab: { width: tabWidth, height: 44, alignItems: 'center', justifyContent: 'center' },
  icon: { width: 24, height: 24 },
})
