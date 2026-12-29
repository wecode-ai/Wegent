import type { ConversationMenuActions } from './ConversationMenu'
import { ConversationDrawerAction } from './ConversationDrawerAction'
import { ConversationListRow, type GroupedCardPosition } from './ConversationListRow'
import { AnimatedFolderIcon, AnimatedSectionChevron } from './FolderToggleIcons'
import { ProjectMenu, type ProjectMenuActions } from './ProjectMenu'
import type { RuntimeFailureAction } from '@/hooks/useRuntimeFailures'
import Ionicons from '@expo/vector-icons/Ionicons'
import { useIsFocused } from '@react-navigation/native'
import type { GlassColorScheme } from 'expo-glass-effect'
import { LinearGradient } from 'expo-linear-gradient'
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import {
  AccessibilityInfo,
  BackHandler,
  Keyboard,
  Platform,
  Pressable,
  RefreshControl,
  StyleSheet,
  TextInput,
  View,
  VirtualizedList,
} from 'react-native'
import { KeyboardAvoidingView, useKeyboardState } from 'react-native-keyboard-controller'
import { ActivityIndicator, Portal, Text, useTheme } from 'react-native-paper'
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
  DRAWER_DOCK_HEIGHT,
  DRAWER_EDGE_INSET,
  DRAWER_HEADER_HEIGHT,
  conversationListLayout as layout,
  drawerBottomOffset,
  drawerTopPadding,
} from '@/domain/drawerLayout'
import { mobileCreatableDevices, mobileProjectCreatableDevices } from '@/domain/deviceOrdering'
import { mobileTokens } from '@/mobileTokens'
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
import { conversationListStyles } from './conversationListStyles'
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
type GroupedRowMeta = {
  cardPosition: GroupedCardPosition
  showSeparator: boolean
  pinnedSection?: boolean
  sectionKey?: DrawerSection
  sectionIndex?: number
}
type DrawerItem =
  | (ConversationRow & GroupedRowMeta)
  | { type: 'section'; section: DrawerSection; title: string; expanded: boolean }
  | { type: 'empty' }

function cardPositionFor(index: number, total: number): GroupedCardPosition {
  if (total <= 1) return 'single'
  if (index === 0) return 'first'
  if (index === total - 1) return 'last'
  return 'middle'
}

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
      return {
        type: 'conversation',
        conversation: groups.standalone[index]!,
        cardPosition: cardPositionFor(index, counts.tasks),
        showSeparator: index > 0,
        sectionKey: 'tasks',
        sectionIndex: index,
      }
    if (section === 'pinned') {
      const cardPosition = cardPositionFor(index, counts.pinned)
      if (index < groups.pinned.length)
        return {
          type: 'conversation',
          conversation: groups.pinned[index]!,
          cardPosition,
          showSeparator: index > 0,
          pinnedSection: true,
          sectionKey: 'pinned',
          sectionIndex: index,
        }
      const row = projectRowAt(rows.pinned!, index - groups.pinned.length)
      return {
        ...row,
        cardPosition,
        showSeparator: index > 0 && row.type === 'project',
        sectionKey: 'pinned',
        sectionIndex: index,
      }
    }
    const row = projectRowAt(rows.projects!, index)
    return {
      ...row,
      cardPosition: cardPositionFor(index, counts.projects),
      showSeparator: index > 0 && row.type === 'project',
      sectionKey: 'projects',
      sectionIndex: index,
    }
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

export function ConversationListScreen(props: ConversationListScreenProps) {
  const theme = useTheme()
  const tokens = mobileTokens(theme.dark)
  const insets = useSafeAreaInsets()
  const navigationFocused = useIsFocused()
  const focused = navigationFocused && (props.active ?? true)
  const recording = useSyncExternalStore(subscribeDiagnostics, diagnosticsEnabled)
  const keyboardVisible = useKeyboardState(state => state.isVisible)
  const headerTop = drawerTopPadding(insets.top)
  const bottomInset = props.bottomDockOffset ?? drawerBottomOffset(insets.bottom, keyboardVisible)
  const styles = useMemo(() => conversationListStyles(theme.colors, tokens), [theme.colors, tokens])
  const glassColorScheme: GlassColorScheme = theme.dark ? 'dark' : 'light'
  const [actionsVisible, setActionsVisible] = useState(false)
  const [openSwipeKey, setOpenSwipeKey] = useState<string | null>(null)
  useEffect(() => {
    setOpenSwipeKey(null)
  }, [props.selectedDeviceId, props.allDevicesSelected, props.search, focused])
  const drawer = useDrawer()
  const [searchVisible, setSearchVisible] = useState(Boolean(props.search))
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
  const activeDeviceLabel = useMemo(() => {
    if (props.showDeviceFilters === false) return null
    if (props.allDevicesSelected) return '全部设备'
    return (
      onlineDevices.find(device => device.device_id === selectedDeviceId)?.name ??
      onlineDevices[0]?.name ??
      null
    )
  }, [onlineDevices, props.allDevicesSelected, props.showDeviceFilters, selectedDeviceId])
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
  const [reduceMotion, setReduceMotion] = useState(false)
  const [rows, setRows] = useState(() =>
    buildProjectRows(groups, undefined, query, props.devicePinScope)
  )
  if (rows.groups !== groups || rows.scope !== props.devicePinScope)
    setRows(buildProjectRows(groups, rows, query, props.devicePinScope))
  const drawerItems = useMemo(
    () => drawerData(revealSelectedConversation(rows, props.currentAddress), collapsedSections),
    [rows, props.currentAddress, collapsedSections]
  )
  const revealTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const revealScopeRef = useRef<{ kind: 'project' | 'section'; key: string } | null>(null)

  const clearToggleAnimation = useCallback(() => {
    if (revealTimerRef.current) {
      clearTimeout(revealTimerRef.current)
      revealTimerRef.current = null
    }
    revealScopeRef.current = null
  }, [])

  useEffect(
    () => clearToggleAnimation,
    [clearToggleAnimation, props.selectedDeviceId, props.allDevicesSelected, props.search, focused]
  )

  useEffect(() => {
    if (typeof AccessibilityInfo?.isReduceMotionEnabled !== 'function') return
    let active = true
    void AccessibilityInfo.isReduceMotionEnabled().then(enabled => {
      if (active) setReduceMotion(enabled)
    })
    const subscription = AccessibilityInfo.addEventListener?.(
      'reduceMotionChanged',
      setReduceMotion
    )
    return () => {
      active = false
      subscription?.remove()
    }
  }, [])

  const triggerToggleAnimation = useCallback(
    (revealScope: { kind: 'project' | 'section'; key: string } | null) => {
      if (reduceMotion) return
      if (revealTimerRef.current) clearTimeout(revealTimerRef.current)
      revealScopeRef.current = revealScope
      revealTimerRef.current = setTimeout(() => {
        revealTimerRef.current = null
        revealScopeRef.current = null
      }, 440)
    },
    [reduceMotion]
  )

  const toggleSection = (section: DrawerSection) => {
    const opening = collapsedSections.has(section)
    triggerToggleAnimation(opening ? { kind: 'section', key: section } : null)
    setCollapsedSections(current => {
      const next = new Set(current)
      if (next.has(section)) next.delete(section)
      else next.add(section)
      return next
    })
  }

  const toggleProject = (key: string, expanded: boolean) => {
    triggerToggleAnimation(!expanded ? { kind: 'project', key } : null)
    setRows(current => toggleProjectRow(current, key))
  }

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
      {...(focused && !actionsVisible && !searchVisible && !openSwipeKey && drawer?.panHandlers)}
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
              <View style={styles.titleRow}>
                <Text style={styles.headerTitle}>Wework</Text>
                <Ionicons color={theme.colors.onSurfaceVariant} name="chevron-down" size={14} />
              </View>
              {activeDeviceLabel ? (
                <View style={styles.headerDeviceRow}>
                  <View
                    style={[
                      styles.headerDeviceDot,
                      {
                        backgroundColor:
                          onlineDevices.length > 0 ? tokens.onlineDot : tokens.offlineDot,
                      },
                    ]}
                  />
                  <Text numberOfLines={1} style={styles.headerDeviceLabel}>
                    {activeDeviceLabel}
                  </Text>
                </View>
              ) : null}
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
                <ConversationDrawerAction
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
                  <ConversationDrawerAction
                    icon="archive-outline"
                    label="已归档会话"
                    onPress={() => {
                      setActionsVisible(false)
                      props.onArchives?.()
                    }}
                    testID="drawer-archives"
                  />
                ) : null}
                <ConversationDrawerAction
                  icon="settings-outline"
                  label="设置"
                  onPress={() => {
                    setActionsVisible(false)
                    props.onSettings()
                  }}
                  testID="drawer-settings"
                />
                {props.showDeviceFilters !== false && drawer?.refreshDevices && (
                  <ConversationDrawerAction
                    icon="refresh-outline"
                    label={drawer.refreshingDevices ? '正在刷新设备列表' : '刷新设备列表'}
                    disabled={drawer.refreshingDevices}
                    onPress={() => {
                      void drawer.refreshDevices?.()
                    }}
                    testID="drawer-refresh-devices"
                  />
                )}
                {props.showDeviceFilters !== false && drawer && (
                  <ConversationDrawerAction
                    icon={drawer.showAllDevices ? 'eye-off-outline' : 'eye-outline'}
                    label={drawer.showAllDevices ? '仅显示在线设备' : '显示全部设备'}
                    onPress={() => {
                      setActionsVisible(false)
                      drawer.toggleOfflineDevices()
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
          contentContainerStyle={[
            styles.list,
            searchVisible && { paddingBottom: DRAWER_EDGE_INSET },
          ]}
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
                <View
                  style={[styles.sectionRow, item.section !== 'pinned' && styles.sectionRowSpaced]}
                >
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ expanded: item.expanded }}
                    hitSlop={6}
                    onPress={() => toggleSection(item.section)}
                    style={({ pressed }) => [styles.sectionHeader, pressed && styles.rowPressed]}
                    testID={`section-${item.section}-toggle`}
                  >
                    <Text style={styles.sectionTitle} variant="titleMedium">
                      {item.title}
                    </Text>
                    <AnimatedSectionChevron
                      color={theme.colors.onSurfaceVariant}
                      expanded={item.expanded}
                      reduceMotion={reduceMotion}
                    />
                  </Pressable>
                  {item.section === 'projects' ? (
                    <Pressable
                      accessibilityLabel="新建项目"
                      accessibilityRole="button"
                      accessibilityState={{ disabled: !canCreateProject }}
                      disabled={!canCreateProject}
                      hitSlop={6}
                      onPress={props.onNewProject}
                      style={({ pressed }) => [
                        styles.sectionAction,
                        pressed && styles.rowPressed,
                        !canCreateProject && { opacity: 0.38 },
                      ]}
                      testID="section-projects-new-project"
                    >
                      <Ionicons color={theme.colors.onSurfaceVariant} name="add" size={16} />
                      <Text style={styles.sectionActionLabel} variant="labelMedium">
                        新建
                      </Text>
                    </Pressable>
                  ) : null}
                </View>
              )
            }
            if (item.type === 'project') {
              const { group } = item
              const canCreateWorkspace = Boolean(
                group.workspace && creatableDeviceIds.has(group.workspace.deviceId)
              )
              return (
                <View style={styles.projectCardRow}>
                  {item.showSeparator ? <View style={styles.cardSeparator} /> : null}
                  <View style={styles.projectRow}>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityState={{ expanded: item.expanded }}
                      onPress={() => toggleProject(group.key, item.expanded)}
                      style={({ pressed }) => [styles.projectMain, pressed && styles.rowPressed]}
                      testID={`project-${group.name}`}
                    >
                      <View style={styles.projectIconSlot}>
                        <AnimatedFolderIcon
                          color={theme.colors.onSurfaceVariant}
                          expanded={item.expanded}
                          reduceMotion={reduceMotion}
                        />
                      </View>
                      <View style={styles.projectLabel}>
                        <Text numberOfLines={1} style={styles.projectName} variant="titleMedium">
                          {group.name}
                        </Text>
                        {group.projectWork?.project.pinned ? (
                          <Ionicons
                            name="pin-outline"
                            size={15}
                            color={theme.colors.onSurfaceVariant}
                          />
                        ) : null}
                        {group.detail ? (
                          <Text numberOfLines={1} style={styles.projectDetail}>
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
                      hitSlop={4}
                      onPress={() => props.onNewConversation(group.workspace)}
                      style={styles.projectComposeGlass}
                      testID={`workspace-new-${group.workspace?.deviceId ?? 'none'}-${group.workspace?.workspacePath ?? group.name}`}
                    >
                      <Ionicons
                        color={
                          canCreateWorkspace ? theme.colors.onSurfaceVariant : theme.colors.outline
                        }
                        name="create-outline"
                        size={20}
                      />
                    </Pressable>
                  </View>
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
                    style={({ pressed }) => [previewStyles.action, pressed && styles.rowPressed]}
                    testID={`project-${more ? 'show-more' : 'show-less'}-${item.group.key}`}
                  >
                    <Text style={styles.sectionActionLabel} variant="bodySmall">
                      {label}
                    </Text>
                    <Ionicons
                      color={theme.colors.onSurfaceVariant}
                      name={more ? 'chevron-down' : 'chevron-up'}
                      size={14}
                    />
                  </Pressable>
                )
              }
              return (
                <View style={previewStyles.row}>
                  {item.nextLimit !== undefined && action(item.nextLimit)}
                  {item.less && action()}
                </View>
              )
            }
            if (item.type === 'conversation') {
              const conversation = item.conversation
              const key = runtimeTaskKey(conversation.address)
              const reveal = revealScopeRef.current
              const revealIndex =
                !reduceMotion && reveal
                  ? reveal.kind === 'project' &&
                    item.projectKey === reveal.key &&
                    item.childIndex !== undefined &&
                    item.childIndex < 16
                    ? item.childIndex
                    : reveal.kind === 'section' &&
                        item.sectionKey === reveal.key &&
                        item.sectionIndex !== undefined &&
                        item.sectionIndex < 16
                      ? item.sectionIndex
                      : undefined
                  : undefined
              return (
                <ConversationListRow
                  cardPosition={item.cardPosition}
                  showSeparator={item.showSeparator}
                  pinned={item.pinnedSection}
                  revealIndex={revealIndex}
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
          onScrollBeginDrag={() => {
            setOpenSwipeKey(null)
            clearToggleAnimation()
          }}
          showsVerticalScrollIndicator={false}
          testID="conversation-list"
        />
      </WorkbenchTabContent>

      {!searchVisible ? (
        <>
          <LinearGradient
            colors={
              theme.dark
                ? ['rgba(11,12,14,0)', 'rgba(11,12,14,0.88)', 'rgba(11,12,14,1)']
                : ['rgba(244,245,247,0)', 'rgba(244,245,247,0.9)', 'rgba(244,245,247,1)']
            }
            locations={[0, 0.45, 1]}
            pointerEvents="none"
            style={[styles.bottomFade, { height: bottomInset + 2 * DRAWER_DOCK_HEIGHT }]}
          />
          <View style={[styles.bottomDock, { bottom: bottomInset }]}>
            <WorkbenchGlassDock
              label="新聊天"
              disabled={!canCreate}
              onPress={() => props.onNewConversation()}
              testID="drawer-new-conversation"
              placeholder="向 Wework 提问"
              centered
              leading={
                <Ionicons
                  color={canCreate ? theme.colors.onBackground : theme.colors.onSurfaceVariant}
                  name="add"
                  size={24}
                />
              }
              trailing={
                <Ionicons color={theme.colors.onSurfaceVariant} name="mic-outline" size={20} />
              }
            />
          </View>
        </>
      ) : null}
    </KeyboardAvoidingView>
  )
}

const previewStyles = StyleSheet.create({
  row: { flexDirection: 'row', marginLeft: 44, gap: layout.iconGap },
  action: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: layout.gutter,
    paddingHorizontal: layout.horizontalPadding,
    minHeight: layout.rowHeight,
    borderRadius: 10,
  },
})
