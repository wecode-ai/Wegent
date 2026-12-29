import Ionicons from '@expo/vector-icons/Ionicons'
import { useEffect, useMemo, useState } from 'react'
import { FlatList, Platform, Pressable, ScrollView, StyleSheet, View } from 'react-native'
import { ActivityIndicator, Text, useTheme } from 'react-native-paper'
import { mobileTokens } from '@/mobileTokens'
import type { MobileWorkspaceFileTarget } from '@/domain/mobileFileTarget'
import {
  WorkspaceDiffReads,
  loadMobileWorkspaceChanges,
  WorkspaceNotGitRepositoryError,
} from '@/services/mobileWorkspaceGit'
import type { RuntimeApi } from '@/services/runtimeApi'
import type {
  WorkspaceChangeSummary,
  MobileWorkspaceChanges,
  WorkspaceGitSelection,
} from '@/types/workspaceGit'
import type { FileLocation } from './FileBrowserModal'
import { FileBrowserHeader, FileErrorState, FileSegments } from './FileBrowserChrome'

const statusLabels = {
  added: '新增',
  deleted: '删除',
  modified: '修改',
  renamed: '重命名',
} as const
const modeLabels = {
  branch: '分支',
  unstaged: '未暂存',
  staged: '已暂存',
  commit: '最近一次提交',
} as const
const emptyLabels = {
  branch: '没有分支更改',
  unstaged: '没有未暂存的更改',
  staged: '没有已暂存的更改',
  commit: '没有提交更改',
} as const
const INLINE_FILE_LINE_BUDGET = 120

export function FileChangesView({
  api,
  target,
  selection,
  onSelectionChange,
  onFiles,
  onNavigate,
  onClose,
}: {
  api: RuntimeApi
  target: MobileWorkspaceFileTarget
  selection: WorkspaceGitSelection
  onSelectionChange: (selection: WorkspaceGitSelection) => void
  onFiles: () => void
  onNavigate: (location: FileLocation) => void
  onClose: () => void
}) {
  const theme = useTheme()
  const [result, setResult] = useState<{ scope: string; value: MobileWorkspaceChanges } | null>(
    null
  )
  const [branchName, setBranchName] = useState('')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<Error | null>(null)
  const [revision, setRevision] = useState(0)
  const scope = JSON.stringify([
    target.deviceId,
    target.taskId,
    target.path,
    selection.mode,
    revision,
  ])
  const changes = result?.scope === scope ? result.value : null
  const notGitRepository = error instanceof WorkspaceNotGitRepositoryError
  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setError(null)
    setResult(null)
    setBranchName('')
    if (selection.mode === 'branch') {
      void api
        .getWorkspaceGitBranch(target.deviceId, target.path, controller.signal, target.taskId)
        .then(
          name => {
            if (!controller.signal.aborted) setBranchName(name)
          },
          () => {
            /* Detached HEAD has no branch label. */
          }
        )
    }
    void loadMobileWorkspaceChanges(api, target, selection, controller.signal)
      .then(
        value => {
          if (!controller.signal.aborted) setResult({ scope, value })
        },
        cause => {
          if (!controller.signal.aborted)
            setError(cause instanceof Error ? cause : new Error(String(cause)))
        }
      )
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => controller.abort()
  }, [api, target, selection, scope, revision])
  const refresh = () => setRevision(value => value + 1)
  const [, updateStats] = useState(0)
  const reads = useMemo(
    () => new WorkspaceDiffReads(api, () => updateStats(n => n + 1)),
    [api, changes]
  )
  useEffect(() => () => reads.dispose(), [reads])
  const openFile = (file: WorkspaceChangeSummary) => {
    const request = {
      kind: 'git-diff' as const,
      target,
      selection,
      path: file.path,
      oldPath: file.oldPath,
    }
    reads.transfer(file.path, request)
    onNavigate({ kind: 'file', request })
  }
  return (
    <View style={styles.screen}>
      <FileBrowserHeader
        title={target.path.split(/[\\/]/).filter(Boolean).at(-1) || '更改'}
        path={target.path}
        onClose={onClose}
        subtitle={
          <View style={styles.subtitle}>
            <Text variant="bodySmall" style={{ color: theme.colors.onSurfaceVariant }}>
              {modeLabels[selection.mode]}
            </Text>
            {changes && changes.fileCount ? (
              <DiffCounts
                pending={changes.pendingFiles > reads.additions.size}
                additions={changes.additions + reads.extra}
                deletions={changes.deletions}
              />
            ) : null}
          </View>
        }
        actions={[
          ...(['branch', 'unstaged', 'staged', 'commit'] as const).map(mode => ({
            label: modeLabels[mode],
            icon: 'git-branch-outline' as const,
            testID: `files-changes-mode-${mode}`,
            selected: selection.mode === mode,
            onPress: () => onSelectionChange({ mode }),
          })),
          { label: '刷新更改', icon: 'refresh', testID: 'files-changes-refresh', onPress: refresh },
        ]}
      />
      <View style={[styles.tabs, { borderBottomColor: theme.colors.outlineVariant }]}>
        <FileSegments
          value="changes"
          onChange={value => {
            if (value === 'files') onFiles()
          }}
          items={[
            { value: 'changes', label: '已修改', testID: 'files-tab-changes' },
            { value: 'files', label: '所有文件', testID: 'files-tab-files' },
          ]}
        />
      </View>
      {loading ? (
        <ActivityIndicator
          style={styles.loading}
          testID="files-changes-loading"
          color={theme.colors.onSurfaceVariant}
        />
      ) : null}
      {error && !notGitRepository ? (
        <FileErrorState
          title="暂时无法读取更改"
          message={error.message}
          testID="files-changes-error"
          retryTestID="files-changes-retry"
          onRetry={refresh}
          compact
        />
      ) : null}
      {notGitRepository ? (
        <View style={styles.empty} testID="files-changes-not-git">
          <Ionicons name="folder-outline" size={44} color={theme.colors.onSurfaceVariant} />
          <Text variant="titleLarge" style={styles.emptyTitle}>
            此目录不是 Git 仓库
          </Text>
          <Text
            variant="bodyMedium"
            style={[styles.explanation, { color: theme.colors.onSurfaceVariant }]}
          >
            可切换到“所有文件”浏览此目录。
          </Text>
        </View>
      ) : changes?.fileCount ? (
        <FlatList
          style={styles.screen}
          contentContainerStyle={styles.cards}
          data={changes.files}
          extraData={reads.additions.size}
          keyExtractor={file => file.path}
          testID="files-changes-list"
          renderItem={({ item }) => (
            <ChangedFileCard
              file={item}
              reads={reads}
              changes={changes}
              onOpen={() => openFile(item)}
            />
          )}
        />
      ) : !loading && !error && changes ? (
        <View style={styles.empty} testID="files-changes-empty">
          <Ionicons
            name="checkmark-circle-outline"
            size={44}
            color={theme.colors.onSurfaceVariant}
          />
          <Text variant="titleLarge" style={styles.emptyTitle}>
            {emptyLabels[selection.mode]}
          </Text>
          <Text variant="bodyLarge" style={{ color: theme.colors.onSurfaceVariant }}>
            代码更改将显示在此处。
          </Text>
        </View>
      ) : (
        <View style={styles.screen} />
      )}
      {selection.mode === 'branch' && changes && branchName ? (
        <View
          style={[styles.comparison, { borderTopColor: theme.colors.outlineVariant }]}
          testID="files-changes-comparison"
        >
          <Text
            variant="bodyLarge"
            numberOfLines={1}
            style={[styles.branch, { color: theme.colors.onSurfaceVariant }]}
          >
            {branchName}
          </Text>
          <Ionicons name="arrow-forward" size={24} color={theme.colors.onSurfaceVariant} />
          <Text variant="bodyLarge" style={{ color: theme.colors.onSurfaceVariant }}>
            主分支
          </Text>
        </View>
      ) : null}
    </View>
  )
}

function DiffCounts({
  additions,
  deletions,
  pending,
}: {
  additions: number
  deletions: number
  pending?: boolean
}) {
  const theme = useTheme()
  return (
    <View style={styles.counts}>
      <Text variant="bodySmall" style={{ color: theme.dark ? '#74c878' : '#3f923b' }}>
        {pending ? (additions ? '+' + additions + '…' : '+…') : '+' + additions}
      </Text>
      <Text variant="bodySmall" style={{ color: theme.dark ? '#f07885' : '#d34c5b' }}>
        −{deletions}
      </Text>
    </View>
  )
}

function ChangedFileCard({
  file,
  reads,
  changes,
  onOpen,
}: {
  file: WorkspaceChangeSummary
  reads: WorkspaceDiffReads
  changes: MobileWorkspaceChanges
  onOpen: () => void
}) {
  const theme = useTheme()
  const parts = file.path.split('/')
  const name = parts.pop()
  const directory = parts.join('/')
  const [expanded, setExpanded] = useState(false)
  const [patch, setPatch] = useState<string>()
  const [error, setError] = useState<Error>()
  const [attempt, retry] = useState(0)
  useEffect(() => {
    if (!expanded || patch !== undefined) return
    let active = true
    setError(undefined)
    void reads.load(changes, file).then(
      value => {
        if (active) setPatch(value)
      },
      cause => {
        if (active) setError(cause instanceof Error ? cause : new Error(String(cause)))
      }
    )
    return () => {
      active = false
    }
  }, [reads, changes, file, expanded, patch, attempt])
  const lines = useMemo(() => patch?.split('\n', INLINE_FILE_LINE_BUDGET + 1) ?? [], [patch])
  const hunkStart = lines.findIndex(line => line.startsWith('@@'))
  const binary = lines.some(line => line.startsWith('Binary files ') || line === 'GIT binary patch')
  const deferred = lines.length > INLINE_FILE_LINE_BUDGET || (patch?.length ?? 0) > 64000
  const tokens = mobileTokens(theme.dark)
  return (
    <View
      style={[styles.card, { backgroundColor: tokens.cardSurface, borderColor: tokens.cardBorder }]}
      testID={`files-change-${file.path}`}
    >
      <View
        style={[
          styles.cardHeader,
          { backgroundColor: tokens.cardSurface, borderBottomColor: tokens.separator },
          expanded && { borderBottomWidth: StyleSheet.hairlineWidth },
        ]}
      >
        <Pressable
          style={styles.toggle}
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          accessibilityLabel={statusLabels[file.status] + ' ' + file.path}
          onPress={() => setExpanded(value => !value)}
          testID={`files-change-toggle-${file.path}`}
        >
          <Ionicons
            name={expanded ? 'chevron-down' : 'chevron-forward'}
            size={18}
            color={theme.colors.onSurface}
          />
          <View style={styles.grow}>
            <Text variant="bodyMedium" numberOfLines={1} style={styles.fileName}>
              {name}
            </Text>
            <Text
              variant="bodySmall"
              numberOfLines={1}
              style={{ color: theme.colors.onSurfaceVariant }}
            >
              {statusLabels[file.status]}
              {directory ? ' · ' + directory : ''}
            </Text>
          </View>
          <DiffCounts
            pending={file.pendingAdditions && !reads.additions.has(file.path)}
            additions={reads.additions.get(file.path) ?? file.additions}
            deletions={file.deletions}
          />
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`查看 ${file.path} 的更改`}
          testID={`files-change-open-${file.path}`}
          onPress={onOpen}
          style={styles.open}
        >
          <Ionicons name="open-outline" size={22} color={theme.colors.onSurface} />
        </Pressable>
      </View>
      {!expanded ? null : error ? (
        <FileErrorState
          compact
          title="暂时无法读取文件差异"
          message={error.message}
          testID={`files-change-error-${file.path}`}
          retryTestID={`files-change-retry-${file.path}`}
          onRetry={() => retry(value => value + 1)}
        />
      ) : patch === undefined ? (
        <ActivityIndicator style={styles.loading} testID={`files-change-loading-${file.path}`} />
      ) : deferred ? (
        <Text
          variant="bodySmall"
          style={[styles.deferred, { color: theme.colors.onSurfaceVariant }]}
        >
          差异较长，点击右上角图标查看完整内容。
        </Text>
      ) : binary ? (
        <Text
          variant="bodySmall"
          style={[styles.deferred, { color: theme.colors.onSurfaceVariant }]}
        >
          二进制文件已更改。
        </Text>
      ) : hunkStart < 0 ? (
        <Text
          variant="bodySmall"
          style={[styles.deferred, { color: theme.colors.onSurfaceVariant }]}
        >
          {file.oldPath && file.oldPath !== file.path
            ? `重命名自 ${file.oldPath}`
            : '文件属性已更改。'}
        </Text>
      ) : (
        <ScrollView horizontal testID={`files-change-inline-${file.path}`}>
          <View style={styles.inlineDiff}>
            {lines.slice(hunkStart).map((line, index) => (
              <Text
                key={index}
                variant="bodySmall"
                style={[
                  styles.code,
                  {
                    color: theme.colors.onSurface,
                    backgroundColor: line.startsWith('+')
                      ? theme.dark
                        ? '#193722'
                        : '#e8f5e9'
                      : line.startsWith('-')
                        ? theme.dark
                          ? '#402126'
                          : '#fce8e9'
                        : undefined,
                  },
                ]}
              >
                {line}
              </Text>
            ))}
          </View>
        </ScrollView>
      )}
    </View>
  )
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  grow: { flex: 1, minWidth: 0 },
  subtitle: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  counts: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  tabs: {
    paddingHorizontal: 16,
    paddingTop: 6,
    paddingBottom: 6,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  loading: { paddingVertical: 12 },
  cards: { paddingHorizontal: 16, paddingTop: 16, paddingBottom: 24 },
  card: {
    marginBottom: 14,
    overflow: 'hidden',
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
  },
  toggle: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 48 },
  open: { height: 48, width: 48, alignItems: 'center', justifyContent: 'center' },
  cardHeader: {
    minHeight: 56,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingRight: 4,
  },
  fileName: { fontWeight: '600' },
  deferred: { paddingHorizontal: 16, paddingVertical: 16 },
  inlineDiff: { paddingVertical: 4, minWidth: '100%' },
  code: { fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace', paddingHorizontal: 12 },
  empty: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingBottom: 16,
    gap: 4,
    paddingHorizontal: 24,
  },
  emptyTitle: { textAlign: 'center', marginTop: 20 },
  explanation: { textAlign: 'center' },
  comparison: {
    minHeight: 56,
    borderTopWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    gap: 10,
  },
  branch: { flexShrink: 1 },
})
