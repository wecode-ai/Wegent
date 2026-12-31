import { useCallback, useState } from 'react'
import { useFocusEffect } from '@react-navigation/native'
import { AppState, StyleSheet, View } from 'react-native'
import { Text, useTheme } from 'react-native-paper'
import { mobileTokens } from '@/mobileTokens'
import type { MobileWorkspaceChanges } from '@/types/workspaceGit'
import { WorkspaceNotGitRepositoryError } from '@/services/mobileWorkspaceGit'
import { conversationMetaColor } from './conversationLayout'
import { LiquidGlassButton } from './LiquidGlass'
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
  const tokens = mobileTokens(theme.dark)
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
    <View style={styles.touchArea}>
      <LiquidGlassButton
        accessibilityLabel={
          current?.status === 'ready'
            ? `分支变更，${current.changes.fileCount} 个文件，新增 ${current.changes.additions} 行，删除 ${current.changes.deletions} 行`
            : current?.status === 'error'
              ? '更改加载失败，打开重试'
              : '查看文件更改'
        }
        colorScheme={theme.dark ? 'dark' : 'light'}
        contentStyle={styles.content}
        fallbackStyle={{
          backgroundColor: tokens.cardSurface,
          borderColor: tokens.cardBorder,
        }}
        hitSlop={{ top: 7, bottom: 7 }}
        onPress={() => preview.openChangesBrowser()}
        style={styles.pill}
        testID="conversation-changes"
      >
        <Text
          variant="bodySmall"
          numberOfLines={1}
          style={[styles.summary, { color: conversationMetaColor(theme) }]}
        >
          {current?.status === 'ready'
            ? `分支 ${current.changes.fileCount} 个文件`
            : current?.status === 'error'
              ? '更改 · 加载失败'
              : '更改'}
        </Text>
        {current?.status === 'ready' ? (
          <>
            <Text variant="bodySmall" numberOfLines={1} style={{ color: tokens.additions }}>
              +{current.changes.additions}
            </Text>
            <Text variant="bodySmall" numberOfLines={1} style={{ color: tokens.deletions }}>
              −{current.changes.deletions}
            </Text>
          </>
        ) : null}
      </LiquidGlassButton>
    </View>
  )
}

const styles = StyleSheet.create({
  touchArea: { flexShrink: 1, minHeight: 44, justifyContent: 'center' },
  pill: { borderRadius: 15, overflow: 'hidden' },
  summary: { flexShrink: 1 },
  content: {
    flexWrap: 'nowrap',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    minHeight: 30,
  },
})
