import Ionicons from '@expo/vector-icons/Ionicons'
import * as Clipboard from 'expo-clipboard'
import * as WebBrowser from 'expo-web-browser'
import { useCallback, useMemo, useSyncExternalStore } from 'react'
import { ActivityIndicator, Pressable, View } from 'react-native'
import { Text } from 'react-native-paper'
import { type CodexLogin, localCodexLogin } from '@/services/localCodexLogin'
import type { LocalRuntime, LocalRuntimeStatus } from '@/services/localRuntime'
import { showErrorAlert } from '@/services/errorAlerts'
import { confirmModelDataSharing } from '@/services/privacyPolicy'
import type { RuntimeProviderAccounts } from '../../../wework/src/providers/accountContracts'
import { ErrorNotice } from './errors/ErrorNotice'
import { ModelPrivacyNotice } from './ModelPrivacyNotice'
import { SettingsAction } from './SettingsScreen'
import {
  Divider,
  Group,
  Hint,
  LoadState,
  Page,
  styles,
  useAction,
  useLoad,
  useLocalColors,
} from './LocalSettingsUI'

type Props = {
  runtime: LocalRuntime | null
  status: LocalRuntimeStatus
  error: unknown
  onRetry: () => Promise<void>
  onBack: () => void
  onExecution: () => void
  onChanged: () => Promise<void>
  onPrivacy: () => void
}

export function CodexAccountScreen({
  runtime,
  status,
  error,
  onRetry,
  onBack,
  onExecution,
  onChanged,
  onPrivacy,
}: Props) {
  return (
    <Page title="OpenAI 账号" onBack={onBack}>
      {runtime && status.state === 'running' && status.accountScope === runtime.accountScope ? (
        <Accounts
          key={runtime.accountScope + ':' + status.generation}
          runtime={runtime}
          onChanged={onChanged}
        />
      ) : error != null ? (
        <ErrorNotice error={error} onRetry={onRetry} testID="codex-runtime-error" />
      ) : status.state === 'starting' || !runtime ? (
        <ActivityIndicator />
      ) : (
        <>
          <Hint>
            {status.supported
              ? '登录前，请先启动这台手机的执行环境。'
              : '当前安装包不支持本机登录。'}
          </Hint>
          {status.supported && (
            <SettingsAction testID="codex-open-execution" onPress={onExecution}>
              前往本机执行
            </SettingsAction>
          )}
        </>
      )}
      <ModelPrivacyNotice testID="codex-account-privacy" onReadPolicy={onPrivacy} />
    </Page>
  )
}

async function openLogin(login: CodexLogin) {
  if (login.type === 'chatgptDeviceCode') {
    await Clipboard.setStringAsync(login.userCode)
    await WebBrowser.openBrowserAsync(login.verificationUrl)
  } else await WebBrowser.openBrowserAsync(login.authUrl)
}

function Accounts({
  runtime,
  onChanged,
}: {
  runtime: LocalRuntime
  onChanged: () => Promise<void>
}) {
  const session = useMemo(() => localCodexLogin(runtime), [runtime])
  const subscribe = useCallback((listener: () => void) => session.subscribe(listener), [session])
  const { login, completed, error } = useSyncExternalStore(subscribe, () => session.snapshot)
  const accounts = useSyncExternalStore(runtime.subscribeAccount, runtime.accounts)
  const refreshModels = useCallback(() => {
    void onChanged().catch(error => showErrorAlert(error, { title: '无法更新模型列表' }))
  }, [onChanged])
  const read = useCallback(
    async (signal: AbortSignal) => {
      const changed = session.needsRefresh(completed)
      await runtime.readAccounts(changed)
      if (changed && !signal.aborted) {
        session.didRefresh(completed)
        refreshModels()
      }
    },
    [runtime, session, completed, refreshModels]
  )
  const state = useLoad(read)
  const { act, busy } = useAction()
  const start = (type: CodexLogin['type']) =>
    confirmModelDataSharing(() =>
      act(async () => {
        const response = await session.start(type)
        if (session.snapshot.login?.loginId === response.loginId) await openLogin(response)
      })
    )
  const select = (accountId: string) =>
    act(async () => {
      await runtime.switchAccount(accountId)
      refreshModels()
    })
  if (login)
    return (
      <PendingLogin
        login={login}
        busy={busy}
        reopen={() => act(() => openLogin(login))}
        cancel={() => act(() => session.cancel())}
      />
    )
  return (
    <>
      {state.error != null || !accounts || session.needsRefresh(completed) ? (
        <LoadState {...state} />
      ) : (
        <AccountList value={accounts} busy={busy} select={select} />
      )}
      {error != null && <ErrorNotice error={error} testID="local-runtime-error" />}
      <View style={{ gap: 10 }}>
        <SettingsAction
          testID="codex-account-login"
          disabled={busy}
          onPress={() => start('chatgpt')}
        >
          {accounts?.activeAccountId ? '登录其他 OpenAI 账号' : '使用 OpenAI 账号登录'}
        </SettingsAction>
        <SettingsAction
          testID="codex-device-login"
          disabled={busy}
          secondary
          onPress={() => start('chatgptDeviceCode')}
        >
          使用设备码登录
        </SettingsAction>
      </View>
    </>
  )
}

function AccountList({
  value,
  busy,
  select,
}: {
  value: RuntimeProviderAccounts
  busy: boolean
  select: (id: string) => void
}) {
  const c = useLocalColors()
  if (!value.accounts.length)
    return (
      <Group>
        <View style={[styles.row, { paddingVertical: 20, gap: 14 }]}>
          <View
            style={{
              width: 42,
              height: 42,
              borderRadius: 21,
              alignItems: 'center',
              justifyContent: 'center',
              backgroundColor: c.outlineVariant,
            }}
          >
            <Ionicons name="person-outline" size={23} color={c.onSurface} />
          </View>
          <View style={[styles.copy, { gap: 4 }]}>
            <Text variant="titleMedium">未登录</Text>
            <Text variant="bodyMedium" style={{ color: c.muted }}>
              登录后可在本机使用账号中的 Codex 额度。
            </Text>
          </View>
        </View>
      </Group>
    )
  return (
    <Group title={value.accounts.length > 1 ? '轻点账号切换' : '已保存的账号'}>
      {value.accounts.map((item, index) => {
        const active = item.id === value.activeAccountId
        const label = item.accountType === 'apikey' ? 'API Key' : 'ChatGPT'
        return (
          <View key={item.id}>
            {index > 0 && <Divider />}
            <Pressable
              testID={'codex-account-' + item.id}
              accessibilityRole="radio"
              accessibilityState={{ checked: active, disabled: busy || active }}
              disabled={busy || active}
              onPress={() => select(item.id)}
              style={styles.row}
            >
              <Ionicons
                name={active ? 'checkmark-circle' : 'ellipse-outline'}
                size={23}
                color={active ? c.green : c.muted}
              />
              <View style={styles.copy}>
                <Text variant="bodyLarge">{item.email || label}</Text>
                <Text variant="bodySmall" style={{ color: c.muted }}>
                  {[item.email ? label : null, item.planType, active ? '当前账号' : '切换到此账号']
                    .filter(Boolean)
                    .join(' · ')}
                </Text>
              </View>
            </Pressable>
          </View>
        )
      })}
    </Group>
  )
}

function PendingLogin({
  login,
  busy,
  reopen,
  cancel,
}: {
  login: CodexLogin
  busy: boolean
  reopen: () => void
  cancel: () => void
}) {
  const c = useLocalColors()
  return (
    <>
      <Group>
        <View style={{ alignItems: 'center', gap: 12, padding: 22 }}>
          <ActivityIndicator />
          <Text variant="titleMedium">等待授权</Text>
          {login.type === 'chatgptDeviceCode' ? (
            <>
              <Text
                selectable
                variant="headlineSmall"
                testID="codex-device-code"
                style={{ fontVariant: ['tabular-nums'] }}
              >
                {login.userCode}
              </Text>
              <Text variant="bodyMedium" style={{ textAlign: 'center', color: c.muted }}>
                在浏览器中输入设备码。如有需要，请先在 ChatGPT 安全设置中开启设备码授权。
              </Text>
            </>
          ) : (
            <Text testID="codex-browser-pending" style={{ textAlign: 'center', color: c.muted }}>
              请在浏览器中完成 OpenAI 授权，然后返回 WeWork。
            </Text>
          )}
        </View>
      </Group>
      <View style={{ gap: 10 }}>
        <SettingsAction testID="codex-open-login" disabled={busy} onPress={reopen}>
          {login.type === 'chatgptDeviceCode' ? '复制设备码并打开登录页' : '打开登录页面'}
        </SettingsAction>
        <SettingsAction testID="codex-cancel-login" secondary disabled={busy} onPress={cancel}>
          取消登录
        </SettingsAction>
      </View>
    </>
  )
}
