import { useWorkspace } from './workspaceContext'
import { useFocusEffect } from '@react-navigation/native'
import { useCallback, useState } from 'react'
import { BackHandler, Image, Keyboard, Pressable, StyleSheet, View } from 'react-native'
import { useKeyboardState } from 'react-native-keyboard-controller'
import { useTheme } from 'react-native-paper'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import {
  WorkbenchTabActiveContext,
  WorkbenchTabBarVisibilityContext,
  useHomeTabActions,
  workbenchTabs,
  type WorkbenchTab,
  type MobileWorkbenchTabsProps,
} from './workbenchTabItems'

export function MobileWorkbenchTabs({
  renderHome,
  renderAssistant,
  renderApps,
}: MobileWorkbenchTabsProps) {
  const hidden = (useWorkspace()?.active ?? 'home') !== 'home'
  const [tab, setTab] = useState<WorkbenchTab>('home')
  const tabActions = useHomeTabActions(() => setTab('home'))
  const [assistantDetail, setAssistantDetail] = useState(false)
  const { bottom, left, right } = useSafeAreaInsets()
  const { colors, dark } = useTheme()
  const keyboardVisible = useKeyboardState(state => state.isVisible)
  const bottomPadding = Math.max(bottom, 8)
  const assistantBackdrop = dark ? '#151515' : colors.surface
  const backgroundColor = tab === 'assistant' ? assistantBackdrop : colors.background

  useFocusEffect(
    useCallback(() => {
      if (hidden || tab === 'home' || (tab === 'assistant' && assistantDetail)) return
      const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
        setTab('home')
        return true
      })
      return () => subscription.remove()
    }, [tab, assistantDetail, hidden])
  )

  return (
    <View style={[styles.page, { backgroundColor }]}>
      <View style={[styles.page, tab !== 'home' && styles.hidden]}>
        {renderHome(!hidden && tab === 'home', keyboardVisible ? undefined : 0)}
      </View>
      <WorkbenchTabActiveContext.Provider value={!hidden}>
        {tab === 'assistant' ? (
          <WorkbenchTabBarVisibilityContext.Provider value={setAssistantDetail}>
            {renderAssistant()}
          </WorkbenchTabBarVisibilityContext.Provider>
        ) : null}
        {tab === 'apps' ? renderApps() : null}
      </WorkbenchTabActiveContext.Provider>
      {keyboardVisible || (tab === 'assistant' && assistantDetail) ? null : (
        <View
          accessibilityRole="tablist"
          style={[
            styles.bar,
            {
              paddingBottom: bottomPadding,
              paddingLeft: left,
              paddingRight: right,
            },
          ]}
          testID="workbench-tab-bar"
        >
          {workbenchTabs.map(item => {
            const selected = item.id === tab
            return (
              <Pressable
                key={item.id}
                {...tabActions?.(item)}
                accessibilityLabel={item.label}
                accessibilityRole="tab"
                accessibilityState={{ selected }}
                onPress={() => {
                  if (selected) return
                  Keyboard.dismiss()
                  setTab(item.id)
                }}
                style={styles.target}
                testID={`workbench-tab-${item.id}`}
              >
                <View
                  style={[
                    styles.pill,
                    selected && { backgroundColor: dark ? '#2b2b2b' : colors.primaryContainer },
                  ]}
                >
                  <Image
                    accessible={false}
                    source={selected ? item.selectedIcon : item.icon}
                    style={[styles.icon, { tintColor: selected ? colors.onBackground : '#858585' }]}
                  />
                </View>
              </Pressable>
            )
          })}
        </View>
      )}
    </View>
  )
}

const styles = StyleSheet.create({
  page: { flex: 1 },
  hidden: { display: 'none' },
  bar: { flexDirection: 'row', justifyContent: 'center', gap: 20, paddingTop: 14 },
  target: { width: 68, minHeight: 44, justifyContent: 'center' },
  pill: { height: 42, borderRadius: 21, alignItems: 'center', justifyContent: 'center' },
  icon: { width: 24, height: 24 },
})
