import * as Crypto from 'expo-crypto'
import { useEffect, useMemo, useRef, useState } from 'react'
import { ActivityIndicator, Pressable, Switch, View } from 'react-native'
import { Text } from 'react-native-paper'
import { Action, Divider, Search, styles, useLocalColors } from './LocalSettingsUI'
import Ionicons from '@expo/vector-icons/Ionicons'
import { phoneModelProviders, type ProviderModel } from '@/services/phoneModelProviders'
import type { LocalRuntime } from '@/services/localRuntime'
import { confirmNativeAction } from '@/services/errorAlerts'
import { confirmModelDataSharing } from '@/services/privacyPolicy'
import {
  createPresetProviderModel,
  detectProviderPreset,
} from '../../../wework/src/features/model-settings/providerPresets'
import {
  SettingsAction,
  SettingsGroup,
  SettingsPage,
  SettingsRow,
  settingsStyles,
} from './SettingsScreen'
import {
  protocolOptions,
  usePhoneProviderDraft,
  usePhoneProviderOperation,
  useProviderDraftGuard,
} from './PhoneProviderForms'
import { ErrorNotice } from './errors/ErrorNotice'
import { ModelPrivacyNotice } from './ModelPrivacyNotice'

export function PhoneProviderScreen({
  providerId,
  runtime,
  onBack,
  onChanged,
  onEditConnection,
  onAddModel,
  onEditModel,
  onPrivacy,
}: {
  providerId: string
  runtime: LocalRuntime | null
  onBack: () => void
  onChanged: () => Promise<void>
  onEditConnection: () => void
  onAddModel: () => void
  onEditModel: (id: string) => void
  onPrivacy: () => void
}) {
  const state = usePhoneProviderDraft(providerId)
  const operation = usePhoneProviderOperation(runtime, onChanged)
  const [deleted, setDeleted] = useState(false)
  const [search, setSearch] = useState('')
  const [candidates, setCandidates] = useState<string[] | null>(null)
  const [tested, setTested] = useState<string | null>(null)
  const discovery = useRef<AbortController | null>(null)
  const draft = state.draft
  const finish = useProviderDraftGuard(false, operation.writing, onBack)
  useEffect(() => phoneModelProviders.subscribe(state.retry), [state.retry])
  useEffect(() => () => discovery.current?.abort(), [])
  const updateModels = (models: ProviderModel[]) =>
    operation.act(async () => {
      if (!draft) return
      await state.persist({ ...draft, models })
      await operation.synchronize()
    })
  const discover = () =>
    operation.act(
      async () => {
        if (!draft) return
        discovery.current?.abort()
        const controller = new AbortController()
        discovery.current = controller
        const result = await phoneModelProviders.discover(draft, controller.signal)
        if (operation.mounted.current) setCandidates(result)
      },
      { readOnly: true }
    )
  const test = (id: string) =>
    operation.act(
      async () => {
        if (!draft) return
        setTested(null)
        await phoneModelProviders.test(
          { ...draft, models: draft.models.filter(model => model.id === id) },
          id
        )
        if (operation.mounted.current) setTested(id)
      },
      { readOnly: true }
    )
  const remove = () =>
    confirmNativeAction(
      '删除服务商',
      `删除“${draft?.name}”及其 ${draft?.models.length ?? 0} 个模型配置？已有会话仍会保留，继续使用前需要重新选择模型。`,
      {
        confirmLabel: '删除',
        destructive: true,
        onConfirm: () =>
          operation.act(async () => {
            if (!state.captured.current) return
            await phoneModelProviders.removeProvider(providerId, state.captured.current.revision)
            if (operation.mounted.current) setDeleted(true)
            await operation.synchronize()
            if (operation.mounted.current) finish()
          }),
      }
    )
  const c = useLocalColors()
  const query = search.trim().toLowerCase()
  const configured = useMemo(() => new Set(draft?.models.map(m => m.model_id)), [draft?.models])
  const models = useMemo(
    () =>
      query
        ? (draft?.models.filter(m =>
            (m.model_id + ' ' + (m.display_name ?? '')).toLowerCase().includes(query)
          ) ?? [])
        : (draft?.models ?? []),
    [draft?.models, query]
  )
  const available = useMemo(
    () => candidates?.filter(id => !configured.has(id) && id.toLowerCase().includes(query)),
    [candidates, configured, query]
  )
  return (
    <SettingsPage
      title={draft?.name ?? '服务商'}
      onBack={onBack}
      keyboard
      actions={
        draft &&
        !deleted && (
          <Action
            id="provider-model-add"
            label="手动添加模型"
            icon="add"
            disabled={operation.busy || state.loading}
            onPress={onAddModel}
          />
        )
      }
    >
      {state.loading && <ActivityIndicator />}
      {draft && !deleted && (
        <>
          <SettingsGroup title="服务连接">
            <SettingsRow
              testID="provider-edit-connection"
              disabled={operation.busy || state.loading}
              icon="options-outline"
              label={
                protocolOptions.find(item => item.value === draft.api_format)?.label ??
                draft.api_format
              }
              subtitle={draft.base_url}
              detail={
                draft.enabled === false
                  ? '已停用'
                  : draft.api_key_configured
                    ? '已设置密钥'
                    : '未配置密钥'
              }
              onPress={onEditConnection}
            />
            <SettingsRow
              testID="provider-discover"
              separator
              icon="cloud-download-outline"
              disabled={operation.busy || state.loading}
              label={candidates ? '刷新模型列表' : '获取模型列表'}
              onPress={() => confirmModelDataSharing(discover)}
            />
          </SettingsGroup>
          <Search
            id="provider-model-search"
            value={search}
            onChange={setSearch}
            placeholder="搜索模型名称或 ID"
          />
          <SettingsGroup title={'已配置模型 · ' + draft.models.length}>
            {models.map((model, index) => (
              <View key={model.id}>
                {index > 0 && <Divider />}
                <View style={[styles.row, { paddingVertical: 6, gap: 6 }]}>
                  <Pressable
                    accessibilityRole="button"
                    style={[styles.copy, { minWidth: 0, minHeight: 48, justifyContent: 'center' }]}
                    testID={'settings-model-' + model.id}
                    disabled={operation.busy || state.loading}
                    onPress={() => onEditModel(model.id)}
                  >
                    <Text variant="bodyLarge" numberOfLines={2}>
                      {model.display_name || model.model_id}
                    </Text>
                    {model.display_name && model.display_name !== model.model_id && (
                      <Text variant="bodySmall" numberOfLines={1} style={{ color: c.muted }}>
                        {model.model_id}
                      </Text>
                    )}
                  </Pressable>
                  <Action
                    id={'provider-model-test-' + model.id}
                    label={'测试 ' + (model.display_name || model.model_id)}
                    icon="pulse-outline"
                    disabled={operation.busy || state.loading}
                    color={c.link}
                    onPress={() => confirmModelDataSharing(() => test(model.id))}
                  />
                  <Switch
                    testID={'provider-model-enabled-' + model.id}
                    accessibilityLabel={
                      '在模型选择器中显示 ' + (model.display_name || model.model_id)
                    }
                    value={model.enabled !== false}
                    disabled={operation.busy || state.loading}
                    onValueChange={enabled =>
                      void updateModels(
                        draft.models.map(row => (row.id === model.id ? { ...row, enabled } : row))
                      )
                    }
                  />
                  <Ionicons name="chevron-forward" size={15} color={c.muted} />
                </View>
                {tested === model.id && (
                  <Text style={settingsStyles.groupContent} testID="provider-model-test-success">
                    连接成功，工具调用验证通过。
                  </Text>
                )}
              </View>
            ))}
            {!models.length && (
              <Text style={settingsStyles.groupText}>
                {search ? '没有匹配的已配置模型' : '从服务获取模型列表，或点右上角的加号手动添加。'}
              </Text>
            )}
          </SettingsGroup>
          {candidates !== null && (
            <SettingsGroup title="服务返回的其他模型">
              {available?.map((id, index) => (
                <SettingsRow
                  key={id}
                  testID={`provider-discovered-${id}`}
                  disabled={operation.busy || state.loading}
                  icon="add"
                  label={id}
                  separator={index > 0}
                  onPress={() => {
                    const model = createPresetProviderModel(detectProviderPreset(draft), id, {
                      createId: Crypto.randomUUID,
                      apiFormat: draft.api_format,
                    })
                    void updateModels([...draft.models, model])
                  }}
                />
              ))}
              {!available?.length && (
                <Text style={settingsStyles.groupText}>
                  {candidates.length
                    ? '所有匹配模型均已添加，或没有搜索结果。'
                    : '服务未返回模型，仍可手动添加。'}
                </Text>
              )}
            </SettingsGroup>
          )}
          <ModelPrivacyNotice testID="provider-models-privacy" onReadPolicy={onPrivacy} />
          <SettingsAction
            testID="provider-delete"
            destructive
            disabled={operation.busy || state.loading}
            onPress={remove}
          >
            删除服务商
          </SettingsAction>
        </>
      )}
      {(state.error ?? operation.error) != null && (
        <ErrorNotice
          error={operation.error ?? state.error}
          onRetry={
            deleted
              ? () =>
                  operation.act(async () => {
                    await operation.synchronize()
                    if (operation.mounted.current) finish()
                  })
              : state.error
                ? state.retry
                : undefined
          }
          title="模型配置未完成"
          testID="provider-models-error"
        />
      )}
    </SettingsPage>
  )
}
