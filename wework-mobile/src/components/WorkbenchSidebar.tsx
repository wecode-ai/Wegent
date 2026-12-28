import { InterfaceIcon } from './InterfaceIcon'
import Ionicons from '@expo/vector-icons/Ionicons'
import { ActivityIndicator, Image, Pressable, StyleSheet, View } from 'react-native'
import { Text, useTheme } from 'react-native-paper'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import { ConversationMenuNative } from './ConversationMenuNative'
import type { RuntimeFailureAction } from '@/hooks/useRuntimeFailures'

import { useWorkspace } from './workspaceContext'
import { LiquidGlassButton } from './LiquidGlass'

interface WorkbenchSidebarProps {
  userLabel: string
  onDismiss: () => void
  onSettings: () => void
  failures: RuntimeFailureAction[]
  onRetryFailure: (failure: RuntimeFailureAction) => Promise<void>
}

export function WorkbenchSidebar({
  userLabel,
  onDismiss,
  onSettings,
  failures,
  onRetryFailure,
}: WorkbenchSidebarProps) {
  const workspace = useWorkspace()
  const choose = (collaboration: boolean) => {
    onDismiss()
    workspace?.select(collaboration)
  }
  const theme = useTheme()
  const insets = useSafeAreaInsets()
  return (
    <View
      style={[
        styles.panel,
        {
          backgroundColor: theme.colors.background,
          paddingTop: insets.top + 8,
          paddingBottom: Math.max(insets.bottom, 16),
        },
      ]}
      testID="workbench-sidebar"
    >
      <View style={styles.header}>
        <Text style={[styles.title, { color: theme.colors.onBackground }]}>Wework</Text>
        <LiquidGlassButton
          accessibilityLabel="关闭侧边栏"
          colorScheme={theme.dark ? 'dark' : 'light'}
          contentStyle={styles.closeContent}
          fallbackStyle={{
            backgroundColor: theme.colors.surface,
            borderColor: theme.colors.outlineVariant,
          }}
          onPress={onDismiss}
          style={styles.close}
          testID="workbench-sidebar-close"
        >
          <Ionicons name="close" size={22} color={theme.colors.onBackground} />
        </LiquidGlassButton>
      </View>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ selected: !workspace?.collaboration }}
        onPress={() => choose(false)}
        style={[
          styles.entry,
          !workspace?.collaboration && { backgroundColor: theme.colors.surfaceVariant },
        ]}
        testID="workbench-sidebar-home"
      >
        <Image source={require('../../assets/wework-logo-transparent.png')} style={styles.logo} />
        <Text variant="bodyLarge" style={styles.entryTitle}>
          Wework
        </Text>
      </Pressable>
      {workspace && (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ selected: workspace.collaboration }}
          accessibilityLabel={
            workspace.count ? '协作，待我处理 ' + workspace.count + ' 项' : '协作'
          }
          onPress={() => choose(true)}
          style={[
            styles.entry,
            { marginTop: 4 },
            workspace.collaboration && { backgroundColor: theme.colors.surfaceVariant },
          ]}
          testID="workbench-sidebar-collaboration"
        >
          <InterfaceIcon
            name="people-outline"
            size={24}
            color={theme.dark ? '#66aeff' : '#1466d4'}
          />
          <Text variant="bodyLarge" style={[styles.entryTitle, styles.spacer]}>
            协作
          </Text>
          {!!workspace.count && (
            <Text
              style={{
                paddingHorizontal: 7,
                paddingVertical: 2,
                borderRadius: 14,
                overflow: 'hidden',
                backgroundColor: theme.colors.surfaceVariant,
                color: theme.colors.onSurfaceVariant,
              }}
            >
              {workspace.count}
            </Text>
          )}
        </Pressable>
      )}
      <View style={styles.spacer} />
      <View style={styles.account}>
        {failures.length ? (
          <ConversationMenuNative
            actions={failures.map(failure => ({
              id: failure.id,
              title: failure.label,
              icon: 'arrow.clockwise',
              disabled: failure.retrying,
              section: 'settings',
            }))}
            colorScheme={theme.dark ? 'dark' : 'light'}
            disabled={false}
            onSelect={id => {
              const failure = failures.find(item => item.id === id)
              if (failure) void onRetryFailure(failure)
            }}
            title="选择重试项目"
            width={48}
            height={48}
            testID="workbench-sidebar-retry-menu"
            triggerTestID="workbench-sidebar-avatar"
            accessibilityLabel="查看连接与读取状态，选择重试项目"
          >
            <View style={styles.avatarTouchArea}>
              <View style={[styles.avatar, { backgroundColor: theme.colors.surfaceVariant }]}>
                <Text style={styles.initial}>
                  {userLabel.trim().slice(0, 1).toLocaleUpperCase() || 'W'}
                </Text>
              </View>
              <View
                pointerEvents="none"
                style={[
                  styles.connectionBadge,
                  {
                    backgroundColor: theme.colors.error,
                    borderColor: theme.colors.background,
                  },
                ]}
                testID="workbench-sidebar-connection-badge"
              >
                {failures.some(failure => failure.retrying) ? (
                  <ActivityIndicator size={12} color={theme.colors.onError} />
                ) : (
                  <Ionicons name="alert" size={12} color={theme.colors.onError} />
                )}
              </View>
            </View>
          </ConversationMenuNative>
        ) : (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="账户设置"
            onPress={() => {
              onDismiss()
              onSettings()
            }}
            style={styles.avatarTouchArea}
            testID="workbench-sidebar-avatar"
          >
            <View style={[styles.avatar, { backgroundColor: theme.colors.surfaceVariant }]}>
              <Text style={styles.initial}>
                {userLabel.trim().slice(0, 1).toLocaleUpperCase() || 'W'}
              </Text>
            </View>
          </Pressable>
        )}
        <Pressable
          accessibilityLabel="设置"
          accessibilityRole="button"
          onPress={() => {
            onDismiss()
            onSettings()
          }}
          style={styles.accountSettings}
          testID="workbench-sidebar-settings"
        >
          <Text numberOfLines={1} style={styles.accountName} variant="bodyLarge">
            {userLabel || 'Wework'}
          </Text>
          <Ionicons color={theme.colors.onSurfaceVariant} name="settings-outline" size={22} />
        </Pressable>
      </View>
    </View>
  )
}

const styles = StyleSheet.create({
  panel: {
    flex: 1,
    borderTopRightRadius: 30,
    borderBottomRightRadius: 30,
    paddingHorizontal: 16,
  },
  header: {
    minHeight: 52,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingLeft: 8,
    marginBottom: 28,
  },
  title: { fontSize: 22, fontWeight: '600', letterSpacing: -0.5 },
  close: { width: 44, height: 44, borderRadius: 22 },
  closeContent: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  entry: {
    minHeight: 48,
    borderRadius: 14,
    paddingHorizontal: 14,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  logo: { width: 24, height: 24, resizeMode: 'contain' },
  entryTitle: { fontWeight: '600' },
  spacer: { flex: 1 },
  account: {
    minHeight: 56,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 8,
    gap: 12,
  },
  avatar: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatarTouchArea: { width: 48, height: 48, alignItems: 'center', justifyContent: 'center' },
  connectionBadge: {
    position: 'absolute',
    right: 3,
    bottom: 3,
    width: 18,
    height: 18,
    borderRadius: 9,
    borderWidth: 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  accountSettings: { flex: 1, minHeight: 48, flexDirection: 'row', alignItems: 'center', gap: 12 },
  initial: { fontSize: 16, fontWeight: '500' },
  accountName: { flex: 1 },
})
