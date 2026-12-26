import Ionicons from '@expo/vector-icons/Ionicons'
import { Pressable, StyleSheet, useWindowDimensions, View } from 'react-native'
import { useKeyboardState } from 'react-native-keyboard-controller'
import { Portal, Text, useTheme } from 'react-native-paper'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import { mobileTokens } from '@/mobileTokens'
import { LiquidGlassSurface } from './LiquidGlass'

export interface MessageMenuAnchor {
  x: number
  y: number
}

interface MessageContextMenuProps {
  anchor: MessageMenuAnchor | null
  onCopy?: () => void
  copyFilename?: boolean
  correction?: { label: string; open: () => void }
  onDismiss: () => void
}

const MENU_WIDTH = 112
const MENU_HEIGHT = 52
const EDGE_INSET = 12
const ANCHOR_GAP = 10

export function MessageContextMenu({
  anchor,
  onCopy,
  copyFilename,
  onDismiss,
  correction,
}: MessageContextMenuProps) {
  const theme = useTheme()
  const tokens = mobileTokens(theme.dark)
  const { height, width } = useWindowDimensions()
  const insets = useSafeAreaInsets()
  const keyboardHeight = useKeyboardState(state => (state.isVisible ? state.height : 0))

  if (!anchor || (!onCopy && !correction)) return null

  const leftEdge = insets.left + EDGE_INSET
  const rightEdge = width - insets.right - EDGE_INSET
  const topEdge = insets.top + EDGE_INSET
  const bottomEdge = height - Math.max(insets.bottom, keyboardHeight) - EDGE_INSET
  const widthNeeded = correction || copyFilename ? 186 : MENU_WIDTH
  const heightNeeded = (onCopy ? MENU_HEIGHT : 8) + (correction ? 48 : 0)
  const left = Math.max(leftEdge, Math.min(anchor.x - widthNeeded / 2, rightEdge - widthNeeded))
  const fitsBelow = anchor.y + ANCHOR_GAP + heightNeeded <= bottomEdge
  const preferredTop = fitsBelow ? anchor.y + ANCHOR_GAP : anchor.y - heightNeeded - ANCHOR_GAP
  const top = Math.max(topEdge, Math.min(preferredTop, bottomEdge - heightNeeded))

  return (
    <Portal>
      <Pressable
        accessibilityLabel="关闭消息菜单"
        accessibilityRole="button"
        onPress={onDismiss}
        style={styles.backdrop}
        testID="message-menu-backdrop"
      >
        <Pressable
          accessibilityViewIsModal
          onPress={event => event.stopPropagation()}
          style={[
            styles.positioner,
            styles.shadow,
            { left, top, width: widthNeeded, shadowOpacity: theme.dark ? 0.45 : 0.14 },
          ]}
          testID="message-context-menu"
        >
          <LiquidGlassSurface
            colorScheme={theme.dark ? 'dark' : 'light'}
            fallbackStyle={{
              backgroundColor: theme.dark ? 'rgba(28, 29, 34, 0.96)' : 'rgba(255, 255, 255, 0.96)',
              borderColor: tokens.cardBorder,
            }}
            glassEffectStyle="regular"
            isInteractive
            style={[
              styles.glass,
              {
                borderColor: theme.dark ? 'rgba(255, 255, 255, 0.12)' : 'rgba(0, 0, 0, 0.08)',
              },
            ]}
          >
            {onCopy && (
              <Pressable
                accessibilityLabel={copyFilename ? '复制文件名' : '复制消息'}
                accessibilityRole="button"
                onPress={onCopy}
                style={({ pressed }) => [styles.action, pressed && styles.actionPressed]}
                testID="message-copy"
              >
                <View style={styles.iconCircle}>
                  <Ionicons color={theme.colors.onSurface} name="copy-outline" size={17} />
                </View>
                <Text style={styles.label} variant="titleMedium">
                  {copyFilename ? '复制文件名' : '复制'}
                </Text>
              </Pressable>
            )}
            {correction && (
              <Pressable
                accessibilityRole="button"
                style={[styles.action, { height: 48 }]}
                testID="message-correct-guidance"
                onPress={correction.open}
              >
                <View style={styles.iconCircle}>
                  <Ionicons color={theme.colors.onSurface} name="create-outline" size={17} />
                </View>
                <Text style={styles.label} variant="titleMedium">
                  {correction.label}
                </Text>
              </Pressable>
            )}
          </LiquidGlassSurface>
        </Pressable>
      </Pressable>
    </Portal>
  )
}

const styles = StyleSheet.create({
  backdrop: { position: 'absolute', inset: 0 },
  positioner: { position: 'absolute', width: MENU_WIDTH, borderRadius: 18 },
  shadow: {
    shadowColor: '#000000',
    shadowRadius: 16,
    shadowOffset: { width: 0, height: 6 },
    elevation: 8,
  },
  glass: {
    padding: 4,
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  action: {
    height: 44,
    paddingHorizontal: 7,
    borderRadius: 14,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
  },
  actionPressed: { backgroundColor: 'rgba(128,128,128,0.16)' },
  iconCircle: {
    width: 30,
    height: 30,
    borderRadius: 15,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(128,128,128,0.18)',
  },
  label: { flex: 1, fontSize: 15, fontWeight: '500' },
})
