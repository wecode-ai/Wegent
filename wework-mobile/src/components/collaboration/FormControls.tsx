import { LiquidGlassSurface } from '../LiquidGlass'
import type { ReactNode } from 'react'
import { Pressable, StyleSheet, TextInput, View, type TextInputProps } from 'react-native'
import { Text } from 'react-native-paper'
import { InterfaceIcon } from '../InterfaceIcon'
import type { InterfaceIconProps } from '../InterfaceIcon.types'
import { styles, usePalette } from './controls'

export function SearchField(
  props: Pick<TextInputProps, 'testID' | 'autoFocus' | 'placeholder' | 'value' | 'onChangeText'>
) {
  const { colors, sub, accent, dark } = usePalette()
  return (
    <LiquidGlassSurface
      colorScheme={dark ? 'dark' : 'light'}
      isInteractive={false}
      fallbackStyle={{ backgroundColor: colors.surfaceVariant }}
      style={[
        styles.row,
        {
          borderRadius: 23,
          paddingLeft: 14,
          paddingRight: 8,
          gap: 8,
        },
      ]}
    >
      <InterfaceIcon name="search" size={18} color={sub} />
      <TextInput
        {...props}
        accessibilityRole="search"
        accessibilityLabel={props.placeholder}
        clearButtonMode="while-editing"
        autoCapitalize="none"
        autoCorrect={false}
        returnKeyType="search"
        selectionColor={accent}
        placeholderTextColor={sub}
        style={[
          styles.fill,
          {
            fontSize: 17,
            minHeight: 46,
            color: colors.onSurface,
            paddingVertical: 9,
            paddingHorizontal: 0,
          },
        ]}
      />
    </LiquidGlassSurface>
  )
}

export function FormGroup({ children }: { children: ReactNode }) {
  const { colors } = usePalette()
  return (
    <View
      style={{ backgroundColor: colors.surfaceVariant, borderRadius: 16, paddingHorizontal: 14 }}
    >
      {children}
    </View>
  )
}

export function ChoiceRow({
  id,
  icon,
  label,
  detail,
  selected,
  disclosure,
  onPress,
  separator,
}: {
  id: string
  icon?: InterfaceIconProps['name']
  label: string
  detail?: string
  selected?: boolean
  disclosure?: boolean
  onPress: () => void
  separator?: boolean
}) {
  const { accent, colors, sub } = usePalette()
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected }}
      testID={'collab-' + id}
      onPress={onPress}
      style={({ pressed }) => [
        styles.row,
        {
          minHeight: 50,
          paddingVertical: 11,
          opacity: pressed ? 0.5 : 1,
          borderTopWidth: separator ? StyleSheet.hairlineWidth : 0,
          borderColor: colors.outlineVariant,
        },
      ]}
    >
      {icon && <InterfaceIcon name={icon} size={20} color={accent} />}
      <View style={[styles.fill, { gap: 2 }]}>
        <Text style={{ fontSize: 17, color: colors.onSurface }}>{label}</Text>
        {!!detail && <Text style={{ fontSize: 15, color: sub }}>{detail}</Text>}
      </View>
      {selected && <InterfaceIcon name="checkmark" color={accent} size={18} />}
      {disclosure && <InterfaceIcon name="chevron-forward" color={sub} size={13} />}
    </Pressable>
  )
}
