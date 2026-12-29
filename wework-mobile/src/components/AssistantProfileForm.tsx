import { InlineBack } from './InlineBack'
import { confirmNativeAction } from '@/services/errorAlerts'
import Ionicons from '@expo/vector-icons/Ionicons'
import { useEffect, useEffectEvent, useRef, useState } from 'react'
import {
  BackHandler,
  Image,
  Keyboard,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  TextInput,
  View,
} from 'react-native'
import { ActivityIndicator, Text, useTheme } from 'react-native-paper'
import { mobileTokens } from '@/mobileTokens'
import type { MobileAssistant } from '@/domain/mobileAssistant'
import { assistantDeviceWritable, findAssistantDevice } from '@/domain/mobileAssistant'
import type { RuntimePermissionMode } from '@/services/runtimePermissionPreference'
import type { RuntimeApi } from '@/services/runtimeApi'
import type { DeviceInfo } from '@/types/runtime'
import {
  cloudRunnerModelIdentity,
  runnerModelIdentity,
  type RunnerModelIdentity,
  runnerModelKey,
} from '../../../packages/collaboration/src/agent-form/runnerRouting'
import { ErrorNotice } from './errors/ErrorNotice'
import { WorkbenchGlassButton } from './WorkbenchGlassControls'
import { LiquidGlassSurface } from './LiquidGlass'
import { assistantAvatarImages } from './assistantAvatarImages'

export function AssistantAvatar({ index, size }: { index: number; size: number }) {
  return (
    <Image
      accessible={false}
      source={assistantAvatarImages[index - 1] ?? assistantAvatarImages[0]}
      style={{ width: size, height: size, borderRadius: size / 2 }}
    />
  )
}

export interface AssistantProfileSave {
  deviceId: string
  name: string
  prompt: string
  avatar: number
  settings?: Partial<NonNullable<MobileAssistant['settings']>>
}

interface Props {
  assistant?: MobileAssistant
  avatar: number
  devices: DeviceInfo[]
  defaultDeviceId: string
  api: RuntimeApi
  active: boolean
  allowDeviceRecovery?: boolean
  onBack(rebound?: MobileAssistant): void
  onSubmit(value: AssistantProfileSave): Promise<MobileAssistant | void>
  onChat?(rebound?: MobileAssistant): void
  bottomInset: number
  topInset: number
}

export function AssistantProfileForm(props: Props) {
  const { assistant, devices, api } = props
  const { colors, dark } = useTheme()
  const tokens = mobileTokens(dark)
  const [name, setName] = useState(assistant?.name ?? '')
  const [prompt, setPrompt] = useState(
    assistant?.definitionPrompt ?? assistant?.settings?.prompt ?? ''
  )
  const [deviceId, setDeviceId] = useState(assistant ? assistant.deviceId : props.defaultDeviceId)
  const [avatar, setAvatar] = useState(props.avatar)
  const [preferences, setPreferences] = useState(assistant?.settings?.preferences ?? '')
  const [learning, setLearning] = useState(assistant?.settings?.selfLearningEnabled === true)
  const [learningModel, setLearningModel] = useState(assistant?.settings?.selfLearningModel)
  const [detail, setDetail] = useState<'connections' | 'memory' | 'report' | null>(null)
  const [memories, setMemories] = useState<
    Awaited<ReturnType<RuntimeApi['assistantMemories']>>['items'] | null
  >(null)
  const [report, setReport] = useState<Awaited<
    ReturnType<RuntimeApi['assistantLearningReport']>
  > | null>(null)
  const [reading, setReading] = useState(false)
  const [enabled, setEnabled] = useState(assistant?.settings?.enabled ?? true)
  const [model, setModel] = useState(assistant?.settings?.model)
  const [collaboration, setCollaboration] = useState(assistant?.settings?.collaboration)
  const [taskPermissions, setTaskPermissions] = useState(assistant?.settings?.taskPermissions)
  const [error, setError] = useState<unknown>(null)
  const [saving, setSaving] = useState(false)
  const pending = useRef(false)
  const device = findAssistantDevice(devices, deviceId)
  const writable = assistantDeviceWritable(device)
  const canEditBehavior =
    writable && deviceId === assistant?.deviceId && Boolean(assistant?.settings)
  useEffect(() => setAvatar(props.avatar), [props.avatar])

  const openDetail = async (next: typeof detail) => {
    const target = detail === next ? null : next
    setDetail(target)
    if (!assistant || !target || target === 'connections') return
    setReading(true)
    setError(null)
    try {
      if (target === 'memory') {
        const response = await api.assistantMemories(assistant.ownerId, deviceId)
        setMemories(
          response.items.filter(item =>
            assistant.id === '@primary'
              ? item.scope.kind === 'personal'
              : item.scope.kind === 'role' && item.scope.roleId === assistant.id
          )
        )
      } else {
        setReport(await api.assistantLearningReport(assistant.ownerId, deviceId, assistant.id))
      }
    } catch (cause) {
      setError(cause)
    } finally {
      setReading(false)
    }
  }

  const stored = assistant?.settings
  const previousModel = stored?.model
  const settings: AssistantProfileSave['settings'] = canEditBehavior
    ? {
        ...(assistant?.id === '@primary' && preferences !== (stored?.preferences ?? '')
          ? { preferences }
          : {}),
        ...(learning !== (stored?.selfLearningEnabled === true)
          ? { selfLearningEnabled: learning }
          : {}),
        ...(learningModel !== stored?.selfLearningModel
          ? { selfLearningModel: learningModel }
          : {}),
        ...(enabled !== (stored?.enabled ?? true) ? { enabled } : {}),
        ...((model && runnerModelKey(model)) !== (previousModel && runnerModelKey(previousModel))
          ? { model }
          : {}),
        ...(collaboration?.enabled !== stored?.collaboration?.enabled ? { collaboration } : {}),
        ...(taskPermissions?.permissionMode !== stored?.taskPermissions?.permissionMode
          ? { taskPermissions }
          : {}),
      }
    : undefined
  const hasChanges =
    !assistant ||
    deviceId !== assistant.deviceId ||
    name.trim() !== assistant.name ||
    prompt !== (assistant.definitionPrompt ?? stored?.prompt ?? '') ||
    avatar !== props.avatar ||
    Boolean(settings && Object.keys(settings).length)

  const submit = async (afterSave?: (rebound?: MobileAssistant) => void) => {
    if (pending.current) return
    Keyboard.dismiss()
    if (!hasChanges) {
      afterSave?.()
      return
    }
    if (!name.trim() || !deviceId) {
      setError(new Error(!name.trim() ? '请输入助理名称' : '助理未绑定执行设备'))
      return
    }
    pending.current = true
    setSaving(true)
    setError(null)
    try {
      const rebound = await props.onSubmit({
        deviceId,
        name: name.trim(),
        prompt,
        avatar,
        settings,
      })
      afterSave?.(rebound || undefined)
    } catch (cause) {
      setError(cause)
    } finally {
      pending.current = false
      setSaving(false)
    }
  }
  const back = () => {
    if (pending.current) return
    if (assistant) return void submit(props.onBack)
    if (name || prompt || avatar !== props.avatar || deviceId !== props.defaultDeviceId) {
      confirmNativeAction('放弃创建助理？', '已填写的内容将丢失。', {
        confirmLabel: '放弃',
        destructive: true,
        onConfirm: () => props.onBack(),
      })
    } else props.onBack()
  }
  const hardwareBack = useEffectEvent(back)
  useEffect(() => {
    if (!props.active || Platform.OS !== 'android') return
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      hardwareBack()
      return true
    })
    return () => subscription.remove()
  }, [props.active])

  return (
    <InlineBack onBack={props.active && !saving ? back : undefined}>
      <View
        style={[styles.page, { backgroundColor: tokens.canvasMist, paddingTop: props.topInset }]}
        testID="assistant-profile"
      >
        <View style={styles.header}>
          <WorkbenchGlassButton
            label="返回"
            onPress={back}
            disabled={saving}
            testID="assistant-profile-back"
          >
            <Ionicons name="chevron-back" size={25} color={colors.onBackground} />
          </WorkbenchGlassButton>
          <Text variant="titleLarge">{assistant ? '管理助理' : '创建助理'}</Text>
          <View style={styles.headerSpacer}>{saving && <ActivityIndicator />}</View>
        </View>
        {error != null && <ErrorNotice error={error} title="无法完成助理操作" />}
        <ScrollView
          pointerEvents={saving ? 'none' : 'auto'}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={[styles.form, { paddingBottom: props.bottomInset }]}
        >
          <View style={styles.preview}>
            <AssistantAvatar index={avatar} size={104} />
          </View>
          <View style={styles.grid}>
            {assistantAvatarImages.map((_, position) => (
              <Pressable
                key={position}
                accessibilityRole="button"
                accessibilityLabel={`头像 ${position + 1}`}
                accessibilityState={{ selected: avatar === position + 1 }}
                testID={`assistant-avatar-${position + 1}`}
                onPress={() => setAvatar(position + 1)}
                style={[
                  styles.avatarChoice,
                  { borderColor: avatar === position + 1 ? colors.primary : 'transparent' },
                ]}
              >
                <AssistantAvatar index={position + 1} size={53} />
              </Pressable>
            ))}
          </View>
          <SettingsInput
            label="助理名称"
            value={name}
            onChangeText={setName}
            testID="assistant-profile-name"
          />
          <SettingsInput
            label="助理职责"
            value={prompt}
            onChangeText={setPrompt}
            multiline
            testID="assistant-profile-prompt"
          />
          {assistant?.id === '@primary' && (
            <SettingsInput
              label="私人偏好"
              value={preferences}
              onChangeText={setPreferences}
              multiline
              editable={canEditBehavior}
              placeholder="例如，用中文回复，先给结论，再列待办。"
              testID="assistant-profile-preferences"
            />
          )}
          <Text variant="titleMedium">执行设备</Text>
          {assistant && <Text>{device?.name ?? (deviceId || '尚未绑定')}</Text>}
          {props.allowDeviceRecovery && (
            <Text style={{ color: colors.onSurfaceVariant }}>
              {devices.length ? '请选择新的执行设备' : '暂无可用的账号执行设备'}
            </Text>
          )}
          {(!assistant || props.allowDeviceRecovery) && (
            <View style={styles.devices}>
              {devices.map(target => {
                const id = target.execution_target_id ?? target.device_id
                return (
                  <GlassAction
                    key={id}
                    testID={`assistant-profile-device-${id}`}
                    selected={deviceId === id}
                    onPress={() => setDeviceId(id)}
                  >
                    {target.name}
                  </GlassAction>
                )
              })}
            </View>
          )}
          {assistant && (
            <>
              <View style={styles.fieldRow}>
                <Text>启用助理</Text>
                <Switch
                  value={enabled}
                  onValueChange={setEnabled}
                  disabled={!canEditBehavior}
                  testID="assistant-profile-enabled"
                />
              </View>
              <GlassAction
                onPress={() => void openDetail('connections')}
                testID="assistant-profile-connections"
              >
                连接
              </GlassAction>
              {detail === 'connections' && (
                <View style={[styles.group, { backgroundColor: colors.surfaceVariant }]}>
                  {assistant.settings?.connections?.length ? (
                    assistant.settings.connections.map(connection => (
                      <Text key={String(connection.id ?? connection.providerId)}>
                        {typeof connection.name === 'string'
                          ? connection.name
                          : connection.providerId}
                        {connection.paused === true ? ' · 已暂停' : ''}
                      </Text>
                    ))
                  ) : (
                    <Text>暂无已配置的连接</Text>
                  )}
                </View>
              )}
              <Text variant="titleMedium">运行环境</Text>
              <Text>工作区 · {assistant.settings?.workspace?.projectKey ?? '执行器默认'}</Text>
              <AssistantModelField
                key={`runtime-${deviceId}`}
                api={api}
                deviceId={deviceId}
                editable={canEditBehavior}
                value={model}
                onChange={setModel}
                onError={setError}
              />
              <View style={styles.fieldRow}>
                <Text>接收项目事项</Text>
                <Switch
                  value={collaboration?.enabled ?? false}
                  disabled={!canEditBehavior || !collaboration}
                  onValueChange={value =>
                    setCollaboration(current =>
                      current ? { ...current, enabled: value } : current
                    )
                  }
                  testID="assistant-profile-projects"
                />
              </View>
              {collaboration?.enabled && (
                <Text>
                  项目范围 ·{' '}
                  {collaboration.allProjects
                    ? '全部项目'
                    : `${collaboration.projects.length} 个项目`}
                </Text>
              )}
              <Text>处理权限 · {taskPermissions?.permissionMode ?? '执行器默认'}</Text>
              {canEditBehavior && (
                <View style={styles.devices}>
                  {permissionChoices.map(choice => (
                    <GlassAction
                      key={choice.mode}
                      selected={taskPermissions?.permissionMode === choice.mode}
                      onPress={() =>
                        setTaskPermissions(current => ({ ...current, permissionMode: choice.mode }))
                      }
                      testID={`assistant-profile-permission-${choice.mode}`}
                    >
                      {choice.label}
                    </GlassAction>
                  ))}
                </View>
              )}
              <GlassAction
                onPress={() => void openDetail('memory')}
                testID="assistant-profile-memory"
              >
                记忆
              </GlassAction>
              {detail === 'memory' &&
                (reading ? (
                  <ActivityIndicator />
                ) : (
                  memories && (
                    <View style={[styles.group, { backgroundColor: colors.surfaceVariant }]}>
                      {memories.length ? (
                        memories.map(memory => <Text key={memory.id}>{memory.content}</Text>)
                      ) : (
                        <Text>暂无记忆</Text>
                      )}
                    </View>
                  )
                ))}
              <View style={styles.fieldRow}>
                <Text>助理自主学习</Text>
                <Switch
                  accessibilityLabel="助理自主学习"
                  value={learning}
                  onValueChange={setLearning}
                  disabled={!canEditBehavior}
                  testID="assistant-profile-learning"
                />
              </View>
              <AssistantModelField
                learning
                key={deviceId}
                api={api}
                deviceId={deviceId}
                editable={canEditBehavior}
                value={learningModel?.model}
                onChange={next => setLearningModel(next ? { model: next } : undefined)}
                onError={setError}
              />
              <GlassAction
                onPress={() => void openDetail('report')}
                testID="assistant-profile-learning-report"
              >
                自主学习报告
              </GlassAction>
              {detail === 'report' &&
                (reading ? (
                  <ActivityIndicator />
                ) : (
                  report && (
                    <View style={[styles.group, { backgroundColor: colors.surfaceVariant }]}>
                      <Text>学习次数 · {report.iterations}</Text>
                      {report.latest && (
                        <Text>
                          最近评估 · {new Date(report.latest.evaluatedAt).toLocaleString()}
                        </Text>
                      )}
                    </View>
                  )
                ))}
              {!writable && (
                <Text style={{ color: colors.onSurfaceVariant }}>
                  运行设置在助理所属设备上管理。
                </Text>
              )}
            </>
          )}
          {!assistant && (
            <GlassAction
              loading={saving}
              disabled={saving || !name.trim() || !deviceId}
              onPress={() => void submit()}
              testID="assistant-profile-save"
            >
              创建
            </GlassAction>
          )}
          {props.onChat && (
            <GlassAction
              disabled={saving}
              onPress={() => void submit(props.onChat)}
              testID="assistant-profile-chat"
            >
              打开会话
            </GlassAction>
          )}
        </ScrollView>
      </View>
    </InlineBack>
  )
}

function SettingsInput({
  label,
  multiline,
  ...props
}: React.ComponentProps<typeof TextInput> & { label: string }) {
  const { colors, dark } = useTheme()
  return (
    <View style={styles.inputGroup}>
      <Text variant="labelLarge">{label}</Text>
      <LiquidGlassSurface
        colorScheme={dark ? 'dark' : 'light'}
        fallbackStyle={{ backgroundColor: colors.surface, borderColor: colors.outlineVariant }}
        style={styles.inputShell}
      >
        <TextInput
          {...props}
          accessibilityLabel={label}
          multiline={multiline}
          placeholderTextColor={colors.onSurfaceVariant}
          style={[styles.input, multiline && styles.multiline, { color: colors.onBackground }]}
        />
      </LiquidGlassSurface>
    </View>
  )
}

function AssistantModelField({
  api,
  deviceId,
  editable,
  value,
  onChange,
  onError,
  learning = false,
}: {
  api: RuntimeApi
  deviceId: string
  editable: boolean
  value?: RunnerModelIdentity | null
  onChange(value?: RunnerModelIdentity): void
  onError(error: unknown): void
  learning?: boolean
}) {
  type ModelEntry = { identity: RunnerModelIdentity; label: string }
  const [nativeEntries, setNativeEntries] = useState<ModelEntry[]>()
  const [cloudEntries, setCloudEntries] = useState<ModelEntry[]>()
  const [open, setOpen] = useState(false)
  const [status, setStatus] = useState<'idle' | 'loading' | 'ready' | 'failed'>('idle')
  const loading = status === 'loading'
  const entries = [...(nativeEntries ?? []), ...(cloudEntries ?? [])]
  const load = async () => {
    setOpen(true)
    setStatus('loading')
    onError(null)
    const native = api.assistantModels(deviceId).then(({ models }) => {
      setNativeEntries(
        models
          .filter(entry => !learning || entry.runtime === 'codex')
          .map(entry => ({ identity: runnerModelIdentity(entry), label: entry.label }))
      )
    })
    const cloud = learning
      ? api.listModels().then(({ data }) => {
          setCloudEntries(
            data.flatMap(model => {
              const identity = cloudRunnerModelIdentity(model, 'codex')
              return identity ? [{ identity, label: model.displayName ?? model.name }] : []
            })
          )
        })
      : undefined
    const reportFailure = (error: unknown) => {
      onError(error)
      return false
    }
    const results = await Promise.all([native.catch(reportFailure), cloud?.catch(reportFailure)])
    setStatus(results.includes(false) ? 'failed' : 'ready')
  }
  return (
    <View>
      <Text>
        {learning ? '学习模型' : '模型'} ·{' '}
        {value?.model_id ?? (learning ? '沿用默认设置' : '执行器默认模型')}
      </Text>
      {editable && (
        <>
          <GlassAction
            testID={learning ? 'assistant-learning-model-select' : 'assistant-profile-models'}
            disabled={loading}
            loading={loading}
            onPress={() => void load()}
          >
            {learning ? '选择学习模型' : '选择模型'}
          </GlassAction>
          {learning && value && (
            <GlassAction
              testID="assistant-learning-model-reset"
              onPress={() => {
                onChange(undefined)
                setOpen(false)
              }}
            >
              恢复默认
            </GlassAction>
          )}
          {open && status === 'ready' && entries.length === 0 && <Text>暂无可用模型</Text>}
          {open &&
            entries.map(entry => {
              const key = runnerModelKey(entry.identity)
              const selected = Boolean(value && runnerModelKey(value) === key)
              return (
                <GlassAction
                  key={key}
                  selected={selected}
                  testID={
                    learning
                      ? `assistant-learning-model-${key}`
                      : `assistant-profile-model-${entry.identity.model_id}`
                  }
                  onPress={() => {
                    if (!selected) onChange(entry.identity)
                    setOpen(false)
                  }}
                >
                  {entry.label}
                </GlassAction>
              )
            })}
        </>
      )}
    </View>
  )
}

export function GlassAction({
  children,
  selected,
  onPress,
  disabled,
  loading,
  testID,
}: {
  children: React.ReactNode
  selected?: boolean
  onPress?: () => void
  disabled?: boolean
  loading?: boolean
  testID?: string
}) {
  const { colors, dark } = useTheme()
  const tokens = mobileTokens(dark)
  return (
    <LiquidGlassSurface
      colorScheme={dark ? 'dark' : 'light'}
      fallbackStyle={{ backgroundColor: tokens.cardSurface, borderColor: tokens.cardBorder }}
      style={styles.actionGlass}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ disabled, busy: loading, selected }}
        disabled={disabled}
        onPress={onPress}
        testID={testID}
        style={[
          styles.action,
          selected && {
            backgroundColor: tokens.primaryFill,
            borderColor: tokens.primaryFill,
          },
        ]}
      >
        {loading ? (
          <ActivityIndicator color={selected ? tokens.primaryInk : colors.onSurface} />
        ) : (
          <>
            {selected && <Ionicons name="checkmark" size={18} color={tokens.primaryInk} />}
            <Text
              style={[
                styles.actionLabel,
                {
                  color: disabled
                    ? colors.onSurfaceVariant
                    : selected
                      ? tokens.primaryInk
                      : colors.onSurface,
                },
              ]}
            >
              {children}
            </Text>
          </>
        )}
      </Pressable>
    </LiquidGlassSurface>
  )
}

const permissionChoices: { mode: RuntimePermissionMode; label: string }[] = [
  { mode: 'read-only', label: '只读' },
  { mode: 'workspace-write', label: '工作区写入' },
  { mode: 'full-access', label: '完全访问' },
]

const styles = StyleSheet.create({
  page: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    minHeight: 54,
  },
  headerSpacer: { width: 44 },
  form: { paddingHorizontal: 24, paddingTop: 20, gap: 14 },
  preview: { alignItems: 'center' },
  grid: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', gap: 7 },
  avatarChoice: { padding: 2, borderWidth: 2, borderRadius: 31 },
  group: { borderRadius: 20, padding: 16, gap: 8 },
  inputGroup: { gap: 6 },
  inputShell: { borderRadius: 20 },
  input: { minHeight: 48, paddingHorizontal: 16, paddingVertical: 12, fontSize: 17 },
  multiline: { minHeight: 88, textAlignVertical: 'top' },
  actionGlass: { borderRadius: 24 },
  action: {
    minHeight: 48,
    paddingHorizontal: 15,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    borderWidth: 1,
    borderColor: 'transparent',
    borderRadius: 24,
  },
  actionLabel: { flexShrink: 1 },
  devices: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  fieldRow: {
    minHeight: 48,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
})
