import { useCallback, useEffect, useRef, useState } from 'react'
import Ionicons from '@expo/vector-icons/Ionicons'
import { AppState, Pressable, Switch, View } from 'react-native'
import { Text } from 'react-native-paper'
import { useNavigation, usePreventRemove } from '@react-navigation/native'
import {
  phoneModelProviders,
  type PhoneProviderDraft,
  type PhoneProviderSnapshot,
} from '@/services/phoneModelProviders'
import { phoneLocalModels } from '@/services/phoneLocalModels'
import type { LocalRuntime } from '@/services/localRuntime'
import { confirmNativeAction, showErrorAlert } from '@/services/errorAlerts'
import { Action, Divider, Field, Group, Segment, styles, useLocalColors } from './LocalSettingsUI'

export function ProviderField({
  id,
  label,
  value,
  onChange,
  secure,
  visibilityID,
  placeholder,
  disabled,
  numeric,
  multiline,
}: {
  id: string
  label: string
  value: string
  onChange: (value: string) => void
  secure?: boolean
  visibilityID?: string
  placeholder?: string
  disabled?: boolean
  numeric?: boolean
  multiline?: boolean
}) {
  const [visible, reveal] = useState(false)
  useEffect(() => {
    if (!visible) return
    const subscription = AppState.addEventListener('change', s => {
      if (s !== 'active') reveal(false)
    })
    return () => subscription.remove()
  }, [visible])
  return (
    <Group title={label}>
      <Field
        id={id}
        label={label}
        value={value}
        onChangeText={onChange}
        secureTextEntry={secure && !visible}
        placeholder={placeholder}
        editable={!disabled}
        multiline={multiline}
        keyboardType={
          numeric
            ? 'number-pad'
            : id.endsWith('base-url') || id.endsWith('baseUrl')
              ? 'url'
              : 'default'
        }
        after={
          secure &&
          !!value && (
            <Action
              id={visibilityID ?? id + '-visibility'}
              icon={visible ? 'eye-off-outline' : 'eye-outline'}
              label={visible ? '隐藏密钥' : '显示密钥'}
              onPress={() => reveal(!visible)}
            />
          )
        }
      />
    </Group>
  )
}

export function ProviderToggle({
  id,
  label,
  value,
  onChange,
  disabled,
}: {
  id: string
  label: string
  value: boolean
  onChange: (value: boolean) => void
  disabled?: boolean
}) {
  return (
    <View style={styles.row}>
      <Text variant="bodyLarge" style={styles.copy}>
        {label}
      </Text>
      <Switch
        testID={id}
        accessibilityLabel={label}
        value={value}
        onValueChange={onChange}
        disabled={disabled}
      />
    </View>
  )
}
export function ProviderChoices<T extends string>({
  id,
  label,
  value,
  choices,
  onChange,
  disabled,
}: {
  id: string
  label: string
  value: T
  choices: readonly { value: T; label: string }[]
  onChange: (value: T) => void
  disabled?: boolean
}) {
  const c = useLocalColors()
  if (
    choices.length > 1 &&
    choices.length <= 3 &&
    choices.every(item => item.label.length <= 7) &&
    id !== 'local-model-vision'
  ) {
    return (
      <View style={{ gap: 9 }}>
        <Text variant="titleSmall" style={{ color: c.muted, paddingHorizontal: 18 }}>
          {label}
        </Text>
        <Segment
          id={id}
          items={choices.map(choice => choice.value)}
          labels={
            Object.fromEntries(choices.map(choice => [choice.value, choice.label])) as Record<
              T,
              string
            >
          }
          value={value}
          onChange={onChange}
          disabled={disabled}
        />
      </View>
    )
  }
  return (
    <Group title={label}>
      {choices.map((choice, index) => (
        <View key={choice.value}>
          {index > 0 && <Divider />}
          <Pressable
            testID={id + '-' + choice.value}
            disabled={disabled}
            accessibilityRole="radio"
            accessibilityState={{ checked: value === choice.value, disabled }}
            style={styles.row}
            onPress={() => onChange(choice.value)}
          >
            <Text style={styles.copy} variant="bodyLarge">
              {choice.label}
            </Text>
            {value === choice.value && <Ionicons name="checkmark" size={22} color={c.link} />}
          </Pressable>
        </View>
      ))}
    </Group>
  )
}

export const protocolOptions = [
  { value: 'openai-responses', label: 'Responses API' },
  { value: 'openai-chat-completions', label: 'Chat Completions' },
  { value: 'anthropic-messages', label: 'Anthropic Messages' },
] as const

export function AdvancedRow({
  id,
  label,
  expanded,
  onToggle,
}: {
  id: string
  label: string
  expanded: boolean
  onToggle: () => void
}) {
  const c = useLocalColors()
  return (
    <Group>
      <Pressable
        testID={id}
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        onPress={onToggle}
        style={styles.row}
      >
        <Text variant="bodyLarge" style={styles.copy}>
          {label}
        </Text>
        <Ionicons name={expanded ? 'chevron-up' : 'chevron-down'} color={c.muted} size={18} />
      </Pressable>
    </Group>
  )
}

/** Read once per editor: subscriptions must never overwrite an unsaved draft. */
export function usePhoneProviderDraft(providerId?: string) {
  const [draft, setDraft] = useState<PhoneProviderDraft | null>(null)
  const [error, setError] = useState<unknown>(null)
  const [loading, setLoading] = useState(true)
  const captured = useRef<PhoneProviderSnapshot | null>(null)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let active = true
    setLoading(true)
    setError(null)
    void phoneModelProviders
      .providers()
      .then(snapshot => {
        if (!active) return
        const provider = providerId ? snapshot.providers.find(row => row.id === providerId) : null
        if (providerId && !provider) throw new Error('服务商已被删除，请返回重新选择')
        captured.current = snapshot
        setDraft(provider ? structuredClone(provider) : null)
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
  }, [providerId, attempt])
  const persist = async (next: PhoneProviderDraft) => {
    if (!captured.current) throw new Error('模型配置尚未加载，请重试')
    const saved = await phoneModelProviders.saveProvider(next, captured.current.revision)
    captured.current = saved
    setDraft(saved.providers.find(row => row.id === next.id)!)
  }
  const retry = useCallback(() => setAttempt(value => value + 1), [])
  return { draft, setDraft, captured, persist, loading, error, retry }
}

export function usePhoneProviderOperation(
  runtime: LocalRuntime | null,
  onChanged: () => Promise<void>
) {
  const mounted = useRef(true)
  const pending = useRef(false)
  const [busy, setBusy] = useState(false)
  const [writing, setWriting] = useState(false)
  const [error, setError] = useState<unknown>(null)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const act = async (operation: () => Promise<void>, options: { readOnly?: boolean } = {}) => {
    if (pending.current) return
    pending.current = true
    setBusy(true)
    setWriting(!options.readOnly)
    setError(null)
    try {
      await operation()
    } catch (cause) {
      if (mounted.current) setError(cause)
      else if (!options.readOnly) showErrorAlert(cause, { title: '模型配置未完成' })
    } finally {
      pending.current = false
      if (mounted.current) {
        setBusy(false)
        setWriting(false)
      }
    }
  }
  const synchronize = async () => {
    if (runtime?.status.state === 'running') {
      await phoneLocalModels.sync(runtime)
      await onChanged()
    }
  }
  return { busy, writing, error, act, synchronize, mounted }
}

/** Native back buttons and gestures share the same discard boundary. */
export function useProviderDraftGuard(dirty: boolean, busy: boolean, onBack: () => void) {
  const navigation = useNavigation()
  const [finished, setFinished] = useState(false)
  usePreventRemove(!finished && (dirty || busy), ({ data }) => {
    if (busy) return
    confirmNativeAction('放弃未保存的修改？', '已保存的服务商和模型不会改变。', {
      confirmLabel: '放弃修改',
      destructive: true,
      onConfirm: () => navigation.dispatch(data.action),
    })
  })
  const completed = useRef(false)
  useEffect(() => {
    if (finished && !completed.current) {
      completed.current = true
      onBack()
    }
  }, [finished, onBack])
  return () => setFinished(true)
}
