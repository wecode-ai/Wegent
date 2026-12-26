import Ionicons from '@expo/vector-icons/Ionicons'
import { randomUUID } from 'expo-crypto'
import { useIsFocused } from '@react-navigation/native'
import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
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
  assistantDeviceWritable,
  canReadAssistantDevice,
  findAssistantDevice,
  projectAssistantHome,
  type MobileAssistant,
} from '@/domain/mobileAssistant'
import type { MobileRuntimeState } from '@/hooks/useMobileRuntime'
import { readAssistantAvatar, saveAssistantAvatar } from '@/services/assistantAvatars'
import { isPhoneLocalDeviceId } from '@/services/localRuntime'
import {
  loadAssistants,
  rebindMobileAssistant,
  saveMobileAssistant,
  type AssistantDirectory,
} from '@/services/mobileAssistant'
import type { ConversationItem } from '@/types/runtime'
import { AssistantConnectionsScreen } from './AssistantConnectionsScreen'
import { AssistantOverviewScreen } from './AssistantOverviewScreen'
import { AssistantWorkOverviewScreen } from './AssistantWorkOverviewScreen'
import { AssistantConversationScreen } from './AssistantConversationScreen'
import {
  AssistantAvatar,
  AssistantProfileForm,
  type AssistantProfileSave,
} from './AssistantProfileForm'
import { ErrorNotice } from './errors/ErrorNotice'
import { WorkbenchGlassButton, WorkbenchGlassDock } from './WorkbenchGlassControls'
import { WorkbenchTabActiveContext, WorkbenchTabBarVisibilityContext } from './workbenchTabItems'

type Chat = { kind: 'chat'; assistant: MobileAssistant; item?: ConversationItem; entry: string }
type WorkOverview = { kind: 'work-overview' }
type Page =
  | { kind: 'home' | 'connections' }
  | WorkOverview
  | { kind: 'create'; id: string }
  | { kind: 'profile'; assistant: MobileAssistant; previous?: Chat | WorkOverview }
  | { kind: 'overview'; previous: Chat }
  | Chat

const EMPTY: AssistantDirectory = { account: null, assistants: [], conversations: [], failures: [] }

export function MobileAssistantWorkspace({
  runtime,
  userId,
  accountScope,
  bottomDockOffset,
  onModelPicker,
  onOpenTask,
}: {
  runtime: MobileRuntimeState
  userId: number
  accountScope: string
  bottomDockOffset?: number
  onModelPicker(): void
  onOpenTask(item: ConversationItem): void
}) {
  const { colors, dark } = useTheme()
  const tokens = mobileTokens(dark)
  const insets = useSafeAreaInsets()
  const focused = useIsFocused()
  const tabActive = useContext(WorkbenchTabActiveContext) ?? true
  const active = focused && tabActive
  const [page, setPage] = useState<Page>({ kind: 'home' })
  const setTabBarHidden = useContext(WorkbenchTabBarVisibilityContext)
  const inDetail = page.kind !== 'home'
  useLayoutEffect(() => {
    setTabBarHidden?.(inDetail)
  }, [setTabBarHidden, inDetail])
  useLayoutEffect(() => () => setTabBarHidden?.(false), [setTabBarHidden])
  const [directory, setDirectory] = useState(EMPTY)
  const [avatarChoices, setAvatarChoices] = useState<Record<string, number>>({})
  const [revision, refresh] = useState(0)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  const devices = useMemo(
    () => runtime.devices.filter(device => userId || isPhoneLocalDeviceId(device.device_id)),
    [runtime.devices, userId]
  )
  useEffect(() => {
    if (!active || !runtime.api) return
    const controller = new AbortController()
    setLoading(true)
    setError(null)
    void loadAssistants(runtime.api, userId, devices, controller.signal).then(
      async result => {
        if (controller.signal.aborted) return
        setDirectory(result)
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
          setAvatarChoices(old => ({
            ...Object.fromEntries(
              avatarResults.flatMap(result => (result.status === 'fulfilled' ? [result.value] : []))
            ),
            ...old,
          }))
      },
      cause => {
        if (controller.signal.aborted) return
        setLoading(false)
        setError(cause)
      }
    )
    return () => controller.abort()
  }, [active, devices, runtime.api, userId, accountScope, revision])

  const usable = devices.filter(canReadAssistantDevice)
  const currentDevice =
    usable.find(
      device =>
        device.device_id === runtime.selectedDeviceId ||
        device.execution_target_id === runtime.selectedDeviceId
    ) ?? usable[0]
  const defaultDeviceId = currentDevice?.execution_target_id ?? currentDevice?.device_id ?? ''
  const { primary, primaryConversation, otherConversations } = useMemo(
    () => projectAssistantHome(directory.assistants, directory.conversations, userId),
    [directory.assistants, directory.conversations, userId]
  )
  const deviceAvailable = (assistant: MobileAssistant) =>
    canReadAssistantDevice(findAssistantDevice(devices, assistant.deviceId))
  const canRecoverDevice = (assistant: MobileAssistant) =>
    assistant.ownerId > 0 && assistant.ownerId === userId && !deviceAvailable(assistant)
  const top = drawerTopPadding(insets.top) + (DRAWER_HEADER_HEIGHT - DRAWER_HEADER_BUTTON_SIZE) / 2
  const dock = bottomDockOffset ?? Math.max(insets.bottom, 8)
  const bottomPadding = dock + DRAWER_DOCK_HEIGHT + 16
  const detailBottom = insets.bottom + 16
  const to = (next: Page) => {
    Keyboard.dismiss()
    setPage(next)
  }
  useEffect(() => {
    if (!active || !inDetail || page.kind === 'profile' || Platform.OS !== 'android') return
    const back = BackHandler.addEventListener('hardwareBackPress', () => {
      Keyboard.dismiss()
      if (page.kind === 'overview') setPage(page.previous)
      else setPage({ kind: 'home' })
      return true
    })
    return () => back.remove()
  }, [active, inDetail, page])
  const goHome = () => to({ kind: 'home' })
  const retry = () => refresh(value => value + 1)
  const profile = (assistant: MobileAssistant, previous?: Chat | WorkOverview) =>
    to({ kind: 'profile', assistant, previous })
  const chat = (assistant: MobileAssistant, item?: ConversationItem) =>
    to({ kind: 'chat', assistant, item, entry: randomUUID() })
  const avatarOf = (assistant: MobileAssistant) => avatarChoices[assistantKey(assistant)] ?? 1

  const save = async (value: AssistantProfileSave) => {
    if (page.kind !== 'create' && page.kind !== 'profile') return
    const previous = page.kind === 'profile' ? page.assistant : undefined
    const device = findAssistantDevice(devices, value.deviceId)
    const ownerId = previous?.ownerId ?? (isPhoneLocalDeviceId(value.deviceId) ? 0 : userId)
    let id = page.kind === 'profile' ? page.assistant.id : page.id
    let rebound: MobileAssistant | undefined
    const hasEdits =
      !previous ||
      value.name !== previous.name ||
      value.prompt !== (previous.definitionPrompt ?? previous.settings?.prompt ?? '') ||
      Boolean(value.settings && Object.keys(value.settings).length)
    if (previous && previous.deviceId !== value.deviceId) {
      if (
        !canRecoverDevice(previous) ||
        !canReadAssistantDevice(device) ||
        isPhoneLocalDeviceId(value.deviceId)
      )
        throw new Error('请选择在线且已授权的账号执行设备')
      rebound = await rebindMobileAssistant(runtime.api, previous, value.deviceId, value)
    } else if (hasEdits) {
      if (!device || !canReadAssistantDevice(device))
        throw new Error('请选择在线且已授权的执行设备')
      if (!ownerId && !assistantDeviceWritable(device)) throw new Error('当前执行设备无法保存助理')
      if (!previous && ownerId && !directory.account) id = '@primary'
      id = await saveMobileAssistant(runtime.api, userId, device, value.deviceId, {
        ...value,
        id,
        creating: page.kind === 'create',
      })
    }
    await saveAssistantAvatar(avatarScope(accountScope, ownerId, value.deviceId), id, value.avatar)
    if (!alive.current) return
    if (rebound && previous) {
      const updated = rebound
      setDirectory(current => ({
        ...current,
        assistants: current.assistants.map(assistant =>
          assistantKey(assistant) === assistantKey(previous) ? updated : assistant
        ),
      }))
    }
    setAvatarChoices(old => ({
      ...old,
      [assistantKey({ ownerId, deviceId: value.deviceId, id })]: value.avatar,
    }))
    if (page.kind === 'create') {
      chat({
        id,
        ownerId,
        deviceId: value.deviceId,
        name: value.name,
        ...(ownerId ? { definitionPrompt: value.prompt } : {}),
      })
    }
    retry()
    return rebound
  }

  if (page.kind === 'connections') {
    return (
      <AssistantConnectionsScreen
        runtime={runtime}
        assistants={directory.assistants}
        onBack={goHome}
        topInset={top}
        bottomInset={detailBottom}
      />
    )
  }
  if (page.kind === 'work-overview') {
    return (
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
        onManage={assistant => profile(assistant, page)}
        onRefresh={retry}
      />
    )
  }
  if (page.kind === 'overview') {
    const assistant =
      directory.assistants.find(
        entry => assistantKey(entry) === assistantKey(page.previous.assistant)
      ) ?? page.previous.assistant
    return (
      <AssistantOverviewScreen
        assistant={assistant}
        avatar={avatarOf(assistant)}
        runtime={runtime}
        top={top}
        bottom={detailBottom}
        onBack={() => to(page.previous)}
        onSettings={() => profile(assistant, page.previous)}
      />
    )
  }
  if (page.kind === 'profile' || page.kind === 'create') {
    const assistant = page.kind === 'profile' ? page.assistant : undefined
    return (
      <AssistantProfileForm
        active={active}
        assistant={assistant}
        avatar={assistant ? avatarOf(assistant) : 1}
        devices={
          assistant?.ownerId
            ? usable.filter(device => !isPhoneLocalDeviceId(device.device_id))
            : usable
        }
        allowDeviceRecovery={Boolean(assistant && canRecoverDevice(assistant))}
        defaultDeviceId={defaultDeviceId}
        api={runtime.api}
        onSubmit={save}
        onBack={rebound => {
          const previous = page.kind === 'profile' ? page.previous : undefined
          if (rebound && previous?.kind === 'chat') chat(rebound)
          else to(previous ?? { kind: 'home' })
        }}
        onChat={
          assistant
            ? rebound => {
                if (rebound) chat(rebound)
                else if (page.kind === 'profile' && page.previous?.kind === 'chat')
                  to(page.previous)
                else {
                  const latest = directory.conversations.find(
                    ({ roleId, item }) =>
                      roleId === assistant.id && item.address.deviceId === assistant.deviceId
                  )
                  chat(assistant, latest?.item)
                }
              }
            : undefined
        }
        bottomInset={bottomPadding}
        topInset={top}
      />
    )
  }
  if (page.kind === 'chat') {
    const assistant =
      directory.assistants.find(entry => assistantKey(entry) === assistantKey(page.assistant)) ??
      page.assistant
    return (
      <AssistantConversationScreen
        key={page.entry}
        assistant={assistant}
        avatar={avatarOf(assistant)}
        item={page.item}
        active={active}
        deviceAvailable={deviceAvailable(assistant)}
        runtime={runtime}
        onBack={goHome}
        onProfile={() => to({ kind: 'overview', previous: page })}
        onModelPicker={onModelPicker}
        onSettings={() => profile(assistant, page)}
        onAccepted={item => {
          if (!alive.current) return
          setPage(current =>
            current.kind === 'chat' && current.entry === page.entry ? { ...current, item } : current
          )
          retry()
        }}
      />
    )
  }

  return (
    <View
      style={[styles.page, { backgroundColor: tokens.canvasMist }]}
      testID="workbench-assistant"
    >
      <ScrollView
        contentContainerStyle={[
          styles.list,
          { paddingTop: top + 62, paddingBottom: bottomPadding },
        ]}
      >
        {loading && directory.assistants.length === 0 && <ActivityIndicator />}
        {(error ?? directory.failures[0]) != null && (
          <ErrorNotice
            error={error ?? directory.failures[0]}
            title="部分助理数据无法读取"
            onRetry={retry}
          />
        )}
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
        {directory.assistants.length === 0 && !loading && (
          <Text>点击右上角创建助理，或登录后查看 PC 上的助理。</Text>
        )}
        {otherConversations.length > 0 ? (
          <View
            style={[
              styles.rowsCard,
              { backgroundColor: tokens.cardSurface, borderColor: tokens.cardBorder },
            ]}
          >
            {otherConversations.map(({ assistant, item }, index) => {
              const available = deviceAvailable(assistant)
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

function assistantKey(assistant: Pick<MobileAssistant, 'id' | 'ownerId' | 'deviceId'>) {
  return JSON.stringify([assistant.ownerId, assistant.deviceId, assistant.id])
}

function avatarScope(accountScope: string, ownerId: number, deviceId: string) {
  return JSON.stringify([accountScope, ownerId ? null : deviceId])
}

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
