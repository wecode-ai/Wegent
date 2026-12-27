import Ionicons from '@expo/vector-icons/Ionicons'
import { useState, useRef, useEffect, type ReactNode } from 'react'
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  TextInput,
  View,
  type TextInputProps,
} from 'react-native'
import { KeyboardAwareScrollView } from 'react-native-keyboard-controller'
import { Text, useTheme } from 'react-native-paper'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { LiquidGlassSurface } from './LiquidGlass'
import { ConversationMenuNative } from './ConversationMenuNative'
import type { ConversationMenuAction } from './ConversationMenuNative.types'
import { confirmNativeAction, showErrorAlert } from '@/services/errorAlerts'
import { ErrorNotice } from './errors/ErrorNotice'
import type { LocalRuntime } from '@/services/localRuntime'

type Icon = keyof typeof Ionicons.glyphMap
export type LocalProps = { runtime: LocalRuntime; onBack: () => void }
export function useLocalColors() {
  const { dark, colors } = useTheme()
  return {
    ...colors,
    page: dark ? '#000000' : '#f2f2f7',
    card: dark ? '#1c1c1e' : '#ffffff',
    muted: dark ? '#acacb2' : '#707077',
    link: dark ? '#69afff' : '#0068d9',
    green: dark ? '#30d158' : '#34b759',
  }
}
export function Glass({ children }: { children: ReactNode }) {
  const theme = useTheme()
  return (
    <LiquidGlassSurface
      style={styles.glass}
      isInteractive={false}
      colorScheme={theme.dark ? 'dark' : 'light'}
      fallbackStyle={{ backgroundColor: theme.colors.surface }}
    >
      {children}
    </LiquidGlassSurface>
  )
}
export function Action({
  id,
  label,
  icon,
  onPress,
  disabled,
  color,
}: {
  id: string
  label: string
  icon?: Icon
  onPress: () => void
  disabled?: boolean
  color?: string
}) {
  const c = useLocalColors()
  return (
    <Pressable
      testID={id}
      disabled={disabled}
      accessibilityLabel={label}
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      onPress={onPress}
      style={({ pressed }) => [
        styles.action,
        !icon && { paddingHorizontal: 16 },
        { opacity: disabled ? 0.32 : pressed ? 0.55 : 1 },
      ]}
    >
      {icon ? (
        <Ionicons name={icon} size={icon === 'add' ? 28 : 22} color={color ?? c.onSurface} />
      ) : (
        <Text variant="labelLarge" style={{ color: color ?? c.onSurface }}>
          {label}
        </Text>
      )}
    </Pressable>
  )
}
export function MenuButton({
  id,
  label,
  icon,
  items,
}: {
  id: string
  label: string
  icon: Icon
  items: { id: string; title: string; icon: ConversationMenuAction['icon']; run: () => void }[]
}) {
  const { dark, colors } = useTheme()
  return (
    <ConversationMenuNative
      title={label}
      colorScheme={dark ? 'dark' : 'light'}
      disabled={false}
      accessibilityLabel={label}
      actions={items.map(({ id, title, icon }) => ({
        id,
        title,
        icon,
        section: 'settings',
        disabled: false,
      }))}
      width={46}
      height={46}
      testID={id + '-menu'}
      triggerTestID={id}
      onSelect={key => items.find(i => i.id === key)?.run()}
    >
      <View style={styles.action}>
        <Ionicons name={icon} color={colors.onSurface} size={icon === 'add' ? 28 : 23} />
      </View>
    </ConversationMenuNative>
  )
}
export function Page({
  title,
  onBack,
  children,
  actions,
  leading,
  bottom,
  sheet = false,
  busy = false,
  scroll = true,
  compactHeader = false,
  keyboard = false,
  close = false,
  backID,
  tabs,
  scrollID,
  dirty = false,
}: {
  title: string
  onBack: () => void
  children: ReactNode
  actions?: ReactNode
  leading?: ReactNode
  bottom?: ReactNode
  sheet?: boolean
  busy?: boolean
  scroll?: boolean
  compactHeader?: boolean
  keyboard?: boolean
  close?: boolean
  backID?: string
  tabs?: ReactNode
  scrollID?: string
  dirty?: boolean
}) {
  const c = useLocalColors()
  const insets = useSafeAreaInsets()
  const Container = keyboard ? KeyboardAwareScrollView : ScrollView
  const dismiss = close && Platform.OS !== 'ios'
  const leave = () => {
    if (busy) return
    if (!dirty) return onBack()
    confirmNativeAction('放弃未保存的修改？', '取消后，本次修改将丢失。', {
      confirmLabel: '放弃修改',
      destructive: true,
      onConfirm: onBack,
    })
  }
  const content = (
    <KeyboardAvoidingView
      style={{
        flex: 1,
        backgroundColor: c.page,
        paddingTop: sheet && Platform.OS === 'ios' ? 16 : insets.top + 8,
      }}
      behavior={!keyboard && Platform.OS === 'ios' ? 'padding' : undefined}
    >
      <View style={styles.header}>
        <View
          style={[
            styles.side,
            compactHeader && { flexGrow: 0, flexBasis: 46 },
            !compactHeader && { minWidth: 48 },
            !!leading && { minWidth: 112 },
          ]}
        >
          <Glass>
            <Action
              id={backID ?? (sheet ? 'local-cancel' : close ? 'close-settings' : 'settings-back')}
              icon={sheet ? undefined : dismiss ? 'close' : 'chevron-back'}
              label={sheet ? '取消' : dismiss ? '关闭设置' : '返回'}
              onPress={leave}
              disabled={busy}
            />
          </Glass>
          {leading}
        </View>
        <Text
          accessibilityRole="header"
          style={[styles.title, compactHeader && { marginLeft: 6 }]}
          variant="titleMedium"
          numberOfLines={1}
          adjustsFontSizeToFit
        >
          {title}
        </Text>
        <View
          style={[
            styles.side,
            { justifyContent: 'flex-end', minWidth: actions ? 68 : 48 },
            compactHeader && { minWidth: 138 },
            sheet && { minWidth: 68 },
          ]}
        >
          {busy ? <ActivityIndicator /> : actions ? <Glass>{actions}</Glass> : null}
        </View>
      </View>
      {tabs && <View style={{ paddingHorizontal: 16, paddingBottom: 10 }}>{tabs}</View>}
      {scroll ? (
        <Container
          testID={scrollID ?? (keyboard ? 'settings-form-scroll' : 'settings-page-scroll')}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'on-drag'}
          contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + 24 }]}
        >
          {children}
        </Container>
      ) : (
        children
      )}
      {bottom && (
        <View
          style={{
            paddingHorizontal: 22,
            paddingVertical: 10,
            paddingBottom: Math.max(insets.bottom, 12),
          }}
        >
          {bottom}
        </View>
      )}
    </KeyboardAvoidingView>
  )
  return sheet ? (
    <Modal visible presentationStyle="pageSheet" animationType="slide" onRequestClose={leave}>
      {content}
    </Modal>
  ) : (
    content
  )
}
export function Group({ title, children }: { title?: string; children: ReactNode }) {
  const c = useLocalColors()
  return (
    <View style={{ gap: 8 }}>
      {title && (
        <Text variant="titleSmall" style={{ color: c.muted, paddingHorizontal: 18 }}>
          {title}
        </Text>
      )}
      <View style={[styles.card, { backgroundColor: c.card }]}>{children}</View>
    </View>
  )
}
export function Hint({ children }: { children: ReactNode }) {
  const c = useLocalColors()
  return (
    <Text variant="bodySmall" style={{ color: c.muted, marginHorizontal: 16 }}>
      {children}
    </Text>
  )
}
export function Empty({
  icon,
  title,
  children,
}: {
  icon: Icon
  title: string
  children: ReactNode
}) {
  const c = useLocalColors()
  return (
    <View style={{ alignItems: 'center', gap: 12, paddingTop: 74, paddingHorizontal: 16 }}>
      <Ionicons name={icon} size={54} color={c.onSurfaceVariant} />
      <Text variant="labelLarge">{title}</Text>
      <Text variant="bodyMedium" style={{ textAlign: 'center', color: c.muted }}>
        {children}
      </Text>
    </View>
  )
}
export function Field({
  id,
  label,
  after,
  ...props
}: TextInputProps & { id: string; label: string; after?: ReactNode }) {
  const c = useLocalColors()
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', paddingRight: after ? 6 : 0 }}>
      <TextInput
        autoCorrect={false}
        autoCapitalize="none"
        testID={id}
        accessibilityLabel={label}
        placeholder={label}
        placeholderTextColor={c.onSurfaceVariant}
        style={[styles.input, { color: c.onSurface }, props.multiline && styles.multi]}
        {...props}
      />
      {after}
    </View>
  )
}
export function Search({
  value,
  onChange,
  placeholder,
  id = 'local-search',
  onSubmit,
}: {
  value: string
  onChange: (text: string) => void
  placeholder: string
  id?: string
  onSubmit?: () => void
}) {
  const c = useLocalColors()
  return (
    <Glass>
      <Ionicons name="search" size={20} color={c.onSurface} style={{ marginLeft: 14 }} />
      <TextInput
        value={value}
        testID={id}
        accessibilityLabel={placeholder}
        placeholder={placeholder}
        placeholderTextColor={c.onSurfaceVariant}
        autoCapitalize="none"
        autoCorrect={false}
        onChangeText={onChange}
        style={[
          styles.input,
          { minHeight: 46, paddingVertical: 6, paddingHorizontal: 8, color: c.onSurface },
        ]}
        returnKeyType="search"
        onSubmitEditing={onSubmit}
      />
      {value.length > 0 && (
        <Action
          id="clear-search"
          label="清除"
          icon="close-circle"
          color={c.muted}
          onPress={() => onChange('')}
        />
      )}
    </Glass>
  )
}
export function Segment<T extends string>({
  items,
  value,
  onChange,
  id,
  labels,
  disabled = false,
}: {
  disabled?: boolean
  labels?: Readonly<Record<T, string>>
  items: readonly T[]
  value: T
  onChange: (value: T) => void
  id: string
}) {
  const { dark, colors } = useTheme()
  return (
    <View
      accessibilityRole="tablist"
      style={[styles.segment, { backgroundColor: dark ? '#262628' : '#e4e4e9' }]}
    >
      {items.map(item => (
        <Pressable
          key={item}
          testID={id + '-' + item}
          accessibilityRole="tab"
          disabled={disabled}
          accessibilityState={{ selected: value === item, disabled }}
          onPress={() => onChange(item)}
          style={[
            styles.tab,
            item === value && {
              backgroundColor: dark ? '#55555a' : '#fff',
              boxShadow: '0 1px 3px rgba(0,0,0,0.12)',
            },
          ]}
        >
          <Text
            variant="labelLarge"
            style={{
              textAlign: 'center',
              color: colors.onSurface,
              fontWeight: item === value ? '600' : '400',
            }}
          >
            {labels?.[item] ?? item}
          </Text>
        </Pressable>
      ))}
    </View>
  )
}
export function Divider() {
  const c = useLocalColors()
  return (
    <View
      style={{ height: StyleSheet.hairlineWidth, backgroundColor: c.outline, marginHorizontal: 18 }}
    />
  )
}
export function useLoad<T>(read: (signal: AbortSignal) => Promise<T>) {
  const [value, set] = useState<T>()
  const [error, fail] = useState<unknown>()
  const [revision, reload] = useState(0)
  const [loading, setLoading] = useState(true)
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    setLoading(true)
    fail(null)
    void read(signal)
      .then(
        result => {
          if (!signal.aborted) set(result)
        },
        cause => {
          if (!signal.aborted) fail(cause)
        }
      )
      .finally(() => {
        if (!signal.aborted) setLoading(false)
      })
    return () => controller.abort()
  }, [read, revision])
  return { value, set, loading, error, retry: () => reload(x => x + 1) }
}
export function LoadState({
  loading,
  error,
  retry,
}: {
  loading: boolean
  error: unknown
  retry: () => void
}) {
  return error != null ? (
    <ErrorNotice error={error} onRetry={retry} testID="local-read-error" />
  ) : loading ? (
    <ActivityIndicator />
  ) : null
}
export function useAction() {
  const [busy, set] = useState(false)
  const pending = useRef(false)
  const act = async (fn: () => Promise<void>) => {
    if (pending.current) return
    pending.current = true
    set(true)
    try {
      await fn()
    } catch (error) {
      showErrorAlert(error)
    } finally {
      pending.current = false
      set(false)
    }
  }
  return { act, busy }
}

export const styles = StyleSheet.create({
  glass: {
    borderRadius: 28,
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 46,
    overflow: 'hidden',
  },
  action: { minHeight: 46, minWidth: 46, alignItems: 'center', justifyContent: 'center' },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 15,
    gap: 6,
    paddingBottom: 10,
  },
  side: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    flexGrow: 1,
    flexBasis: 0,
    minWidth: 'auto',
  },
  title: { fontSize: 17, fontWeight: '600', textAlign: 'center', flexShrink: 1, maxWidth: '48%' },
  content: { padding: 16, paddingTop: 14, gap: 22 },
  card: { borderRadius: 20, overflow: 'hidden' },
  input: { flex: 1, minHeight: 52, fontSize: 17, paddingHorizontal: 18, paddingVertical: 12 },
  multi: { minHeight: 110, textAlignVertical: 'top', paddingTop: 15 },
  segment: { flexDirection: 'row', borderRadius: 16, padding: 3 },
  tab: { flex: 1, minHeight: 39, justifyContent: 'center', alignItems: 'center', borderRadius: 13 },
  row: {
    minHeight: 56,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 9,
    paddingHorizontal: 18,
    paddingVertical: 13,
  },
  copy: { flex: 1, gap: 2 },
})
