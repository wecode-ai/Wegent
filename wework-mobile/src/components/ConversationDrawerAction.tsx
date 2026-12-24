import Ionicons from '@expo/vector-icons/Ionicons'
import { Pressable, StyleSheet, View } from 'react-native'
import { Text, useTheme } from 'react-native-paper'

export function ConversationDrawerAction({
  disabled = false,
  icon,
  label,
  onPress,
  showAddBadge = false,
  testID,
}: {
  disabled?: boolean
  icon: keyof typeof Ionicons.glyphMap
  label: string
  onPress: () => void
  showAddBadge?: boolean
  testID: string
}) {
  const theme = useTheme()
  return (
    <Pressable
      disabled={disabled}
      accessibilityState={{ disabled }}
      accessibilityLabel={label}
      accessibilityRole="button"
      onPress={onPress}
      style={({ pressed }) => [
        styles.actionRow,
        pressed && styles.actionRowPressed,
        disabled && { opacity: 0.4 },
      ]}
      testID={testID}
    >
      <View style={styles.actionIconCircle}>
        <Ionicons color={theme.colors.onSurface} name={icon} size={22} />
        {showAddBadge ? (
          <View style={[styles.actionAddBadge, { backgroundColor: theme.colors.primary }]}>
            <Ionicons color={theme.colors.onPrimary} name="add" size={13} />
          </View>
        ) : null}
      </View>
      <Text numberOfLines={1} style={styles.actionLabel} variant="titleMedium">
        {label}
      </Text>
    </Pressable>
  )
}

const styles = StyleSheet.create({
  actionRow: {
    height: 58,
    paddingHorizontal: 8,
    borderRadius: 20,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  actionRowPressed: { backgroundColor: 'rgba(128,128,128,0.16)' },
  actionIconCircle: {
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(128,128,128,0.18)',
  },
  actionAddBadge: {
    position: 'absolute',
    right: 0,
    bottom: 0,
    width: 16,
    height: 16,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  actionLabel: { flex: 1, fontSize: 17, fontWeight: '500' },
})
