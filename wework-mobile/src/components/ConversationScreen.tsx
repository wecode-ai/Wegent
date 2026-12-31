import Ionicons from '@expo/vector-icons/Ionicons'
import { runtimeProjectWorkKey } from '../../../packages/chat-core/src/runtime-project'
import { useKeyboardChatComposerInset } from '@legendapp/list/keyboard'
import type { LegendListRef } from '@legendapp/list/react-native'
import { useFocusEffect, useIsFocused, useNavigation } from '@react-navigation/native'
import type { NativeStackNavigationProp } from '@react-navigation/native-stack'
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react'
import {
  BackHandler,
  Keyboard,
  Platform,
  Pressable,
  StyleSheet,
  View,
  type LayoutChangeEvent,
} from 'react-native'
import { Text, useTheme } from 'react-native-paper'
import { KeyboardGestureArea, KeyboardStickyView } from 'react-native-keyboard-controller'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import { reduceModelControlLayer } from '@/domain/modelControlPresentation'
import {
  mobileConfigurationDevice,
  mobileCreatableDevices,
  runtimeDeviceIndex,
} from '@/domain/deviceOrdering'
import {
  mobileCommandApproval,
  modelLabel,
  modelSupportsPersistentMode,
  reasoningEfforts,
  reasoningLabel,
  resolvedReasoningEffort,
  withPersistentMode,
  withoutPersistentMode,
} from '@/domain/modelSelection'
import {
  conversationSelectorVisible,
  type ConversationSelector,
} from '@/domain/conversationSelector'
import { mobileTokens } from '@/mobileTokens'
import type { MobileRuntimeState, NewConversationOptions } from '@/hooks/useMobileRuntime'
import {
  DEFAULT_RUNTIME_COMMAND_APPROVAL_MODE,
  type RuntimeCommandApprovalMode,
  type RuntimePermissionMode,
} from '@/services/runtimePermissionPreference'
import { isPhoneLocalDeviceId } from '@/services/localRuntime'
import type { ReplyPredictionTarget } from '@/services/replyPredictions'
import type { RuntimeApi } from '@/services/runtimeApi'
import type {
  ChatMessage,
  DeviceInfo,
  ModelOptions,
  RuntimeAttachment,
  RuntimeComposerApp,
  RuntimeDeviceWorkspace,
  RuntimeProjectRef,
  RuntimeProjectWork,
  RuntimeTaskAddress,
  RuntimeUploadAsset,
  UnifiedModel,
  RequestUserInputPayload,
  RequestUserInputResponse,
} from '@/types/runtime'
import { ChatComposer, type ComposerSendOptions } from './ChatComposer'
import { ChoiceSheet, type Choice } from './ChoiceSheet'
import { ConfirmActionSheet } from './ConfirmActionSheet'
import { WorktreeBranchSheet } from './WorktreeBranchSheet'
import { ErrorNotice } from './errors/ErrorNotice'
import { useProjectWorkPreference } from '@/hooks/useProjectWorkPreference'
import { useWorkspaceWorktree } from '@/hooks/useWorkspaceWorktree'
import { worktreeWorkspaceDeviceId } from '../../../packages/chat-core/src/worktree-availability'
import { useConversationDrafts } from '@/hooks/useComposerDraft'
import pcMessages from '../../../wework/src/i18n/locales/zh-CN/common.json'
import { ConversationEdgeMask } from './ConversationEdgeMask'
import { messageEdgeInset } from './conversationLayout'
import { ConversationChangesPill } from './ConversationChangesPill'
import { ConversationAgentsPill } from './ConversationAgentsPill'
import { ConversationHeader, CONVERSATION_HEADER_HEIGHT } from './ConversationHeader'
import { ConversationMenu, type ConversationMenuActions } from './ConversationMenu'
import { MessageList } from './MessageList'
import { QuickModelDismissLayer, QuickModelSelector } from './QuickModelSelector'
import {
  COMMAND_APPROVAL_OPTIONS,
  commandApprovalLabel,
  permissionChoices,
  permissionModeIcon,
  permissionModeLabel,
} from './conversationPermissionControls'
import { groupModelsByFamily } from '../../../packages/collaboration/src/controls/model-ui'

export interface ConversationWorkspaceChoice {
  projectName: string
  projectWork?: RuntimeProjectWork
  workspace: RuntimeDeviceWorkspace
}

interface ConversationScreenProps {
  replyPrediction?: ReplyPredictionTarget | null
  api: Pick<
    RuntimeApi,
    | 'getSubagentTranscript'
    | 'getWorktreeCapabilities'
    | 'preflightWorkspace'
    | 'listWorkspaceGitBranches'
  >
  composerFocusRequest?: number
  onComposerFocusHandled: (request: number) => void
  currentAddress: RuntimeTaskAddress | null
  currentTitle: string
  devices: DeviceInfo[]
  entryRevision: number
  beforeCursor: string | null
  historyPrunedThrough?: number | null
  historyLoaded: boolean
  historyFailure?: MobileRuntimeState['historyFailure']
  isNew: boolean
  loading: boolean
  loadingMoreMessagesBefore: boolean
  messages: ChatMessage[]
  model: UnifiedModel | null
  modelOptions: ModelOptions
  permissionMode: RuntimePermissionMode
  commandApproval?: RuntimeCommandApprovalMode
  selectedDeviceId: string | null
  selectedProjectName: string | null
  selectedProjectId: number | null
  selectedProjectWorkKey?: string | null
  backendSession: string | null
  selectedWorkspace: RuntimeDeviceWorkspace | null
  running: boolean
  sending: boolean
  stopping: boolean
  workspaces: ConversationWorkspaceChoice[]
  onBack: () => void
  onLoadApps: () => Promise<RuntimeComposerApp[]>
  onLoadMoreMessagesBefore: () => Promise<void>
  onRefreshConversation: () => Promise<void>
  refreshingConversation: boolean
  conversationActions: ConversationMenuActions
  workspacePending?: boolean
  onNewConversation: () => void
  onOpenAdvancedModel: () => void
  onSelectDevice: (deviceId: string) => void
  onSelectModel: (model: UnifiedModel, options?: ModelOptions) => void
  onSelectPermissionMode: (
    mode: RuntimePermissionMode,
    commandApproval?: RuntimeCommandApprovalMode
  ) => void
  onSelectCommandApproval?: (mode: RuntimeCommandApprovalMode) => void
  onSelectWorkspace: (workspace: RuntimeDeviceWorkspace | null, project?: RuntimeProjectRef) => void
  followUp?: import('@/hooks/mobileRuntimeTypes').MobileRuntimeState['followUp']
  onSend: (message: string, options?: NewConversationOptions) => Promise<boolean>
  onStop: () => Promise<boolean>
  onRequestUserInputSubmit?: (response: RequestUserInputResponse) => Promise<boolean>
  onRequestUserInputSkip?: (payload: RequestUserInputPayload) => Promise<boolean>
  onUploadAttachment: (asset: RuntimeUploadAsset) => Promise<RuntimeAttachment>
}

export function ConversationScreen(props: ConversationScreenProps) {
  const isFocused = useIsFocused()
  const navigation = useNavigation<NativeStackNavigationProp<{ conversation: undefined }>>()
  const theme = useTheme()
  const tokens = mobileTokens(theme.dark)
  const insets = useSafeAreaInsets()
  const listRef = useRef<LegendListRef>(null)
  const composerRef = useRef<View>(null)
  const { contentInsetEndAdjustment, onComposerLayout } = useKeyboardChatComposerInset(
    listRef,
    composerRef
  )
  const [modelControlLayer, dispatchModelControl] = useReducer(reduceModelControlLayer, 'composer')
  const [selector, setSelector] = useState<ConversationSelector>(null)
  const [pendingPermissionConfirm, setPendingPermissionConfirm] = useState<{
    kind: 'full-access' | 'automatic'
    conversationKey: string
    deviceId: string | null
    approval: RuntimeCommandApprovalMode
  } | null>(null)
  const { supported, mode } = mobileCommandApproval(
    props.model,
    props.commandApproval ?? DEFAULT_RUNTIME_COMMAND_APPROVAL_MODE
  )
  const effectiveCommandApproval = mode ?? 'manual'
  const approvals = supported
    ? COMMAND_APPROVAL_OPTIONS.filter(option => supported.includes(option.id))
    : COMMAND_APPROVAL_OPTIONS
  const approvalKey = supported?.join(',')
  const preference = useProjectWorkPreference(
    props.isNew ? props.selectedWorkspace : null,
    props.selectedProjectId,
    props.backendSession
  )
  const useWorktree = preference.value.executionMode === 'git_worktree'
  const selectedBranch = useWorktree ? preference.value.worktreeBranch : null
  const setUseWorktree = (enabled: boolean) =>
    preference.select({
      ...preference.value,
      executionMode: enabled ? 'git_worktree' : 'current_workspace',
    })
  const worktree = useWorkspaceWorktree(
    props.api,
    props.isNew && isFocused,
    props.selectedWorkspace,
    props.devices,
    selectedBranch,
    { loading: preference.loading, session: props.backendSession }
  )
  const needsChoice = preference.failure?.operation === 'load'
  const workModePending =
    preference.loading || needsChoice || (useWorktree && !worktree.availability.available)
  const worktreeReason = worktree.availability.reason
  const worktreeDetail =
    worktreeReason === 'available'
      ? undefined
      : pcMessages.workbench[`worktree_unavailable_${worktreeReason}`]
  const branchDeviceId = worktreeWorkspaceDeviceId(props.selectedWorkspace)
  const branchPath = props.selectedWorkspace?.workspacePath
  const loadBranches = useCallback(() => {
    if (!branchDeviceId || !branchPath) throw new Error('请先选择代码工作区')
    return props.api.listWorkspaceGitBranches(branchDeviceId, branchPath)
  }, [props.api, branchDeviceId, branchPath])
  const [bottomControlHeight, setBottomControlHeight] = useState(0)
  const [headerHeight, setHeaderHeight] = useState(CONVERSATION_HEADER_HEIGHT)

  const onlineDevices = useMemo(() => mobileCreatableDevices(props.devices), [props.devices])
  const configurationDevice = useMemo(
    () => mobileConfigurationDevice(onlineDevices, branchDeviceId, props.selectedDeviceId) ?? null,
    [onlineDevices, branchDeviceId, props.selectedDeviceId]
  )
  const permissionDevice = props.currentAddress
    ? runtimeDeviceIndex(props.devices).byId.get(props.currentAddress.deviceId)
    : configurationDevice
  const canEditPermissions = Boolean(permissionDevice && permissionDevice.status !== 'offline')
  const permissionDeviceId =
    permissionDevice?.device_id ??
    props.currentAddress?.deviceId ??
    configurationDevice?.device_id ??
    null
  const isPhoneLocalPermission =
    permissionDevice?.device_type === 'local' ||
    isPhoneLocalDeviceId(permissionDeviceId ?? undefined)
  const isRemoteCommandApprovalAllowed =
    canEditPermissions && !isPhoneLocalPermission && approvals.length > 0
  const showConfirmCommandApproval =
    isRemoteCommandApprovalAllowed && Boolean(props.onSelectCommandApproval)
  const selectedDeviceName = permissionDevice?.name ?? null
  const conversationProjectName =
    props.selectedProjectName ?? props.selectedWorkspace?.label ?? null
  const branch = cleanBranch(worktree.currentBranch)
  const selectedEffort = resolvedReasoningEffort(props.model, props.modelOptions.reasoning)
  const efforts = props.model ? reasoningEfforts(props.model) : []
  const selectedModelLabel = props.model
    ? [modelLabel(props.model), reasoningLabel(selectedEffort)].filter(Boolean).join(' ')
    : '选择模型'
  const quickModelVisible = modelControlLayer === 'quick'
  const composerBottom = 8
  const headerTop = Math.max(insets.top, 8)
  const messageTopInset = headerTop + headerHeight + (props.isNew ? 16 : messageEdgeInset)
  const conversationKey = props.currentAddress
    ? `${props.currentAddress.deviceId}:${props.currentAddress.taskId}`
    : `new:${props.selectedWorkspace?.deviceId ?? props.selectedDeviceId ?? ''}:${props.selectedWorkspace?.workspacePath ?? ''}`
  const { composerDraft, changeDeviceChoice } = useConversationDrafts(
    props.entryRevision,
    conversationKey,
    props.backendSession,
    permissionDeviceId,
    isPhoneLocalPermission
  )
  const latestPermissionContextRef = useRef({
    conversationKey,
    deviceId: permissionDeviceId,
    isFocused,
  })
  latestPermissionContextRef.current = {
    conversationKey,
    deviceId: canEditPermissions ? permissionDeviceId : null,
    isFocused,
  }

  useEffect(() => {
    setSelector(null)
    setPendingPermissionConfirm(null)
  }, [conversationKey, isFocused, permissionDeviceId, canEditPermissions, approvalKey])

  const choices: Choice[] =
    selector === 'device'
      ? onlineDevices.map(device => ({
          id: device.device_id,
          label: device.name,
          selected: device.device_id === configurationDevice?.device_id,
          onPress: () => {
            if (device.device_id !== configurationDevice?.device_id) changeDeviceChoice()
            props.onSelectDevice(device.device_id)
            props.onSelectWorkspace(null)
          },
        }))
      : selector === 'project'
        ? [
            {
              id: 'standalone-chat',
              label: '聊天',
              icon: 'chatbubbles-outline' as const,
              separatorAfter: true,
              selected: !props.selectedWorkspace,
              onPress: () => props.onSelectWorkspace(null),
            },
            ...props.workspaces
              .filter(
                item =>
                  item.workspace.available &&
                  worktreeWorkspaceDeviceId(item.workspace) === configurationDevice?.device_id
              )
              .map(item => {
                const key = item.projectWork && runtimeProjectWorkKey(item.projectWork)
                return {
                  id: JSON.stringify([key, item.workspace.deviceId, item.workspace.workspacePath]),
                  label: item.projectName,
                  detail: item.workspace.workspacePath,
                  icon: 'folder-outline' as const,
                  selected:
                    key === (props.selectedProjectWorkKey ?? undefined) &&
                    item.workspace.workspacePath === props.selectedWorkspace?.workspacePath &&
                    item.workspace.deviceId === props.selectedWorkspace.deviceId,
                  onPress: () => props.onSelectWorkspace(item.workspace, item.projectWork?.project),
                }
              }),
          ]
        : selector === 'workMode'
          ? [
              {
                id: 'local',
                label: '在本地工作',
                icon: 'folder-open-outline' as const,
                detail: '直接在当前工作区修改文件',
                wrapDetail: true,
                selected: !useWorktree && !needsChoice,
                onPress: () => setUseWorktree(false),
              },
              {
                id: 'worktree',
                label: '新建工作树',
                icon: 'git-network-outline' as const,
                detail: worktreeDetail ?? '从启动分支创建独立工作区',
                wrapDetail: true,
                disabled: !worktree.availability.available,
                selected: useWorktree,
                onPress: () => setUseWorktree(true),
              },
              ...(worktreeReason === 'preflight_failed'
                ? [
                    {
                      id: 'retry-worktree',
                      label: '重新检查工作树',
                      selected: false,
                      onPress: worktree.retry,
                    },
                  ]
                : []),
            ]
          : selector === 'permission' && canEditPermissions
            ? permissionChoices(
                props.permissionMode,
                props.onSelectPermissionMode,
                isPhoneLocalPermission,
                () => {
                  const current = latestPermissionContextRef.current
                  if (
                    !current.isFocused ||
                    current.conversationKey !== conversationKey ||
                    current.deviceId !== permissionDeviceId
                  )
                    return
                  setPendingPermissionConfirm({
                    kind: 'full-access',
                    conversationKey,
                    deviceId: permissionDeviceId,
                    approval: effectiveCommandApproval,
                  })
                },
                effectiveCommandApproval,
                props.onSelectCommandApproval,
                () => {
                  const current = latestPermissionContextRef.current
                  if (
                    !current.isFocused ||
                    current.conversationKey !== conversationKey ||
                    current.deviceId !== permissionDeviceId
                  )
                    return
                  setPendingPermissionConfirm({
                    kind: 'automatic',
                    conversationKey,
                    deviceId: permissionDeviceId,
                    approval: 'automatic',
                  })
                },
                isRemoteCommandApprovalAllowed ? approvals : []
              )
            : []

  const closeModelControls = useCallback(() => {
    dispatchModelControl('close')
  }, [])
  const openQuickModel = useCallback(() => {
    dispatchModelControl('openQuick')
  }, [])
  const openAdvancedModel = useCallback(() => {
    closeModelControls()
    props.onOpenAdvancedModel()
  }, [closeModelControls, props.onOpenAdvancedModel])
  const openSelector = (next: ConversationSelector) => {
    Keyboard.dismiss()
    setSelector(next)
  }
  const handleBottomControlLayout = useCallback(
    (event: LayoutChangeEvent) => {
      onComposerLayout(event)
      const height = event.nativeEvent.layout.height
      setBottomControlHeight(current => (current === height ? current : height))
    },
    [onComposerLayout]
  )
  const handleHeaderLayout = useCallback((event: LayoutChangeEvent) => {
    const height = event.nativeEvent.layout.height
    setHeaderHeight(current => (current === height ? current : height))
  }, [])

  useEffect(() => {
    closeModelControls()
  }, [closeModelControls, conversationKey])

  useFocusEffect(
    useCallback(() => {
      navigation.setOptions({ gestureEnabled: !quickModelVisible })
    }, [navigation, quickModelVisible])
  )

  useFocusEffect(
    useCallback(() => {
      if (Platform.OS !== 'android' || !quickModelVisible) return
      const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
        closeModelControls()
        return true
      })
      return () => subscription.remove()
    }, [closeModelControls, quickModelVisible])
  )

  useEffect(() => {
    if (!props.isNew) setSelector(null)
  }, [props.isNew])

  const selectModelOptions = (options: ModelOptions) => {
    if (props.model) props.onSelectModel(props.model, options)
  }
  const sendMessage = (message: string, composerOptions: ComposerSendOptions) => {
    if (props.isNew && workModePending) return Promise.resolve(false)
    return props.onSend(
      message,
      props.isNew
        ? {
            ...composerOptions,
            executionMode: useWorktree ? 'git_worktree' : 'current_workspace',
            ...(useWorktree && selectedBranch ? { worktreeBranch: selectedBranch } : {}),
          }
        : composerOptions
    )
  }

  return (
    <View
      style={[
        styles.screen,
        { backgroundColor: theme.colors.background, paddingBottom: insets.bottom },
      ]}
    >
      {/* On iOS the list dismisses interactively. Binding the input here creates an
          accessory whose height can be subtracted from the keyboard as text wraps. */}
      <KeyboardGestureArea
        interpolator="ios"
        offset={Platform.OS === 'android' ? bottomControlHeight : undefined}
        style={styles.screen}
      >
        <MessageList
          followUp={props.followUp}
          dataKey={`${conversationKey}:${props.entryRevision}`}
          contentInsetEndAdjustment={contentInsetEndAdjustment}
          keyboardOffset={insets.bottom}
          listRef={listRef}
          beforeCursor={props.beforeCursor}
          historyPrunedThrough={props.historyPrunedThrough}
          loading={props.loading}
          historyLoaded={props.historyLoaded}
          historyFailure={props.historyFailure}
          loadingMoreBefore={props.loadingMoreMessagesBefore}
          messages={props.messages}
          onRequestUserInputSubmit={props.onRequestUserInputSubmit}
          onRequestUserInputSkip={props.onRequestUserInputSkip}
          running={props.sending || props.running}
          configuration={
            props.isNew ? (
              <View
                style={[
                  styles.configuration,
                  {
                    borderColor: theme.colors.outlineVariant,
                    backgroundColor: theme.colors.surface,
                  },
                ]}
                testID="new-chat-configuration"
              >
                <ConfigurationRow
                  caption="设备"
                  icon="laptop-outline"
                  label={configurationDevice?.name ?? '暂无在线 Executor'}
                  onPress={() => openSelector('device')}
                  testID="new-chat-device"
                />
                <ConfigurationRow
                  caption="项目"
                  disabled={!configurationDevice}
                  icon={props.selectedWorkspace ? 'folder-outline' : 'chatbubbles-outline'}
                  label={props.selectedProjectName ?? '选择项目'}
                  onPress={() => openSelector('project')}
                  testID="new-chat-project"
                />
                {props.selectedWorkspace ? (
                  <>
                    <ConfigurationRow
                      caption="工作方式"
                      disabled={preference.loading}
                      icon={useWorktree ? 'git-network-outline' : 'folder-open-outline'}
                      label={
                        preference.loading
                          ? '读取中…'
                          : needsChoice
                            ? '请选择'
                            : useWorktree
                              ? '新建工作树'
                              : '在本地工作'
                      }
                      onPress={() => openSelector('workMode')}
                      testID="new-chat-work-mode"
                    />
                    {branch || useWorktree ? (
                      <ConfigurationRow
                        caption={useWorktree ? '启动分支' : '当前分支'}
                        disabled={!useWorktree || !configurationDevice}
                        icon="git-branch-outline"
                        label={selectedBranch ?? branch ?? '选择分支'}
                        onPress={() => openSelector('branch')}
                        testID="new-chat-branch"
                      />
                    ) : null}
                    {preference.failure ? (
                      <ErrorNotice
                        error={preference.failure.error}
                        title={
                          preference.failure.operation === 'load'
                            ? '无法读取工作方式'
                            : '未能记住工作方式'
                        }
                        onRetry={preference.retry}
                        testID="new-chat-preference-error"
                      />
                    ) : null}
                    {useWorktree &&
                    !worktree.error &&
                    worktreeDetail &&
                    worktreeReason !== 'preflight_pending' ? (
                      <Text
                        style={[styles.worktreeDetail, { color: theme.colors.tertiary }]}
                        variant="bodySmall"
                      >
                        {worktreeDetail}
                      </Text>
                    ) : null}
                    {useWorktree && worktree.error ? (
                      <ErrorNotice
                        error={worktree.error}
                        title="无法检查工作树"
                        onRetry={worktree.retry}
                        testID="new-chat-worktree-error"
                      />
                    ) : null}
                  </>
                ) : null}
              </View>
            ) : undefined
          }
          onLoadMoreBefore={props.onLoadMoreMessagesBefore}
          onRefresh={props.currentAddress ? props.onRefreshConversation : undefined}
          refreshing={props.refreshingConversation}
          topInset={messageTopInset}
        />
      </KeyboardGestureArea>

      {props.isNew ? null : <ConversationEdgeMask edge="top" height={messageTopInset} />}
      {quickModelVisible ? <QuickModelDismissLayer onDismiss={closeModelControls} /> : null}

      <ConversationHeader
        backAccessibilityLabel={quickModelVisible ? '关闭模型设置' : '返回会话列表'}
        deviceName={selectedDeviceName}
        minimal={props.isNew}
        onBack={() => {
          if (quickModelVisible) closeModelControls()
          else props.onBack()
        }}
        onLayout={handleHeaderLayout}
        menu={
          <ConversationMenu
            {...props.conversationActions}
            key={conversationKey}
            address={props.currentAddress}
            title={props.currentTitle}
            compact={props.isNew}
          />
        }
        onNewConversation={props.onNewConversation}
        canCreateConversation={!props.workspacePending && onlineDevices.length > 0}
        projectName={conversationProjectName}
        style={[styles.headerOverlay, { top: headerTop }]}
        title={props.currentTitle}
      />

      <KeyboardStickyView
        collapsable={false}
        onLayout={handleBottomControlLayout}
        pointerEvents="box-none"
        ref={composerRef}
        offset={{ opened: insets.bottom }}
        style={[styles.bottomControlDock, { bottom: insets.bottom }]}
        testID="conversation-composer-dock"
      >
        {props.isNew ? null : (
          <ConversationEdgeMask edge="bottom" height={bottomControlHeight + messageEdgeInset} />
        )}
        <View
          accessibilityElementsHidden={quickModelVisible}
          importantForAccessibility={quickModelVisible ? 'no-hide-descendants' : 'auto'}
          pointerEvents={quickModelVisible ? 'none' : 'auto'}
          style={[
            styles.composerLayer,
            { paddingBottom: composerBottom },
            quickModelVisible && styles.collapsedComposer,
          ]}
        >
          {!props.isNew ? (
            <View style={styles.contextPills} testID="conversation-context-pills">
              <ConversationChangesPill
                revision={`${conversationKey}:${props.entryRevision}:${props.running}:${props.messages.at(-1)?.completedAt ?? ''}`}
              />
              <ConversationAgentsPill
                messages={props.messages}
                address={props.currentAddress}
                api={props.api}
                running={props.sending || props.running}
              />
            </View>
          ) : null}
          <ChatComposer
            key={
              isPhoneLocalDeviceId(composerDraft?.scope)
                ? composerDraft?.scope
                : props.backendSession
            }
            composerDraft={composerDraft}
            replyPrediction={props.replyPrediction}
            active={
              isFocused && !quickModelVisible && selector === null && !pendingPermissionConfirm
            }
            focusRequest={props.composerFocusRequest}
            onFocusRequestHandled={props.onComposerFocusHandled}
            disabled={props.sending}
            emptyContextPlaceholder={props.isNew ? '向 Wework 提问' : '跟进'}
            modelLabel={selectedModelLabel}
            onClearPlanMode={() =>
              selectModelOptions({ ...props.modelOptions, collaborationMode: 'default' })
            }
            onLoadApps={props.onLoadApps}
            onSelectModel={openQuickModel}
            onSend={sendMessage}
            followUp={props.followUp}
            conversationKey={conversationKey}
            draftEntry={props.entryRevision}
            attachmentScopeKey={JSON.stringify([props.entryRevision, permissionDeviceId])}
            onStop={props.onStop}
            onSetPlanMode={() =>
              selectModelOptions({ ...props.modelOptions, collaborationMode: 'plan' })
            }
            onUploadAttachment={props.onUploadAttachment}
            planModeActive={props.modelOptions.collaborationMode === 'plan'}
            running={props.running}
            secondaryLeadingAction={
              <Pressable
                accessibilityLabel={
                  props.permissionMode === 'full-access' &&
                  isRemoteCommandApprovalAllowed &&
                  props.onSelectCommandApproval
                    ? `权限模式：${permissionModeLabel(props.permissionMode)} · ${commandApprovalLabel(effectiveCommandApproval)}`
                    : `权限模式：${permissionModeLabel(props.permissionMode)}`
                }
                accessibilityRole="button"
                hitSlop={{ top: 6, bottom: 6, left: 4, right: 4 }}
                disabled={!canEditPermissions}
                accessibilityState={{ disabled: !canEditPermissions }}
                onPress={() => openSelector('permission')}
                style={({ pressed }) => [styles.permissionAction, pressed && styles.pressed]}
                testID={props.isNew ? 'new-chat-permission' : 'conversation-permission'}
              >
                <Ionicons
                  color={
                    props.permissionMode === 'full-access'
                      ? tokens.danger
                      : theme.colors.onSurfaceVariant
                  }
                  name={permissionModeIcon(props.permissionMode)}
                  size={16}
                />
                <Text
                  numberOfLines={1}
                  style={[
                    styles.permissionLabel,
                    {
                      color:
                        props.permissionMode === 'full-access'
                          ? tokens.danger
                          : theme.colors.onSurfaceVariant,
                    },
                  ]}
                >
                  {permissionModeLabel(props.permissionMode)}
                </Text>
              </Pressable>
            }
            sendDisabled={props.isNew && (workModePending || !configurationDevice || !props.model)}
            testIDs={
              props.isNew
                ? {
                    attachment: 'new-chat-attachment',
                    input: 'new-chat-input',
                    model: 'new-chat-model',
                    send: 'new-chat-send',
                    stop: 'new-chat-stop',
                  }
                : undefined
            }
            stopping={props.stopping}
          />
        </View>

        {quickModelVisible ? (
          <QuickModelSelector
            effort={selectedEffort}
            efforts={efforts}
            label={props.model ? modelLabel(props.model) : '选择模型'}
            sourceLabel={
              props.model?.provider === 'local'
                ? (groupModelsByFamily([props.model])[0]?.config.label ?? '设备模型')
                : '云端模型'
            }
            supportsPersistent={modelSupportsPersistentMode(props.model)}
            onOpenAdvanced={openAdvancedModel}
            onSelectEffort={reasoning =>
              selectModelOptions({ ...withoutPersistentMode(props.modelOptions), reasoning })
            }
            onTogglePersistent={() => {
              if (selectedEffort === 'persistent') {
                selectModelOptions(withoutPersistentMode(props.modelOptions))
              } else {
                selectModelOptions(withPersistentMode(props.modelOptions, selectedEffort))
              }
            }}
          />
        ) : null}
      </KeyboardStickyView>

      <WorktreeBranchSheet
        key={conversationKey}
        currentBranch={branch}
        selectedBranch={selectedBranch}
        onListBranches={loadBranches}
        onDismiss={() => setSelector(null)}
        onSelectBranch={worktreeBranch =>
          preference.select({ executionMode: 'git_worktree', worktreeBranch })
        }
        visible={props.isNew && useWorktree && selector === 'branch'}
      />
      <ChoiceSheet
        choices={choices}
        icon={
          selector === 'permission'
            ? props.permissionMode === 'full-access'
              ? 'warning-outline'
              : 'shield-checkmark-outline'
            : selector === 'workMode'
              ? 'git-branch-outline'
              : undefined
        }
        iconTone={
          selector === 'permission' && props.permissionMode === 'full-access'
            ? 'warning'
            : 'neutral'
        }
        onDismiss={() => setSelector(null)}
        subtitle={
          selector === 'permission'
            ? '控制 Wework 对本机文件与命令的访问范围'
            : selector === 'workMode'
              ? '选择任务是在当前目录直接修改还是隔离在独立工作树中'
              : undefined
        }
        testIDPrefix={props.isNew ? 'new-chat-choice' : 'conversation-choice'}
        title={selectorTitle(selector)}
        visible={conversationSelectorVisible(selector, props.isNew)}
      >
        {selector === 'workMode' && worktree.error ? (
          <ErrorNotice
            error={worktree.error}
            title="无法检查工作树"
            onRetry={worktree.retry}
            testID="work-mode-worktree-error"
          />
        ) : null}
      </ChoiceSheet>
      <ConfirmActionSheet
        visible={isFocused && Boolean(pendingPermissionConfirm)}
        icon="shield-outline"
        tone="warning"
        title={
          pendingPermissionConfirm?.kind === 'automatic' ? '高危命令处理方式' : '启用完整访问？'
        }
        description={
          pendingPermissionConfirm?.kind === 'automatic'
            ? '选择在完整访问模式下执行高危命令前的审核方式。'
            : '执行工具可以运行命令、访问网络，并读写或删除工作区外的文件。'
        }
        scopeTitle={
          pendingPermissionConfirm?.kind === 'automatic'
            ? undefined
            : '允许工作区外文件读写与命令执行'
        }
        scopeDetailIcon="laptop-outline"
        scopeDetailValue={
          pendingPermissionConfirm?.kind === 'automatic'
            ? undefined
            : (selectedDeviceName ?? '当前执行设备')
        }
        scopeDetailLabel={
          pendingPermissionConfirm?.kind === 'automatic' ? undefined : '执行设备 · 完整访问权限'
        }
        optionsTitle={
          pendingPermissionConfirm?.kind === 'automatic' ? undefined : '高危命令处理方式'
        }
        options={showConfirmCommandApproval ? approvals : undefined}
        selectedOptionId={pendingPermissionConfirm?.approval}
        onSelectOption={optionId => {
          if (optionId !== 'manual' && optionId !== 'ai' && optionId !== 'automatic') return
          setPendingPermissionConfirm(current =>
            current ? { ...current, approval: optionId } : null
          )
        }}
        footnote={
          showConfirmCommandApproval && pendingPermissionConfirm?.approval === 'automatic'
            ? '符合自动执行条件的高危命令（例如强制删除文件）可以直接运行，可能造成不可恢复的数据丢失。'
            : '完整访问可能造成数据丢失或敏感信息泄露。'
        }
        confirmLabel={
          pendingPermissionConfirm?.kind === 'automatic'
            ? pendingPermissionConfirm.approval === 'automatic'
              ? '确认启用'
              : '确认'
            : '确认启用完整访问'
        }
        destructiveConfirm={
          showConfirmCommandApproval && pendingPermissionConfirm?.approval === 'automatic'
        }
        cancelLabel="取消"
        onConfirm={() => {
          const current = latestPermissionContextRef.current
          if (
            !pendingPermissionConfirm ||
            !current.isFocused ||
            current.conversationKey !== pendingPermissionConfirm.conversationKey ||
            current.deviceId !== pendingPermissionConfirm.deviceId
          )
            return
          if (pendingPermissionConfirm.kind === 'automatic') {
            if (showConfirmCommandApproval) {
              props.onSelectCommandApproval?.(pendingPermissionConfirm.approval)
            }
          } else if (showConfirmCommandApproval) {
            props.onSelectPermissionMode('full-access', pendingPermissionConfirm.approval)
          } else {
            props.onSelectPermissionMode('full-access')
          }
        }}
        onDismiss={() => setPendingPermissionConfirm(null)}
        testIDPrefix="full-access-confirm"
      />
    </View>
  )
}

function ConfigurationRow({
  caption,
  disabled,
  icon,
  label,
  onPress,
  testID,
}: {
  caption: string
  disabled?: boolean
  icon: keyof typeof Ionicons.glyphMap
  label: string
  onPress: () => void
  testID: string
}) {
  const theme = useTheme()
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={caption + '，' + label}
      accessibilityState={{ disabled: Boolean(disabled) }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [styles.configRow, pressed && styles.pressed]}
      testID={testID}
    >
      <Ionicons color={theme.colors.tertiary} name={icon} size={19} />
      <Text style={{ color: theme.colors.tertiary }} variant="bodyMedium">
        {caption}
      </Text>
      <Text
        numberOfLines={1}
        ellipsizeMode="middle"
        style={[
          styles.configLabel,
          { color: disabled ? theme.colors.tertiary : theme.colors.onSurface },
        ]}
        variant="titleSmall"
      >
        {label}
      </Text>
      <View style={styles.chevron}>
        {!disabled && (
          <Ionicons color={theme.colors.onSurfaceVariant} name="chevron-down" size={15} />
        )}
      </View>
    </Pressable>
  )
}

function cleanBranch(value: string | null): string | null {
  if (!value) return null
  return value.replace(/^refs\/heads\//, '')
}

function selectorTitle(selector: ConversationSelector): string {
  if (selector === 'device') return 'Executor'
  if (selector === 'project') return '项目'
  if (selector === 'workMode') return '工作方式'
  if (selector === 'permission') return '权限模式'
  return ''
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  headerOverlay: { position: 'absolute', left: 0, right: 0 },
  bottomControlDock: { position: 'absolute', left: 0, right: 0, bottom: 0 },
  composerLayer: { width: '100%' },
  contextPills: {
    flexDirection: 'row',
    flexWrap: 'nowrap',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 24,
    columnGap: 12,
  },
  collapsedComposer: { position: 'absolute', left: 0, right: 0, opacity: 0 },
  configuration: {
    marginHorizontal: 18,
    borderRadius: 20,
    borderWidth: StyleSheet.hairlineWidth,
    paddingVertical: 4,
  },
  configRow: {
    minHeight: 48,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 14,
    gap: 9,
  },
  configLabel: { flex: 1, textAlign: 'right' },
  chevron: { width: 15 },
  worktreeDetail: { paddingHorizontal: 14, paddingBottom: 8 },
  permissionAction: {
    minHeight: 36,
    flexShrink: 0,
    paddingHorizontal: 6,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  permissionLabel: { fontSize: 13.5, fontWeight: '500' },
  pressed: { opacity: 0.55 },
})
