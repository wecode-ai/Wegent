import Ionicons from '@expo/vector-icons/Ionicons'
import { createContext, type PropsWithChildren, useContext, useState } from 'react'
import {
  type GestureResponderEvent,
  Keyboard,
  Pressable,
  StyleSheet,
  type TextLayoutEvent,
  useWindowDimensions,
  View,
} from 'react-native'
import { Text, useTheme } from 'react-native-paper'

import { mobileTokens } from '@/mobileTokens'
import type { ChatMessage } from '@/types/runtime'
import { conversationBody, conversationMetaColor } from './conversationLayout'

const previewLines = 5
const UserMessageLayout = createContext('')

export function UserMessageLayoutProvider({ children }: PropsWithChildren) {
  const { width, fontScale } = useWindowDimensions()
  return (
    <UserMessageLayout.Provider value={`${width}:${fontScale}`}>
      {children}
    </UserMessageLayout.Provider>
  )
}

export function UserMessageBubble({
  message,
  onLongPress,
}: {
  message: ChatMessage
  onLongPress: (event: GestureResponderEvent) => void
}) {
  const theme = useTheme()
  const tokens = mobileTokens(theme.dark)
  const layout = useContext(UserMessageLayout)
  const [fold, setFold] = useState<{ content: string; layout: string; expanded: boolean }>()
  const collapsible = fold?.layout === layout && fold.content === message.content
  const expanded = collapsible && fold.expanded
  const color = conversationMetaColor(theme)

  // A five-line native cap hides overflow from onTextLayout. Probe one extra line
  // on the same text, then let native truncation render the five-line preview.
  function measure({ nativeEvent }: TextLayoutEvent) {
    if (nativeEvent.lines.length > previewLines) {
      setFold({
        content: message.content,
        layout,
        expanded: fold?.content === message.content && fold.expanded,
      })
    } else if (fold) {
      setFold(undefined)
    }
  }

  function press() {
    Keyboard.dismiss()
    if (collapsible) setFold({ ...fold, expanded: !expanded })
  }

  return (
    <Pressable
      accessibilityHint={message.runtimeGuidance ? '长按管理引导' : '长按可复制消息'}
      accessibilityRole={collapsible ? 'button' : undefined}
      accessibilityState={collapsible ? { expanded } : undefined}
      delayLongPress={350}
      onLongPress={onLongPress}
      onPress={press}
      style={({ pressed }) => [
        styles.bubble,
        { backgroundColor: tokens.userBubbleBg, borderColor: tokens.userBubbleBorder },
        pressed && styles.pressed,
      ]}
      testID={`message-${message.id}`}
    >
      <Text
        key={layout}
        numberOfLines={expanded ? undefined : collapsible ? previewLines : previewLines + 1}
        onTextLayout={collapsible ? undefined : measure}
        style={styles.text}
      >
        {message.content}
      </Text>
      {collapsible && (
        <View style={styles.toggle} testID={`message-toggle-${message.id}`}>
          <Text variant="bodySmall" style={{ color }}>
            {expanded ? '收起' : '展开'}
          </Text>
          <Ionicons name={expanded ? 'chevron-up' : 'chevron-down'} size={14} color={color} />
        </View>
      )}
    </Pressable>
  )
}

const styles = StyleSheet.create({
  bubble: {
    paddingHorizontal: 13,
    paddingVertical: 9,
    borderRadius: 20,
    borderWidth: StyleSheet.hairlineWidth,
    gap: 4,
  },
  text: { ...conversationBody, letterSpacing: -0.2, includeFontPadding: false },
  pressed: { opacity: 0.82 },
  toggle: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 2 },
})
