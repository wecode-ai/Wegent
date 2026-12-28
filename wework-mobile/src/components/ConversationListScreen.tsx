import type { ConversationMenuActions } from './ConversationMenu'
import { ConversationListRow } from './ConversationListRow'
import { ConversationDeviceStrip } from './ConversationDeviceStrip'
import { ProjectMenu, type ProjectMenuActions } from './ProjectMenu'
import type { RuntimeFailureAction } from '@/hooks/useRuntimeFailures'
import Ionicons from '@expo/vector-icons/Ionicons'
import { useIsFocused } from '@react-navigation/native'
import type { GlassColorScheme } from 'expo-glass-effect'
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import {
  BackHandler,
  VirtualizedList,
  Keyboard,
  Platform,
  Pressable,
  RefreshControl,
  StyleSheet,
  TextInput,
  View,
} from 'react-native'
import { KeyboardAvoidingView, useKeyboardState } from 'react-native-keyboard-controller'
import { ActivityIndicator, Portal, Text, useTheme, type MD3Theme } from 'react-native-paper'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import { buildConversationList, workspaceKey } from '@/domain/conversationList'
import {
  buildProjectRows,
  projectRowAt,
  resizeProjectPreview,
  revealSelectedConversation,
  toggleProjectRow,
  type ConversationRow,
  type ProjectRows,
} from '@/domain/conversationRows'
import { runtimeTaskKey } from '@/domain/runtimeTaskLifecycle'
import {
  DRAWER_DOCK_HORIZONTAL_INSET,
  DRAWER_EDGE_INSET,
  DRAWER_HEADER_HEIGHT,
  DRAWER_HEADER_HORIZONTAL_INSET,
  conversationListLayout as layout,
  drawerBottomOffset,
  drawerTopPadding,
} from '@/domain/drawerLayout'
import {
  mobileCreatableDevices,
  mobileProjectCreatableDevices,
  onlineDevicesFirst,
} from '@/domain/deviceOrdering'
import type {
  ConversationItem,
  DeviceInfo,
  RuntimeDeviceWorkspace,
  RuntimeProjectWork,
  RuntimeTaskAddress,
} from '@/types/runtime'
import { LiquidGlassSurface } from './LiquidGlass'
import {
  WorkbenchGlassButton,
  WorkbenchGlassDock,
  WorkbenchMenuGlyph,
} from './WorkbenchGlassControls'
import { WorkbenchTabContent } from './WorkbenchTabContent'
import { useDrawer } from './workspaceContext'
import {
  beginMobileDiagnostic,
  diagnosticsEnabled,
  recordMobileDiagnostic,
  subscribeDiagnostics,
} from '@/services/mobileDiagnostics'
import { isPhoneLocalDeviceId } from '@/services/localRuntime'

interface ConversationListScreenProps {
  active?: boolean
  bottomDockOffset?: number
  failures: RuntimeFailureAction[]
  devicePinScope: string
  showDeviceFilters?: boolean
  conversations: ConversationItem[]
  devices: DeviceInfo[]
  workspaces: Array<{
    projectName: string
    projectWork?: RuntimeProjectWork
    workspace: RuntimeDeviceWorkspace
  }>
  currentAddress: RuntimeTaskAddress | null
  selectedDeviceId: string | null
  allDevicesSelected: boolean
  search: string
  loading: boolean
  snapshotReady?: boolean
  refreshing: boolean
  onSearch: (value: string) => void
  onRefresh: () => Promise<void>
  onRefreshDevices?: () => Promise<unknown>
  onSelectDevice: (deviceId: string) => void
  onSelectAllDevices: () => void
  onSelectConversation: (item: ConversationItem) => void
  onNewConversation: (workspace?: RuntimeDeviceWorkspace) => void
  onNewProject: () => void
  onSettings: () => void
  onArchives?: () => void
  projectActions?: ProjectMenuActions
  conversationActions?: (item: ConversationItem) => ConversationMenuActions
}

const sections = [
  { section: 'pinned', title: '置顶' },
  { section: 'projects', title: '项目' },
  { section: 'tasks', title: '任务' },
] as const
type DrawerSection = (typeof sections)[number]['section']
type DrawerItem =
  | ConversationRow
  | { type: 'section'; section: DrawerSection; title: string; expanded: boolean }
  | { type: 'empty' }

function drawerData(rows: ProjectRows, collapsed: ReadonlySet<DrawerSection>) {
  const { groups } = rows
  const counts = {
    pinned: groups.pinned.length + (rows.pinned?.count ?? 0),
    projects: rows.projects?.count ?? 0,
    tasks: groups.standalone.length,
  }
  const empty = !counts.pinned && !counts.projects && !counts.tasks
  const count = sections.reduce(
    (total, { section }) => total + 1 + (collapsed.has(section) ? 0 : counts[section]),
    Number(empty)
  )
  return { rows, collapsed, counts, count }
}

function drawerItemAt(
  { rows, collapsed, counts }: ReturnType<typeof drawerData>,
  index: number
): DrawerItem {
  const { groups } = rows
  for (const { section, title } of sections) {
    const expanded = !collapsed.has(section)
    if (index === 0) return { type: 'section', section, title, expanded }
    index--
    if (!expanded) continue
    if (index >= counts[section]) {
      index -= counts[section]
      continue
    }
    if (section === 'tasks')
      return { type: 'conversation', conversation: groups.standalone[index]! }
    if (section === 'pinned') {
      if (index < groups.pinned.length)
        return { type: 'conversation', conversation: groups.pinned[index]! }
      index -= groups.pinned.length
    }
    return projectRowAt(rows[section]!, index)
  }
  return { type: 'empty' }
}

function drawerKey(item: DrawerItem) {
  switch (item.type) {
    case 'conversation':
      return runtimeTaskKey(item.conversation.address)
    case 'project':
      return 'project:' + item.group.key
    case 'preview':
      return 'preview:' + item.group.key
    case 'section':
      return item.section + '-title'
    case 'empty':
      return 'empty'
  }
}

const SEARCH_LINE_HEIGHT = 22
const searchVerticalInset = (44 - SEARCH_LINE_HEIGHT) / 2

export function ConversationListScreen(props: ConversationListScreenProps) {
  const theme = useTheme()
  const insets = useSafeAreaInsets()
  const navigationFocused = useIsFocused()
  const focused = navigationFocused && (props.active ?? true)
  const recording = useSyncExternalStore(subscribeDiagnostics, diagnosticsEnabled)
  const keyboardVisible = useKeyboardState(state => state.isVisible)
  const headerTop = drawerTopPadding(insets.top)
  const bottomInset = props.bottomDockOffset ?? drawerBottomOffset(insets.bottom, keyboardVisible)
  const styles = useMemo(() => createStyles(theme.colors), [theme.colors])
  const glassColorScheme: GlassColorScheme = theme.dark ? 'dark' : 'light'
  const [actionsVisible, setActionsVisible] = useState(false)
  const listRef = useRef<VirtualizedList<DrawerItem>>(null)
  const revealDeviceBar = useCallback(() => {
    listRef.current?.scrollToOffset({ offset: 0, animated: false })
  }, [])
  const [openSwipeKey, setOpenSwipeKey] = useState<string | null>(null)
  useEffect(() => {
    setOpenSwipeKey(null)
  }, [props.selectedDeviceId, props.allDevicesSelected, props.search, focused])
  const [refreshingDevices, setRefreshingDevices] = useState(false)
  const deviceRefreshPending = useRef(false)
  const refreshDevices = async () => {
    if (!props.onRefreshDevices || deviceRefreshPending.current) return
    deviceRefreshPending.current = true
    setRefreshingDevices(true)
    try {
      await props.onRefreshDevices()
    } catch {
      // Discovery records its own source-specific avatar retry.
    } finally {
      deviceRefreshPending.current = false
      setRefreshingDevices(false)
    }
  }
  const drawer = useDrawer()
  const [searchVisible, setSearchVisible] = useState(Boolean(props.search))
  const [showAllDevices, setShowAllDevices] = useState(false)
  const [collapsedSections, setCollapsedSections] = useState<Set<DrawerSection>>(
    () => new Set(['pinned'])
  )
  const onlineDevices = useMemo(
    () => props.devices.filter(device => device.status !== 'offline'),
    [props.devices]
  )
  const onlineDeviceIds = useMemo(
    () => new Set(onlineDevices.map(device => device.device_id)),
    [onlineDevices]
  )
  const displayedDevices = useMemo(
    () => (showAllDevices ? onlineDevicesFirst(props.devices) : onlineDevices),
    [showAllDevices, props.devices, onlineDevices]
  )
  const creatableDeviceIds = useMemo(
    () => new Set(mobileCreatableDevices(props.devices).map(device => device.device_id)),
    [props.devices]
  )
  const canCreate = props.allDevicesSelected
    ? creatableDeviceIds.size > 0
    : Boolean(props.selectedDeviceId && creatableDeviceIds.has(props.selectedDeviceId))
  const canCreateProject = useMemo(
    () =>
      mobileProjectCreatableDevices(props.devices).some(
        device => props.allDevicesSelected || device.device_id === props.selectedDeviceId
      ),
    [props.devices, props.allDevicesSelected, props.selectedDeviceId]
  )
  const selectedDeviceId = props.allDevicesSelected
    ? null
    : props.selectedDeviceId && onlineDeviceIds.has(props.selectedDeviceId)
      ? props.selectedDeviceId
      : (onlineDevices[0]?.device_id ?? null)
  const query = props.search.trim().toLocaleLowerCase()
  const { groups, conversationCount } = useMemo(() => {
    const matches = new Set<string>()
    const conversations = props.conversations.filter(item => {
      if (!onlineDeviceIds.has(item.address.deviceId)) return false
      if (selectedDeviceId && item.address.deviceId !== selectedDeviceId) return false
      if (!query) return true
      if (
        ![item.title, item.projectName ?? '', item.deviceName]
          .join(' ')
          .toLocaleLowerCase()
          .includes(query)
      )
        return false
      matches.add(workspaceKey(item.address.deviceId, item.sourceWorkspacePath))
      return true
    })
    const workspaces = props.workspaces.filter(
      ({ projectName, workspace }) =>
        workspace.available &&
        onlineDeviceIds.has(workspace.deviceId) &&
        (!selectedDeviceId || workspace.deviceId === selectedDeviceId) &&
        (!query ||
          [projectName, workspace.label ?? '', workspace.deviceName]
            .join(' ')
            .toLocaleLowerCase()
            .includes(query) ||
          matches.has(workspaceKey(workspace.deviceId, workspace.workspacePath)))
    )
    return {
      groups: buildConversationList(conversations, workspaces, Boolean(query)),
      conversationCount: conversations.length,
    }
  }, [props.conversations, props.workspaces, onlineDeviceIds, selectedDeviceId, query])
  useEffect(() => {
    if (!recording || !focused) return
    const diagnostic = beginMobileDiagnostic(
      'conversation-list',
      props.selectedDeviceId
        ? isPhoneLocalDeviceId(props.selectedDeviceId)
          ? 'phone'
          : 'cloud'
        : undefined
    )
    const counts = {
      loading: Number(props.loading),
      snapshotReady: Number(Boolean(props.snapshotReady)),
      conversations: conversationCount,
      failures: props.failures.length,
      devices: onlineDevices.length,
    }
    diagnostic.step(
      props.loading
        ? 'waiting-for-list'
        : props.snapshotReady
          ? 'list-content-committed'
          : 'waiting-for-work-snapshot',
      counts
    )
    if (!props.loading && props.snapshotReady) diagnostic.complete(counts)
    return () => diagnostic.cancel()
  }, [
    recording,
    focused,
    props.loading,
    props.snapshotReady,
    props.selectedDeviceId,
    conversationCount,
    props.failures.length,
    onlineDevices.length,
  ])
  const [rows, setRows] = useState(() => buildProjectRows(groups))
  if (rows.groups !== groups) setRows(buildProjectRows(groups, rows))
  const drawerItems = useMemo(
    () => drawerData(revealSelectedConversation(rows, props.currentAddress), collapsedSections),
    [rows, props.currentAddress, collapsedSections]
  )

  const toggleSection = (section: DrawerSection) => {
    setCollapsedSections(current => {
      const next = new Set(current)
      if (next.has(section)) next.delete(section)
      else next.add(section)
      return next
    })
  }

  const toggleProject = (key: string) => setRows(current => toggleProjectRow(current, key))

  useEffect(() => {
    if (!focused) setActionsVisible(false)
  }, [focused])

  useEffect(() => {
    if (Platform.OS !== 'android' || !focused || (!actionsVisible && !searchVisible)) return
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      if (actionsVisible) setActionsVisible(false)
      else {
        setSearchVisible(false)
        props.onSearch('')
        Keyboard.dismiss()
      }
      return true
    })
    return () => subscription.remove()
  }, [actionsVisible, focused, props.onSearch, searchVisible])

  const closeSearch = () => {
    setSearchVisible(false)
    props.onSearch('')
    Keyboard.dismiss()
  }

  return (
    <KeyboardAvoidingView
      {...(focused && !actionsVisible && !openSwipeKey && drawer?.panHandlers)}
      automaticOffset
      behavior="height"
      enabled={focused}
      style={[styles.panel, { paddingTop: headerTop, paddingBottom: bottomInset }]}
      testID="conversation-list-keyboard"
    >
      <View style={styles.header}>
        {searchVisible ? (
          <LiquidGlassSurface
            colorScheme={glassColorScheme}
            fallbackStyle={styles.glassFallback}
            style={styles.searchGlass}
          >
            <View style={styles.searchBox}>
              <Ionicons color={theme.colors.onSurfaceVariant} name="search-outline" size={25} />
              <TextInput
                accessibilityLabel="搜索聊天记录"
                autoFocus
                onChangeText={props.onSearch}
                placeholder="搜索聊天"
                placeholderTextColor={theme.colors.onSurfaceVariant}
                returnKeyType="search"
                style={styles.searchInput}
                testID="conversation-search"
                value={props.search}
              />
            </View>
          </LiquidGlassSurface>
        ) : (
          <>
            <WorkbenchGlassButton label="打开侧边栏" onPress={drawer?.open} testID="drawer-close">
              <WorkbenchMenuGlyph />
            </WorkbenchGlassButton>
            <Pressable
              accessibilityLabel="Wework 更多选项"
              accessibilityRole="button"
              accessibilityState={{ expanded: actionsVisible }}
              onPress={() => setActionsVisible(true)}
              style={styles.titleButton}
              testID="drawer-actions"
            >
              <Text style={styles.headerTitle}>Wework</Text>
              <Ionicons color={theme.colors.onSurfaceVariant} name="chevron-down" size={14} />
            </Pressable>
          </>
        )}
        <WorkbenchGlassButton
          label={searchVisible ? '关闭搜索' : '搜索聊天记录'}
          onPress={searchVisible ? closeSearch : () => setSearchVisible(true)}
          testID="drawer-search-toggle"
        >
          <Ionicons
            color={theme.colors.onBackground}
            name={searchVisible ? 'close' : 'search-outline'}
            size={27}
          />
        </WorkbenchGlassButton>
      </View>

      {focused && actionsVisible ? (
        <Portal>
          <Pressable
            accessibilityLabel="关闭更多菜单"
            accessibilityRole="button"
            onPress={() => setActionsVisible(false)}
            style={styles.actionsBackdrop}
            testID="drawer-actions-backdrop"
          >
            <Pressable
              accessibilityViewIsModal
              onPress={event => event.stopPropagation()}
              style={[styles.actionsPositioner, { top: headerTop + DRAWER_HEADER_HEIGHT - 4 }]}
              testID="drawer-actions-menu"
            >
              <LiquidGlassSurface
                colorScheme={glassColorScheme}
                fallbackStyle={styles.glassFallback}
                glassEffectStyle="regular"
                isInteractive
                style={styles.actionsGlass}
              >
                <DrawerAction
                  icon="folder-outline"
                  disabled={!canCreateProject}
                  label="新建项目"
                  onPress={() => {
                    setActionsVisible(false)
                    props.onNewProject()
                  }}
                  showAddBadge
                  testID="drawer-new-project"
                />
                {props.onArchives ? (
                  <DrawerAction
                    icon="archive-outline"
                    label="已归档会话"
                    onPress={() => {
                      setActionsVisible(false)
                      props.onArchives?.()
                    }}
                    testID="drawer-archives"
                  />
                ) : null}
                <DrawerAction
                  icon="settings-outline"
                  label="设置"
                  onPress={() => {
                    setActionsVisible(false)
                    props.onSettings()
                  }}
                  testID="drawer-settings"
                />
                {props.showDeviceFilters !== false && props.onRefreshDevices && (
                  <DrawerAction
                    icon="refresh-outline"
                    label={refreshingDevices ? '正在刷新设备列表' : '刷新设备列表'}
                    disabled={refreshingDevices}
                    onPress={() => {
                      void refreshDevices()
                    }}
                    testID="drawer-refresh-devices"
                  />
                )}
                {props.showDeviceFilters !== false && (
                  <DrawerAction
                    icon={showAllDevices ? 'eye-off-outline' : 'eye-outline'}
                    label={showAllDevices ? '仅显示在线设备' : '显示全部设备'}
                    onPress={() => {
                      setActionsVisible(false)
                      setShowAllDevices(current => !current)
                    }}
                    testID="drawer-toggle-offline-devices"
                  />
                )}
              </LiquidGlassSurface>
            </Pressable>
          </Pressable>
        </Portal>
      ) : null}

      <WorkbenchTabContent>
        <VirtualizedList<DrawerItem>
          ref={listRef}
          contentContainerStyle={styles.list}
          onLayout={
            recording
              ? event =>
                  recordMobileDiagnostic('[MobileStartup] Conversation list layout', {
                    width: event.nativeEvent.layout.width,
                    height: event.nativeEvent.layout.height,
                    loading: props.loading,
                    snapshotReady: Boolean(props.snapshotReady),
                  })
              : undefined
          }
          data={drawerItems}
          getItemCount={data => (props.loading ? 0 : data.count)}
          getItem={drawerItemAt}
          windowSize={5}
          ListHeaderComponent={
            props.showDeviceFilters === false ? null : (
              <ConversationDeviceStrip
                key={props.devicePinScope}
                pinScope={props.devicePinScope}
                active={focused}
                allDevicesSelected={props.allDevicesSelected}
                devices={displayedDevices}
                onRevealDeviceBar={revealDeviceBar}
                onSelectAllDevices={props.onSelectAllDevices}
                onSelectDevice={props.onSelectDevice}
                selectedDeviceId={selectedDeviceId}
              />
            )
          }
          ListEmptyComponent={props.loading ? <ActivityIndicator style={styles.loader} /> : null}
          keyExtractor={drawerKey}
          keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'on-drag'}
          keyboardShouldPersistTaps="handled"
          refreshControl={
            <RefreshControl
              onRefresh={() => void props.onRefresh()}
              refreshing={props.refreshing}
              testID="conversation-list-refresh"
              tintColor={theme.colors.onSurfaceVariant}
            />
          }
          renderItem={({ item }) => {
            if (item.type === 'section') {
              return (
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ expanded: item.expanded }}
                  onPress={() => toggleSection(item.section)}
                  style={({ pressed }) => [
                    styles.sectionHeader,
                    item.section !== 'pinned' && styles.nextSection,
                    pressed && styles.rowPressed,
                  ]}
                  testID={`section-${item.section}-toggle`}
                >
                  <Text style={styles.sectionTitle} variant="labelMedium">
                    {item.title}
                  </Text>
                  <Ionicons
                    color={theme.colors.onSurfaceVariant}
                    name={item.expanded ? 'chevron-down' : 'chevron-forward'}
                    size={14}
                  />
                </Pressable>
              )
            }
            if (item.type === 'project') {
              const { group } = item
              const canCreateWorkspace = Boolean(
                group.workspace && creatableDeviceIds.has(group.workspace.deviceId)
              )
              return (
                <View
                  style={[
                    styles.projectRow,
                    rows.positions.get(group.key) !== 0 && styles.nextProject,
                  ]}
                >
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ expanded: item.expanded }}
                    onPress={() => toggleProject(group.key)}
                    style={({ pressed }) => [styles.projectMain, pressed && styles.rowPressed]}
                    testID={`project-${group.name}`}
                  >
                    <Ionicons
                      color={theme.colors.onSurfaceVariant}
                      name={item.expanded ? 'folder-open-outline' : 'folder-outline'}
                      size={layout.iconSize}
                    />
                    <View style={styles.projectLabel}>
                      <Text numberOfLines={1} style={styles.projectName} variant="titleSmall">
                        {group.name}
                      </Text>
                      {group.projectWork?.project.pinned ? (
                        <Ionicons
                          name="pin-outline"
                          size={14}
                          color={theme.colors.onSurfaceVariant}
                        />
                      ) : null}
                      {group.detail ? (
                        <Text numberOfLines={1} style={styles.projectDetail} variant="bodySmall">
                          {group.detail}
                        </Text>
                      ) : null}
                    </View>
                  </Pressable>
                  {group.projectWork && props.projectActions ? (
                    <ProjectMenu
                      hasTasks={group.hasTasks}
                      project={group.projectWork}
                      actions={props.projectActions}
                    />
                  ) : null}
                  <Pressable
                    accessibilityLabel={`在 ${group.name} 中新建聊天`}
                    accessibilityRole="button"
                    accessibilityState={{ disabled: !canCreateWorkspace }}
                    disabled={!canCreateWorkspace}
                    onPress={() => props.onNewConversation(group.workspace)}
                    style={styles.projectCompose}
                    testID={`workspace-new-${group.workspace?.deviceId ?? 'none'}-${group.workspace?.workspacePath ?? group.name}`}
                  >
                    <Ionicons
                      color={
                        canCreateWorkspace ? theme.colors.onSurfaceVariant : theme.colors.outline
                      }
                      name="create-outline"
                      size={19}
                    />
                  </Pressable>
                </View>
              )
            }
            if (item.type === 'preview') {
              const action = (limit?: number) => {
                const more = limit !== undefined
                const label = more ? '显示更多' : '收起'
                return (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`${label}「${item.group.name}」的会话`}
                    onPress={() =>
                      setRows(current => resizeProjectPreview(current, item.group.key, limit))
                    }
                    style={({ pressed }) => [styles.previewAction, pressed && styles.rowPressed]}
                    testID={`project-${more ? 'show-more' : 'show-less'}-${item.group.key}`}
                  >
                    <Text style={styles.previewLabel} variant="bodySmall">
                      {label}
                    </Text>
                    <Ionicons
                      color={theme.colors.tertiary}
                      name={more ? 'chevron-down' : 'chevron-up'}
                      size={14}
                    />
                  </Pressable>
                )
              }
              return (
                <View style={styles.previewRow}>
                  {item.nextLimit !== undefined && action(item.nextLimit)}
                  {item.less && action()}
                </View>
              )
            }
            if (item.type === 'conversation') {
              const conversation = item.conversation
              const key = runtimeTaskKey(conversation.address)
              return (
                <ConversationListRow
                  conversation={conversation}
                  selected={
                    props.currentAddress?.deviceId === conversation.address.deviceId &&
                    props.currentAddress.taskId === conversation.address.taskId
                  }
                  conversationActions={props.conversationActions}
                  open={openSwipeKey === key}
                  swipeKey={key}
                  setOpenSwipeKey={setOpenSwipeKey}
                  onSelect={props.onSelectConversation}
                />
              )
            }
            return (
              <View style={styles.empty}>
                <Text style={styles.rowTitle} variant="titleMedium">
                  {onlineDeviceIds.size ? '暂无会话' : '暂无在线 Executor'}
                </Text>
                <Text style={styles.muted} variant="bodyMedium">
                  {onlineDeviceIds.size
                    ? '当前范围内还没有会话'
                    : '请先在电脑端启动 Wework executor'}
                </Text>
              </View>
            )
          }}
          onScrollBeginDrag={() => setOpenSwipeKey(null)}
          showsVerticalScrollIndicator={false}
          testID="conversation-list"
        />
      </WorkbenchTabContent>

      {!searchVisible ? (
        <View style={styles.bottomDock}>
          <WorkbenchGlassDock
            label="新聊天"
            disabled={!canCreate}
            onPress={() => props.onNewConversation()}
            testID="drawer-new-conversation"
            placeholder="向 Wework 提问"
            leading={
              <Ionicons
                color={canCreate ? theme.colors.onBackground : theme.colors.onSurfaceVariant}
                name="add"
                size={26}
              />
            }
          />
        </View>
      ) : null}
    </KeyboardAvoidingView>
  )
}

function DrawerAction({
  disabled = false,
  icon,
  label,
  onPress,
  showAddBadge = false,
  testID,
}: {
  disabled?: boolean
  icon: keyof typeof Ionicons.glyphMap
  label: string
  onPress: () => void
  showAddBadge?: boolean
  testID: string
}) {
  const theme = useTheme()
  return (
    <Pressable
      disabled={disabled}
      accessibilityState={{ disabled }}
      accessibilityLabel={label}
      accessibilityRole="button"
      onPress={onPress}
      style={({ pressed }) => [
        styles.actionRow,
        pressed && styles.actionRowPressed,
        disabled && { opacity: 0.4 },
      ]}
      testID={testID}
    >
      <View style={styles.actionIconCircle}>
        <Ionicons color={theme.colors.onSurface} name={icon} size={22} />
        {showAddBadge ? (
          <View style={[styles.actionAddBadge, { backgroundColor: theme.colors.primary }]}>
            <Ionicons color={theme.colors.onPrimary} name="add" size={13} />
          </View>
        ) : null}
      </View>
      <Text numberOfLines={1} style={styles.actionLabel} variant="titleMedium">
        {label}
      </Text>
    </Pressable>
  )
}

function createStyles(colors: MD3Theme['colors']) {
  return StyleSheet.create({
    panel: { flex: 1, backgroundColor: colors.background },
    header: {
      height: DRAWER_HEADER_HEIGHT,
      paddingHorizontal: DRAWER_HEADER_HORIZONTAL_INSET,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 12,
    },
    titleButton: {
      minHeight: 44,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 8,
    },
    headerTitle: { fontSize: 17, fontWeight: '600', color: colors.onBackground },
    glassFallback: { backgroundColor: colors.surface, borderColor: colors.outlineVariant },
    actionsBackdrop: { position: 'absolute', inset: 0 },
    actionsPositioner: { position: 'absolute', alignSelf: 'center', width: 240 },
    actionsGlass: { padding: 8, borderRadius: 28, overflow: 'hidden' },
    loader: { flex: 1 },
    list: { paddingBottom: DRAWER_EDGE_INSET, flexGrow: 1 },
    nextSection: { marginTop: layout.sectionGap },
    nextProject: { marginTop: layout.projectGap },
    sectionHeader: {
      minHeight: layout.actionSize,
      marginHorizontal: layout.gutter,
      paddingHorizontal: layout.horizontalPadding,
      borderRadius: 10,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
    },
    sectionTitle: { color: colors.tertiary, fontWeight: '600' },
    projectRow: {
      paddingLeft: layout.leadingInset,
      paddingRight: layout.gutter,
      flexDirection: 'row',
      alignItems: 'center',
    },
    projectMain: {
      minHeight: layout.actionSize,
      flex: 1,
      minWidth: 0,
      borderRadius: 12,
      flexDirection: 'row',
      alignItems: 'center',
      gap: layout.iconGap,
    },
    projectLabel: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: layout.iconGap },
    projectName: { flexShrink: 1, color: colors.onBackground },
    projectDetail: { flexShrink: 2, color: colors.tertiary },
    previewRow: { flexDirection: 'row', marginLeft: layout.nestedGutter, gap: layout.iconGap },
    previewAction: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      paddingHorizontal: layout.horizontalPadding,
      minHeight: layout.rowHeight,
      borderRadius: 10,
    },
    previewLabel: { color: colors.tertiary },
    projectCompose: {
      width: layout.actionSize,
      height: layout.actionSize,
      alignItems: 'center',
      justifyContent: 'center',
    },
    rowPressed: { backgroundColor: colors.surfaceVariant },
    rowTitle: { flex: 1, color: colors.onBackground, fontSize: 17, fontWeight: '400' },
    empty: {
      flex: 1,
      minHeight: 220,
      alignItems: 'center',
      justifyContent: 'center',
      gap: 8,
      padding: 32,
    },
    muted: { color: colors.onSurfaceVariant, textAlign: 'center' },
    bottomDock: { marginHorizontal: DRAWER_DOCK_HORIZONTAL_INSET },
    searchGlass: { height: 44, borderRadius: 22, flex: 1 },
    searchBox: {
      height: 44,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      paddingHorizontal: 14,
    },
    searchInput: {
      flex: 1,
      color: colors.onBackground,
      fontSize: 17,
      lineHeight: SEARCH_LINE_HEIGHT,
      paddingVertical: searchVerticalInset,
      paddingHorizontal: 0,
      includeFontPadding: false,
    },
  })
}

const styles = StyleSheet.create({
  actionRow: {
    height: 58,
    paddingHorizontal: 8,
    borderRadius: 20,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  actionRowPressed: { backgroundColor: 'rgba(128,128,128,0.16)' },
  actionIconCircle: {
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(128,128,128,0.18)',
  },
  actionAddBadge: {
    position: 'absolute',
    right: 0,
    bottom: 0,
    width: 16,
    height: 16,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  actionLabel: { flex: 1, fontSize: 17, fontWeight: '500' },
})
