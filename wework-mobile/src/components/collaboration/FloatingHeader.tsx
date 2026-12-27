import { useHeaderHeight } from '@react-navigation/elements'
import { useCallback, useState, type ReactNode } from 'react'
import { Platform, View, type LayoutChangeEvent } from 'react-native'
import { ConversationEdgeMask } from '../ConversationEdgeMask'

// The native navigation bar overlays content only on iOS.
export function useNavigationInset() {
  const height = useHeaderHeight()
  return Platform.OS === 'ios' ? height : 0
}

// Keep controls in flow until measured. Then transfer exactly that space to
// the scroll content, so the first row stays put and can scroll under them.
export function useFloatingHeader(controls: ReactNode, inset = 0) {
  const [height, setHeight] = useState(0)
  const measure = useCallback(({ nativeEvent }: LayoutChangeEvent) => {
    if (nativeEvent.layout.height > 0) setHeight(nativeEvent.layout.height)
  }, [])
  const ios = Platform.OS === 'ios'
  const floating = ios && height > 0
  const top = floating ? inset + height : 0
  const header = (
    <View
      pointerEvents="box-none"
      style={[
        floating && { position: 'absolute', zIndex: 1, left: 0, top: 0, right: 0 },
        { paddingTop: inset },
      ]}
    >
      {floating && <ConversationEdgeMask edge="top" height={top + 16} />}
      <View pointerEvents="box-none" onLayout={ios ? measure : undefined}>
        {controls}
      </View>
    </View>
  )
  return { header, top }
}
