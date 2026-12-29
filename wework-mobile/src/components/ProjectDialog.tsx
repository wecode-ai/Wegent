import { projectDirectoryName } from '@/domain/runtimeConversationWorkspace'
import { normalizeWorkspaceSeparators } from '../../../packages/chat-core/src/workspace-file-contract'
import { mobileProjectCreatableDevices } from '@/domain/deviceOrdering'
import Ionicons from '@expo/vector-icons/Ionicons'
import type { GlassColorScheme } from 'expo-glass-effect'
import { LegendList } from '@legendapp/list/react-native'
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Platform, Pressable, ScrollView, StyleSheet, TextInput, View } from 'react-native'
import { KeyboardAwareScrollView } from 'react-native-keyboard-controller'
import { ActivityIndicator, Portal, Text, useTheme } from 'react-native-paper'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import { mobileTokens } from '@/mobileTokens'
import type { RuntimeProjectDirectoryBrowseResponse } from '@/services/runtimeApi'
import type { DeviceInfo } from '@/types/runtime'
import { ErrorNotice } from './errors/ErrorNotice'
import { LiquidGlassButton, LiquidGlassSurface } from './LiquidGlass'

interface ProjectDialogProps {
  visible: boolean
  devices: DeviceInfo[]
  selectedDeviceId: string | null
  onDismiss: () => void
  onCreate: (input: { deviceId: string; workspacePath: string; name: string }) => Promise<void>
  onBrowseDirectories?: (
    deviceId: string,
    path?: string
  ) => Promise<RuntimeProjectDirectoryBrowseResponse>
}

// Project creation normalizes typed input. A selected path must never become a sibling.
const unsupportedPath = '该目录路径首尾含空白，无法准确选择，请先在执行设备上重命名'

export function ProjectDialog(props: ProjectDialogProps) {
  const theme = useTheme()
  const insets = useSafeAreaInsets()
  const glassColorScheme: GlassColorScheme = theme.dark ? 'dark' : 'light'
  const [{ deviceId, workspacePath, suggestedName }, setLocation] = useState({
    deviceId: props.selectedDeviceId ?? '',
    workspacePath: '',
    suggestedName: '',
  })
  const selectDevice = useCallback((id: string) => {
    setLocation(current =>
      current.deviceId === id ? current : { deviceId: id, workspacePath: '', suggestedName: '' }
    )
  }, [])
  const setWorkspacePath = useCallback(
    (path: string, suggestedName = '') => {
      setLocation(current =>
        current.deviceId === deviceId ? { deviceId, workspacePath: path, suggestedName } : current
      )
    },
    [deviceId]
  )
  const [manualName, setName] = useState<string | null>(null)
  const name = manualName ?? suggestedName
  const [error, setError] = useState<unknown>(null)
  const [submitting, setSubmitting] = useState(false)
  const [browserExpanded, setBrowserExpanded] = useState(false)
  const [browseLoading, setBrowseLoading] = useState(false)
  const [browseError, setBrowseError] = useState<unknown>(null)
  const [directory, setListing] = useState<{
    deviceId: string
    listing: RuntimeProjectDirectoryBrowseResponse
  } | null>(null)
  const listing = directory?.deviceId === deviceId ? directory.listing : null
  const browseSeqRef = useRef(0)
  const lastRequestedPathRef = useRef<string | undefined>(undefined)
  const wasVisibleRef = useRef(false)
  const onBrowseDirectoriesRef = useRef(props.onBrowseDirectories)
  onBrowseDirectoriesRef.current = props.onBrowseDirectories
  const onlineDevices = useMemo(() => mobileProjectCreatableDevices(props.devices), [props.devices])

  useEffect(() => {
    if (!props.visible) {
      wasVisibleRef.current = false
      browseSeqRef.current += 1
      lastRequestedPathRef.current = undefined
      setBrowserExpanded(false)
      setListing(null)
      setBrowseError(null)
      setBrowseLoading(false)
      return
    }
    const justOpened = !wasVisibleRef.current
    wasVisibleRef.current = true
    if (justOpened) setError(null)
    if (!justOpened && onlineDevices.some(device => device.device_id === deviceId)) return
    const selected = onlineDevices.find(device => device.device_id === props.selectedDeviceId)
    selectDevice(selected?.device_id ?? onlineDevices[0]?.device_id ?? '')
  }, [onlineDevices, props.selectedDeviceId, props.visible, deviceId, selectDevice])

  const loadDirectory = useCallback(async (targetDeviceId: string, targetPath?: string) => {
    const browse = onBrowseDirectoriesRef.current
    if (!browse || !targetDeviceId) return
    const seq = ++browseSeqRef.current
    lastRequestedPathRef.current = targetPath
    setBrowseLoading(true)
    setBrowseError(null)
    try {
      if (targetPath !== targetPath?.trim()) throw new Error(unsupportedPath)
      const result = await browse(targetDeviceId, targetPath)
      if (browseSeqRef.current !== seq) return
      setListing({ deviceId: targetDeviceId, listing: result })
    } catch (cause) {
      if (browseSeqRef.current !== seq) return
      setListing(null)
      setBrowseError(cause)
    } finally {
      if (browseSeqRef.current === seq) setBrowseLoading(false)
    }
  }, [])

  const hasDirectoryBrowser = Boolean(props.onBrowseDirectories)
  useEffect(() => {
    browseSeqRef.current += 1
    lastRequestedPathRef.current = undefined
    setListing(null)
    setBrowseError(null)
    setBrowseLoading(false)
    if (!props.visible || !browserExpanded || !hasDirectoryBrowser || !deviceId) return
    void loadDirectory(deviceId)
  }, [browserExpanded, deviceId, hasDirectoryBrowser, loadDirectory, props.visible])

  const pickDirectoryPath = useCallback(
    (path: string) => {
      if (path !== path.trim()) {
        setError(unsupportedPath)
        return
      }
      setError(null)
      setWorkspacePath(path, projectDirectoryName(path))
      setName(current => (current?.trim() ? current : null))
      setBrowserExpanded(false)
    },
    [setWorkspacePath]
  )

  const submit = async () => {
    if (
      !deviceId ||
      !onlineDevices.some(device => device.device_id === deviceId) ||
      !workspacePath.trim()
    ) {
      setError('请选择执行设备并填写项目绝对路径')
      return
    }
    setSubmitting(true)
    setError(null)
    try {
      await props.onCreate({ deviceId, workspacePath, name })
      setName(null)
      setWorkspacePath('')
      props.onDismiss()
    } catch (cause) {
      setError(cause)
    } finally {
      setSubmitting(false)
    }
  }

  if (!props.visible) return null

  const tokens = mobileTokens(theme.dark)
  const fieldBackground = tokens.compactTagBg
  const primaryFill = tokens.primaryFill
  const primaryInk = tokens.primaryInk
  const displayPath = listing ? formatDisplayPath(listing.path, listing.homePath) : ''

  return (
    <Portal>
      <KeyboardAwareScrollView
        bounces={false}
        bottomOffset={24}
        contentContainerStyle={styles.scrollContent}
        keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'on-drag'}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        style={styles.keyboardLayer}
        testID="project-form-scroll"
      >
        <Pressable
          accessibilityLabel="取消新建项目"
          accessibilityRole="button"
          onPress={props.onDismiss}
          style={[
            styles.backdrop,
            {
              backgroundColor: tokens.sheetBackdrop,
              paddingTop: insets.top + 16,
              paddingBottom: insets.bottom + 12,
            },
          ]}
          testID="project-dialog-backdrop"
        >
          <Pressable
            accessibilityViewIsModal
            onPress={event => event.stopPropagation()}
            style={styles.positioner}
            testID="project-dialog"
          >
            <LiquidGlassSurface
              colorScheme={glassColorScheme}
              fallbackStyle={{
                backgroundColor: tokens.cardSurface,
                borderColor: tokens.cardBorder,
              }}
              glassEffectStyle="regular"
              isInteractive={false}
              style={styles.dialogGlass}
            >
              <View style={styles.content}>
                <View style={[styles.handle, { backgroundColor: tokens.sheetHandle }]} />
                <View style={styles.header}>
                  <View style={styles.titleBlock}>
                    <Text style={styles.title} variant="headlineSmall">
                      新建项目
                    </Text>
                    <Text
                      style={[styles.subtitle, { color: theme.colors.onSurfaceVariant }]}
                      variant="bodyMedium"
                    >
                      选择执行设备，并浏览或填写项目目录
                    </Text>
                  </View>
                </View>

                <Text
                  style={[styles.sectionLabel, { color: theme.colors.onSurfaceVariant }]}
                  variant="labelMedium"
                >
                  执行设备
                </Text>
                <ScrollView
                  contentContainerStyle={styles.devices}
                  horizontal
                  keyboardShouldPersistTaps="handled"
                  showsHorizontalScrollIndicator={false}
                >
                  {onlineDevices.map(device => {
                    const selected = deviceId === device.device_id
                    return (
                      <LiquidGlassButton
                        accessibilityLabel={`选择 ${device.name}`}
                        colorScheme={glassColorScheme}
                        contentStyle={styles.deviceContent}
                        fallbackStyle={{
                          backgroundColor: selected ? primaryFill : tokens.compactTagBg,
                          borderColor: selected ? primaryFill : tokens.cardBorder,
                        }}
                        glassEffectStyle="regular"
                        key={device.device_id}
                        onPress={() => {
                          selectDevice(device.device_id)
                        }}
                        style={styles.deviceGlass}
                        testID={`project-device-${device.device_id}`}
                        tintColor={selected ? primaryFill : undefined}
                      >
                        <View style={[styles.onlineDot, { backgroundColor: tokens.onlineDot }]} />
                        <Ionicons
                          color={selected ? primaryInk : theme.colors.onSurface}
                          name="laptop-outline"
                          size={15}
                        />
                        <Text
                          numberOfLines={1}
                          style={[
                            styles.deviceLabel,
                            {
                              color: selected ? primaryInk : theme.colors.onSurface,
                              fontWeight: selected ? '600' : '500',
                            },
                          ]}
                        >
                          {device.name}
                        </Text>
                      </LiquidGlassButton>
                    )
                  })}
                  {onlineDevices.length === 0 ? (
                    <Text style={{ color: theme.colors.onSurfaceVariant }} variant="bodyMedium">
                      暂无在线 Executor
                    </Text>
                  ) : null}
                </ScrollView>

                <View
                  style={[
                    styles.field,
                    { backgroundColor: fieldBackground, borderColor: tokens.cardBorder },
                  ]}
                >
                  <Ionicons color={theme.colors.onSurfaceVariant} name="folder-outline" size={20} />
                  <TextInput
                    accessibilityLabel="项目名称"
                    onChangeText={setName}
                    placeholder="项目名称（可选）"
                    placeholderTextColor={theme.colors.onSurfaceVariant}
                    returnKeyType="next"
                    style={[styles.input, { color: theme.colors.onSurface }]}
                    testID="project-name"
                    value={name}
                  />
                </View>
                <View
                  style={[
                    styles.field,
                    { backgroundColor: fieldBackground, borderColor: tokens.cardBorder },
                  ]}
                >
                  <Ionicons
                    color={theme.colors.onSurfaceVariant}
                    name="terminal-outline"
                    size={20}
                  />
                  <TextInput
                    accessibilityLabel="项目绝对路径"
                    autoCapitalize="none"
                    autoCorrect={false}
                    onChangeText={setWorkspacePath}
                    placeholder="/workspace/my-project"
                    placeholderTextColor={theme.colors.onSurfaceVariant}
                    returnKeyType="done"
                    style={[styles.input, { color: theme.colors.onSurface }]}
                    testID="project-workspace-path"
                    value={workspacePath}
                  />
                  {props.onBrowseDirectories && deviceId ? (
                    <Pressable
                      accessibilityLabel={browserExpanded ? '收起目录浏览' : '浏览设备文件夹'}
                      accessibilityRole="button"
                      onPress={() => setBrowserExpanded(current => !current)}
                      style={({ pressed }) => [
                        styles.browseToggle,
                        {
                          backgroundColor: browserExpanded ? primaryFill : tokens.cardSurface,
                          borderColor: tokens.cardBorder,
                        },
                        pressed && styles.pressed,
                      ]}
                      testID="project-browse-toggle"
                    >
                      <Ionicons
                        color={browserExpanded ? primaryInk : theme.colors.onSurface}
                        name="folder-open-outline"
                        size={15}
                      />
                      <Text
                        style={[
                          styles.browseToggleText,
                          { color: browserExpanded ? primaryInk : theme.colors.onSurface },
                        ]}
                      >
                        {browserExpanded ? '收起' : '浏览'}
                      </Text>
                    </Pressable>
                  ) : null}
                </View>

                {browserExpanded && props.onBrowseDirectories ? (
                  <View
                    style={[
                      styles.browserCard,
                      { backgroundColor: fieldBackground, borderColor: tokens.cardBorder },
                    ]}
                    testID="project-directory-browser"
                  >
                    <View style={styles.browserToolbar}>
                      {!browseLoading && listing?.parentPath ? (
                        <Pressable
                          accessibilityLabel="返回上一级目录"
                          accessibilityRole="button"
                          onPress={() => void loadDirectory(deviceId, listing.parentPath!)}
                          style={({ pressed }) => [styles.browserUp, pressed && styles.pressed]}
                          testID="project-browse-up"
                        >
                          <Ionicons color={theme.colors.onSurface} name="chevron-back" size={16} />
                          <Text style={{ color: theme.colors.onSurface }} variant="labelMedium">
                            上级
                          </Text>
                        </Pressable>
                      ) : null}
                      <Text
                        ellipsizeMode="head"
                        numberOfLines={1}
                        style={[styles.browserPath, { color: theme.colors.onSurfaceVariant }]}
                        variant="labelMedium"
                      >
                        {browseLoading
                          ? '正在读取目录…'
                          : displayPath || (browseError ? '无法读取目录' : '正在读取主目录…')}
                      </Text>
                      {!browseLoading && listing ? (
                        <Pressable
                          accessibilityLabel="使用当前目录"
                          accessibilityRole="button"
                          onPress={() => pickDirectoryPath(listing.path)}
                          style={({ pressed }) => [
                            styles.useCurrentButton,
                            { backgroundColor: primaryFill },
                            pressed && styles.pressed,
                          ]}
                          testID="project-browse-use-current"
                        >
                          <Text style={[styles.useCurrentText, { color: primaryInk }]}>
                            选用此目录
                          </Text>
                        </Pressable>
                      ) : null}
                    </View>

                    {browseLoading ? (
                      <View style={styles.browserStatus}>
                        <ActivityIndicator size="small" />
                        <Text style={{ color: theme.colors.onSurfaceVariant }} variant="bodySmall">
                          读取目录中…
                        </Text>
                      </View>
                    ) : browseError != null ? (
                      <View style={styles.browserErrorBox}>
                        <ErrorNotice
                          error={browseError}
                          onRetry={() => void loadDirectory(deviceId, lastRequestedPathRef.current)}
                          testID="project-browse-error"
                          title="无法读取目录"
                        />
                      </View>
                    ) : listing && listing.entries.length === 0 ? (
                      <View style={styles.browserStatus}>
                        <Text style={{ color: theme.colors.onSurfaceVariant }} variant="bodySmall">
                          {listing.truncated
                            ? '部分目录未列出，可直接输入完整路径'
                            : '当前目录下没有子文件夹'}
                        </Text>
                      </View>
                    ) : listing ? (
                      <DirectoryEntries
                        listing={listing}
                        deviceId={deviceId}
                        loadDirectory={loadDirectory}
                        pickDirectoryPath={pickDirectoryPath}
                      />
                    ) : null}
                  </View>
                ) : null}

                {error ? (
                  <ErrorNotice error={error} title="无法创建项目" testID="project-create-error" />
                ) : null}

                <View style={styles.actions}>
                  <LiquidGlassButton
                    colorScheme={glassColorScheme}
                    contentStyle={styles.actionContent}
                    disabled={submitting}
                    fallbackStyle={{
                      backgroundColor: tokens.compactTagBg,
                      borderColor: tokens.cardBorder,
                    }}
                    onPress={props.onDismiss}
                    style={styles.cancelGlass}
                    testID="project-create-cancel"
                  >
                    <Text
                      testID="project-create-close"
                      style={[styles.actionLabel, { color: theme.colors.onSurface }]}
                      variant="labelLarge"
                    >
                      取消
                    </Text>
                  </LiquidGlassButton>
                  <LiquidGlassButton
                    colorScheme={glassColorScheme}
                    contentStyle={styles.actionContent}
                    disabled={submitting}
                    fallbackStyle={{
                      backgroundColor: primaryFill,
                      borderColor: primaryFill,
                    }}
                    onPress={() => void submit()}
                    style={styles.primaryGlass}
                    testID="project-create-submit"
                    tintColor={primaryFill}
                  >
                    {submitting ? <ActivityIndicator color={primaryInk} size={18} /> : null}
                    <Text style={[styles.primaryLabel, { color: primaryInk }]} variant="labelLarge">
                      创建项目
                    </Text>
                  </LiquidGlassButton>
                </View>
              </View>
            </LiquidGlassSurface>
          </Pressable>
        </Pressable>
      </KeyboardAwareScrollView>
    </Portal>
  )
}

function formatDisplayPath(current: string, home: string): string {
  const normCurrent = normalizeWorkspaceSeparators(current).replace(/\/+$/u, '')
  const normHome = normalizeWorkspaceSeparators(home).replace(/\/+$/u, '')
  if (normCurrent === normHome) return '~'
  if (normCurrent.startsWith(`${normHome}/`)) return `~${normCurrent.slice(normHome.length)}`
  return current
}

const DirectoryEntries = memo(function DirectoryEntries({
  listing,
  deviceId,
  loadDirectory,
  pickDirectoryPath,
}: {
  listing: RuntimeProjectDirectoryBrowseResponse
  deviceId: string
  loadDirectory: (deviceId: string, path: string) => Promise<void>
  pickDirectoryPath: (path: string) => void
}) {
  const theme = useTheme()
  const tokens = mobileTokens(theme.dark)
  return (
    <LegendList
      key={listing.path}
      data={listing.entries}
      estimatedItemSize={42}
      keyExtractor={entry => JSON.stringify([entry.name, entry.path])}
      contentContainerStyle={styles.browserList}
      keyboardShouldPersistTaps="handled"
      nestedScrollEnabled
      showsVerticalScrollIndicator
      style={{
        height: Math.min(
          240,
          listing.entries.length * (42 + StyleSheet.hairlineWidth) +
            4 +
            (listing.truncated ? 44 : 0)
        ),
        flexGrow: 0,
      }}
      renderItem={({ item: entry, index }) => (
        <View>
          {index > 0 ? (
            <View style={[styles.browserDivider, { backgroundColor: tokens.separator }]} />
          ) : null}
          <View style={styles.browserRow}>
            <Pressable
              accessibilityLabel={`进入文件夹 ${entry.name}`}
              accessibilityRole="button"
              onPress={() => void loadDirectory(deviceId, entry.path)}
              style={({ pressed }) => [styles.browserEntryMain, pressed && styles.pressed]}
              testID={`project-browse-entry-${entry.name}`}
            >
              <Ionicons color={theme.colors.onSurfaceVariant} name="folder-outline" size={18} />
              <Text
                numberOfLines={1}
                style={[styles.browserEntryName, { color: theme.colors.onSurface }]}
                variant="bodyMedium"
              >
                {entry.name}
              </Text>
              <Ionicons color={theme.colors.onSurfaceVariant} name="chevron-forward" size={15} />
            </Pressable>
            <Pressable
              accessibilityLabel={`选择 ${entry.name}`}
              accessibilityRole="button"
              onPress={() => pickDirectoryPath(entry.path)}
              style={({ pressed }) => [
                styles.browserPickChip,
                {
                  backgroundColor: tokens.cardSurface,
                  borderColor: tokens.cardBorder,
                },
                pressed && styles.pressed,
              ]}
              testID={`project-browse-select-${entry.name}`}
            >
              <Text style={[styles.browserPickText, { color: theme.colors.onSurface }]}>选用</Text>
            </Pressable>
          </View>
        </View>
      )}
      ListFooterComponent={
        listing.truncated ? (
          <Text
            style={[styles.browserTruncatedHint, { color: theme.colors.onSurfaceVariant }]}
            variant="bodySmall"
          >
            部分目录未列出，可直接输入完整路径
          </Text>
        ) : null
      }
    />
  )
})

const styles = StyleSheet.create({
  keyboardLayer: { flex: 1 },
  scrollContent: { flexGrow: 1 },
  backdrop: {
    flexGrow: 1,
    paddingHorizontal: 12,
    alignItems: 'center',
    justifyContent: 'flex-end',
  },
  positioner: { width: '100%', maxWidth: 420 },
  dialogGlass: { borderRadius: 34, overflow: 'hidden' },
  content: { paddingHorizontal: 20, paddingTop: 10, paddingBottom: 20, gap: 14 },
  handle: {
    alignSelf: 'center',
    width: 36,
    height: 4,
    borderRadius: 2,
    marginBottom: 4,
  },
  header: { alignItems: 'center' },
  titleBlock: { alignItems: 'center', gap: 4 },
  title: { fontWeight: '600', textAlign: 'center' },
  subtitle: { textAlign: 'center' },
  sectionLabel: { marginTop: 2, fontWeight: '600' },
  devices: { minHeight: 34, paddingHorizontal: 2, alignItems: 'center', gap: 7 },
  deviceGlass: { height: 34, maxWidth: 168, borderRadius: 17 },
  deviceContent: {
    height: '100%',
    paddingHorizontal: 11,
    borderRadius: 17,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
  },
  deviceLabel: { fontSize: 13, letterSpacing: -0.1, flexShrink: 1 },
  onlineDot: { width: 5.5, height: 5.5, borderRadius: 3 },
  field: {
    minHeight: 50,
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 14,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  input: { flex: 1, minWidth: 0, minHeight: 50, fontSize: 16, paddingVertical: 0 },
  browseToggle: {
    height: 32,
    paddingHorizontal: 10,
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    flexShrink: 0,
  },
  browseToggleText: { fontSize: 12.5, fontWeight: '600' },
  browserCard: {
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  browserToolbar: {
    minHeight: 42,
    paddingHorizontal: 12,
    paddingVertical: 6,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  browserUp: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
    paddingVertical: 4,
    paddingRight: 4,
    flexShrink: 0,
  },
  browserPath: { flex: 1, minWidth: 0 },
  useCurrentButton: {
    height: 28,
    paddingHorizontal: 10,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  useCurrentText: { fontSize: 12, fontWeight: '600' },
  browserStatus: {
    minHeight: 54,
    paddingHorizontal: 14,
    paddingBottom: 10,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  browserErrorBox: {
    paddingHorizontal: 14,
    paddingBottom: 12,
    gap: 8,
    alignItems: 'flex-start',
  },
  browserErrorText: { lineHeight: 18 },
  retryChip: {
    height: 28,
    paddingHorizontal: 12,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  browserList: { paddingBottom: 4 },
  browserTruncatedHint: { paddingHorizontal: 12, paddingVertical: 8, fontSize: 12 },
  browserDivider: { height: StyleSheet.hairlineWidth, marginLeft: 40, marginRight: 12 },
  browserRow: {
    minHeight: 42,
    paddingLeft: 12,
    paddingRight: 10,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  browserEntryMain: {
    flex: 1,
    minWidth: 0,
    minHeight: 42,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  browserEntryName: { flex: 1, minWidth: 0, fontSize: 14.5 },
  browserPickChip: {
    height: 28,
    paddingHorizontal: 10,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  browserPickText: { fontSize: 12, fontWeight: '500' },
  pressed: { opacity: 0.65 },
  actions: { flexDirection: 'row', gap: 10, marginTop: 6 },
  cancelGlass: { flex: 1, height: 48, borderRadius: 24 },
  primaryGlass: { flex: 1.6, height: 48, borderRadius: 24 },
  actionContent: {
    width: '100%',
    height: '100%',
    paddingHorizontal: 18,
    borderRadius: 24,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  actionLabel: { fontWeight: '600' },
  primaryLabel: { fontWeight: '600' },
})
