import { useWorkspace } from './workspaceContext'
import { FloatingTabBar, floatingTabLayout } from './FloatingTabBar'
import { useState, type ReactNode } from 'react'
import { Image, Keyboard, StyleSheet, View } from 'react-native'
import { useKeyboardState } from 'react-native-keyboard-controller'
import { useTheme } from 'react-native-paper'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import {
  WorkbenchTabActiveContext,
  WorkbenchTabBarVisibilityContext,
  useHomeTabActions,
  workbenchTabs,
  type MobileWorkbenchTabsProps,
} from './workbenchTabItems'

export function MobileWorkbenchTabs({
  renderHome,
  renderAssistant,
  renderApps,
}: MobileWorkbenchTabsProps) {
  const hidden = (useWorkspace()?.active ?? 'home') !== 'home'
  const [selected, setSelected] = useState(0)
  const tabActions = useHomeTabActions(() => setSelected(0))
  const [assistantDetail, setAssistantDetail] = useState(false)
  const hideTabBar = selected === 1 && assistantDetail
  const { bottom } = useSafeAreaInsets()
  const keyboardVisible = useKeyboardState(state => state.isVisible)
  const { colors, dark } = useTheme()
  const layout = floatingTabLayout(bottom)
  const dockBottom = layout.contentInset

  return (
    <View style={[styles.page, { backgroundColor: colors.background }]}>
      <TabPage active={!hidden && selected === 0} backgroundColor={colors.background}>
        {renderHome(!hidden && selected === 0, keyboardVisible ? undefined : dockBottom)}
      </TabPage>
      <TabPage
        active={!hidden && selected === 1}
        backgroundColor={dark ? '#151515' : colors.surface}
      >
        <WorkbenchTabBarVisibilityContext.Provider value={setAssistantDetail}>
          {renderAssistant(dockBottom)}
        </WorkbenchTabBarVisibilityContext.Provider>
      </TabPage>
      <TabPage active={!hidden && selected === 2} backgroundColor={colors.background}>
        {renderApps(dockBottom)}
      </TabPage>
      {!hideTabBar && (
        <FloatingTabBar
          layout={layout}
          testIDPrefix="workbench-tab"
          items={workbenchTabs}
          tabActions={tabActions}
          selected={selected}
          onSelect={(_, index) => {
            Keyboard.dismiss()
            setSelected(index)
          }}
          renderItem={(tab, active) => (
            <Image
              accessible={false}
              source={active ? tab.selectedIcon : tab.icon}
              style={[styles.icon, { tintColor: active ? colors.onBackground : '#858585' }]}
            />
          )}
        />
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
  icon: { width: 24, height: 24 },
})
