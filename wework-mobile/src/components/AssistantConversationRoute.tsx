import { useIsFocused } from '@react-navigation/native'
import type { NativeStackNavigationOptions } from '@react-navigation/native-stack'
import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useState } from 'react'
import { ActivityIndicator } from 'react-native-paper'
import type { ConversationItem } from '@/types/runtime'
import type { ReportIssueTarget } from '@/services/assistantReport'
import { BackHandler, Platform } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import {
  DRAWER_HEADER_BUTTON_SIZE,
  DRAWER_HEADER_HEIGHT,
  drawerTopPadding,
} from '@/domain/drawerLayout'
import {
  assistantRoleKey,
  canReadAssistantDevice,
  findAssistantDevice,
  type MobileAssistant,
} from '@/domain/mobileAssistant'
import type { MobileRuntimeState } from '@/hooks/useMobileRuntime'
import { AssistantConversationScreen } from './AssistantConversationScreen'
import { AssistantOverviewScreen } from './AssistantOverviewScreen'
import { AssistantProfilePage } from './AssistantProfilePage'
import {
  assistantKey,
  createAssistantChat,
  useAssistantSession,
  type AssistantChat,
} from './AssistantSession'
import { InlineBack } from './InlineBack'
import { createHandoffSession } from '../../../wework/src/features/todo/standInHandoffSession'

const AssistantReportScreen = lazy(() => import('./assistantReport/AssistantReportScreen'))

interface Props {
  entry: string
  userId: number
  runtime: MobileRuntimeState
  onOpenTask(item: ConversationItem): void
  onOpenIssue(target: ReportIssueTarget): void
  navigation: {
    setOptions(options: NativeStackNavigationOptions): void
    goBack(): void
    navigate(name: 'modelPicker'): void
  }
}

type Panel = 'chat' | 'overview' | 'settings' | 'overview-settings' | 'report'

export function AssistantConversationRoute({
  entry,
  userId,
  runtime,
  navigation,
  onOpenTask,
  onOpenIssue,
}: Props) {
  const { chat, byKey, update, avatarOf, directory } = useAssistantSession()
  const active = useIsFocused()
  const [panel, setPanel] = useState<Panel>('chat')
  // The native route is keyed by entry. A report switch must return to the
  // selected conversation even when another conversation is newer.
  const [visited] = useState(() => new Map<string, AssistantChat>())
  const [handoffs] = useState(createHandoffSession)
  const inChat = panel === 'chat'
  const insets = useSafeAreaInsets()
  const assistant = useMemo(() => {
    if (!chat || chat.entry !== entry) return
    const key = assistantKey(chat.assistant)
    return byKey.get(key) ?? chat.assistant
  }, [byKey, chat, entry])
  const deviceAvailable = useMemo(
    () =>
      !!assistant &&
      canReadAssistantDevice(findAssistantDevice(runtime.devices, assistant.deviceId)),
    [runtime.devices, assistant]
  )

  // Inline overview and profile own back until their nested action or save has finished.
  useLayoutEffect(() => {
    if (inChat) return
    navigation.setOptions({ gestureEnabled: false })
    return () => navigation.setOptions({ gestureEnabled: true })
  }, [inChat, navigation])
  useEffect(() => {
    if (!active || (panel !== 'overview' && panel !== 'report') || Platform.OS !== 'android') return
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      setPanel('chat')
      return true
    })
    return () => subscription.remove()
  }, [active, panel])

  if (!assistant || !chat) return null
  const top = drawerTopPadding(insets.top) + (DRAWER_HEADER_HEIGHT - DRAWER_HEADER_BUTTON_SIZE) / 2
  const backToChat = () => setPanel('chat')
  if (panel === 'report') {
    return (
      <InlineBack onBack={active ? backToChat : undefined}>
        <Suspense fallback={<ActivityIndicator style={{ flex: 1 }} />}>
          <AssistantReportScreen
            handoffs={handoffs}
            active={active}
            assistant={assistant}
            top={top}
            bottom={insets.bottom + 16}
            api={runtime.api}
            devices={runtime.devices}
            onBack={backToChat}
            onOpenTask={onOpenTask}
            onOpenIssue={onOpenIssue}
            onSwitch={next => {
              const key = assistantKey(next)
              if (key === assistantKey(assistant)) return
              visited.set(assistantKey(assistant), chat)
              const target =
                visited.get(key) ??
                createAssistantChat(
                  entry,
                  next,
                  directory.latest.get(assistantRoleKey(next.deviceId, next.id))
                )
              update(old => (old.chat === chat ? { ...old, chat: target } : old))
            }}
          />
        </Suspense>
      </InlineBack>
    )
  }
  if (panel === 'overview') {
    return (
      <InlineBack onBack={active ? backToChat : undefined}>
        <AssistantOverviewScreen
          assistant={assistant}
          avatar={avatarOf(assistant)}
          runtime={runtime}
          top={top}
          bottom={insets.bottom + 16}
          onBack={backToChat}
          onSettings={() => setPanel('overview-settings')}
        />
      </InlineBack>
    )
  }
  if (panel === 'settings' || panel === 'overview-settings') {
    const openChat = (target: MobileAssistant) => {
      if (target.deviceId !== assistant.deviceId) {
        const next = createAssistantChat(entry, target)
        update(old => (old.chat?.entry === entry ? { ...old, chat: next } : old))
      }
      backToChat()
    }
    return (
      <AssistantProfilePage
        page={{ kind: 'profile', assistant }}
        runtime={runtime}
        userId={userId}
        active={active}
        topInset={top}
        bottomInset={insets.bottom + 16}
        onBack={rebound =>
          rebound ? openChat(rebound) : setPanel(panel === 'settings' ? 'chat' : 'overview')
        }
        onChat={openChat}
      />
    )
  }
  return (
    <AssistantConversationScreen
      assistant={assistant}
      avatar={avatarOf(assistant)}
      item={chat.item}
      draft={chat.draft}
      active={active}
      deviceAvailable={deviceAvailable}
      runtime={runtime}
      onBack={navigation.goBack}
      onProfile={() => setPanel('overview')}
      onReport={() => setPanel('report')}
      onModelPicker={() => navigation.navigate('modelPicker')}
      onSettings={() => setPanel('settings')}
      onAccepted={item => {
        if (item.address.deviceId !== chat.assistant.deviceId) return
        const accepted = { ...chat, item }
        const key = assistantKey(chat.assistant)
        if (visited.get(key) === chat) visited.set(key, accepted)
        update(old => {
          if (old.chat !== chat) return old
          return { ...old, chat: accepted, revision: old.revision + 1 }
        })
      }}
    />
  )
}
