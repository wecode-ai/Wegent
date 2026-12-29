import { LinearGradient } from 'expo-linear-gradient'
import { memo } from 'react'
import { StyleSheet } from 'react-native'
import { useTheme } from 'react-native-paper'

interface ConversationEdgeMaskProps {
  edge: 'top' | 'bottom'
  height: number
}

const dark = [
  '#000000',
  'rgba(0,0,0,0.98)',
  'rgba(0,0,0,0.94)',
  'rgba(0,0,0,0.62)',
  'rgba(0,0,0,0)',
] as const
const light = [
  '#ffffff',
  'rgba(255,255,255,0.98)',
  'rgba(255,255,255,0.94)',
  'rgba(255,255,255,0.62)',
  'rgba(255,255,255,0)',
] as const

export const ConversationEdgeMask = memo(function ConversationEdgeMask({
  edge,
  height,
}: ConversationEdgeMaskProps) {
  const theme = useTheme()
  // Keep the fade within 32pt of the reading area as the controls grow.
  const fade = Math.min(1, 32 / height)
  return (
    <LinearGradient
      colors={theme.dark ? dark : light}
      start={{ x: 0.5, y: edge === 'top' ? 0 : 1 }}
      end={{ x: 0.5, y: edge === 'top' ? 1 : 0 }}
      locations={[0, 1 - fade, 1 - fade / 2, 1 - fade / 4, 1]}
      pointerEvents="none"
      style={[styles.mask, edge === 'top' ? styles.top : styles.bottom, { height }]}
      testID={`conversation-${edge}-mask`}
    />
  )
})

const styles = StyleSheet.create({
  mask: { position: 'absolute', left: 0, right: 0 },
  top: { top: 0 },
  bottom: { bottom: 0 },
})
