import { InlineBack } from '../InlineBack'
import { resolveMarkdownResource } from '@/services/markdownImages'
import { showErrorAlert } from '@/services/errorAlerts'
import * as Clipboard from 'expo-clipboard'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  type GestureResponderEvent,
  Modal,
  Platform,
  ScrollView,
  StyleSheet,
  TextInput,
  View,
} from 'react-native'
import {
  ActivityIndicator,
  MD3DarkTheme,
  Portal,
  Text,
  ThemeProvider,
  useTheme,
} from 'react-native-paper'
import { KeyboardAvoidingView } from 'react-native-keyboard-controller'
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context'
import {
  resolveWorkspaceFilePath,
  workspaceParentPath,
} from '../../../../packages/chat-core/src/workspace-file-paths'
import { canPreviewSource, canSearchPreview, canSwitchPreviewMode } from '../../../preview/protocol'
import { imageSwipeStep } from '../../../preview/imageSwipe'
import { formatFileSize, mobileFileKey, mobileFileName } from '@/domain/mobileFiles'
import { mobileTokens } from '@/mobileTokens'
import type { MobileWorkspaceFileTarget } from '@/domain/mobileFileTarget'
import type { MobileVisualizationLocation } from '@/services/mobileVisualization'
import type { MobileFileStore } from '@/services/mobileFileStore'
import type { RuntimeApi } from '@/services/runtimeApi'
import type { LoadedMobileFile, MobileFileRequest, RecentMobileFile } from '@/types/files'
import type { WorkspaceGitSelection } from '@/types/workspaceGit'
import { FileDirectoryBrowser } from './FileDirectoryBrowser'
import type { ImageNavigation } from './FilePreviewContext'
import { MobileDocumentPreview } from './MobileDocumentPreview'
import { MobileVisualizationPreview } from './MobileVisualizationPreview'
import {
  FileAction,
  FileBrowserHeader,
  FileErrorState,
  FileGlassAction,
  FilePreviewModes,
  FileTextAction,
  type FileMenuAction,
} from './FileBrowserChrome'

export type FileLocation =
  | MobileVisualizationLocation
  | { kind: 'directory'; target: MobileWorkspaceFileTarget; tab?: 'files' | 'recent' }
  | { kind: 'changes'; target: MobileWorkspaceFileTarget; selection?: WorkspaceGitSelection }
  | { kind: 'file'; request: MobileFileRequest }

interface FileBrowserModalProps {
  api: RuntimeApi
  apiBaseUrl: string
  store: MobileFileStore
  location: FileLocation
  gallery?: ImageNavigation
  recent: RecentMobileFile[]
  onClose: () => void
  onBack: () => void
  onNavigate: (location: FileLocation) => void
  onLoaded: (request: MobileFileRequest, document: LoadedMobileFile) => void
  onPositionChange: (request: MobileFileRequest, position: number) => void
  onLink: (href: string, target: MobileWorkspaceFileTarget | null) => void
}

export function FileBrowserModal(props: FileBrowserModalProps) {
  const theme = useTheme()
  return (
    <ThemeProvider theme={props.gallery ? MD3DarkTheme : theme}>
      <FileBrowserSheet {...props} />
    </ThemeProvider>
  )
}

function FileBrowserSheet(props: FileBrowserModalProps) {
  const theme = useTheme()
  const tokens = mobileTokens(theme.dark)
  const { location } = props
  const fullScreen = location.kind === 'visualization' || !!props.gallery
  return (
    <Modal
      visible
      presentationStyle={fullScreen ? 'fullScreen' : 'pageSheet'}
      animationType="slide"
      allowSwipeDismissal
      onRequestClose={Platform.OS === 'ios' ? props.onClose : props.onBack}
    >
      <SafeAreaProvider style={styles.screen}>
        <InlineBack onBack={props.onBack}>
          <Portal.Host>
            <SafeAreaView
              testID="file-browser-safe-area"
              edges={
                Platform.OS === 'ios' && !fullScreen
                  ? ['right', 'bottom', 'left']
                  : ['top', 'right', 'bottom', 'left']
              }
              style={[
                styles.screen,
                {
                  backgroundColor:
                    location.kind === 'file' ? theme.colors.background : tokens.canvasMist,
                },
              ]}
            >
              {location.kind === 'visualization' ? (
                <>
                  <FileBrowserHeader
                    title={location.title}
                    path={location.path}
                    onClose={props.onClose}
                    actions={[]}
                  />
                  <MobileVisualizationPreview location={location} />
                </>
              ) : location.kind !== 'file' ? (
                <FileDirectoryBrowser
                  key={`${location.target.deviceId}:${location.target.path}`}
                  api={props.api}
                  target={location.target}
                  initialTab={location.kind === 'changes' ? 'changes' : location.tab}
                  initialSelection={location.kind === 'changes' ? location.selection : undefined}
                  recent={props.recent}
                  onNavigate={props.onNavigate}
                  onPath={path => props.onLink(path, location.target)}
                  onBack={props.onBack}
                  onClose={props.onClose}
                />
              ) : (
                <FilePreviewContent
                  key={`${mobileFileKey(location.request)}:${location.request.kind === 'workspace' ? (location.request.lineStart ?? '') : ''}`}
                  {...props}
                  request={location.request}
                />
              )}
            </SafeAreaView>
          </Portal.Host>
        </InlineBack>
      </SafeAreaProvider>
    </Modal>
  )
}

// The image renderer owns gestures once ready. Keep slow or failed images skippable
// without claiming taps on Retry or vertical scrolling in the error details.
function useImageStatusSwipe(gallery?: ImageNavigation) {
  const start = useRef<{ x: number; y: number } | null>(null)
  if (!gallery) return
  return {
    testID: 'file-preview-image-status',
    onTouchStart({ nativeEvent: { touches, pageX, pageY } }: GestureResponderEvent) {
      start.current =
        touches.length === 1 && (Platform.OS !== 'ios' || pageX > 24)
          ? { x: pageX, y: pageY }
          : null
    },
    onTouchMove({ nativeEvent: { touches, pageX, pageY } }: GestureResponderEvent) {
      const point = start.current
      if (!point) return
      if (
        touches.length !== 1 ||
        Math.abs(pageY - point.y) > Math.max(8, Math.abs(pageX - point.x))
      )
        start.current = null
    },
    onTouchCancel() {
      start.current = null
    },
    onTouchEnd({ nativeEvent: { touches, pageX, pageY } }: GestureResponderEvent) {
      const point = start.current
      start.current = null
      if (!point || touches.length) return
      const step = imageSwipeStep(pageX - point.x, pageY - point.y)
      if (step) gallery.onStep(step)
    },
  }
}

function FilePreviewContent({
  request,
  gallery,
  store,
  apiBaseUrl,
  recent,
  onLoaded,
  onPositionChange,
  onLink,
  onNavigate,
  onBack,
  onClose,
}: FileBrowserModalProps & { request: MobileFileRequest }) {
  const theme = useTheme()
  const statusSwipe = useImageStatusSwipe(gallery)
  const [document, setDocument] = useState<LoadedMobileFile | null>(null)
  const [displayed, setDisplayed] = useState<LoadedMobileFile | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [rendererError, setRendererError] = useState<string | null>(null)
  const [progress, setProgress] = useState({ loaded: 0, total: 0 })
  const [revision, setRevision] = useState(0)
  const [mode, setMode] = useState<'preview' | 'source'>(
    request.kind === 'workspace' && request.lineStart ? 'source' : 'preview'
  )
  const [search, setSearch] = useState('')
  const [searchVisible, setSearchVisible] = useState(false)
  const [wrap, setWrap] = useState(true)
  const [sharing, setSharing] = useState(false)
  const [lineDraft, setLineDraft] = useState('')
  const initialPosition = useRef(
    recent.find(item => item.key === mobileFileKey(request))?.position ?? 0
  )
  const sharingAbort = useRef<AbortController | null>(null)
  const resourcesAbort = useRef(new AbortController())
  // A completed download can still be waiting for native decode or the WebView renderer.
  const imageReady = !!document && displayed === document && !rendererError && mode === 'preview'
  useLayoutEffect(() => {
    gallery?.onDisplayChange(imageReady)
  }, [gallery, imageReady])
  useEffect(() => () => sharingAbort.current?.abort(), [])
  useEffect(() => () => resourcesAbort.current.abort(), [])
  useEffect(() => {
    const controller = new AbortController()
    let lease: Awaited<ReturnType<MobileFileStore['acquire']>> | undefined
    setLoading(true)
    setError(null)
    setRendererError(null)
    setDocument(null)
    setDisplayed(null)
    void store
      .acquire(request, {
        signal: controller.signal,
        onProgress: (loaded, total) => setProgress({ loaded, total }),
      })
      .then(
        acquired => {
          lease = acquired
          const value = acquired.document
          if (!controller.signal.aborted) {
            setDocument(value)
            onLoaded(request, value)
          } else acquired.release()
        },
        cause => {
          if (!controller.signal.aborted)
            setError(cause instanceof Error ? cause.message : String(cause))
        }
      )
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => {
      controller.abort()
      lease?.release()
    }
  }, [store, request, revision, onLoaded])

  const refresh = () => {
    setDisplayed(null)
    store.invalidate(request)
    setRevision(value => value + 1)
  }
  const share = async () => {
    const controller = new AbortController()
    let lease: Awaited<ReturnType<MobileFileStore['acquire']>> | undefined
    sharingAbort.current = controller
    setSharing(true)
    try {
      const Sharing = await import('expo-sharing')
      if (!(await Sharing.isAvailableAsync())) throw new Error('此设备暂不支持系统文件分享')
      lease = await store.acquire(request, { signal: controller.signal, complete: true })
      const complete = lease.document
      if (!controller.signal.aborted)
        await Sharing.shareAsync(complete.uri, {
          mimeType: complete.mimeType,
          dialogTitle: complete.name,
        })
    } catch (cause) {
      if (!controller.signal.aborted) showErrorAlert(cause, { title: '无法分享文件' })
    } finally {
      lease?.release()
      if (!controller.signal.aborted) setSharing(false)
    }
  }
  const attachmentReference =
    request.kind === 'attachment' ? request.attachment.workspace_file : undefined
  const attachmentPath =
    attachmentReference &&
    resolveWorkspaceFilePath({ path: attachmentReference.workspace_path }, attachmentReference.path)
  const owner =
    request.kind === 'workspace'
      ? { ...request.target, path: workspaceParentPath(request.path) }
      : attachmentReference && attachmentPath
        ? { deviceId: attachmentReference.device_id, path: workspaceParentPath(attachmentPath) }
        : null
  const workspaceTarget =
    request.kind === 'workspace' || request.kind === 'git-diff'
      ? request.target
      : request.kind === 'diff'
        ? { deviceId: request.summary.device_id, path: request.summary.workspace_path }
        : attachmentReference
          ? { deviceId: attachmentReference.device_id, path: attachmentReference.workspace_path }
          : null
  const openDiffSource = () => {
    if (
      (request.kind !== 'diff' && request.kind !== 'git-diff') ||
      !request.path ||
      !workspaceTarget
    )
      return
    const target = workspaceTarget
    const path = resolveWorkspaceFilePath(target, request.path)
    if (!path) {
      showErrorAlert('文件路径无效', { title: '无法打开文件' })
      return
    }
    onNavigate({ kind: 'file', request: { kind: 'workspace', target, path } })
  }
  const changeMode = (value: 'preview' | 'source') => {
    if (value !== mode) setDisplayed(null)
    setRendererError(null)
    setMode(value)
  }
  const displayPath =
    document?.path ||
    (request.kind === 'workspace' || request.kind === 'diff' || request.kind === 'git-diff'
      ? request.path
      : undefined) ||
    mobileFileName(request)
  const sourceAvailable = Boolean(document && canPreviewSource(document))
  const canFind = Boolean(document && !rendererError && canSearchPreview(document, mode))
  const shareAction: FileMenuAction = {
    label: '分享或存储文件',
    icon: 'share-outline',
    testID: 'file-preview-share',
    disabled: !document || sharing,
    onPress: () => {
      void share()
    },
  }
  const menuActions: FileMenuAction[] = [
    {
      label: '复制文件路径',
      icon: 'copy-outline',
      testID: 'file-preview-copy-path',
      onPress: () => {
        void Clipboard.setStringAsync(displayPath).catch(cause =>
          showErrorAlert(cause, { title: '无法复制内容' })
        )
      },
    },
    {
      label: '刷新文件',
      icon: 'refresh',
      testID: 'file-preview-refresh',
      disabled: loading,
      onPress: refresh,
    },
  ]
  if (sourceAvailable && !rendererError)
    menuActions.push({
      label: '自动换行',
      icon: 'return-down-back-outline',
      testID: 'file-wrap',
      selected: wrap,
      onPress: () => {
        changeMode('source')
        setWrap(value => !value)
      },
    })
  if ((request.kind === 'diff' || request.kind === 'git-diff') && request.path)
    menuActions.push({
      label: '打开当前文件',
      icon: 'document-outline',
      testID: 'file-diff-open-source',
      onPress: openDiffSource,
    })
  const browse = (tab: 'files' | 'recent') => {
    if (workspaceTarget)
      onNavigate({ kind: 'directory', target: workspaceTarget, ...(tab === 'recent' && { tab }) })
  }
  const folder = {
    label: '浏览工作区文件',
    icon: 'folder-outline',
    testID: 'file-preview-folder',
    disabled: !workspaceTarget,
    onPress: () => browse('files'),
  } as const
  const history = {
    label: '最近打开的文件',
    icon: 'time-outline',
    testID: 'file-preview-history',
    disabled: !workspaceTarget,
    onPress: () => browse('recent'),
  } as const
  if (gallery) menuActions.push(folder, history)
  const toggleFind = () => {
    setSearchVisible(value => !value)
    setSearch('')
  }
  if (canFind)
    menuActions.push({
      label: '查找文件内容',
      icon: 'search-outline',
      testID: 'file-find',
      selected: searchVisible,
      onPress: toggleFind,
    })
  const goToLine = () => {
    const lineStart = Number(lineDraft)
    if (!Number.isSafeInteger(lineStart) || lineStart <= 0) {
      showErrorAlert('请输入文件中存在的行号。', { title: '无法跳转到此行' })
      return
    }
    changeMode('source')
    setDocument(value => (value ? { ...value, lineStart, lineEnd: undefined } : value))
  }

  return (
    <KeyboardAvoidingView style={styles.screen} behavior="height" automaticOffset>
      <FileBrowserHeader
        title={
          document?.name ??
          recent.find(item => item.key === mobileFileKey(request))?.name ??
          mobileFileName(request)
        }
        path={displayPath}
        gallery={gallery}
        detail={document ? formatFileSize(document.size) : undefined}
        onBack={onBack}
        onClose={onClose}
        actions={menuActions}
        share={shareAction}
      />
      {sharing ? (
        <View style={styles.statusRow}>
          <ActivityIndicator size="small" testID="file-sharing" />
          <Text variant="bodySmall" style={{ color: theme.colors.onSurfaceVariant }}>
            正在准备分享…
          </Text>
        </View>
      ) : null}
      {searchVisible && canFind ? (
        <View style={styles.searchPanel}>
          <View style={styles.searchRow}>
            <TextInput
              testID="file-find-input"
              accessibilityLabel="查找文件内容"
              value={search}
              onChangeText={setSearch}
              autoFocus
              style={[
                styles.input,
                styles.grow,
                theme.fonts.bodyMedium,
                { color: theme.colors.onSurface, backgroundColor: theme.colors.surfaceVariant },
              ]}
              placeholder="查找内容"
              placeholderTextColor={theme.colors.onSurfaceVariant}
              autoCapitalize="none"
              autoCorrect={false}
              returnKeyType="search"
            />
            <FileAction
              label="关闭查找"
              icon="close"
              testID="file-find-close"
              onPress={toggleFind}
            />
          </View>
          {sourceAvailable ? (
            <View style={styles.searchRow}>
              <TextInput
                testID="file-line-input"
                accessibilityLabel="跳转行号"
                value={lineDraft}
                onChangeText={setLineDraft}
                keyboardType="number-pad"
                placeholder="跳转到行…"
                placeholderTextColor={theme.colors.onSurfaceVariant}
                style={[
                  styles.input,
                  styles.grow,
                  theme.fonts.bodyMedium,
                  { color: theme.colors.onSurface, backgroundColor: theme.colors.surfaceVariant },
                ]}
                onSubmitEditing={goToLine}
              />
              <FileTextAction label="跳转" testID="file-line-go" onPress={goToLine} />
            </View>
          ) : null}
        </View>
      ) : null}
      {loading ? (
        <View {...statusSwipe} style={styles.center}>
          <ActivityIndicator color={theme.colors.onSurfaceVariant} />
          <Text variant="bodySmall" style={{ color: theme.colors.onSurfaceVariant }}>
            {progress.total
              ? '正在读取 ' +
                formatFileSize(progress.loaded) +
                ' / ' +
                formatFileSize(progress.total)
              : '正在读取文件…'}
          </Text>
        </View>
      ) : null}
      {error || rendererError ? (
        <ScrollView
          {...statusSwipe}
          style={styles.screen}
          contentContainerStyle={styles.errorContent}
        >
          {document && canSwitchPreviewMode(document) ? (
            <FilePreviewModes value={mode} onChange={changeMode} />
          ) : null}
          <FileErrorState
            title={error ? '暂时无法读取文件' : '暂时无法显示预览'}
            message={error || rendererError!}
            testID="file-preview-error"
            retryTestID="file-preview-retry"
            onRetry={refresh}
          />
        </ScrollView>
      ) : null}
      {document && !rendererError ? (
        <View style={styles.screen}>
          <MobileDocumentPreview
            document={document}
            mode={mode}
            search={search}
            wrap={wrap}
            initialPosition={initialPosition.current}
            onModeChange={changeMode}
            onImageStep={gallery?.onStep}
            onImageReady={gallery ? () => setDisplayed(document) : undefined}
            onPositionChange={value => onPositionChange(request, value)}
            onOpenLink={href => onLink(href, owner)}
            onResolveResource={async href => {
              const resource = resolveMarkdownResource(href, owner, apiBaseUrl)
              const lease = await store.acquire(resource, {
                signal: resourcesAbort.current.signal,
                complete: true,
              })
              return { uri: lease.document.uri, name: lease.document.name, release: lease.release }
            }}
            onError={setRendererError}
          />
          {gallery && mode === 'preview' ? (
            <View
              {...statusSwipe}
              style={StyleSheet.absoluteFill}
              pointerEvents={imageReady ? 'none' : 'auto'}
            />
          ) : null}
        </View>
      ) : null}
      {!gallery && (
        <View pointerEvents="box-none" style={styles.floatingActions}>
          <FileGlassAction {...folder} large />
          <FileGlassAction {...history} large />
        </View>
      )}
    </KeyboardAvoidingView>
  )
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  grow: { flex: 1, minWidth: 0 },
  floatingActions: {
    position: 'absolute',
    left: 27,
    right: 27,
    bottom: 0,
    flexDirection: 'row',
    justifyContent: 'space-between',
  },
  searchPanel: { paddingHorizontal: 16, paddingBottom: 8, gap: 8 },
  searchRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  statusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingVertical: 8,
  },
  center: { flex: 1, justifyContent: 'center', alignItems: 'center', padding: 24, gap: 16 },
  errorContent: { flexGrow: 1, justifyContent: 'center' },
  input: { minHeight: 44, borderRadius: 10, paddingHorizontal: 12 },
})
