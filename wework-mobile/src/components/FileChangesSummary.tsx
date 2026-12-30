import Ionicons from '@expo/vector-icons/Ionicons'
import { useState } from 'react'
import { Pressable, StyleSheet, View } from 'react-native'
import { Text, useTheme } from 'react-native-paper'
import { fileChangeLabel } from '@/domain/messagePresentation'
import { mobileTokens } from '@/mobileTokens'
import type { ChatFileChangesSummary } from '@/types/runtime'
import { conversationMetaColor } from './conversationLayout'
import { useMobileFilePreview } from './files/FilePreviewContext'

export function FileChangesSummary({ summary }: { summary: ChatFileChangesSummary }) {
  const theme = useTheme()
  const tokens = mobileTokens(theme.dark)
  const preview = useMobileFilePreview()
  const [expanded, setExpanded] = useState(false)
  const singleFile = summary.fileCount === 1 ? summary.files[0] : undefined
  return (
    <View style={styles.fileChangesContainer}>
      <Pressable
        accessibilityRole="button"
        onPress={() => setExpanded(current => !current)}
        accessibilityState={{ expanded }}
        hitSlop={6}
        style={styles.fileChangesToggle}
        testID="file-changes-toggle"
      >
        <Ionicons name="git-compare-outline" size={15} color={conversationMetaColor(theme)} />
        <Text
          numberOfLines={1}
          style={{ color: conversationMetaColor(theme), flexShrink: 1 }}
          variant="bodySmall"
        >
          本轮
          {singleFile ? fileChangeLabel(singleFile, false) : `已编辑 ${summary.fileCount} 个文件`}
        </Text>
        <Text style={{ color: tokens.additions, fontWeight: '600' }} variant="bodySmall">
          +{compactCount(summary.additions)}
        </Text>
        <Text style={{ color: tokens.deletions, fontWeight: '600' }} variant="bodySmall">
          −{compactCount(summary.deletions)}
        </Text>
        {summary.files.length ? (
          <Ionicons
            color={conversationMetaColor(theme)}
            name={expanded ? 'chevron-down' : 'chevron-forward'}
            size={16}
          />
        ) : null}
      </Pressable>
      {expanded && summary.files.length ? (
        <View
          style={[styles.fileChangesList, { backgroundColor: tokens.compactTagBg }]}
          testID="file-changes-list"
        >
          {summary.files.map(file => (
            <Pressable
              style={styles.fileChangeRow}
              key={`${file.oldPath ?? ''}:${file.path}`}
              accessibilityRole="button"
              accessibilityLabel={`查看 ${file.path}`}
              disabled={!preview || (!summary.source && !preview.target)}
              onPress={() =>
                summary.source
                  ? preview?.openChanges(summary.source, file.path)
                  : preview?.openWorkspaceFile(file.path)
              }
              testID={`message-file-preview-${file.path}`}
            >
              <Text
                numberOfLines={1}
                style={[styles.filePath, { color: theme.colors.onSurface }]}
                variant="bodySmall"
              >
                {file.changeType === 'renamed' && file.oldPath
                  ? `${file.oldPath} → ${file.path}`
                  : file.path}
              </Text>
              {!file.binary ? (
                <View style={styles.fileStats}>
                  <Text style={{ color: tokens.additions }} variant="bodySmall">
                    +{file.additions}
                  </Text>
                  <Text style={{ color: tokens.deletions }} variant="bodySmall">
                    −{file.deletions}
                  </Text>
                </View>
              ) : null}
            </Pressable>
          ))}
        </View>
      ) : null}
    </View>
  )
}

function compactCount(value: number): string {
  if (Math.abs(value) < 10_000) return String(value)
  return `${Number((value / 10_000).toFixed(1))}万`
}

const styles = StyleSheet.create({
  fileChangesContainer: { alignItems: 'flex-start', marginTop: 4 },
  fileChangesToggle: {
    maxWidth: '100%',
    minHeight: 32,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
  },
  fileChangesList: {
    width: '100%',
    borderRadius: 14,
    marginTop: 8,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  fileChangeRow: { minHeight: 38, flexDirection: 'row', alignItems: 'center', gap: 10 },
  filePath: { flex: 1 },
  fileStats: { flexDirection: 'row', gap: 8 },
})
