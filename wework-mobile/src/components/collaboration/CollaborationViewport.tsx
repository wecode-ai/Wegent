import { useIsFocused } from '@react-navigation/native'
import type { ReactNode } from 'react'
import { KeyboardAvoidingView } from 'react-native-keyboard-controller'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { useDrawer, useWorkspace } from '../workspaceContext'
import type { Routes } from './context'
import { styles } from './controls'

export function CollaborationViewport({
  screen,
  children,
}: {
  screen: Exclude<keyof Routes, 'issue'> | 'owner'
  children: ReactNode
}) {
  const focused = useIsFocused()
  const area = useWorkspace()?.active
  const active = area === 'collaboration' || area === 'pending'
  const drawer = useDrawer()
  const { bottom } = useSafeAreaInsets()
  // Keep the measured frame stable while the keyboard moves. Its margin
  // accounts for the safe area so only the remaining overlap becomes padding.
  const marginBottom = screen === 'project' || screen === 'owner' ? bottom : 0
  return (
    <KeyboardAvoidingView
      {...(screen === 'overview' && focused && active && drawer?.panHandlers)}
      testID={'collab-viewport-' + screen}
      enabled={focused && !!active}
      automaticOffset
      behavior="padding"
      style={[styles.page, { marginBottom }]}
    >
      {children}
    </KeyboardAvoidingView>
  )
}
