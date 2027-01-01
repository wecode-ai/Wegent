import { useState, type ComponentPropsWithRef } from 'react'
import { Platform, StyleSheet, Text, TextInput, View } from 'react-native'

import { singleLineProjectName } from '@/domain/runtimeConversationWorkspace'

type InputProps = ComponentPropsWithRef<typeof TextInput>

export function ProjectNameInput({ value, style, onChangeText, ...props }: InputProps) {
  const [correction, setCorrection] = useState<string>()
  const editName = (text: string) => {
    const name = singleLineProjectName(text)
    if (Platform.OS === 'ios') setCorrection(name === text ? undefined : name)
    onChangeText?.(name)
  }
  if (Platform.OS !== 'ios')
    return (
      <TextInput {...props} onChangeText={editName} style={[styles.input, style]} value={value} />
    )
  // Only control UITextView for the matching paste. Replacing "A B" with "A\nB"
  // leaves the draft unchanged, so defaultValue alone cannot correct the native text.
  // Ordinary edits must not echo a delayed Paper Portal value back to the keyboard.
  return (
    <TextInput
      {...props}
      {...(correction === value ? { value } : { defaultValue: value })}
      multiline
      onChangeText={editName}
      style={[styles.input, styles.multiline, style]}
      submitBehavior="submit"
    />
  )
}

// Native multiline edits can outpace the JS render that echoes them back on iOS.
// Seed once per mount. Only explicit replacements should reset native text and selection.
export function ProjectPathInput({ value, style, ...props }: InputProps) {
  const [initialPath] = useState(value)
  if (Platform.OS !== 'ios') {
    return <TextInput {...props} style={[styles.input, styles.multiline, style]} value={value} />
  }
  // Fabric measures the initial value of an uncontrolled field. Let matching text
  // size the row during edits without writing the draft back to the native editor.
  return (
    <View style={styles.pathBox}>
      <Text
        accessible={false}
        accessibilityElementsHidden
        pointerEvents="none"
        style={[styles.multiline, styles.pathMeasure]}
      >
        {value}
      </Text>
      <TextInput
        {...props}
        defaultValue={initialPath}
        style={[StyleSheet.absoluteFill, styles.multiline, style]}
      />
    </View>
  )
}

const styles = StyleSheet.create({
  pathBox: { flex: 1, minWidth: 0, minHeight: 50 },
  pathMeasure: { opacity: 0 },
  multiline: { paddingVertical: 13, lineHeight: 22, fontSize: 16 },
  input: { flex: 1, minWidth: 0, minHeight: 50, fontSize: 16, paddingVertical: 0 },
})
