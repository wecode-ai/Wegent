import { memo, useEffect, useSyncExternalStore, useState, useMemo } from 'react'
import { Pressable, View } from 'react-native'
import { Text } from 'react-native-paper'
import Ionicons from '@expo/vector-icons/Ionicons'
import type { LocalRuntime, LocalRuntimeStatus } from '@/services/localRuntime'
import { usePhoneModelProviders } from '@/hooks/usePhoneModelProviders'
import { confirmNativeAction } from '@/services/errorAlerts'
import { phoneModelProviders, type PhoneProviderSnapshot } from '@/services/phoneModelProviders'
import { SettingsRow, usePhoneModels } from './SettingsScreen'
export { CodexAccountScreen } from './CodexAccountScreen'
import { ErrorNotice } from './errors/ErrorNotice'
import { ModelPrivacyNotice } from './ModelPrivacyNotice'
import {
  Action,
  Divider,
  Glass,
  Group,
  Hint,
  Page,
  styles,
  useLocalColors,
} from './LocalSettingsUI'
import { SwipeActionRow } from './SwipeArchiveRow'
import { usePhoneProviderOperation } from './PhoneProviderForms'
export { PhoneModelEditorScreen } from './PhoneModelEditorScreen'

type Provider = PhoneProviderSnapshot['providers'][number]
const protocols = {
  'openai-chat-completions': 'Chat Completions',
  'openai-responses': 'Responses API',
  'anthropic-messages': 'Anthropic Messages',
} as const

function AccountRow({
  runtime,
  onAccount,
}: {
  runtime: LocalRuntime | null
  onAccount: () => void
}) {
  const type = useSyncExternalStore(
    runtime?.subscribeAccount ?? noAccountChanges,
    runtime?.activeAccountType ?? unknownAccount
  )
  const detail =
    type === 'chatgpt'
      ? '已登录'
      : type === 'apikey'
        ? '已设置密钥'
        : type === null
          ? '登录'
          : undefined
  return (
    <SettingsRow
      label="OpenAI 账号"
      icon="person-outline"
      tint="#239e76"
      onPress={onAccount}
      detail={detail}
      testID="models-openai-account"
    />
  )
}

const noAccountChanges = () => () => {}
const unknownAccount = () => undefined

export function PhoneModelsScreen({
  runtime,
  status,
  onBack,
  onAdd,
  onEdit,
  onConnection,
  onChanged,
  onAddStandalone,
  onEditStandalone,
  onAccount,
  onPrivacy,
}: {
  runtime: LocalRuntime | null
  status: LocalRuntimeStatus
  onBack: () => void
  onAdd: () => void
  onEdit: (id: string) => void
  onConnection: (id: string) => void
  onChanged: () => Promise<void>
  onAddStandalone: () => void
  onEditStandalone: (id: string) => void
  onAccount: () => void
  onPrivacy: () => void
}) {
  const standalone = usePhoneModels()
  const { snapshot, error, retry } = usePhoneModelProviders()
  const [editing, edit] = useState(false)
  const operation = usePhoneProviderOperation(runtime, onChanged)
  const remove = (p: Provider) =>
    confirmNativeAction(
      '删除服务商',
      '删除“' +
        p.name +
        '”及其 ' +
        p.models.length +
        ' 个模型配置？已有会话仍会保留，继续使用前需要重新选择模型。',
      {
        confirmLabel: '删除',
        destructive: true,
        onConfirm: () =>
          operation.act(async () => {
            if (!snapshot) return
            await phoneModelProviders.removeProvider(p.id, snapshot.revision)
            await operation.synchronize()
          }),
      }
    )
  return (
    <Page
      title="AI 服务商"
      onBack={onBack}
      leading={
        !!snapshot?.providers.length && (
          <Glass>
            <Action
              id="providers-edit"
              label={editing ? '完成' : '编辑'}
              onPress={() => {
                edit(!editing)
              }}
            />
          </Glass>
        )
      }
      actions={<Action id="settings-add-provider" label="添加服务商" icon="add" onPress={onAdd} />}
    >
      {error != null && <ErrorNotice error={error} onRetry={retry} testID="models-storage-error" />}
      {operation.error != null && (
        <ErrorNotice error={operation.error} testID="provider-remove-error" />
      )}
      <Group>
        <AccountRow runtime={status.state === 'running' ? runtime : null} onAccount={onAccount} />
      </Group>
      <ProviderGroups
        providers={snapshot?.providers}
        busy={operation.busy}
        editing={editing}
        onEdit={onEdit}
        onConnection={onConnection}
        remove={remove}
      />
      <Group title="单独模型">
        {standalone.models.map((model, index) => (
          <SettingsRow
            key={model.id}
            icon="cube-outline"
            label={model.displayName}
            onPress={() => onEditStandalone(model.id)}
            testID={'settings-model-' + model.id}
            separator={index > 0}
          />
        ))}
        <SettingsRow
          icon="add"
          label="单独添加模型"
          onPress={onAddStandalone}
          testID="settings-add-model"
          separator={!!standalone.models.length}
        />
      </Group>
      {standalone.error != null && (
        <ErrorNotice error={standalone.error} testID="standalone-models-error" />
      )}
      {!snapshot?.providers.length && !error && (
        <Hint>点右上角的加号添加服务商，多个模型可共用同一套地址和密钥。</Hint>
      )}
      {(!runtime || status.state !== 'running') && (
        <Hint>本机执行就绪后，可在聊天中选择模型。</Hint>
      )}
      <ModelPrivacyNotice testID="models-privacy" onReadPolicy={onPrivacy} />
    </Page>
  )
}

type ProviderActions = {
  busy: boolean
  editing: boolean
  onEdit: (id: string) => void
  onConnection: (id: string) => void
  remove: (provider: Provider) => void
}

function ProviderGroups({ providers, ...actions }: ProviderActions & { providers?: Provider[] }) {
  const [opened, open] = useState<string>()
  useEffect(() => {
    if (actions.editing) open(undefined)
  }, [actions.editing])
  const groups = useMemo(() => {
    const map = new Map<string, Provider[]>()
    for (const p of providers ?? []) {
      const label = protocols[p.api_format]
      const group = map.get(label) ?? []
      group.push(p)
      map.set(label, group)
    }
    return [...map]
  }, [providers])
  return (
    <>
      {groups.map(([title, entries]) => (
        <Group key={title} title={title}>
          {entries.map((p, index) => (
            <ProviderRow
              key={p.id}
              p={p}
              index={index}
              open={open}
              opened={opened === p.id}
              {...actions}
            />
          ))}
        </Group>
      ))}
    </>
  )
}
const ProviderRow = memo(function ProviderRow({
  p,
  index,
  open,
  opened,
  editing,
  busy,
  onEdit,
  onConnection,
  remove,
}: ProviderActions & { p: Provider; index: number; open: (id?: string) => void; opened: boolean }) {
  const c = useLocalColors()
  function buttons(p: Provider) {
    return (
      <View
        style={{ flexDirection: 'row', gap: 10, alignItems: 'center', justifyContent: 'center' }}
      >
        {(['编辑', '删除'] as const).map((label, i) => (
          <View key={label} style={{ alignItems: 'center', gap: 2 }}>
            <View style={{ borderRadius: 24, backgroundColor: i ? c.error : c.link }}>
              <Action
                label={label}
                id={'provider-' + (i ? 'remove-' : 'edit-') + p.id}
                icon={i ? 'trash-outline' : 'pencil'}
                color="#fff"
                disabled={busy}
                onPress={() => {
                  open(undefined)
                  if (i) remove(p)
                  else onConnection(p.id)
                }}
              />
            </View>
            <Text variant="bodySmall" style={{ color: c.muted }}>
              {label}
            </Text>
          </View>
        ))}
      </View>
    )
  }

  return (
    <View>
      {index > 0 && <Divider />}
      <SwipeActionRow
        testID={'swipe-provider-' + p.id}
        disabled={busy || editing}
        open={opened}
        onSwipeStart={() => {
          if (!opened) open(undefined)
        }}
        onOpen={() => open(p.id)}
        onClose={() => open(undefined)}
        onPress={() => onEdit(p.id)}
        width={126}
        backgroundColor={c.card}
        actions={editing ? <View /> : buttons(p)}
      >
        {onPress => (
          <View style={styles.row}>
            <Pressable
              testID={'settings-provider-' + p.id}
              accessibilityRole="button"
              style={[styles.row, { flex: 1, paddingHorizontal: 0, paddingVertical: 0 }]}
              onPress={onPress}
            >
              <Ionicons
                name="ellipse"
                size={9}
                color={p.enabled === false ? c.onSurfaceVariant : c.green}
              />
              <View style={styles.copy}>
                <Text variant="bodyLarge" numberOfLines={1} style={{ fontWeight: '500' }}>
                  {p.name}
                </Text>
                <Text variant="bodySmall" style={{ color: c.muted }}>
                  {p.enabled === false ? '已停用 · ' : ''}
                  {p.api_key_configured
                    ? 'API Key · ' + (p.keySuffix ? '••••' + p.keySuffix : '已配置')
                    : '未配置密钥'}
                </Text>
                <Text variant="bodySmall" style={{ color: c.muted }}>
                  {p.models.length} 个模型
                </Text>
              </View>
              {!editing && <Ionicons name="chevron-forward" size={17} color={c.onSurfaceVariant} />}
            </Pressable>
            {editing && buttons(p)}
          </View>
        )}
      </SwipeActionRow>
    </View>
  )
})
