import { memo } from 'react'
import { Host, Picker, Text } from '@expo/ui/swift-ui'
import { labelsHidden, pickerStyle, tag } from '@expo/ui/swift-ui/modifiers'
import { useWindowDimensions, View } from 'react-native'
import { useTheme } from 'react-native-paper'
import { SegmentOptions, type SegmentProps } from './SegmentOptions'

const modifiers = [pickerStyle('segmented'), labelsHidden()]

function SystemSegments<T extends string>(props: SegmentProps<T>) {
  const { items, value, change, id, label, inline } = props
  const { dark } = useTheme()
  const { fontScale, width } = useWindowDimensions()
  // A segmented picker truncates instead of wrapping its individual labels.
  const labelWidth = Math.max(...items.map(([, text]) => text.length)) * 13 * fontScale
  if ((labelWidth + 24) * items.length > width - 36 || fontScale > 1.5)
    return <SegmentOptions {...props} vertical />
  return (
    <View style={{ marginHorizontal: inline ? 0 : 16 }}>
      <Host style={{ height: 44 }} ignoreSafeArea="all" colorScheme={dark ? 'dark' : 'light'}>
        <Picker
          label={label}
          selection={value}
          onSelectionChange={change}
          modifiers={modifiers}
          testID={'collab-' + id}
        >
          {items.map(([key, title]) => (
            <Text key={key} testID={'collab-' + id + '-' + key} modifiers={[tag(key)]}>
              {title}
            </Text>
          ))}
        </Picker>
      </Host>
    </View>
  )
}

export const Segments = memo(SystemSegments) as typeof SystemSegments
