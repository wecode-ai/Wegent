import { ErrorNotice } from './errors/ErrorNotice'
import Ionicons from '@expo/vector-icons/Ionicons'
import { useEffect, useState } from 'react'
import { Image, Platform, Pressable, StyleSheet, View } from 'react-native'
import { KeyboardAwareScrollView } from 'react-native-keyboard-controller'
import { ActivityIndicator, Text, TextInput, useTheme } from 'react-native-paper'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import Svg, { Circle, Defs, Ellipse, Pattern, RadialGradient, Rect, Stop } from 'react-native-svg'

import type { AuthStatus } from '@/auth/useWegentAuth'
import { mobileTokens } from '@/mobileTokens'

interface AuthorizationScreenProps {
  status: AuthStatus
  backendUrl: string
  error: string | null
  onBackendUrlChange: (value: string) => void
  onAuthorize: () => Promise<void>
}

const capabilityItems = [
  {
    icon: 'cloud-outline' as const,
    label: '云设备',
    description: '同步云设备、模型和会话',
    lightBg: '#EBF4FF',
    darkBg: 'rgba(10, 132, 255, 0.18)',
    lightTint: '#0A84FF',
    darkTint: '#64B5FF',
  },
  {
    icon: 'sync-outline' as const,
    label: '会话同步',
    description: '随时查看进度，继续与桌面端协作',
    lightBg: '#F3ECFF',
    darkBg: 'rgba(139, 92, 246, 0.20)',
    lightTint: '#7C3AED',
    darkTint: '#B794F4',
  },
  {
    icon: 'shield-checkmark-outline' as const,
    label: '安全授权',
    description: '使用 Wegent Web 安全授权，不在手机保存密码',
    lightBg: '#E8F7EE',
    darkBg: 'rgba(52, 199, 89, 0.18)',
    lightTint: '#16A34A',
    darkTint: '#4ADE80',
  },
] as const

export function AuthorizationScreen(props: AuthorizationScreenProps) {
  const theme = useTheme()
  const tokens = mobileTokens(theme.dark)
  const insets = useSafeAreaInsets()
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

  const dotColor = theme.dark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(15, 23, 42, 0.07)'
  const primaryLabelColor = tokens.primaryInk

  return (
    <View style={[styles.container, { backgroundColor: tokens.canvasMist }]}>
      <View pointerEvents="none" style={StyleSheet.absoluteFill}>
        <Svg height="100%" width="100%">
          <Defs>
            <Pattern height="20" id="authDotGrid" patternUnits="userSpaceOnUse" width="20">
              <Circle cx="10" cy="10" fill={dotColor} r="1.2" />
            </Pattern>
          </Defs>
          <Rect fill="url(#authDotGrid)" height="100%" width="100%" />
        </Svg>
      </View>

      <KeyboardAwareScrollView
        bounces={false}
        bottomOffset={28}
        contentContainerStyle={[
          styles.content,
          {
            paddingTop: Platform.OS === 'ios' ? 60 : insets.top + 48,
            paddingBottom: Math.max(insets.bottom, 20) + 12,
          },
        ]}
        keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'on-drag'}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        testID="authorization-form-scroll"
      >
        <View style={styles.hero}>
          <View style={styles.brandWrap}>
            <Image
              accessibilityLabel="Wework"
              resizeMode="contain"
              source={require('../../assets/wework-logo-transparent.png')}
              style={styles.brandLogo}
              testID="authorization-brand-logo"
            />
            <Svg height="16" style={styles.brandFloorShadow} width="76">
              <Defs>
                <RadialGradient cx="50%" cy="50%" id="authLogoShadow" rx="50%" ry="50%">
                  <Stop
                    offset="0%"
                    stopColor={theme.dark ? '#FFFFFF' : '#0F172A'}
                    stopOpacity={theme.dark ? '0.14' : '0.16'}
                  />
                  <Stop
                    offset="100%"
                    stopColor={theme.dark ? '#FFFFFF' : '#0F172A'}
                    stopOpacity="0"
                  />
                </RadialGradient>
              </Defs>
              <Ellipse cx="38" cy="8" fill="url(#authLogoShadow)" rx="32" ry="6" />
            </Svg>
          </View>

          <Text style={[styles.title, { color: theme.colors.onBackground }]}>
            连接 Wework 云设备
          </Text>
          <Text style={[styles.subtitle, { color: theme.colors.onSurfaceVariant }]}>
            在手机上查看、继续和控制你的云端任务。
          </Text>
        </View>

        <View
          style={[
            styles.featureCard,
            {
              backgroundColor: tokens.cardSurface,
              borderColor: tokens.cardBorder,
              shadowOpacity: theme.dark ? 0.36 : 0.07,
            },
          ]}
          testID="authorization-card"
        >
          {capabilityItems.map((item, index) => (
            <View key={item.label}>
              {index > 0 ? (
                <View style={[styles.rowDivider, { backgroundColor: tokens.separator }]} />
              ) : null}
              <View style={styles.featureRow}>
                <View
                  style={[
                    styles.iconSquircle,
                    { backgroundColor: theme.dark ? item.darkBg : item.lightBg },
                  ]}
                >
                  <Ionicons
                    color={theme.dark ? item.darkTint : item.lightTint}
                    name={item.icon}
                    size={19}
                  />
                </View>
                <View style={styles.featureCopy}>
                  <Text style={[styles.featureTitle, { color: theme.colors.onSurface }]}>
                    {item.label}
                  </Text>
                  <Text style={[styles.featureDesc, { color: theme.colors.onSurfaceVariant }]}>
                    {item.description}
                  </Text>
                </View>
              </View>
            </View>
          ))}

          {!configured || configurationVisible ? (
            <>
              <View style={[styles.fullDivider, { backgroundColor: tokens.separator }]} />
              <View style={styles.configuration}>
                <TextInput
                  autoCapitalize="none"
                  autoCorrect={false}
                  disabled={working}
                  keyboardType="url"
                  label="Wegent 服务地址"
                  mode="outlined"
                  onChangeText={props.onBackendUrlChange}
                  onSubmitEditing={handleAuthorize}
                  outlineColor={tokens.cardBorder}
                  outlineStyle={styles.backendInputOutline}
                  placeholder="https://wegent.example.com"
                  returnKeyType="go"
                  style={styles.backendInput}
                  testID="backend-address"
                  value={props.backendUrl}
                />
                <Text style={[styles.configHint, { color: theme.colors.onSurfaceVariant }]}>
                  可填写 Backend 根地址或 /api 地址
                </Text>
              </View>
            </>
          ) : null}
        </View>

        {props.error ? (
          <View style={styles.errorWrap}>
            <ErrorNotice error={props.error} title="未能完成登录" testID="authorization-error" />
          </View>
        ) : null}

        <View style={styles.actions}>
          <Pressable
            accessibilityLabel={authorizing ? '等待 Wework 授权' : '登录并连接'}
            accessibilityRole="button"
            accessibilityState={{ disabled: working }}
            disabled={working}
            onPress={handleAuthorize}
            style={({ pressed }) => [
              styles.primaryPill,
              { backgroundColor: tokens.primaryFill },
              working && styles.disabled,
              pressed && styles.pressed,
            ]}
            testID="authorize-login"
          >
            {working ? (
              <ActivityIndicator color={primaryLabelColor} size={18} />
            ) : (
              <Ionicons color={primaryLabelColor} name="arrow-forward" size={19} />
            )}
            <Text style={[styles.primaryPillLabel, { color: primaryLabelColor }]}>
              {authorizing ? '等待 Wework 授权' : configured ? '登录并连接' : '继续'}
            </Text>
          </Pressable>

          {configured && !configurationVisible ? (
            <Pressable
              accessibilityLabel="更改 Wegent 服务地址"
              accessibilityRole="button"
              disabled={working}
              onPress={openConfiguration}
              style={({ pressed }) => [
                styles.secondaryPill,
                {
                  backgroundColor: tokens.cardSurface,
                  borderColor: tokens.cardBorder,
                },
                working && styles.disabled,
                pressed && styles.pressed,
              ]}
              testID="authorization-server-change"
            >
              <Ionicons color={theme.colors.onSurface} name="server-outline" size={17} />
              <Text
                numberOfLines={1}
                style={[styles.secondaryPillLabel, { color: theme.colors.onSurface }]}
              >
                {displayHost(props.backendUrl)}
              </Text>
              <Text style={[styles.changeTag, { color: theme.colors.onSurfaceVariant }]}>更改</Text>
            </Pressable>
          ) : null}

          <Text style={[styles.footnote, { color: theme.colors.onSurfaceVariant }]}>
            {authorizing
              ? '请在浏览器里完成授权，然后返回 Wework。'
              : '可随时在设置中切换服务器或管理已连接设备'}
          </Text>
        </View>
      </KeyboardAwareScrollView>
    </View>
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
  container: { flex: 1 },
  content: {
    flexGrow: 1,
    justifyContent: 'center',
    paddingHorizontal: 22,
    gap: 24,
  },
  hero: {
    alignItems: 'center',
    paddingHorizontal: 8,
  },
  brandWrap: {
    alignItems: 'center',
    marginBottom: 20,
  },
  brandLogo: {
    width: 92,
    height: 92,
  },
  brandFloorShadow: {
    marginTop: 4,
  },
  title: {
    fontSize: 28,
    lineHeight: 35,
    fontWeight: '700',
    letterSpacing: -0.6,
    textAlign: 'center',
  },
  subtitle: {
    maxWidth: 300,
    marginTop: 10,
    fontSize: 15,
    lineHeight: 22,
    textAlign: 'center',
  },
  featureCard: {
    width: '100%',
    maxWidth: 420,
    alignSelf: 'center',
    borderRadius: 24,
    borderWidth: 1,
    paddingHorizontal: 18,
    paddingVertical: 6,
    shadowColor: '#000000',
    shadowRadius: 20,
    shadowOffset: { width: 0, height: 8 },
    elevation: 4,
  },
  featureRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
    paddingVertical: 14,
  },
  iconSquircle: {
    width: 38,
    height: 38,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  featureCopy: {
    flex: 1,
    gap: 3,
  },
  featureTitle: {
    fontSize: 15.5,
    lineHeight: 21,
    fontWeight: '600',
  },
  featureDesc: {
    fontSize: 13.5,
    lineHeight: 19,
  },
  rowDivider: {
    height: StyleSheet.hairlineWidth,
    marginLeft: 52,
  },
  fullDivider: {
    height: StyleSheet.hairlineWidth,
  },
  configuration: {
    paddingTop: 14,
    paddingBottom: 12,
    gap: 8,
  },
  backendInput: {
    backgroundColor: 'transparent',
  },
  backendInputOutline: {
    borderRadius: 14,
  },
  configHint: {
    fontSize: 12.5,
    lineHeight: 17,
    paddingHorizontal: 2,
  },
  errorWrap: {
    width: '100%',
    maxWidth: 420,
    alignSelf: 'center',
  },
  actions: {
    width: '100%',
    maxWidth: 420,
    alignSelf: 'center',
    gap: 12,
  },
  primaryPill: {
    height: 52,
    borderRadius: 26,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  primaryPillLabel: {
    fontSize: 16.5,
    fontWeight: '600',
    letterSpacing: -0.2,
  },
  secondaryPill: {
    height: 50,
    borderRadius: 25,
    borderWidth: 1,
    paddingHorizontal: 18,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  secondaryPillLabel: {
    fontSize: 15,
    fontWeight: '600',
    flexShrink: 1,
  },
  changeTag: {
    fontSize: 13,
    fontWeight: '500',
  },
  footnote: {
    marginTop: 4,
    fontSize: 12.5,
    lineHeight: 18,
    textAlign: 'center',
  },
  pressed: { opacity: 0.78 },
  disabled: { opacity: 0.55 },
})
