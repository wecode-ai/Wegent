import { Pressable, View } from 'react-native'
import { Text, useTheme } from 'react-native-paper'

export type SegmentProps<T extends string> = {
  items: readonly (readonly [T, string])[]
  value: T
  change: (v: T) => void
  id: string
  label: string
  inline?: boolean
}
export function SegmentOptions<T extends string>({
  items,
  value,
  change,
  id,
  label,
  inline,
  vertical,
}: SegmentProps<T> & { vertical?: boolean }) {
  const { colors, dark } = useTheme()
  return (
    <View
      accessibilityRole="tablist"
      accessibilityLabel={label}
      style={{
        marginHorizontal: inline ? 0 : 16,
        padding: 3,
        flexDirection: vertical ? 'column' : 'row',
        backgroundColor: colors.surfaceVariant,
        borderRadius: 15,
        marginVertical: 8,
      }}
    >
      {items.map(([key, label]) => (
        <Pressable
          key={key}
          testID={'collab-' + id + '-' + key}
          accessibilityRole="tab"
          accessibilityState={{ selected: value === key }}
          onPress={() => change(key)}
          style={[
            !vertical && { flex: 1 },
            { alignItems: 'center', justifyContent: 'center', minHeight: 44, borderRadius: 12 },
            value === key && {
              backgroundColor: dark ? '#47474c' : 'white',
              boxShadow: '0 1px 5px rgba(0,0,0,0.11)',
            },
          ]}
        >
          <Text
            style={{
              fontWeight: value === key ? '600' : '400',
              color: value === key ? colors.onSurface : colors.secondary,
            }}
          >
            {label}
          </Text>
        </Pressable>
      ))}
    </View>
  )
}
