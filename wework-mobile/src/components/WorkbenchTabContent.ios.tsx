import { useContext, type ReactNode } from 'react'
import Animated, { ReduceMotion, useAnimatedStyle, withTiming } from 'react-native-reanimated'

import { WorkbenchTabActiveContext } from './workbenchTabItems'

export function WorkbenchTabContent({ children }: { children: ReactNode }) {
  const active = useContext(WorkbenchTabActiveContext)
  const fade = useAnimatedStyle(() => ({
    opacity: active ? withTiming(1, { duration: 180, reduceMotion: ReduceMotion.System }) : 0.84,
  }))

  return active === undefined ? (
    children
  ) : (
    <Animated.View style={[{ flex: 1 }, fade]}>{children}</Animated.View>
  )
}
