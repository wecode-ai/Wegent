import Ionicons from '@expo/vector-icons/Ionicons'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import {
  ActivityIndicator,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  View,
} from 'react-native'
import { KeyboardAwareScrollView } from 'react-native-keyboard-controller'
import { Text, useTheme } from 'react-native-paper'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { mobileTokens } from '@/mobileTokens'
import type { WegentAuthState } from '@/auth/useWegentAuth'
import type { LocalRuntime, LocalRuntimeProfile, LocalRuntimeStatus } from '@/services/localRuntime'
import { confirmNativeAction, showErrorAlert } from '@/services/errorAlerts'
import { phoneLocalModels, type PhoneLocalModel } from '@/services/phoneLocalModels'
import { usePhoneModelProviders } from '@/hooks/usePhoneModelProviders'
import { AuthorizationScreen } from './AuthorizationScreen'
import { BackendAccountConnectedView } from './BackendAccountConnectedView'
import { LocalRuntimeSettings } from './LocalRuntimeSettings'
import { ErrorNotice } from './errors/ErrorNotice'
import { useReplyPredictionPreference } from '@/hooks/useReplyPredictionPreference'
import { DiagnosticsSettings } from './DiagnosticsSettings'
import { TelemetryPrivacySettings } from './TelemetryPrivacySettings'

export function SettingsPage({
  title,
  onBack,
  children,
  close = false,
  keyboard = false,
}: {
  title: string
  onBack: () => void
  children: ReactNode
  close?: boolean
  keyboard?: boolean
}) {
  const theme = useTheme()
  const tokens = mobileTokens(theme.dark)
  const insets = useSafeAreaInsets()
  const Container = keyboard ? KeyboardAwareScrollView : ScrollView
  const topPadding = Platform.OS === 'ios' ? 10 : insets.top + 8
  return (
    <View style={[styles.screen, { backgroundColor: tokens.canvasMist }]}>
      <Container
        keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'on-drag'}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={[
          styles.content,
          { paddingTop: topPadding, paddingBottom: insets.bottom + 28 },
        ]}
        testID={keyboard ? 'settings-form-scroll' : 'settings-page-scroll'}
      >
        {Platform.OS === 'ios' ? (
          <View style={styles.grabberRow}>
            <View style={[styles.grabber, { backgroundColor: tokens.sheetHandle }]} />
          </View>
        ) : null}
        <View style={[styles.header, close && styles.closeHeader]}>
          {!close && (
            <SettingsIcon
              name="chevron-back"
              label="返回"
              onPress={onBack}
              testID="settings-back"
            />
          )}
          {!close && (
            <Text variant="titleMedium" style={styles.title}>
              {title}
            </Text>
          )}
          {close ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="完成"
              onPress={onBack}
              style={({ pressed }) => [
                styles.donePill,
                {
                  backgroundColor: tokens.cardSurface,
                  borderColor: tokens.cardBorder,
                  shadowOpacity: theme.dark ? 0.28 : 0.08,
                },
                pressed && styles.donePillPressed,
              ]}
              testID="close-settings"
            >
              <Text style={[styles.doneLabel, { color: theme.colors.onSurface }]}>完成</Text>
            </Pressable>
          ) : (
            <View style={styles.icon} />
          )}
        </View>
        {close ? (
          <Text style={[styles.largeTitle, { color: theme.colors.onBackground }]}>{title}</Text>
        ) : null}
        {children}
      </Container>
    </View>
  )
}

function SettingsIcon({
  name,
  label,
  onPress,
  testID,
  filled = false,
}: {
  name: React.ComponentProps<typeof Ionicons>['name']
  label: string
  onPress: () => void
  testID: string
  filled?: boolean
}) {
  const theme = useTheme()
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      testID={testID}
      onPress={onPress}
      style={[styles.icon, filled && { backgroundColor: theme.colors.surfaceVariant }]}
    >
      <Ionicons name={name} size={filled ? 27 : 24} color={theme.colors.onSurface} />
    </Pressable>
  )
}

export function SettingsGroup({ title, children }: { title: string; children: ReactNode }) {
  const theme = useTheme()
  const tokens = mobileTokens(theme.dark)
  return (
    <View style={styles.section}>
      <Text
        variant="labelMedium"
        style={[styles.sectionTitle, { color: theme.colors.onSurfaceVariant }]}
      >
        {title}
      </Text>
      <View
        style={[
          styles.group,
          { backgroundColor: tokens.cardSurface, borderColor: tokens.cardBorder },
        ]}
      >
        {children}
      </View>
    </View>
  )
}

export function SettingsRow({
  label,
  detail,
  icon,
  iconBg,
  onPress,
  testID,
  separator = false,
  disabled = false,
}: {
  label: string
  detail?: string
  icon: React.ComponentProps<typeof Ionicons>['name']
  iconBg?: string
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
          pressed && { backgroundColor: tokens.rowHighlight },
          disabled && { opacity: 0.45 },
        ]}
      >
        <View style={[styles.rowIconBadge, { backgroundColor: iconBg ?? tokens.compactTagBg }]}>
          <Ionicons name={icon} size={17} color={iconBg ? '#ffffff' : theme.colors.onSurface} />
        </View>
        <Text variant="bodyLarge" style={styles.rowLabel}>
          {label}
        </Text>
        {detail && (
          <Text style={[styles.rowDetail, { color: theme.colors.onSurfaceVariant }]}>{detail}</Text>
        )}
        <Ionicons
          name="chevron-forward"
          size={15}
          color={theme.colors.onSurfaceVariant}
          style={{ opacity: 0.55 }}
        />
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
}: {
  children: ReactNode
  onPress: () => void
  testID: string
  disabled?: boolean
  secondary?: boolean
}) {
  const theme = useTheme()
  const tokens = mobileTokens(theme.dark)
  return (
    <Pressable
      accessibilityRole="button"
      testID={testID}
      disabled={disabled}
      onPress={onPress}
      style={[
        styles.action,
        {
          opacity: disabled ? 0.45 : 1,
          backgroundColor: secondary ? tokens.compactTagBg : tokens.primaryFill,
          borderColor: secondary ? tokens.cardBorder : tokens.primaryFill,
        },
      ]}
    >
      <Text
        variant="labelLarge"
        style={{ color: secondary ? theme.colors.onSurface : tokens.primaryInk }}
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
            使用当前会话的模型和额度生成建议。按空格或轻点「采纳」后，可编辑再发送。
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

export function SettingsScreen({
  auth,
  status,
  localError,
  onClose,
  onModels,
  onExecution,
  onBackend,
  onPrivacy,
}: {
  auth: WegentAuthState
  status: LocalRuntimeStatus
  localError: unknown
  onClose: () => void
  onModels: () => void
  onExecution: () => void
  onBackend: () => void
  onPrivacy: () => void
}) {
  const theme = useTheme()
  const { models, error } = usePhoneModels()
  const providers = usePhoneModelProviders()
  const modelCount =
    models.length +
    (providers.snapshot?.providers.reduce((total, provider) => total + provider.models.length, 0) ??
      0)
  return (
    <SettingsPage title="设置" onBack={onClose} close>
      <SettingsGroup title="账号">
        <SettingsRow
          icon="cloud-outline"
          iconBg="#007AFF"
          label={auth.user ? 'Wegent 账号' : '登录 Wegent'}
          detail={auth.user?.user_name}
          onPress={onBackend}
          testID="settings-backend"
        />
      </SettingsGroup>
      <View
        style={[
          styles.intro,
          {
            backgroundColor: mobileTokens(theme.dark).cardSurface,
            borderColor: mobileTokens(theme.dark).cardBorder,
          },
        ]}
      >
        <View style={[styles.introIcon, { backgroundColor: '#5856D6' }]}>
          <Ionicons name="sparkles" size={18} color="#ffffff" />
        </View>
        <View style={styles.introCopy}>
          <Text variant="titleSmall" style={styles.introTitle}>
            {auth.user?.full_name ? `${auth.user.full_name} · 使用你的模型` : '使用你的模型'}
          </Text>
          <Text variant="bodySmall" style={{ color: theme.colors.onSurfaceVariant }}>
            登录 OpenAI 或添加模型服务
          </Text>
        </View>
        <SettingsAction onPress={onModels} testID="settings-configure-models">
          配置
        </SettingsAction>
      </View>
      <SettingsGroup title="模型与执行">
        <SettingsRow
          icon="hardware-chip-outline"
          iconBg="#5856D6"
          label="模型与账号"
          detail={modelCount ? `${modelCount} 个模型` : undefined}
          onPress={onModels}
          testID="settings-models"
        />
        <SettingsRow
          icon="phone-portrait-outline"
          iconBg="#34C759"
          label="本机执行"
          separator
          detail={
            status.state === 'running'
              ? '已就绪'
              : status.state === 'starting'
                ? '准备中'
                : status.supported
                  ? '未启动'
                  : '暂不支持'
          }
          onPress={onExecution}
          testID="settings-local-execution"
        />
      </SettingsGroup>
      <ReplyPredictionSettings />
      <SettingsGroup title="隐私">
        <TelemetryPrivacySettings />
        <SettingsRow
          icon="shield-checkmark-outline"
          iconBg="#32ADE6"
          label="隐私政策"
          separator
          onPress={onPrivacy}
          testID="settings-privacy-policy"
        />
      </SettingsGroup>
      <SettingsGroup title="诊断">
        <DiagnosticsSettings />
      </SettingsGroup>
      {providers.error != null && (
        <ErrorNotice
          error={providers.error}
          onRetry={providers.retry}
          testID="settings-providers-error"
        />
      )}
      {(error != null || localError != null) && (
        <ErrorNotice error={error ?? localError} title="本机设置需要处理" testID="settings-error" />
      )}
    </SettingsPage>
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
        <LocalRuntimeSettings
          runtime={runtime}
          status={status}
          visible
          onChanged={onChanged}
          section="execution"
        />
      ) : error ? (
        <ErrorNotice error={error} onRetry={onRetry} testID="local-profile-error" />
      ) : (
        <ActivityIndicator />
      )}
      {profiles.length > 1 && (
        <SettingsGroup title="保留的本机环境">
          <Text style={styles.accountDetails}>
            选择要继续使用的环境。环境之间不会合并文件或会话。
          </Text>
          {profiles.map((profile, index) => (
            <SettingsAction
              key={profile.accountScope}
              testID={`local-profile-${profile.accountScope}`}
              secondary
              disabled={selectingProfile || runtime?.accountScope === profile.accountScope}
              onPress={() => select(profile.accountScope)}
            >
              {`环境 ${index + 1} · ${profile.accountScope.slice(0, 8)} · ${new Date(profile.modifiedAt).toLocaleString()}${runtime?.accountScope === profile.accountScope ? ' · 当前' : ''}`}
            </SettingsAction>
          ))}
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
          <View style={styles.grabberRow}>
            <View style={[styles.grabber, { backgroundColor: tokens.sheetHandle }]} />
          </View>
        ) : null}
        <View style={styles.loginBackRow}>
          <SettingsIcon
            name="chevron-back"
            label="关闭登录"
            onPress={() => {
              auth.cancelLogin()
              onClose()
            }}
            testID="backend-login-close"
          />
        </View>
      </View>
    </View>
  )
}

export const settingsStyles = StyleSheet.create({
  groupContent: { paddingHorizontal: 20, paddingBottom: 16, gap: 8 },
  groupText: { paddingHorizontal: 20, paddingVertical: 16 },
  field: { gap: 8 },
  form: { gap: 20 },
  hint: { opacity: 0.65 },
})

const styles = StyleSheet.create({
  screen: { flex: 1 },
  content: { flexGrow: 1, paddingHorizontal: 16, gap: 18 },
  grabberRow: { alignItems: 'center', marginBottom: -8 },
  grabber: { width: 36, height: 4, borderRadius: 2 },
  header: { minHeight: 44, flexDirection: 'row', alignItems: 'center' },
  closeHeader: { justifyContent: 'flex-end', marginBottom: -6 },
  donePill: {
    height: 36,
    paddingHorizontal: 16,
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: '#000000',
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 2 },
    elevation: 2,
  },
  donePillPressed: { opacity: 0.72 },
  doneLabel: { fontSize: 15.5, fontWeight: '600', letterSpacing: -0.2 },
  largeTitle: {
    fontSize: 34,
    lineHeight: 40,
    fontWeight: '700',
    letterSpacing: -0.8,
    paddingHorizontal: 4,
    marginBottom: -2,
    includeFontPadding: false,
  },
  title: { flex: 1, textAlign: 'center', fontWeight: '600' },
  icon: {
    minWidth: 44,
    minHeight: 44,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center',
  },
  intro: {
    borderRadius: 22,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 16,
    paddingVertical: 14,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  introIcon: {
    width: 34,
    height: 34,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  introCopy: { flex: 1, minWidth: 0, gap: 2 },
  introTitle: { fontSize: 15.5, fontWeight: '600', letterSpacing: -0.2 },
  section: { gap: 8 },
  sectionTitle: {
    marginHorizontal: 14,
    fontSize: 13.5,
    fontWeight: '500',
    letterSpacing: -0.1,
  },
  group: {
    borderRadius: 22,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    minHeight: 54,
    paddingHorizontal: 16,
    paddingVertical: 11,
  },
  rowIconBadge: {
    width: 30,
    height: 30,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  rowLabel: { flex: 1, fontSize: 17, letterSpacing: -0.3, includeFontPadding: false },
  rowDetail: { fontSize: 16, letterSpacing: -0.2, includeFontPadding: false },
  separator: { height: StyleSheet.hairlineWidth ?? 1, marginLeft: 58, marginRight: 16 },
  action: {
    borderRadius: 20,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 16,
    paddingVertical: 8,
    minHeight: 36,
    justifyContent: 'center',
    alignItems: 'center',
  },
  accountDetails: { padding: 20, gap: 10 },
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
