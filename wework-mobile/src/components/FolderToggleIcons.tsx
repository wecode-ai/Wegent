import Ionicons from '@expo/vector-icons/Ionicons'
import { useEffect, useRef } from 'react'
import { Animated, Easing } from 'react-native'

export function AnimatedSectionChevron({
  color,
  expanded,
  reduceMotion,
}: {
  color: string
  expanded: boolean
  reduceMotion: boolean
}) {
  const rotation = useRef(
    typeof Animated?.Value === 'function' ? new Animated.Value(expanded ? 1 : 0) : null
  ).current

  useEffect(() => {
    if (!rotation) return
    if (reduceMotion || typeof Animated?.timing !== 'function') {
      rotation.setValue(expanded ? 1 : 0)
      return
    }
    Animated.timing(rotation, {
      toValue: expanded ? 1 : 0,
      duration: 200,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: true,
    }).start()
  }, [expanded, reduceMotion, rotation])

  if (!rotation || !Animated?.View) {
    return <Ionicons color={color} name={expanded ? 'chevron-down' : 'chevron-forward'} size={14} />
  }

  const rotate = rotation.interpolate({
    inputRange: [0, 1],
    outputRange: ['0deg', '90deg'],
  })

  return (
    <Animated.View style={{ transform: [{ rotate }] }}>
      <Ionicons color={color} name="chevron-forward" size={14} />
    </Animated.View>
  )
}

export function AnimatedFolderIcon({
  color,
  expanded,
  reduceMotion,
}: {
  color: string
  expanded: boolean
  reduceMotion: boolean
}) {
  const scale = useRef(typeof Animated?.Value === 'function' ? new Animated.Value(1) : null).current
  const mounted = useRef(false)

  useEffect(() => {
    if (!mounted.current) {
      mounted.current = true
      return
    }
    if (!scale || reduceMotion || typeof Animated?.sequence !== 'function') return
    Animated.sequence([
      Animated.timing(scale, {
        toValue: 0.86,
        duration: 85,
        easing: Easing.out(Easing.quad),
        useNativeDriver: true,
      }),
      Animated.spring(scale, {
        toValue: 1,
        friction: 6,
        tension: 180,
        useNativeDriver: true,
      }),
    ]).start()
  }, [expanded, reduceMotion, scale])

  const icon = (
    <Ionicons color={color} name={expanded ? 'folder-open-outline' : 'folder-outline'} size={20} />
  )

  if (!scale || !Animated?.View) return icon

  return <Animated.View style={{ transform: [{ scale }] }}>{icon}</Animated.View>
}
