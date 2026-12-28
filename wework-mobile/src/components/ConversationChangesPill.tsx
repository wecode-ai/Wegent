import { conversationMetaColor } from './conversationLayout'
import { useCallback, useState } from 'react'
import { useFocusEffect } from '@react-navigation/native'
import { AppState, Pressable, StyleSheet } from 'react-native'
import { Text, useTheme } from 'react-native-paper'
import type { MobileWorkspaceChanges } from '@/types/workspaceGit'
import { WorkspaceNotGitRepositoryError } from '@/services/mobileWorkspaceGit'
import { useMobileFilePreview, type MobileFilePreviewActions } from './files/FilePreviewContext'

type ChangesState = {
  key: string
  owner: MobileFilePreviewActions['loadChanges']
} & (
  { status: 'ready'; changes: MobileWorkspaceChanges } | { status: 'loading' | 'error' | 'not-git' }
)

/** Owns only the active conversation's Git summary; opening the sheet reloads its full state. */
export function ConversationChangesPill({ revision }: { revision: string }) {
  const preview = useMobileFilePreview()
  const theme = useTheme()
  const [state, setState] = useState<ChangesState | null>(null)
  const target = preview?.target
  const loadChanges = preview?.loadChanges
  const key = JSON.stringify([
    target?.deviceId,
    target?.path,
    target?.taskId,
    target?.workspaceSource,
  ])
  useFocusEffect(
    useCallback(() => {
      if (!target || !loadChanges) return
      let controller: AbortController | null = null
      const load = () => {
        controller?.abort()
        const current = new AbortController()
        controller = current
        // A refresh does not change the workspace's last resolved visibility.
        // Resetting it would insert/remove a row and move the entire chat.
        setState(previous =>
          previous?.key === key && previous.owner === loadChanges
            ? previous
            : { key, owner: loadChanges, status: 'loading' }
        )
        void loadChanges({ mode: 'branch' }, current.signal).then(
          changes => {
            if (!current.signal.aborted)
              setState({ key, owner: loadChanges, status: 'ready', changes })
          },
          cause => {
            if (!current.signal.aborted)
              setState({
                key,
                owner: loadChanges,
                status: cause instanceof WorkspaceNotGitRepositoryError ? 'not-git' : 'error',
              })
          }
        )
      }
      load()
      const listener = AppState.addEventListener('change', value => {
        if (value === 'active') load()
      })
      return () => {
        controller?.abort()
        listener.remove()
      }
    }, [key, loadChanges, target, revision])
  )
  if (!target || !preview) return null
  const current = state?.key === key && state.owner === loadChanges ? state : null
  if (
    current?.status === 'not-git' ||
    (current?.status === 'ready' && current.changes.fileCount === 0)
  )
    return null
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={
        current?.status === 'ready'
          ? `分支变更，${current.changes.fileCount} 个文件，新增 ${current.changes.additions} 行，删除 ${current.changes.deletions} 行`
          : current?.status === 'error'
            ? '更改加载失败，打开重试'
            : '查看文件更改'
      }
      onPress={() => preview.openChangesBrowser()}
      style={({ pressed }) => [styles.content, pressed && styles.pressed]}
      testID="conversation-changes"
    >
      <Text variant="bodySmall" style={{ color: conversationMetaColor(theme) }}>
        {current?.status === 'ready'
          ? `分支 ${current.changes.fileCount} 个文件`
          : current?.status === 'error'
            ? '更改 · 加载失败'
            : '更改'}
      </Text>
      {current?.status === 'ready' ? (
        <>
          <Text variant="bodySmall" style={{ color: theme.dark ? '#72c879' : '#3b8c3c' }}>
            +{current.changes.additions}
          </Text>
          <Text variant="bodySmall" style={{ color: theme.dark ? '#ff858b' : '#cf4658' }}>
            −{current.changes.deletions}
          </Text>
        </>
      ) : null}
    </Pressable>
  )
}

const styles = StyleSheet.create({
  pressed: { opacity: 0.55 },
  content: {
    maxWidth: '100%',
    flexWrap: 'wrap',
    alignContent: 'center',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    minHeight: 44,
  },
})
