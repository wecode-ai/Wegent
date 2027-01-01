import { useDrawer } from './workspaceContext'
import { InlineBack } from './InlineBack'
import Ionicons from '@expo/vector-icons/Ionicons'
import { randomUUID } from 'expo-crypto'
import { useIsFocused } from '@react-navigation/native'
import { memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useState } from 'react'
import {
  BackHandler,
  Keyboard,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
} from 'react-native'
import { ActivityIndicator, Text, useTheme } from 'react-native-paper'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { mobileTokens } from '@/mobileTokens'
import {
  DRAWER_DOCK_HEIGHT,
  DRAWER_DOCK_HORIZONTAL_INSET,
  DRAWER_HEADER_BUTTON_SIZE,
  DRAWER_HEADER_HEIGHT,
  DRAWER_HEADER_HORIZONTAL_INSET,
  drawerTopPadding,
} from '@/domain/drawerLayout'
import {
  assistantRoleKey,
  canReadAssistantDevice,
  findAssistantDevice,
  projectAssistantHome,
  type MobileAssistant,
} from '@/domain/mobileAssistant'
import type { MobileRuntimeState } from '@/hooks/useMobileRuntime'
import { readAssistantAvatar } from '@/services/assistantAvatars'
import { isPhoneLocalDeviceId } from '@/services/localRuntime'
import { loadAssistants } from '@/services/mobileAssistant'
import {
  assistantKey,
  avatarScope,
  createAssistantChat,
  useAssistantSession,
} from './AssistantSession'
import { AssistantProfilePage } from './AssistantProfilePage'
import type { ConversationItem } from '@/types/runtime'
import { AssistantConnectionsScreen } from './AssistantConnectionsScreen'
import { AssistantWorkOverviewScreen } from './AssistantWorkOverviewScreen'
import { AssistantAvatar } from './AssistantProfileForm'
import { ErrorNotice } from './errors/ErrorNotice'
import { WorkbenchGlassButton, WorkbenchGlassDock } from './WorkbenchGlassControls'
import { WorkbenchTabActiveContext, WorkbenchTabBarVisibilityContext } from './workbenchTabItems'

type Page =
  | { kind: 'home' | 'connections' | 'work-overview' }
  | { kind: 'create'; id: string }
  | { kind: 'profile'; assistant: MobileAssistant }

export function MobileAssistantWorkspace({
  runtime,
  userId,
  bottomDockOffset,
  navigation,
  onOpenTask,
}: {
  runtime: MobileRuntimeState
  userId: number
  bottomDockOffset?: number
  navigation: { navigate(name: 'assistantConversation', params: { entry: string }): void }
  onOpenTask(item: ConversationItem): void
}) {
  const { colors, dark } = useTheme()
  const tokens = mobileTokens(dark)
  const insets = useSafeAreaInsets()
  const focused = useIsFocused()
  const tabActive = useContext(WorkbenchTabActiveContext) ?? true
  const active = focused && tabActive
  const drawer = useDrawer()
  const [page, setPage] = useState<Page>({ kind: 'home' })
  const setTabBarHidden = useContext(WorkbenchTabBarVisibilityContext)
  const inDetail = page.kind !== 'home'
  useLayoutEffect(() => {
    setTabBarHidden?.(inDetail)
  }, [setTabBarHidden, inDetail])
  useLayoutEffect(() => () => setTabBarHidden?.(false), [setTabBarHidden])
  const {
    scope: accountScope,
    directory,
    update,
    avatarOf,
    revision,
    retry,
    directoryVisible,
  } = useAssistantSession()
  const visible = tabActive && directoryVisible
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const devices = useMemo(
    () => runtime.devices.filter(device => userId || isPhoneLocalDeviceId(device.device_id)),
    [runtime.devices, userId]
  )
  useEffect(() => {
    if (!visible || !runtime.api) return
    const controller = new AbortController()
    setLoading(true)
    setError(null)
    void loadAssistants(
      runtime.api,
      userId,
      devices,
      controller.signal,
      runtime.captureAssistantWork
    ).then(
      async result => {
        if (controller.signal.aborted) return
        update(old => ({ ...old, directory: result }))
        setLoading(false)
        const avatarResults = await Promise.allSettled(
          result.assistants.map(
            async assistant =>
              [
                assistantKey(assistant),
                await readAssistantAvatar(
                  avatarScope(accountScope, assistant.ownerId, assistant.deviceId),
                  assistant.id
                ),
              ] as const
          )
        )
        if (!controller.signal.aborted)
          update(old => ({
            ...old,
            avatars: {
              ...Object.fromEntries(
                avatarResults.flatMap(result =>
                  result.status === 'fulfilled' ? [result.value] : []
                )
              ),
              ...old.avatars,
            },
          }))
      },
      cause => {
        if (controller.signal.aborted) return
        setLoading(false)
        setError(cause)
      }
    )
    return () => controller.abort()
  }, [
    visible,
    devices,
    runtime.api,
    runtime.captureAssistantWork,
    userId,
    accountScope,
    revision,
    update,
  ])

  const home = useMemo(
    () => projectAssistantHome(directory.assistants, directory.conversations, userId),
    [directory.assistants, directory.conversations, userId]
  )
  const { primary, primaryConversation } = home
  const top = drawerTopPadding(insets.top) + (DRAWER_HEADER_HEIGHT - DRAWER_HEADER_BUTTON_SIZE) / 2
  const dock = bottomDockOffset ?? Math.max(insets.bottom, 8)
  const bottomPadding = dock + DRAWER_DOCK_HEIGHT + 16
  const detailBottom = insets.bottom + 16
  const to = (next: Page) => {
    Keyboard.dismiss()
    setPage(next)
  }
  useEffect(() => {
    if (
      !active ||
      !inDetail ||
      page.kind === 'profile' ||
      page.kind === 'create' ||
      Platform.OS !== 'android'
    )
      return
    const back = BackHandler.addEventListener('hardwareBackPress', () => {
      Keyboard.dismiss()
      setPage({ kind: 'home' })
      return true
    })
    return () => back.remove()
  }, [active, inDetail, page])
  const goHome = () => to({ kind: 'home' })
  const chat = useCallback(
    (assistant: MobileAssistant, item?: ConversationItem) => {
      const entry = randomUUID()
      const next = createAssistantChat(entry, assistant, item)
      update(old => ({ ...old, chat: next }))
      if (inDetail) setPage({ kind: 'home' })
      navigation.navigate('assistantConversation', { entry })
    },
    [inDetail, update, navigation]
  )

  if (page.kind === 'connections') {
    return (
      <InlineBack onBack={active ? goHome : undefined}>
        <AssistantConnectionsScreen
          runtime={runtime}
          assistants={directory.assistants}
          onBack={goHome}
          topInset={top}
          bottomInset={detailBottom}
        />
      </InlineBack>
    )
  }
  if (page.kind === 'work-overview') {
    return (
      <InlineBack onBack={active ? goHome : undefined}>
        <AssistantWorkOverviewScreen
          api={runtime.api}
          assistants={directory.assistants}
          devices={devices}
          ready={!loading && Boolean(runtime.api)}
          failure={error ?? directory.failures[0]}
          top={top}
          bottom={detailBottom}
          avatarOf={avatarOf}
          onBack={goHome}
          onOpenTask={onOpenTask}
          onManage={assistant => to({ kind: 'profile', assistant })}
          onRefresh={retry}
        />
      </InlineBack>
    )
  }
  if (page.kind === 'profile' || page.kind === 'create') {
    return (
      <AssistantProfilePage
        page={page}
        runtime={runtime}
        userId={userId}
        active={active}
        topInset={top}
        bottomInset={bottomPadding}
        onBack={() => to({ kind: page.kind === 'profile' ? 'work-overview' : 'home' })}
        onChat={assistant => {
          const latest =
            page.kind === 'profile' && assistant === page.assistant
              ? directory.latest.get(assistantRoleKey(assistant.deviceId, assistant.id))
              : undefined
          chat(assistant, latest)
        }}
      />
    )
  }
  return (
    <View
      {...(active && drawer?.panHandlers)}
      style={[styles.page, { backgroundColor: tokens.canvasMist }]}
      testID="workbench-assistant"
    >
      <AssistantDirectoryList
        top={top}
        bottomPadding={bottomPadding}
        home={home}
        devices={devices}
        loading={loading}
        error={error ?? directory.failures[0]}
        retry={retry}
        avatarOf={avatarOf}
        chat={chat}
      />
      <View pointerEvents="box-none" style={[styles.header, { top }]}>
        <WorkbenchGlassButton
          label="工作概览"
          onPress={() => to({ kind: 'work-overview' })}
          testID="assistant-work-overview-entry"
        >
          <Ionicons name="stats-chart-outline" size={22} color={colors.onBackground} />
        </WorkbenchGlassButton>
        <WorkbenchGlassButton
          label="创建助理"
          onPress={() => to({ kind: 'create', id: randomUUID() })}
          testID="assistant-create"
        >
          <Ionicons name="add" size={27} color={colors.onBackground} />
        </WorkbenchGlassButton>
      </View>
      <View style={[styles.dock, { bottom: dock }]}>
        <View style={styles.dockPrompt}>
          <WorkbenchGlassDock
            label="向助理提问"
            onPress={primary ? () => chat(primary, primaryConversation) : undefined}
            placeholder="向助理提问"
            leading={<Ionicons name="chatbubble-outline" size={23} color={colors.onBackground} />}
            testID="assistant-home-chat"
          />
        </View>
        <WorkbenchGlassButton
          label="连接与能力"
          onPress={() => to({ kind: 'connections' })}
          testID="assistant-connections-open"
        >
          <Ionicons name="grid-outline" size={22} color={colors.onBackground} />
        </WorkbenchGlassButton>
      </View>
    </View>
  )
}

// The native chat covers the list while messages stream. Memoize the whole scroll
// view so React Native does not flatten all its children on each message.
const AssistantDirectoryList = memo(function AssistantDirectoryList({
  top,
  bottomPadding,
  home,
  devices,
  loading,
  error,
  retry,
  avatarOf,
  chat,
}: {
  top: number
  bottomPadding: number
  home: ReturnType<typeof projectAssistantHome>
  devices: MobileRuntimeState['devices']
  loading: boolean
  error: unknown
  retry(): void
  avatarOf(assistant: MobileAssistant): number
  chat(assistant: MobileAssistant, item?: ConversationItem): void
}) {
  const { colors, dark } = useTheme()
  const tokens = mobileTokens(dark)
  const { primary, primaryConversation, otherConversations } = home
  const empty = !primary && otherConversations.length === 0
  return (
    <ScrollView
      contentContainerStyle={[styles.list, { paddingTop: top + 62, paddingBottom: bottomPadding }]}
    >
      {loading && empty && <ActivityIndicator />}
      {error != null && <ErrorNotice error={error} title="部分助理数据无法读取" onRetry={retry} />}
      {primary && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`打开 ${primary.name} 会话`}
          onPress={() => chat(primary, primaryConversation)}
          style={styles.hero}
          testID="assistant-primary-conversation"
        >
          <AssistantAvatar index={avatarOf(primary)} size={92} />
          <Text variant="titleLarge">{primary.name}</Text>
        </Pressable>
      )}
      {empty && !loading && <Text>点击右上角创建助理，或登录后查看 PC 上的助理。</Text>}
      {otherConversations.length > 0 ? (
        <View
          style={[
            styles.rowsCard,
            { backgroundColor: tokens.cardSurface, borderColor: tokens.cardBorder },
          ]}
        >
          {otherConversations.map(({ assistant, item }, index) => {
            const available = canReadAssistantDevice(
              findAssistantDevice(devices, assistant.deviceId)
            )
            return (
              <View key={JSON.stringify([assistantKey(assistant), item?.address.taskId ?? null])}>
                {index > 0 ? (
                  <View style={[styles.rowSeparator, { backgroundColor: tokens.separator }]} />
                ) : null}
                <Pressable
                  style={styles.row}
                  accessibilityRole="button"
                  onPress={() => chat(assistant, item)}
                  testID={
                    item
                      ? `assistant-conversation-${item.address.taskId}`
                      : `assistant-empty-conversation-${assistant.id}`
                  }
                >
                  <AssistantAvatar index={avatarOf(assistant)} size={40} />
                  <View style={styles.rowBody}>
                    <Text variant="titleSmall">{item?.title ?? assistant.name}</Text>
                    <Text variant="bodySmall" style={{ color: colors.onSurfaceVariant }}>
                      {!available ? '执行设备不可用' : item ? assistant.name : '暂无消息'}
                    </Text>
                  </View>
                </Pressable>
              </View>
            )
          })}
        </View>
      ) : null}
    </ScrollView>
  )
})

const styles = StyleSheet.create({
  page: { flex: 1 },
  header: {
    position: 'absolute',
    zIndex: 1,
    left: DRAWER_HEADER_HORIZONTAL_INSET,
    right: DRAWER_HEADER_HORIZONTAL_INSET,
    flexDirection: 'row',
    justifyContent: 'space-between',
  },
  list: { paddingHorizontal: 16, gap: 14 },
  hero: { alignItems: 'center', paddingVertical: 12, gap: 10 },
  rowsCard: {
    borderRadius: 20,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  rowSeparator: {
    height: StyleSheet.hairlineWidth ?? 1,
    marginLeft: 66,
    marginRight: 16,
  },
  row: {
    flexDirection: 'row',
    minHeight: 62,
    paddingHorizontal: 14,
    paddingVertical: 8,
    alignItems: 'center',
    gap: 12,
  },
  rowBody: { flex: 1, minHeight: 48, justifyContent: 'center', gap: 3 },
  dock: {
    position: 'absolute',
    left: DRAWER_DOCK_HORIZONTAL_INSET,
    right: DRAWER_DOCK_HORIZONTAL_INSET,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  dockPrompt: { flex: 1 },
})
