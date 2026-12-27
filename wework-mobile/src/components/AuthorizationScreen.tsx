import { ErrorNotice } from './errors/ErrorNotice'
import Ionicons from '@expo/vector-icons/Ionicons'
import type { GlassColorScheme } from 'expo-glass-effect'
import { useEffect, useState } from 'react'
import { Image, Pressable, StyleSheet, View } from 'react-native'
import { ActivityIndicator, Text, TextInput, useTheme } from 'react-native-paper'

import type { AuthStatus } from '@/auth/useWegentAuth'
import { LiquidGlassButton, LiquidGlassSurface } from './LiquidGlass'
import { Hint, useLocalColors } from './LocalSettingsUI'

interface AuthorizationScreenProps {
  status: AuthStatus
  backendUrl: string
  error: string | null
  onBackendUrlChange: (value: string) => void
  onAuthorize: () => Promise<void>
}

const capabilityItems = [
  { icon: 'cloud-outline' as const, label: '云设备' },
  { icon: 'sync-outline' as const, label: '会话同步' },
  { icon: 'layers-outline' as const, label: '模型' },
]

export function AuthorizationScreen(props: AuthorizationScreenProps) {
  const theme = useTheme()
  const c = useLocalColors()
  const glassColorScheme: GlassColorScheme = theme.dark ? 'dark' : 'light'
  const working = props.status === 'initializing' || props.status === 'authorizing'
  const authorizing = props.status === 'authorizing'
  const configured = Boolean(props.backendUrl.trim())
  const [configurationVisible, setConfigurationVisible] = useState(!configured)
  const [configurationTouched, setConfigurationTouched] = useState(false)

  useEffect(() => {
    if (!configurationTouched && configured) setConfigurationVisible(false)
  }, [configurationTouched, configured])

  const openConfiguration = () => {
    setConfigurationTouched(true)
    setConfigurationVisible(true)
  }

  const handleAuthorize = () => {
    if (!configured) {
      openConfiguration()
      return
    }
    void props.onAuthorize().catch(() => undefined)
  }

  const primaryTint = theme.dark ? 'rgba(248, 248, 248, 0.88)' : 'rgba(20, 20, 20, 0.9)'
  const primaryLabelColor = theme.dark ? '#111111' : '#ffffff'
  return (
    <>
      <LiquidGlassSurface
        testID="authorization-card"
        style={styles.card}
        isInteractive={false}
        colorScheme={glassColorScheme}
        fallbackStyle={{ backgroundColor: c.card }}
      >
        <View style={styles.row}>
          <Image
            accessibilityLabel="WeWork"
            source={require('../../assets/wework-logo-transparent.png')}
            resizeMode="contain"
            style={{ width: 44, height: 44 }}
            testID="authorization-brand-logo"
          />
          <View style={styles.copy}>
            <Text variant="titleMedium">连接 Wework 云设备</Text>
            <Text variant="bodyMedium" style={{ color: c.muted }}>
              在手机上查看、继续和控制你的云端任务。
            </Text>
          </View>
        </View>
        <View
          accessibilityLabel="同步云设备、模型和会话"
          accessible
          style={[styles.row, { justifyContent: 'space-around' }]}
        >
          {capabilityItems.map(item => (
            <View key={item.label} style={{ flexDirection: 'row', alignItems: 'center', gap: 5 }}>
              <Ionicons name={item.icon} size={16} color={c.muted} />
              <Text variant="bodySmall" style={{ color: c.muted }}>
                {item.label}
              </Text>
            </View>
          ))}
        </View>
      </LiquidGlassSurface>
      {configured && !configurationVisible ? (
        <Pressable
          testID="authorization-server-change"
          accessibilityRole="button"
          accessibilityLabel="更改 Wegent 服务地址"
          disabled={working}
          onPress={openConfiguration}
          style={[styles.card, styles.row, { backgroundColor: c.card }]}
        >
          <Ionicons name="server-outline" size={20} color={c.muted} />
          <View style={styles.copy}>
            <Text style={{ color: c.muted }} variant="bodySmall">
              服务地址
            </Text>
            <Text numberOfLines={1} variant="bodyLarge">
              {displayHost(props.backendUrl)}
            </Text>
          </View>
          <Text style={{ color: c.link }}>更改</Text>
        </Pressable>
      ) : (
        <TextInput
          testID="backend-address"
          label="Wegent 服务地址"
          value={props.backendUrl}
          onChangeText={props.onBackendUrlChange}
          disabled={working}
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="url"
          mode="outlined"
          placeholder="https://wegent.example.com"
          returnKeyType="go"
          onSubmitEditing={handleAuthorize}
          style={{ backgroundColor: c.card }}
          outlineStyle={{ borderRadius: 16 }}
          outlineColor={c.outline}
        />
      )}
      {props.error && (
        <ErrorNotice error={props.error} title="未能完成登录" testID="authorization-error" />
      )}
      <View style={{ gap: 12 }}>
        <LiquidGlassButton
          testID="authorize-login"
          accessibilityLabel={authorizing ? '等待 Wework 授权' : '登录并连接'}
          colorScheme={glassColorScheme}
          disabled={working}
          tintColor={primaryTint}
          onPress={handleAuthorize}
          style={{ borderRadius: 26 }}
          fallbackStyle={{ backgroundColor: c.onSurface }}
          contentStyle={[styles.row, { minHeight: 52, justifyContent: 'center' }]}
        >
          {working && <ActivityIndicator size={18} color={primaryLabelColor} />}
          <Text variant="labelLarge" style={{ color: primaryLabelColor }}>
            {authorizing ? '等待授权' : configured ? '登录并连接' : '继续'}
          </Text>
        </LiquidGlassButton>
        <Hint>
          {authorizing
            ? '请在浏览器里完成授权，然后返回 WeWork。'
            : '使用 Wegent Web 安全授权，不在手机保存密码。'}
        </Hint>
      </View>
    </>
  )
}
function displayHost(value: string): string {
  const normalized = value.trim()
  if (!normalized) return ''
  try {
    return new URL(normalized.includes('://') ? normalized : `https://${normalized}`).host
  } catch {
    return normalized
  }
}

const styles = StyleSheet.create({
  card: { borderRadius: 20, padding: 18, gap: 20 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  copy: { flex: 1, gap: 4 },
})
