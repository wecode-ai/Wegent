import Ionicons from '@expo/vector-icons/Ionicons'
import { Platform, Pressable, ScrollView, StyleSheet, View } from 'react-native'
import { Text, useTheme } from 'react-native-paper'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import Svg, { Circle, Defs, Ellipse, Pattern, RadialGradient, Rect, Stop } from 'react-native-svg'

import { mobileTokens } from '@/mobileTokens'
import { ErrorNotice } from './errors/ErrorNotice'

interface BackendAccountConnectedViewProps {
  userName: string
  fullName?: string | null
  backendUrl: string
  error: unknown
  onBack: () => void
  onDisconnect: () => void
}

export function BackendAccountConnectedView({
  userName,
  fullName,
  backendUrl,
  error,
  onBack,
  onDisconnect,
}: BackendAccountConnectedViewProps) {
  const theme = useTheme()
  const tokens = mobileTokens(theme.dark)
  const insets = useSafeAreaInsets()
  const dotColor = theme.dark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(15, 23, 42, 0.07)'
  const topHeaderOffset = Platform.OS === 'ios' ? 10 : insets.top + 8
  const displayName = fullName || userName
  const handle = fullName && userName && fullName !== userName ? `@${userName}` : null
  const initial = displayName.trim().slice(0, 1).toLocaleUpperCase() || 'W'

  const connectedItems = [
    {
      icon: 'person-outline' as const,
      label: '当前账号',
      value: handle ? `${displayName} (${handle})` : displayName,
      selectable: false,
      lightBg: '#EBF4FF',
      darkBg: 'rgba(10, 132, 255, 0.18)',
      lightTint: '#0A84FF',
      darkTint: '#64B5FF',
    },
    {
      icon: 'server-outline' as const,
      label: 'Wegent 服务地址',
      value: backendUrl,
      selectable: true,
      lightBg: '#F3ECFF',
      darkBg: 'rgba(139, 92, 246, 0.20)',
      lightTint: '#7C3AED',
      darkTint: '#B794F4',
    },
    {
      icon: 'shield-checkmark-outline' as const,
      label: '云端同步',
      value: '已启用云设备、模型与远程会话同步',
      selectable: false,
      lightBg: '#E8F7EE',
      darkBg: 'rgba(52, 199, 89, 0.18)',
      lightTint: '#16A34A',
      darkTint: '#4ADE80',
    },
  ]

  return (
    <View style={[styles.screen, { backgroundColor: tokens.canvasMist }]}>
      <View pointerEvents="none" style={styles.dotBackdrop}>
        <Svg height="100%" width="100%">
          <Defs>
            <Pattern height="20" id="connectedDotGrid" patternUnits="userSpaceOnUse" width="20">
              <Circle cx="10" cy="10" fill={dotColor} r="1.2" />
            </Pattern>
          </Defs>
          <Rect fill="url(#connectedDotGrid)" height="100%" width="100%" />
        </Svg>
      </View>
      <ScrollView
        bounces={false}
        contentContainerStyle={[
          styles.content,
          { paddingTop: topHeaderOffset, paddingBottom: Math.max(insets.bottom, 20) + 16 },
        ]}
        showsVerticalScrollIndicator={false}
        testID="settings-page-scroll"
      >
        {Platform.OS === 'ios' ? (
          <View style={styles.grabberRow}>
            <View style={[styles.grabber, { backgroundColor: tokens.sheetHandle }]} />
          </View>
        ) : null}
        <View style={styles.header}>
          <Pressable
            accessibilityLabel="返回"
            accessibilityRole="button"
            hitSlop={8}
            onPress={onBack}
            style={styles.icon}
            testID="settings-back"
          >
            <Ionicons color={theme.colors.onSurface} name="chevron-back" size={22} />
          </Pressable>
          <Text variant="titleMedium" style={styles.title}>
            Wegent 账号
          </Text>
          <View style={styles.icon} />
        </View>

        <View style={styles.hero}>
          <View style={styles.avatarWrap}>
            <View
              style={[
                styles.avatar,
                {
                  backgroundColor: tokens.cardSurface,
                  borderColor: tokens.cardBorder,
                  shadowOpacity: theme.dark ? 0.36 : 0.08,
                },
              ]}
            >
              <Text style={[styles.initial, { color: theme.colors.onSurface }]}>{initial}</Text>
            </View>
            <View
              style={[
                styles.checkBadge,
                {
                  backgroundColor: theme.dark ? '#30D158' : '#16A34A',
                  borderColor: tokens.canvasMist,
                },
              ]}
            >
              <Ionicons color="#FFFFFF" name="checkmark" size={14} />
            </View>
          </View>
          <Svg height="14" style={styles.floorShadow} width="72">
            <Defs>
              <RadialGradient cx="50%" cy="50%" id="connectedAvatarShadow" rx="50%" ry="50%">
                <Stop
                  offset="0%"
                  stopColor={theme.dark ? '#FFFFFF' : '#0F172A'}
                  stopOpacity={theme.dark ? '0.14' : '0.15'}
                />
                <Stop
                  offset="100%"
                  stopColor={theme.dark ? '#FFFFFF' : '#0F172A'}
                  stopOpacity="0"
                />
              </RadialGradient>
            </Defs>
            <Ellipse cx="36" cy="7" fill="url(#connectedAvatarShadow)" rx="30" ry="5" />
          </Svg>
          <Text style={[styles.name, { color: theme.colors.onBackground }]}>{displayName}</Text>
          <View
            style={[
              styles.statusPill,
              {
                backgroundColor: theme.dark ? 'rgba(52, 199, 89, 0.18)' : '#E8F7EE',
              },
            ]}
          >
            <View
              style={[
                styles.statusDot,
                { backgroundColor: theme.dark ? '#4ADE80' : '#16A34A' },
              ]}
            />
            <Text style={[styles.statusText, { color: theme.dark ? '#4ADE80' : '#15803D' }]}>
              已连接云端工作台
            </Text>
          </View>
        </View>

        <View
          style={[
            styles.card,
            {
              backgroundColor: tokens.cardSurface,
              borderColor: tokens.cardBorder,
              shadowOpacity: theme.dark ? 0.36 : 0.07,
            },
          ]}
        >
          {connectedItems.map((item, index) => (
            <View key={item.label}>
              {index > 0 ? (
                <View style={[styles.divider, { backgroundColor: tokens.separator }]} />
              ) : null}
              <View style={styles.row}>
                <View
                  style={[
                    styles.squircle,
                    { backgroundColor: theme.dark ? item.darkBg : item.lightBg },
                  ]}
                >
                  <Ionicons
                    color={theme.dark ? item.darkTint : item.lightTint}
                    name={item.icon}
                    size={19}
                  />
                </View>
                <View style={styles.copy}>
                  <Text style={[styles.rowLabel, { color: theme.colors.onSurfaceVariant }]}>
                    {item.label}
                  </Text>
                  <Text
                    selectable={item.selectable}
                    style={[styles.rowValue, { color: theme.colors.onSurface }]}
                  >
                    {item.value}
                  </Text>
                </View>
              </View>
            </View>
          ))}
        </View>

        {error != null && <ErrorNotice error={error} testID="backend-logout-error" />}

        <View style={styles.actions}>
          <Pressable
            accessibilityLabel="退出 Wegent 登录"
            accessibilityRole="button"
            onPress={onDisconnect}
            style={({ pressed }) => [
              styles.disconnectPill,
              {
                backgroundColor: tokens.cardSurface,
                borderColor: theme.dark
                  ? 'rgba(248, 113, 113, 0.28)'
                  : 'rgba(220, 38, 38, 0.2)',
              },
              pressed && styles.pressed,
            ]}
            testID="disconnect-backend"
          >
            <Ionicons
              color={theme.dark ? '#F87171' : '#DC2626'}
              name="log-out-outline"
              size={18}
            />
            <Text style={[styles.disconnectLabel, { color: theme.dark ? '#F87171' : '#DC2626' }]}>
              退出 Wegent 登录
            </Text>
          </Pressable>
          <Text style={[styles.footnote, { color: theme.colors.onSurfaceVariant }]}>
            退出仅移除本机授权凭证，不会删除云端或桌面端任务
          </Text>
        </View>
      </ScrollView>
    </View>
  )
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  dotBackdrop: { position: 'absolute', inset: 0 },
  content: { flexGrow: 1, paddingHorizontal: 20, gap: 22 },
  grabberRow: { alignItems: 'center', marginBottom: -8 },
  grabber: { width: 36, height: 4, borderRadius: 2 },
  header: { minHeight: 44, flexDirection: 'row', alignItems: 'center' },
  icon: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  title: { flex: 1, textAlign: 'center', fontWeight: '600' },
  hero: { alignItems: 'center', marginTop: 6 },
  avatarWrap: { width: 82, height: 82, alignItems: 'center', justifyContent: 'center' },
  avatar: {
    width: 78,
    height: 78,
    borderRadius: 39,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: '#000000',
    shadowRadius: 16,
    shadowOffset: { width: 0, height: 6 },
    elevation: 4,
  },
  initial: { fontSize: 32, fontWeight: '700', letterSpacing: -0.5 },
  checkBadge: {
    position: 'absolute',
    right: 0,
    bottom: 0,
    width: 26,
    height: 26,
    borderRadius: 13,
    borderWidth: 3,
    alignItems: 'center',
    justifyContent: 'center',
  },
  floorShadow: { marginTop: 2, marginBottom: 10 },
  name: {
    fontSize: 26,
    lineHeight: 32,
    fontWeight: '700',
    letterSpacing: -0.5,
    textAlign: 'center',
  },
  statusPill: {
    marginTop: 10,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 5,
    borderRadius: 999,
  },
  statusDot: { width: 7, height: 7, borderRadius: 4 },
  statusText: { fontSize: 13, fontWeight: '600' },
  card: {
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
  row: { flexDirection: 'row', alignItems: 'center', gap: 14, paddingVertical: 14 },
  squircle: {
    width: 38,
    height: 38,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  copy: { flex: 1, gap: 3 },
  rowLabel: { fontSize: 12.5, lineHeight: 17, fontWeight: '500' },
  rowValue: { fontSize: 15, lineHeight: 21, fontWeight: '600' },
  divider: { height: StyleSheet.hairlineWidth, marginLeft: 52 },
  actions: { width: '100%', maxWidth: 420, alignSelf: 'center', gap: 10 },
  disconnectPill: {
    height: 52,
    borderRadius: 26,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  disconnectLabel: { fontSize: 16, fontWeight: '600', letterSpacing: -0.2 },
  footnote: { fontSize: 12.5, lineHeight: 18, textAlign: 'center', paddingHorizontal: 12 },
  pressed: { opacity: 0.72 },
})
