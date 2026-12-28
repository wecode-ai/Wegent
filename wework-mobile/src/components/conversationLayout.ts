import type { MD3Theme } from 'react-native-paper'

export const conversationBody = { fontSize: 16, lineHeight: 23 } as const
export const messageEdgeInset = 10

export function conversationMetaColor(theme: MD3Theme) {
  return theme.dark ? theme.colors.onSurfaceVariant : theme.colors.tertiary
}
