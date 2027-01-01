import type { LegendListRef } from '@legendapp/list/react-native'
import { useKeyboardChatComposerInset } from '@legendapp/list/keyboard'
import Ionicons from '@expo/vector-icons/Ionicons'
import { randomUUID } from 'expo-crypto'
import { useEffect, useRef, useSyncExternalStore } from 'react'
import { Keyboard, StyleSheet, View } from 'react-native'
import { KeyboardStickyView } from 'react-native-keyboard-controller'
import { Text, useTheme } from 'react-native-paper'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import type { MobileAssistant } from '@/domain/mobileAssistant'
import { assistantConversationItem } from '@/domain/mobileAssistant'
import { modelLabel } from '@/domain/modelSelection'
import type { MobileRuntimeState } from '@/hooks/useMobileRuntime'
import { attachmentFallbackMessage } from '@/domain/runtimeUserMessage'
import { showErrorAlert } from '@/services/errorAlerts'
import type { ConversationItem } from '@/types/runtime'
import { selectedModelExecutionFields } from '../../../packages/collaboration/src/controls/runtimeModelSelection'
import { ChatComposer, type ComposerSendOptions } from './ChatComposer'
import { ConversationEdgeMask } from './ConversationEdgeMask'
import { MessageList } from './MessageList'
import { WorkbenchGlassButton, WorkbenchGlassTitle } from './WorkbenchGlassControls'
import { AssistantAvatar } from './AssistantProfileForm'
import type { AssistantChat } from './AssistantSession'

interface Props {
  assistant: MobileAssistant
  avatar: number
  item?: ConversationItem
  draft: AssistantChat['draft']
  active: boolean
  deviceAvailable: boolean
  runtime: MobileRuntimeState
  onBack(): void
  onProfile(): void
  onReport(): void
  onSettings(): void
  onModelPicker(): void
  onAccepted(item: ConversationItem): void
}

export function AssistantConversationScreen(props: Props) {
  const { assistant, runtime, item, active, deviceAvailable } = props
  const { colors } = useTheme()
  const insets = useSafeAreaInsets()
  const listRef = useRef<LegendListRef>(null)
  const composerRef = useRef<View>(null)
  const { onComposerLayout, contentInsetEndAdjustment } = useKeyboardChatComposerInset(
    listRef,
    composerRef
  )
  const { starting } = props.draft
  const { value: sending } = useSyncExternalStore(starting.subscribe, starting.read)
  const activeRef = useRef(active)
  activeRef.current = active
  useEffect(
    () => () => {
      activeRef.current = false
    },
    []
  )
  const activeTask =
    item &&
    runtime.currentAddress?.deviceId === item.address.deviceId &&
    runtime.currentAddress.taskId === item.address.taskId
  useEffect(() => {
    if (!active || !deviceAvailable || !item) return
    if (!activeTask) void runtime.openConversation(item)
    else if (item.inventorySnapshot) runtime.refreshActiveWorkspace(item)
  }, [
    active,
    activeTask,
    deviceAvailable,
    item,
    runtime.openConversation,
    runtime.refreshActiveWorkspace,
  ])

  const send = async (message: string, options: ComposerSendOptions) => {
    if (!active || !deviceAvailable || starting.read().value || !assistant.deviceId) return false
    if (item) return activeTask ? runtime.send(message, options) : false
    if (options.pursueGoal) {
      showErrorAlert(new Error('请先发送首条消息，再在会话中设置目标。'))
      return false
    }
    const trimmedMessage = message.trim()
    const outgoingMessage =
      trimmedMessage ||
      (options.attachments.length ? attachmentFallbackMessage(options.attachments) : '')
    if (!outgoingMessage) return false
    starting.update(true)
    try {
      const address = await runtime.api.startAssistantConversation(
        assistant.ownerId,
        assistant.deviceId,
        assistant.id,
        outgoingMessage,
        {
          ...(runtime.selectedDeviceId === assistant.deviceId && runtime.selectedModel
            ? selectedModelExecutionFields(runtime.selectedModel, runtime.selectedModelOptions)
            : {}),
          ...(assistant.definitionPrompt !== undefined
            ? { assistantPrompt: assistant.definitionPrompt }
            : {}),
          clientUserMessageId: randomUUID(),
          attachmentIds: options.attachmentIds,
          localAttachments: options.attachments,
        }
      )
      if (address.deviceId !== assistant.deviceId || !address.taskId)
        throw new Error('助理返回了不匹配的会话地址')
      const conversation = assistantConversationItem(
        address,
        trimmedMessage || options.attachments[0]?.filename?.trim() || '图片消息',
        ''
      )
      props.onAccepted(conversation)
      return true
    } catch (error) {
      if (activeRef.current) showErrorAlert(error, { title: '无法发送助理消息' })
      return false
    } finally {
      starting.update(false)
    }
  }

  const bottom = Math.max(insets.bottom, 8)
  const headerTop = Math.max(insets.top, 8)
  const topInset = headerTop + 62
  const model = runtime.selectedDeviceId === assistant.deviceId ? runtime.selectedModel : null
  return (
    <View style={[styles.page, { paddingBottom: bottom }]}>
      <MessageList
        followUp={active && activeTask && deviceAvailable ? runtime.followUp : undefined}
        dataKey={item?.address.taskId ?? `assistant-new-${assistant.id}`}
        contentInsetEndAdjustment={contentInsetEndAdjustment}
        keyboardOffset={bottom}
        listRef={listRef}
        beforeCursor={activeTask ? runtime.beforeCursor : null}
        historyPrunedThrough={activeTask ? runtime.historyPrunedThrough : null}
        loading={deviceAvailable && Boolean(item && (!activeTask || runtime.conversationLoading))}
        historyLoaded={!item || !deviceAvailable || Boolean(activeTask && runtime.historyLoaded)}
        historyFailure={activeTask && deviceAvailable ? runtime.historyFailure : undefined}
        loadingMoreBefore={Boolean(activeTask && runtime.loadingMoreMessagesBefore)}
        messages={activeTask ? runtime.messages : []}
        running={Boolean(activeTask && (runtime.running || runtime.sending))}
        onLoadMoreBefore={runtime.loadMoreMessagesBefore}
        onRefresh={
          active && activeTask && deviceAvailable ? runtime.refreshConversation : undefined
        }
        refreshing={Boolean(activeTask && runtime.refreshingConversation)}
        onRequestUserInputSubmit={deviceAvailable ? runtime.respondToUserInput : undefined}
        onRequestUserInputSkip={deviceAvailable ? runtime.skipUserInput : undefined}
        topInset={topInset}
      />
      <ConversationEdgeMask edge="top" height={topInset} />
      <View pointerEvents="box-none" style={[styles.header, { top: headerTop }]}>
        <WorkbenchGlassButton label="返回助理" onPress={props.onBack} testID="assistant-chat-back">
          <Ionicons name="chevron-back" size={25} color={colors.onBackground} />
        </WorkbenchGlassButton>
        <WorkbenchGlassTitle
          label={`${assistant.name}，助理概览`}
          testID="assistant-chat-profile"
          onPress={() => {
            Keyboard.dismiss()
            props.onProfile()
          }}
          leading={<AssistantAvatar index={props.avatar} size={28} />}
          title={assistant.name}
        />
        <View style={styles.actions}>
          <WorkbenchGlassButton
            label="工作报告"
            onPress={() => {
              Keyboard.dismiss()
              props.onReport()
            }}
            testID="assistant-chat-report"
          >
            <Ionicons name="stats-chart-outline" size={22} color={colors.onBackground} />
          </WorkbenchGlassButton>
          <WorkbenchGlassButton
            label="助理设置"
            onPress={() => {
              Keyboard.dismiss()
              props.onSettings()
            }}
            testID="assistant-chat-settings"
          >
            <Ionicons name="settings-outline" size={23} color={colors.onBackground} />
          </WorkbenchGlassButton>
        </View>
      </View>
      <KeyboardStickyView
        offset={{ opened: bottom }}
        style={[styles.composer, { bottom }]}
        pointerEvents="box-none"
        ref={composerRef}
        onLayout={onComposerLayout}
      >
        <ChatComposer
          composerDraft={props.draft}
          replyPrediction={activeTask ? runtime.replyPrediction : null}
          active={active}
          onFocusRequestHandled={() => {}}
          disabled={
            !deviceAvailable ||
            sending ||
            Boolean(activeTask && runtime.sending) ||
            Boolean(item && !activeTask)
          }
          emptyContextPlaceholder={
            deviceAvailable ? `向 ${assistant.name} 提问` : '执行设备不可用，请在设置中更换'
          }
          modelLabel={model ? modelLabel(model) : '助理默认模型'}
          onLoadApps={activeTask ? runtime.loadComposerApps : async () => []}
          onSelectModel={() => {
            runtime.selectDevice(assistant.deviceId)
            props.onModelPicker()
          }}
          onClearPlanMode={() =>
            model &&
            runtime.selectModel(model, {
              ...runtime.selectedModelOptions,
              collaborationMode: 'default',
            })
          }
          onSend={send}
          conversationKey={JSON.stringify([
            assistant.ownerId,
            assistant.deviceId,
            assistant.id,
            item?.address.taskId,
          ])}
          attachmentScopeKey={props.draft.scope}
          followUp={active && activeTask && deviceAvailable ? runtime.followUp : undefined}
          onStop={() => (activeTask ? runtime.stop() : Promise.resolve(false))}
          onSetPlanMode={() =>
            model &&
            runtime.selectModel(model, {
              ...runtime.selectedModelOptions,
              collaborationMode: 'plan',
            })
          }
          onUploadAttachment={asset => runtime.api.uploadAttachment(asset, assistant.deviceId)}
          planModeActive={Boolean(
            model && runtime.selectedModelOptions.collaborationMode === 'plan'
          )}
          running={Boolean(activeTask && runtime.running)}
          stopping={Boolean(activeTask && runtime.stopping)}
        />
      </KeyboardStickyView>
    </View>
  )
}

const styles = StyleSheet.create({
  actions: { flexDirection: 'row', gap: 8 },
  page: { flex: 1 },
  header: {
    position: 'absolute',
    left: 16,
    right: 16,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 16,
  },
  composer: { position: 'absolute', left: 0, right: 0 },
})
