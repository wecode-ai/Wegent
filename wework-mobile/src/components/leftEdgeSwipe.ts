import { PanResponder } from 'react-native'

interface LeftEdgeSwipe {
  width: number
  enabled?: () => boolean
  begin: () => void
  move: (distance: number) => void
  finish: (completed: boolean, velocity: number) => void
}

// Observe the initial touch without claiming taps. PanResponder resets dx on grant,
// so measure the drag from the original screen coordinate, including the first move.
export function leftEdgeSwipe({ width, enabled, begin, move, finish }: LeftEdgeSwipe) {
  let start = 0
  let cancelled = true
  return PanResponder.create({
    onStartShouldSetPanResponderCapture: ({ nativeEvent }) => {
      start = nativeEvent.pageX
      cancelled = nativeEvent.touches.length !== 1 || start > 24 || enabled?.() === false
      return false
    },
    onMoveShouldSetPanResponderCapture: (_, { dx, dy, numberActiveTouches }) => {
      if (numberActiveTouches !== 1 || (Math.abs(dy) > 8 && Math.abs(dy) > dx) || dx < -6)
        cancelled = true
      return !cancelled && dx > 6 && dx > Math.abs(dy) * 1.5
    },
    onPanResponderGrant: ({ nativeEvent }) => {
      begin()
      move(Math.max(0, nativeEvent.pageX - start))
    },
    onPanResponderStart: (_, { numberActiveTouches }) => {
      if (numberActiveTouches > 1) cancelled = true
    },
    onPanResponderMove: (_, { moveX, numberActiveTouches }) => {
      if (numberActiveTouches !== 1) cancelled = true
      if (!cancelled) move(Math.max(0, moveX - start))
    },
    onPanResponderReject: () => finish(false, 0),
    onPanResponderTerminate: () => finish(false, 0),
    onPanResponderRelease: ({ nativeEvent }, { vx }) => {
      const distance = nativeEvent.pageX - start
      const completed = distance > Math.min(width * 0.3, 120) || (distance > 32 && vx > 0.55)
      finish(!cancelled && completed && vx > -0.4 && enabled?.() !== false, vx)
    },
  }).panHandlers
}
