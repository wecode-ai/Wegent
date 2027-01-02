import Ionicons from '@expo/vector-icons/Ionicons'
import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  ActivityIndicator,
  FlatList,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  View,
} from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { Text, useTheme } from 'react-native-paper'
import { mobileTokens } from '@/mobileTokens'
import {
  Action,
  Glass,
  styles as localStyles,
  Page as SettingsPage,
  Group as SettingsGroup,
  Segment,
  Hint,
  useLocalColors,
  Divider,
} from './LocalSettingsUI'
import type { DeviceInfo } from '@/types/runtime'
import { isPhoneLocalDeviceId } from '@/domain/phoneDeviceId'
import type { WegentAuthState } from '@/auth/useWegentAuth'
import type { LocalRuntime, LocalRuntimeProfile, LocalRuntimeStatus } from '@/services/localRuntime'
import { confirmNativeAction, showErrorAlert } from '@/services/errorAlerts'
import { phoneLocalModels, type PhoneLocalModel } from '@/services/phoneLocalModels'
import { AuthorizationScreen } from './AuthorizationScreen'
import { BackendAccountConnectedView } from './BackendAccountConnectedView'
import { LocalRuntimeSettings } from './LocalRuntimeSettings'
import { ErrorNotice } from './errors/ErrorNotice'
import { useReplyPredictionPreference } from '@/hooks/useReplyPredictionPreference'
import type { TaskNotificationSettings } from '@/hooks/useTaskNotifications'
import { DiagnosticsSettings } from './DiagnosticsSettings'
import { TelemetryPrivacySettings } from './TelemetryPrivacySettings'

export { SettingsPage, SettingsGroup }

type SettingsIconName = React.ComponentProps<typeof Ionicons>['name']

export function SettingsRow({
  label,
  detail,
  tint,
  subtitle,
  icon,
  onPress,
  testID,
  separator = false,
  disabled = false,
}: {
  label: string
  detail?: string
  tint?: string
  subtitle?: string
  icon: SettingsIconName
  onPress: () => void
  testID: string
  separator?: boolean
  disabled?: boolean
}) {
  const theme = useTheme()
  const tokens = mobileTokens(theme.dark)
  return (
    <View>
      {separator && <View style={[styles.separator, { backgroundColor: tokens.separator }]} />}
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ disabled }}
        disabled={disabled}
        onPress={onPress}
        testID={testID}
        style={({ pressed }) => [
          styles.row,
          disabled && { opacity: 0.45 },
          pressed && { backgroundColor: tokens.rowHighlight },
        ]}
      >
        {tint ? (
          <View style={[styles.tile, { backgroundColor: tint }]}>
            <Ionicons name={icon} size={19} color="#fff" />
          </View>
        ) : (
          <Ionicons
            name={icon}
            size={21}
            color={icon === 'add' ? tokens.accentInk : theme.colors.onSurface}
          />
        )}
        <View style={styles.rowLabel}>
          <Text
            variant="bodyLarge"
            style={icon === 'add' ? { color: tokens.accentInk } : undefined}
          >
            {label}
          </Text>
          {subtitle && (
            <Text variant="bodySmall" style={{ color: theme.colors.onSurfaceVariant }}>
              {subtitle}
            </Text>
          )}
        </View>
        {detail && (
          <Text
            variant="bodyMedium"
            numberOfLines={1}
            style={{ color: theme.colors.onSurfaceVariant, maxWidth: '47%' }}
          >
            {detail}
          </Text>
        )}
        {icon !== 'add' && (
          <Ionicons name="chevron-forward" size={16} color={theme.colors.onSurfaceVariant} />
        )}
      </Pressable>
    </View>
  )
}

export function SettingsAction({
  children,
  onPress,
  testID,
  disabled = false,
  secondary = false,
  destructive = false,
}: {
  children: ReactNode
  onPress: () => void
  testID: string
  disabled?: boolean
  secondary?: boolean
  destructive?: boolean
}) {
  const theme = useTheme()
  const tokens = mobileTokens(theme.dark)
  return (
    <Pressable
      accessibilityRole="button"
      testID={testID}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={[
        styles.action,
        {
          opacity: disabled ? 0.45 : 1,
          backgroundColor: secondary || destructive ? tokens.cardSurface : tokens.primaryFill,
          borderColor: secondary || destructive ? tokens.cardBorder : tokens.primaryFill,
        },
      ]}
    >
      <Text
        variant="labelLarge"
        style={{
          color: destructive ? tokens.danger : secondary ? tokens.accentInk : tokens.primaryInk,
          fontWeight: '600',
        }}
      >
        {children}
      </Text>
    </Pressable>
  )
}

export function usePhoneModels() {
  const [models, setModels] = useState<PhoneLocalModel[]>([])
  const [error, setError] = useState<unknown>(null)
  useEffect(() => {
    let active = true
    const refresh = () => {
      void phoneLocalModels.list().then(
        value => {
          if (active) {
            setModels(value)
            setError(null)
          }
        },
        cause => {
          if (active) setError(cause)
        }
      )
    }
    refresh()
    const unsubscribe = phoneLocalModels.subscribe(refresh)
    return () => {
      active = false
      unsubscribe()
    }
  }, [])
  return { models, error }
}

function ReplyPredictionSettings() {
  const theme = useTheme()
  const preference = useReplyPredictionPreference()
  return (
    <SettingsGroup title="输入">
      <View style={styles.row}>
        <View style={styles.rowLabel}>
          <Text variant="bodyLarge">预测下一条回复</Text>
          <Text variant="bodySmall" style={{ color: theme.colors.onSurfaceVariant }}>
            使用当前模型的额度生成建议，采纳后可编辑。
          </Text>
        </View>
        <Switch
          testID="settings-reply-prediction"
          accessibilityLabel="预测下一条回复"
          disabled={preference.enabled === null || preference.saving}
          value={preference.enabled === true}
          onValueChange={preference.save}
        />
      </View>
      {preference.error != null && (
        <ErrorNotice
          error={preference.error}
          onRetry={preference.enabled === null ? preference.retry : undefined}
          testID="settings-reply-prediction-error"
        />
      )}
    </SettingsGroup>
  )
}

const settingsTabs = ['phone', 'remote', 'general'] as const
const tabNames = { phone: '这台手机', remote: '远程连接', general: '通用' }
const connectionLabels = { online: '在线', offline: '离线', busy: '忙碌' }
const executionLabels = {
  running: '运行中',
  starting: '启动中',
  stopping: '停止中',
  failed: '启动失败',
  stopped: '未启动',
}

type SettingsProps = {
  notifications?: TaskNotificationSettings
  auth: WegentAuthState
  status: LocalRuntimeStatus
  localError: unknown
  devices: DeviceInfo[]
  cloudConnected: boolean
  onClose: () => void
  onModels: () => void
  onLocalSettings: (section: 'skills' | 'environment' | 'mcp') => void
  onExecution: () => void
  onBackend: () => void
  onPrivacy: () => void
}

export function SettingsScreen(props: SettingsProps) {
  const [tab, select] = useState<(typeof settingsTabs)[number]>('phone')
  const theme = useTheme()
  const tokens = mobileTokens(theme.dark)
  const insets = useSafeAreaInsets()
  return (
    <View
      style={[
        styles.screen,
        {
          backgroundColor: tokens.canvasMist,
          paddingTop: Platform.OS === 'ios' ? 10 : insets.top + 8,
        },
      ]}
    >
      <View style={styles.homeHeader}>
        {Platform.OS === 'ios' && (
          <View style={[styles.grabber, { backgroundColor: tokens.sheetHandle }]} />
        )}
        <View style={styles.titleRow}>
          <Text
            accessibilityRole="header"
            style={[styles.largeTitle, { color: theme.colors.onBackground }]}
          >
            设置
          </Text>
          <Glass>
            <Action id="close-settings" label="完成" onPress={props.onClose} />
          </Glass>
        </View>
        <Segment
          id="settings-tab"
          items={settingsTabs}
          labels={tabNames}
          value={tab}
          onChange={select}
        />
      </View>
      {tab === 'remote' ? (
        <RemoteSettings {...props} />
      ) : (
        <ScrollView
          testID="settings-page-scroll"
          keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'on-drag'}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={[localStyles.content, { paddingBottom: insets.bottom + 24 }]}
        >
          {tab === 'phone' ? (
            <PhoneSettings {...props} />
          ) : (
            <GeneralSettings onPrivacy={props.onPrivacy} notifications={props.notifications} />
          )}
        </ScrollView>
      )}
    </View>
  )
}

function TaskNotifications({ settings }: { settings: TaskNotificationSettings }) {
  const theme = useTheme()
  const { permission, enabled, error } = settings
  useEffect(() => {
    void settings.remote?.refresh()
  }, [settings.remote?.owner])
  if (!settings.phone && !settings.remote) return null
  return (
    <SettingsGroup title="通知">
      {(['phone', 'remote'] as const).map(key => {
        const preference = settings[key]
        if (!preference) return null
        const label = key === 'phone' ? '本机任务' : '远程任务'
        return (
          <View key={key}>
            <View style={styles.row}>
              <View style={styles.rowLabel}>
                <Text variant="bodyLarge">{label}</Text>
                <Text variant="bodySmall" style={{ color: theme.colors.onSurfaceVariant }}>
                  {key === 'phone'
                    ? '仅对本机执行环境生效。'
                    : '与桌面端共享当前账号的任务通知设置。'}
                </Text>
              </View>
              <Switch
                testID={`settings-task-notifications-${key}`}
                accessibilityLabel={`${label}系统通知`}
                disabled={preference.enabled === undefined || preference.busy}
                value={preference.enabled === true}
                onValueChange={preference.save}
              />
            </View>
            {preference.error != null && (
              <ErrorNotice
                error={preference.error}
                onRetry={preference.retry}
                testID={`settings-task-notifications-${key}-error`}
              />
            )}
            {preference.deliveryFailure && (
              <ErrorNotice
                title={`${label}通知未送达`}
                error={preference.deliveryFailure.error}
                dismiss={{
                  message: '请打开对应会话查看任务进展。',
                  onPress: preference.deliveryFailure.dismiss,
                }}
                testID={`settings-task-notifications-${key}-delivery-error`}
              />
            )}
          </View>
        )
      })}
      <Hint>
        应用在后台收到任务完成、失败或需要回复的消息时提醒。应用被挂起或退出后可能收不到提醒。
      </Hint>
      {(permission === 'blocked' || (enabled && permission === 'ask')) && (
        <SettingsRow
          icon="notifications-outline"
          testID="settings-task-notifications-permission"
          label={permission === 'blocked' ? '前往系统设置允许通知' : '允许此手机显示通知'}
          onPress={settings.allow}
        />
      )}
      {error != null && (
        <ErrorNotice
          error={error}
          onRetry={settings.retry}
          testID="settings-task-notifications-error"
        />
      )}
    </SettingsGroup>
  )
}

function GeneralSettings({
  onPrivacy,
  notifications,
}: Pick<SettingsProps, 'onPrivacy' | 'notifications'>) {
  return (
    <>
      <ReplyPredictionSettings />
      {notifications && <TaskNotifications settings={notifications} />}
      <SettingsGroup title="隐私">
        <TelemetryPrivacySettings />
        <SettingsRow
          icon="shield-checkmark-outline"
          tint="#3478db"
          label="隐私政策"
          onPress={onPrivacy}
          testID="settings-privacy-policy"
        />
      </SettingsGroup>
      <SettingsGroup title="诊断">
        <DiagnosticsSettings />
      </SettingsGroup>
    </>
  )
}

function PhoneSettings({
  status,
  localError,
  onExecution,
  onModels,
  onLocalSettings,
}: SettingsProps) {
  return (
    <>
      <SettingsGroup title="模型与执行">
        <View testID="settings-configure-models">
          <SettingsRow
            icon="sparkles"
            tint="#5174eb"
            label="AI 服务商"
            detail="OpenAI 与自定义"
            onPress={onModels}
            testID="settings-models"
          />
        </View>
        <SettingsRow
          icon="phone-portrait-outline"
          tint="#239e76"
          label="本机执行"
          separator
          detail={status.supported ? executionLabels[status.state] : '暂不支持'}
          onPress={onExecution}
          testID="settings-local-execution"
        />
      </SettingsGroup>
      {localError != null && (
        <ErrorNotice error={localError} title="本机设置需要处理" testID="settings-error" />
      )}
      {status.supported && (
        <SettingsGroup title="工具">
          <SettingsRow
            icon="key-outline"
            tint="#e79521"
            label="环境变量"
            onPress={() => onLocalSettings('environment')}
            testID="settings-environment"
          />
          <SettingsRow
            separator
            icon="cube-outline"
            tint="#8656d8"
            label="技能"
            onPress={() => onLocalSettings('skills')}
            testID="settings-skills"
          />
          <SettingsRow
            separator
            icon="extension-puzzle-outline"
            tint="#1688b6"
            label="MCP 集成"
            onPress={() => onLocalSettings('mcp')}
            testID="settings-mcp"
          />
        </SettingsGroup>
      )}
    </>
  )
}

const RemoteDeviceRow = memo(function RemoteDeviceRow({
  device,
  last,
  first,
}: {
  device: DeviceInfo
  last: boolean
  first: boolean
}) {
  const c = useLocalColors()
  return (
    <View
      style={{
        backgroundColor: c.card,
        borderTopLeftRadius: first ? 20 : 0,
        borderTopRightRadius: first ? 20 : 0,
        borderBottomLeftRadius: last ? 20 : 0,
        borderBottomRightRadius: last ? 20 : 0,
      }}
    >
      {!first && <Divider />}
      <View style={styles.row}>
        <Ionicons
          name={device.device_type === 'cloud' ? 'cloud-outline' : 'desktop-outline'}
          color={c.onSurface}
          size={21}
        />
        <Text style={styles.rowLabel} variant="bodyLarge">
          {device.name}
        </Text>
        <Text variant="bodyMedium" style={{ color: c.muted }}>
          {connectionLabels[device.status]}
        </Text>
      </View>
    </View>
  )
})

function RemoteSettings({ auth, cloudConnected, devices, onBackend }: SettingsProps) {
  const c = useLocalColors()
  const insets = useSafeAreaInsets()
  const user = auth.user
  const visible = Boolean(user && cloudConnected)
  const remote = useMemo(
    () => (visible ? devices.filter(d => !isPhoneLocalDeviceId(d.device_id)) : []),
    [devices, visible]
  )
  return (
    <FlatList
      data={remote}
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'on-drag'}
      contentContainerStyle={{
        paddingHorizontal: 16,
        paddingTop: 14,
        paddingBottom: insets.bottom + 24,
      }}
      keyExtractor={d => d.device_id}
      ListHeaderComponent={
        <View style={{ gap: 20, paddingBottom: 9 }}>
          <SettingsGroup title="Wegent 账号">
            <SettingsRow
              testID="settings-backend"
              icon="cloud-outline"
              tint="#3478db"
              label={user?.full_name || user?.user_name || '登录 Wegent'}
              detail={user ? (visible ? '已连接' : '未连接') : undefined}
              onPress={onBackend}
            />
          </SettingsGroup>
          {visible && (
            <Text variant="titleSmall" style={{ color: c.muted, marginLeft: 18 }}>
              远程设备
            </Text>
          )}
        </View>
      }
      renderItem={({ item, index }) => (
        <RemoteDeviceRow device={item} first={index === 0} last={index === remote.length - 1} />
      )}
      ListFooterComponent={
        <View style={{ paddingTop: 10 }}>
          <Hint>
            {!user
              ? '登录后，可在手机上继续电脑和云设备上的会话。'
              : !visible
                ? '连接恢复后会在这里显示远程设备。'
                : remote.length
                  ? '可在会话列表中切换设备或刷新设备列表。'
                  : '暂无远程设备。请在电脑端开启远程任务访问。'}
          </Hint>
        </View>
      }
    />
  )
}

export function LocalExecutionScreen({
  runtime,
  status,
  error,
  onRetry,
  onBack,
  onChanged,
  profiles,
  onSelectProfile,
  selectingProfile,
}: {
  runtime: LocalRuntime | null
  status: LocalRuntimeStatus
  error: unknown
  onRetry: () => Promise<void>
  onBack: () => void
  onChanged: () => Promise<void>
  profiles: LocalRuntimeProfile[]
  onSelectProfile: (scope: string) => Promise<void>
  selectingProfile: boolean
}) {
  const c = useLocalColors()
  const select = (scope: string) => {
    const apply = () => onSelectProfile(scope)
    if (!runtime) {
      void apply().catch(cause => showErrorAlert(cause, { title: '无法切换本机环境' }))
      return
    }
    confirmNativeAction(
      '切换本机环境',
      '当前本机执行会停止。两个环境的文件和会话都会保留，Wegent 登录不受影响。',
      { confirmLabel: '切换', onConfirm: apply }
    )
  }
  return (
    <SettingsPage title="本机执行" onBack={onBack}>
      {runtime && error != null && (
        <ErrorNotice error={error} onRetry={onRetry} testID="local-startup-error" />
      )}
      {runtime ? (
        <LocalRuntimeSettings runtime={runtime} status={status} onChanged={onChanged} />
      ) : error ? (
        <ErrorNotice error={error} onRetry={onRetry} testID="local-profile-error" />
      ) : (
        <ActivityIndicator />
      )}
      {profiles.length > 1 && (
        <SettingsGroup title="保留的本机环境">
          {profiles.map((profile, index) => {
            const current = runtime?.accountScope === profile.accountScope
            return (
              <View key={profile.accountScope}>
                {index > 0 && <Divider />}
                <Pressable
                  testID={'local-profile-' + profile.accountScope}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: current, disabled: selectingProfile || current }}
                  disabled={selectingProfile || current}
                  onPress={() => select(profile.accountScope)}
                  style={styles.row}
                >
                  <Ionicons
                    name={current ? 'checkmark-circle' : 'ellipse-outline'}
                    color={current ? c.green : c.muted}
                    size={22}
                  />
                  <View style={styles.rowLabel}>
                    <Text variant="bodyLarge">
                      环境 {index + 1}
                      {current ? ' · 当前' : ''}
                    </Text>
                    <Text style={{ color: c.muted }} variant="bodySmall">
                      {profile.accountScope.slice(0, 8)} ·{' '}
                      {new Date(profile.modifiedAt).toLocaleString()}
                    </Text>
                  </View>
                </Pressable>
              </View>
            )
          })}
        </SettingsGroup>
      )}
    </SettingsPage>
  )
}

export function BackendLoginScreen({
  auth,
  onClose,
}: {
  auth: WegentAuthState
  onClose: () => void
}) {
  const theme = useTheme()
  const tokens = mobileTokens(theme.dark)
  const insets = useSafeAreaInsets()
  const [error, setError] = useState<unknown>(null)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  useEffect(() => () => auth.cancelLogin(), [auth.cancelLogin])

  const topHeaderOffset = Platform.OS === 'ios' ? 10 : insets.top + 8

  if (auth.user && auth.config) {
    return (
      <BackendAccountConnectedView
        backendUrl={auth.config.backendUrl}
        error={error}
        fullName={auth.user.full_name}
        onBack={onClose}
        onDisconnect={() => {
          void auth
            .logout()
            .then(() => {
              if (mounted.current) onClose()
            })
            .catch(cause => setError(cause))
        }}
        userName={auth.user.user_name}
      />
    )
  }

  return (
    <View style={[styles.screen, { backgroundColor: tokens.canvasMist }]}>
      <AuthorizationScreen
        {...auth}
        backendUrl={auth.backendUrl}
        onBackendUrlChange={auth.setBackendUrl}
        onAuthorize={auth.login}
      />
      <View pointerEvents="box-none" style={[styles.loginHeaderOverlay, { top: topHeaderOffset }]}>
        {Platform.OS === 'ios' ? (
          <View style={[styles.grabber, { backgroundColor: tokens.sheetHandle }]} />
        ) : null}
        <View style={styles.loginBackRow}>
          <Glass>
            <Action
              icon="chevron-back"
              label="关闭登录"
              onPress={() => {
                auth.cancelLogin()
                onClose()
              }}
              id="backend-login-close"
            />
          </Glass>
        </View>
      </View>
    </View>
  )
}

export const settingsStyles = StyleSheet.create({
  groupContent: { paddingHorizontal: 20, paddingBottom: 16, gap: 8 },
  groupText: { paddingHorizontal: 20, paddingVertical: 16 },
  form: { gap: 20 },
  hint: { opacity: 0.65 },
})

const styles = StyleSheet.create({
  screen: { flex: 1 },
  homeHeader: { gap: 10, paddingHorizontal: 16, paddingBottom: 10 },
  titleRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  grabber: { width: 36, height: 4, borderRadius: 2, alignSelf: 'center' },
  largeTitle: {
    fontSize: 34,
    lineHeight: 40,
    fontWeight: '700',
    letterSpacing: -0.8,
    paddingHorizontal: 4,
    marginBottom: -2,
    includeFontPadding: false,
  },
  tile: { width: 30, height: 30, borderRadius: 8, alignItems: 'center', justifyContent: 'center' },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    minHeight: 54,
    paddingHorizontal: 16,
    paddingVertical: 11,
  },
  rowLabel: { flex: 1, gap: 3 },
  separator: { height: StyleSheet.hairlineWidth, marginLeft: 58, marginRight: 16 },
  action: {
    borderRadius: 24,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 20,
    paddingVertical: 14,
    minHeight: 48,
    justifyContent: 'center',
    alignItems: 'center',
  },
  loginHeaderOverlay: {
    position: 'absolute',
    left: 0,
    right: 0,
    paddingHorizontal: 16,
  },
  loginBackRow: {
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    marginTop: 8,
  },
})
