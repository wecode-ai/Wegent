import type { ReactNode } from 'react'
import { StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native'
import { useTheme } from 'react-native-paper'

import { mobileTokens } from '@/mobileTokens'
import { LiquidGlassSurface } from './LiquidGlass'

interface ModelControlSurfaceProps {
  children: ReactNode
  showBackground?: boolean
  style: StyleProp<ViewStyle>
  testID: string
}

export function ModelControlSurface({
  children,
  showBackground = true,
  style,
  testID,
}: ModelControlSurfaceProps) {
  const theme = useTheme()
  const tokens = mobileTokens(theme.dark)
  const shape = StyleSheet.flatten(style)

  return (
    <View style={style} testID={testID}>
      {showBackground ? (
        <View pointerEvents="none" style={StyleSheet.absoluteFill}>
          <LiquidGlassSurface
            colorScheme={theme.dark ? 'dark' : 'light'}
            fallbackStyle={{
              backgroundColor: tokens.cardSurface,
              borderColor: tokens.cardBorder,
            }}
            glassEffectStyle="regular"
            isInteractive={false}
            style={[StyleSheet.absoluteFill, { borderRadius: shape?.borderRadius }]}
          >
            {null}
          </LiquidGlassSurface>
        </View>
      ) : null}
      {children}
    </View>
  )
}
