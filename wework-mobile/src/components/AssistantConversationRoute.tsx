import { useIsFocused } from '@react-navigation/native'
import type { NativeStackNavigationOptions } from '@react-navigation/native-stack'
import { useEffect, useLayoutEffect, useMemo, useState } from 'react'
import { BackHandler, Platform } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import {
  DRAWER_HEADER_BUTTON_SIZE,
  DRAWER_HEADER_HEIGHT,
  drawerTopPadding,
} from '@/domain/drawerLayout'
import {
  canReadAssistantDevice,
  findAssistantDevice,
  type MobileAssistant,
} from '@/domain/mobileAssistant'
import type { MobileRuntimeState } from '@/hooks/useMobileRuntime'
import { AssistantConversationScreen } from './AssistantConversationScreen'
import { AssistantOverviewScreen } from './AssistantOverviewScreen'
import { AssistantProfilePage } from './AssistantProfilePage'
import { assistantKey, useAssistantSession } from './AssistantSession'
import { InlineBack } from './InlineBack'

interface Props {
  entry: string
  userId: number
  runtime: MobileRuntimeState
  navigation: {
    setOptions(options: NativeStackNavigationOptions): void
    goBack(): void
    navigate(name: 'modelPicker'): void
  }
}

type Panel = 'chat' | 'overview' | 'settings' | 'overview-settings'

export function AssistantConversationRoute({ entry, userId, runtime, navigation }: Props) {
  const { chat, byKey, update, avatarOf } = useAssistantSession()
  const active = useIsFocused()
  const [panel, setPanel] = useState<Panel>('chat')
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
    if (!active || panel !== 'overview' || Platform.OS !== 'android') return
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      setPanel('chat')
      return true
    })
    return () => subscription.remove()
  }, [active, panel])

  if (!assistant || !chat) return null
  const top = drawerTopPadding(insets.top) + (DRAWER_HEADER_HEIGHT - DRAWER_HEADER_BUTTON_SIZE) / 2
  const backToChat = () => setPanel('chat')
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
        update(old =>
          old.chat?.entry === entry ? { ...old, chat: { entry, assistant: target } } : old
        )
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
      active={active}
      deviceAvailable={deviceAvailable}
      runtime={runtime}
      onBack={navigation.goBack}
      onProfile={() => setPanel('overview')}
      onModelPicker={() => navigation.navigate('modelPicker')}
      onSettings={() => setPanel('settings')}
      onAccepted={item => {
        // A rebind replaces the chat even if its native route stays mounted.
        update(old => {
          if (old.chat !== chat || item.address.deviceId !== chat.assistant.deviceId) return old
          return { ...old, chat: { ...chat, item }, revision: old.revision + 1 }
        })
      }}
    />
  )
}
