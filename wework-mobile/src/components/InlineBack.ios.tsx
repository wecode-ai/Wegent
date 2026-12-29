import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Animated, useWindowDimensions } from 'react-native'
import { leftEdgeSwipe } from './leftEdgeSwipe'
import type { InlineBackProps } from './InlineBack'

// Only for panels that change in place, outside the native navigation stack.
// Keep a single responder across form edits and streaming message updates.
export function InlineBack({ children, onBack }: InlineBackProps) {
  const { width } = useWindowDimensions()
  const back = useRef(onBack)
  useLayoutEffect(() => {
    back.current = onBack
  }, [onBack])
  const [translation] = useState(() => new Animated.Value(0))
  const handlers = useMemo(
    () =>
      leftEdgeSwipe({
        width,
        enabled: () => !!back.current,
        begin: () => translation.stopAnimation(),
        move: distance => translation.setValue(distance * 0.32),
        finish: completed => {
          if (completed && back.current) {
            translation.setValue(0)
            back.current()
          } else {
            Animated.spring(translation, {
              toValue: 0,
              overshootClamping: true,
              speed: 26,
              useNativeDriver: true,
            }).start()
          }
        },
      }),
    [translation, width]
  )
  return (
    <Animated.View {...handlers} style={{ flex: 1, transform: [{ translateX: translation }] }}>
      {children}
    </Animated.View>
  )
}
