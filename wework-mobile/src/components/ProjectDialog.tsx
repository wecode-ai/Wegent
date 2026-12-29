import { projectDirectoryName } from '@/domain/runtimeConversationWorkspace'
import { normalizeWorkspaceSeparators } from '../../../packages/chat-core/src/workspace-file-contract'
import { mobileProjectCreatableDevices } from '@/domain/deviceOrdering'
import Ionicons from '@expo/vector-icons/Ionicons'
import type { GlassColorScheme } from 'expo-glass-effect'
import { LegendList } from '@legendapp/list/react-native'
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Keyboard,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  type TextInput,
  View,
} from 'react-native'
import { KeyboardAvoidingView } from 'react-native-keyboard-controller'
import { ActivityIndicator, Portal, Text, useTheme } from 'react-native-paper'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import { mobileTokens } from '@/mobileTokens'
import type {
  RuntimeProjectDirectoryBrowseResponse,
  RuntimeProjectDirectoryListing,
} from '@/services/runtimeApi'
import type { DeviceInfo } from '@/types/runtime'
import { ChoiceSheet } from './ChoiceSheet'
import { ErrorNotice } from './errors/ErrorNotice'
import { LiquidGlassButton, LiquidGlassSurface } from './LiquidGlass'
import { ProjectNameInput, ProjectPathInput } from './ProjectInputs'

type BrowseStatus = 'loading' | 'ready' | 'error'

interface ProjectDialogProps {
  visible: boolean
  devices: DeviceInfo[]
  selectedDeviceId: string | null
  onDismiss: () => void
  onCreate: (input: { deviceId: string; workspacePath: string; name: string }) => Promise<void>
  onBrowseDirectories?: (
    deviceId: string,
    path?: string,
    showHidden?: boolean
  ) => Promise<RuntimeProjectDirectoryBrowseResponse>
}

// Project creation normalizes typed input. A selected path must never become a sibling.
const unsupportedPath = '该目录路径首尾含空白，无法准确选择，请先在执行设备上重命名'

export function ProjectDialog(props: ProjectDialogProps) {
  const theme = useTheme()
  const insets = useSafeAreaInsets()
  const glassColorScheme: GlassColorScheme = theme.dark ? 'dark' : 'light'
  const [{ deviceId, workspacePath, suggestedName, pathRevision }, setLocation] = useState({
    deviceId: props.selectedDeviceId ?? '',
    workspacePath: '',
    suggestedName: '',
    pathRevision: 0,
  })
  const selectDevice = useCallback((id: string) => {
    setLocation(current =>
      current.deviceId === id
        ? current
        : {
            deviceId: id,
            workspacePath: '',
            suggestedName: '',
            pathRevision: current.pathRevision + 1,
          }
    )
  }, [])
  const replaceWorkspacePath = useCallback(
    (path: string) => {
      setLocation(current =>
        current.deviceId === deviceId && current.pathRevision === pathRevision
          ? {
              deviceId,
              workspacePath: path,
              suggestedName: path ? projectDirectoryName(path) : '',
              pathRevision: pathRevision + 1,
            }
          : current
      )
    },
    [deviceId, pathRevision]
  )
  const [manualName, setName] = useState<string | null>(null)
  const name = manualName ?? suggestedName
  const [error, setError] = useState<unknown>(null)
  const [submitting, setSubmitting] = useState(false)
  const [choosingDevice, setChoosingDevice] = useState(false)
  const [browserExpanded, setBrowserExpanded] = useState(false)
  const [browser, setBrowser] = useState<{
    deviceId: string
    path?: string
    showHidden: boolean
    status: BrowseStatus
    error?: unknown
    listing?: RuntimeProjectDirectoryBrowseResponse
  }>()
  const {
    listing: location,
    status: browseStatus,
    error: browseError,
    showHidden = false,
    path: retryPath,
  } = browser?.deviceId === deviceId ? browser : {}
  const listing = location?.path === null ? undefined : location
  const browseSeqRef = useRef(0)
  const pendingBrowses = useRef(new Map<string, Promise<RuntimeProjectDirectoryBrowseResponse>>())
  const wasVisibleRef = useRef(false)
  const onBrowseDirectoriesRef = useRef(props.onBrowseDirectories)
  onBrowseDirectoriesRef.current = props.onBrowseDirectories
  const visibleDevices = props.visible ? props.devices : null
  const onlineDevices = useMemo(
    () =>
      new Map(
        visibleDevices
          ? mobileProjectCreatableDevices(visibleDevices).map(device => [device.device_id, device])
          : []
      ),
    [visibleDevices]
  )
  const deviceSheet = useMemo(
    () => (
      <ChoiceSheet
        liquidGlass
        visible={choosingDevice}
        title="选择执行设备"
        testIDPrefix="project-device"
        choices={
          choosingDevice
            ? Array.from(onlineDevices.values(), device => ({
                id: device.device_id,
                label: device.name,
                icon: 'laptop-outline' as const,
                selected: deviceId === device.device_id,
                onPress: () => selectDevice(device.device_id),
              }))
            : []
        }
        onDismiss={() => setChoosingDevice(false)}
      />
    ),
    [choosingDevice, deviceId, onlineDevices, selectDevice]
  )

  const scrollRef = useRef<ScrollView>(null)
  const pathRef = useRef<TextInput>(null)
  const revealPath = useCallback(() => {
    if (pathRef.current?.isFocused()) scrollRef.current?.scrollToEnd({ animated: false })
  }, [])
  useEffect(() => {
    if (!props.visible) return
    const shown = Keyboard.addListener('keyboardDidShow', revealPath)
    return () => shown.remove()
  }, [props.visible, revealPath])

  useEffect(() => {
    if (!props.visible) {
      wasVisibleRef.current = false
      setChoosingDevice(false)
      setBrowserExpanded(false)
      return
    }
    const justOpened = !wasVisibleRef.current
    wasVisibleRef.current = true
    if (justOpened) setError(null)
    if (!justOpened && onlineDevices.has(deviceId)) return
    const selected = props.selectedDeviceId
    selectDevice(
      selected && onlineDevices.has(selected) ? selected : (onlineDevices.keys().next().value ?? '')
    )
  }, [onlineDevices, props.selectedDeviceId, props.visible, deviceId, selectDevice])

  const loadDirectory = useCallback(
    async (targetPath?: string, showHidden = false) => {
      const browse = onBrowseDirectoriesRef.current
      if (!browse || !deviceId) return
      const seq = ++browseSeqRef.current
      const request = { deviceId, path: targetPath, showHidden }
      const key = JSON.stringify([deviceId, targetPath, showHidden])
      const pending = pendingBrowses.current
      let read = pending.get(key)
      // Keep the last successful location for navigation, never for selection after a failure.
      setBrowser(previous => ({
        ...request,
        status: 'loading',
        listing: previous?.deviceId === deviceId ? previous.listing : undefined,
      }))
      try {
        if (targetPath !== targetPath?.trim()) throw new Error(unsupportedPath)
        if (!read) {
          read = showHidden ? browse(deviceId, targetPath, true) : browse(deviceId, targetPath)
          pending.set(key, read)
        }
        const result = await read
        if (browseSeqRef.current !== seq) return
        if (result.path === null) {
          setBrowser({ ...request, status: 'error', error: result.homeError, listing: result })
          return
        }
        setBrowser({ ...request, status: 'ready', listing: result })
      } catch (cause) {
        if (browseSeqRef.current !== seq) return
        setBrowser(current => current && { ...current, status: 'error', error: cause })
      } finally {
        if (pending.get(key) === read) pending.delete(key)
      }
    },
    [deviceId]
  )

  const navigate = useCallback(
    (path?: string) => loadDirectory(path, showHidden),
    [loadDirectory, showHidden]
  )

  const hasDirectoryBrowser = Boolean(props.onBrowseDirectories)
  useEffect(() => {
    setBrowser(undefined)
    if (!props.visible || !browserExpanded || !hasDirectoryBrowser || !deviceId) return
    const pending = pendingBrowses.current
    void loadDirectory()
    return () => {
      browseSeqRef.current += 1
      pending.clear()
    }
  }, [browserExpanded, deviceId, hasDirectoryBrowser, loadDirectory, props.visible])

  const pickDirectoryPath = useCallback(
    (path: string) => {
      if (path !== path.trim()) {
        setError(unsupportedPath)
        return
      }
      setError(null)
      replaceWorkspacePath(path)
      setName(current => (current?.trim() ? current : null))
      setBrowserExpanded(false)
    },
    [replaceWorkspacePath]
  )

  const submit = async () => {
    if (!deviceId || !onlineDevices.has(deviceId) || !workspacePath.trim()) {
      setError('请选择执行设备并填写项目绝对路径')
      return
    }
    Keyboard.dismiss()
    setSubmitting(true)
    setError(null)
    try {
      await props.onCreate({ deviceId, workspacePath, name })
      setName(null)
      replaceWorkspacePath('')
      props.onDismiss()
    } catch (cause) {
      setError(cause)
    } finally {
      setSubmitting(false)
    }
  }

  if (!props.visible) return null

  const tokens = mobileTokens(theme.dark)
  const selectedDevice = onlineDevices.get(deviceId)
  const fieldBackground = tokens.compactTagBg
  const primaryFill = tokens.primaryFill
  const primaryInk = tokens.primaryInk
  const displayPath = listing ? formatDisplayPath(listing.path, listing.homePath) : ''
  const backPath = browseStatus === 'error' ? listing?.path : listing?.parentPath

  return (
    <Portal>
      <View style={[styles.backdrop, { backgroundColor: tokens.sheetBackdrop }]}>
        <KeyboardAvoidingView
          accessibilityElementsHidden={choosingDevice}
          behavior="height"
          importantForAccessibility={choosingDevice ? 'no-hide-descendants' : 'auto'}
          pointerEvents={choosingDevice ? 'none' : 'auto'}
          style={[
            styles.keyboardLayer,
            {
              opacity: choosingDevice ? 0 : 1,
              paddingTop: insets.top + 12,
              paddingBottom: insets.bottom + 8,
            },
          ]}
          testID="project-keyboard-layer"
        >
          <Pressable
            accessibilityLabel="取消新建项目"
            accessibilityRole="button"
            disabled={submitting}
            onPress={props.onDismiss}
            style={StyleSheet.absoluteFill}
            testID="project-dialog-backdrop"
          />
          <View accessibilityViewIsModal style={styles.positioner} testID="project-dialog">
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
              <ScrollView
                ref={scrollRef}
                bounces={false}
                contentContainerStyle={styles.content}
                keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'on-drag'}
                keyboardShouldPersistTaps="handled"
                onContentSizeChange={() => {
                  if (error) scrollRef.current?.scrollToEnd({ animated: false })
                  else revealPath()
                }}
                pointerEvents={submitting ? 'none' : 'auto'}
                style={styles.form}
                testID="project-form-scroll"
              >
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

                <Pressable
                  accessibilityLabel={
                    selectedDevice
                      ? `执行设备，${selectedDevice.name}，共 ${onlineDevices.size} 台，切换设备`
                      : '暂无可用设备'
                  }
                  accessibilityRole="button"
                  accessibilityState={{ expanded: choosingDevice }}
                  disabled={!selectedDevice || submitting}
                  onPress={() => {
                    Keyboard.dismiss()
                    setChoosingDevice(true)
                  }}
                  style={({ pressed }) => [
                    styles.field,
                    styles.device,
                    { backgroundColor: fieldBackground, borderColor: tokens.cardBorder },
                    pressed && styles.pressed,
                  ]}
                  testID="project-device-picker"
                >
                  <Ionicons name="laptop-outline" color={theme.colors.onSurfaceVariant} size={20} />
                  <View style={styles.deviceName}>
                    <Text variant="labelMedium" style={{ color: theme.colors.onSurfaceVariant }}>
                      执行设备
                    </Text>
                    <Text variant="bodyLarge">{selectedDevice?.name ?? '暂无可用设备'}</Text>
                  </View>
                  {selectedDevice ? (
                    <>
                      <Text variant="labelLarge" style={{ color: theme.colors.onSurfaceVariant }}>
                        {onlineDevices.size} 台
                      </Text>
                      <Ionicons
                        name="chevron-down"
                        size={17}
                        color={theme.colors.onSurfaceVariant}
                      />
                    </>
                  ) : null}
                </Pressable>

                <View
                  style={[
                    styles.field,
                    { backgroundColor: fieldBackground, borderColor: tokens.cardBorder },
                  ]}
                >
                  <Ionicons color={theme.colors.onSurfaceVariant} name="folder-outline" size={20} />
                  <ProjectNameInput
                    accessibilityLabel="项目名称"
                    onChangeText={setName}
                    onSubmitEditing={() => pathRef.current?.focus()}
                    placeholder="项目名称（可选）"
                    placeholderTextColor={theme.colors.onSurfaceVariant}
                    returnKeyType="next"
                    style={{ color: theme.colors.onSurface }}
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
                  <ProjectPathInput
                    key={pathRevision}
                    ref={pathRef}
                    accessibilityLabel="项目绝对路径"
                    autoCapitalize="none"
                    autoCorrect={false}
                    multiline
                    scrollEnabled={false}
                    submitBehavior="blurAndSubmit"
                    onChangeText={path =>
                      setLocation(current =>
                        current.pathRevision === pathRevision
                          ? { ...current, workspacePath: path, suggestedName: '' }
                          : current
                      )
                    }
                    onFocus={() => {
                      setBrowserExpanded(false)
                      revealPath()
                    }}
                    placeholder="/workspace/my-project"
                    placeholderTextColor={theme.colors.onSurfaceVariant}
                    returnKeyType="done"
                    style={{ color: theme.colors.onSurface }}
                    testID="project-workspace-path"
                    value={workspacePath}
                  />
                  {props.onBrowseDirectories && deviceId ? (
                    <Pressable
                      accessibilityLabel={browserExpanded ? '收起目录浏览' : '浏览设备文件夹'}
                      accessibilityRole="button"
                      onPress={() => {
                        Keyboard.dismiss()
                        setBrowserExpanded(current => !current)
                      }}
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
                    {location ? (
                      <DirectoryLocations
                        listing={location}
                        status={browseStatus}
                        showHidden={showHidden}
                        navigate={navigate}
                        toggleHidden={() => loadDirectory(listing?.path, !showHidden)}
                      />
                    ) : null}
                    <View style={styles.browserToolbar}>
                      {browseStatus !== 'loading' && backPath ? (
                        <Pressable
                          accessibilityLabel={
                            browseStatus === 'error' ? '返回上一目录' : '返回上一级目录'
                          }
                          accessibilityRole="button"
                          onPress={() => void navigate(backPath)}
                          style={({ pressed }) => [styles.browserUp, pressed && styles.pressed]}
                          testID="project-browse-up"
                        >
                          <Ionicons color={theme.colors.onSurface} name="chevron-back" size={16} />
                          <Text style={{ color: theme.colors.onSurface }} variant="labelMedium">
                            {browseStatus === 'error' ? '返回' : '上级'}
                          </Text>
                        </Pressable>
                      ) : null}
                      <Text
                        ellipsizeMode="head"
                        numberOfLines={1}
                        style={[styles.browserPath, { color: theme.colors.onSurfaceVariant }]}
                        variant="labelMedium"
                      >
                        {browseStatus === 'loading'
                          ? '正在读取目录…'
                          : browseStatus === 'error'
                            ? '无法读取目录'
                            : displayPath || '正在读取主目录…'}
                      </Text>
                      {browseStatus === 'ready' && listing ? (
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

                    {browseStatus === 'loading' ? (
                      <View style={styles.browserStatus}>
                        <ActivityIndicator size="small" />
                        <Text style={{ color: theme.colors.onSurfaceVariant }} variant="bodySmall">
                          读取目录中…
                        </Text>
                      </View>
                    ) : browseStatus === 'error' ? (
                      <View style={styles.browserErrorBox}>
                        <ErrorNotice
                          error={browseError}
                          onRetry={() => void navigate(retryPath)}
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
                        navigate={navigate}
                        pickDirectoryPath={pickDirectoryPath}
                      />
                    ) : null}
                  </View>
                ) : null}

                {error ? (
                  <ErrorNotice error={error} title="无法创建项目" testID="project-create-error" />
                ) : null}
              </ScrollView>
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
            </LiquidGlassSurface>
          </View>
        </KeyboardAvoidingView>
      </View>
      {deviceSheet}
    </Portal>
  )
}

function formatDisplayPath(current: string, home: string | null): string {
  if (!home) return current
  const normCurrent = normalizeWorkspaceSeparators(current).replace(/\/+$/u, '')
  const normHome = normalizeWorkspaceSeparators(home).replace(/\/+$/u, '')
  if (normCurrent === normHome) return '~'
  if (normCurrent.startsWith(`${normHome}/`)) return `~${normCurrent.slice(normHome.length)}`
  return current
}

function DirectoryLocations({
  listing,
  status,
  showHidden,
  navigate,
  toggleHidden,
}: {
  listing: RuntimeProjectDirectoryBrowseResponse
  status?: BrowseStatus
  showHidden: boolean
  navigate: (path?: string) => Promise<void>
  toggleHidden: () => Promise<void>
}) {
  const theme = useTheme()
  return (
    <View style={[styles.locationBar, { borderColor: mobileTokens(theme.dark).separator }]}>
      <ScrollView
        horizontal
        keyboardShouldPersistTaps="handled"
        showsHorizontalScrollIndicator={false}
      >
        {[listing.homePath ?? undefined, ...(listing.rootPaths ?? [])].map((path, index) => {
          const label = index === 0 ? '主目录' : path === '/' ? '根目录' : path
          const selected = path === listing.path && status === 'ready'
          return (
            <Pressable
              key={index === 0 ? 'home' : path}
              accessibilityLabel={label}
              accessibilityRole="button"
              accessibilityState={{ selected }}
              disabled={selected}
              onPress={() => void navigate(path)}
              style={({ pressed }) => [styles.location, pressed && styles.pressed]}
              testID={index === 0 ? 'project-browse-home' : `project-browse-root-${path}`}
            >
              <Ionicons
                color={selected ? theme.colors.onSurface : theme.colors.onSurfaceVariant}
                name={index === 0 ? 'home-outline' : 'server-outline'}
                size={16}
              />
              <Text
                style={{ color: theme.colors.onSurface, fontWeight: selected ? '700' : '400' }}
                variant="labelMedium"
              >
                {label}
              </Text>
            </Pressable>
          )
        })}
      </ScrollView>
      <Pressable
        accessibilityLabel="显示隐藏目录"
        accessibilityRole="checkbox"
        accessibilityState={{ checked: showHidden }}
        disabled={status === 'loading' || listing.path === null}
        onPress={() => void toggleHidden()}
        style={({ pressed }) => [styles.location, pressed && styles.pressed]}
        testID="project-browse-hidden"
      >
        <Ionicons
          color={theme.colors.onSurfaceVariant}
          name={showHidden ? 'checkbox-outline' : 'square-outline'}
          size={16}
        />
        <Text style={{ color: theme.colors.onSurface }} variant="labelMedium">
          显示隐藏目录
        </Text>
      </Pressable>
    </View>
  )
}

const DirectoryEntries = memo(function DirectoryEntries({
  listing,
  navigate,
  pickDirectoryPath,
}: {
  listing: RuntimeProjectDirectoryListing
  navigate: (path: string) => Promise<void>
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
              onPress={() => void navigate(entry.path)}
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
  backdrop: { flex: 1 },
  keyboardLayer: {
    flex: 1,
    paddingHorizontal: 12,
    alignItems: 'center',
    justifyContent: 'flex-end',
  },
  positioner: { width: '100%', maxWidth: 420, flexShrink: 1 },
  dialogGlass: { borderRadius: 34, overflow: 'hidden', flexShrink: 1 },
  form: { flexGrow: 0, flexShrink: 1 },
  content: { paddingHorizontal: 20, paddingTop: 10, paddingBottom: 6, gap: 14 },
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
  device: { paddingVertical: 9 },
  deviceName: { flex: 1, gap: 2 },
  field: {
    minHeight: 50,
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 14,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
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
  locationBar: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 6,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  location: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
    minWidth: 44,
    minHeight: 44,
    paddingHorizontal: 6,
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
  actions: {
    flexDirection: 'row',
    gap: 10,
    paddingHorizontal: 20,
    paddingTop: 12,
    paddingBottom: 20,
  },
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
