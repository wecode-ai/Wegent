import { useEffect, useRef, useState } from 'react'
import { ActivityIndicator, View } from 'react-native'
import { confirmNativeAction, showErrorAlert } from '@/services/errorAlerts'
import { Text } from 'react-native-paper'
import { ProviderField, useProviderDraftGuard } from './PhoneProviderForms'
import { Action, Hint, useLocalColors } from './LocalSettingsUI'
import type { LocalRuntime } from '@/services/localRuntime'
import {
  phoneLocalModels,
  normalizePhoneLocalModel,
  phoneResponsesUrl,
  type PhoneLocalModelInput,
} from '@/services/phoneLocalModels'
import { testModelConnection } from '../../../packages/chat-core/src/model-connection-probe'
import { SettingsAction, SettingsPage, settingsStyles } from './SettingsScreen'
import { ErrorNotice } from './errors/ErrorNotice'
import { ModelPrivacyNotice } from './ModelPrivacyNotice'
import { confirmModelDataSharing } from '@/services/privacyPolicy'

const emptyModel: PhoneLocalModelInput = {
  displayName: '',
  baseUrl: 'https://api.openai.com/v1',
  apiKey: '',
  modelId: '',
}

export function PhoneStandaloneModelEditorScreen({
  modelId,
  runtime,
  onBack,
  onChanged,
  onPrivacy,
}: {
  modelId?: string
  runtime: LocalRuntime | null
  onBack: () => void
  onChanged: () => Promise<void>
  onPrivacy: () => void
}) {
  const c = useLocalColors()
  const [draft, setDraft] = useState<PhoneLocalModelInput>(emptyModel)
  const [loading, setLoading] = useState(Boolean(modelId))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const [tested, setTested] = useState(false)
  const mounted = useRef(true)
  const initial = useRef(emptyModel)
  const dirty =
    draft.displayName !== initial.current.displayName ||
    draft.modelId !== initial.current.modelId ||
    draft.apiKey !== initial.current.apiKey ||
    draft.baseUrl !== initial.current.baseUrl
  const finish = useProviderDraftGuard(dirty, busy, onBack)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  useEffect(() => {
    if (!modelId) return
    let active = true
    void phoneLocalModels
      .list()
      .then(models => {
        if (!active) return
        const model = models.find(row => row.id === modelId)
        if (!model) throw new Error('模型已被删除')
        initial.current = model
        setDraft(model)
      })
      .catch(cause => {
        if (active) setError(cause)
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [modelId])
  const update = (key: keyof PhoneLocalModelInput, value: string) => {
    setDraft(current => ({ ...current, [key]: value }))
    setTested(false)
  }
  const act = async (operation: () => Promise<void>) => {
    setBusy(true)
    setError(null)
    try {
      await operation()
    } catch (cause) {
      if (mounted.current) setError(cause)
      else showErrorAlert(cause, { title: '模型配置未完成' })
    } finally {
      setBusy(false)
    }
  }
  const synchronize = async () => {
    if (runtime?.status.state === 'running') {
      await phoneLocalModels.sync(runtime)
      await onChanged()
    }
  }
  const save = () =>
    act(async () => {
      const saved = await phoneLocalModels.save(draft)
      setDraft(saved)
      await synchronize()
      if (mounted.current) finish()
    })
  const test = () =>
    act(async () => {
      const model = normalizePhoneLocalModel(draft)
      await testModelConnection({
        requestUrl: phoneResponsesUrl(model.baseUrl),
        modelId: model.modelId,
        apiKey: model.apiKey,
        apiFormat: 'openai-responses',
        toolProfile: 'function',
      })
      setTested(true)
    })
  const remove = () =>
    confirmNativeAction('删除模型', `删除“${draft.displayName || draft.modelId}”的本机配置？`, {
      confirmLabel: '删除',
      destructive: true,
      onConfirm: () =>
        act(async () => {
          if (!draft.id) return
          await phoneLocalModels.remove(draft.id)
          await synchronize()
          if (mounted.current) finish()
        }),
    })
  let endpoint = ''
  try {
    endpoint = phoneResponsesUrl(draft.baseUrl)
  } catch {
    /* The editable field may be incomplete. */
  }
  const field = (
    key: 'displayName' | 'baseUrl' | 'apiKey' | 'modelId',
    label: string,
    placeholder: string
  ) => (
    <ProviderField
      id={'local-model-' + key}
      label={label}
      value={draft[key]}
      onChange={value => update(key, value)}
      disabled={loading || busy}
      secure={key === 'apiKey'}
      placeholder={placeholder}
    />
  )
  return (
    <SettingsPage
      title={modelId ? '编辑模型' : '添加模型'}
      onBack={onBack}
      keyboard
      actions={
        <Action
          id="local-model-save"
          label="保存"
          color={c.link}
          disabled={busy || loading}
          onPress={() => confirmModelDataSharing(save)}
        />
      }
    >
      <Hint>通过 Responses API 单独连接一个模型。</Hint>
      {loading && <ActivityIndicator />}
      <View style={settingsStyles.form}>
        {field('displayName', '显示名称', '我的模型（可选）')}
        {field('baseUrl', 'API Base URL', 'https://api.example.com/v1')}
        <Text
          selectable
          variant="bodySmall"
          style={settingsStyles.hint}
          testID="local-model-endpoint"
        >
          请求地址：{endpoint}
        </Text>
        {field('apiKey', 'API Key', '服务无需鉴权时可留空')}
        {field('modelId', '模型 ID', '服务提供的模型 ID')}

        {error != null && (
          <ErrorNotice error={error} title="模型配置未完成" testID="local-model-error" />
        )}
        {tested && <Text testID="local-model-test-success">连接成功，模型工具调用验证通过。</Text>}
        <SettingsAction
          testID="local-model-test"
          onPress={() => void test()}
          disabled={busy || loading}
          secondary
        >
          测试连接
        </SettingsAction>
        <ModelPrivacyNotice testID="local-model-privacy" onReadPolicy={onPrivacy} />
        {draft.id && (
          <SettingsAction
            testID="local-model-delete"
            onPress={remove}
            disabled={busy || loading}
            destructive
          >
            删除模型
          </SettingsAction>
        )}
      </View>
    </SettingsPage>
  )
}
