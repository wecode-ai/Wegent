import { ErrorNotice } from './errors/ErrorNotice'
import Ionicons from '@expo/vector-icons/Ionicons'
import { useEffect, useState } from 'react'
import {
  ActivityIndicator,
  Image,
  Pressable,
  ScrollView,
  StyleSheet,
  useWindowDimensions,
  View,
} from 'react-native'
import { useKeyboardState } from 'react-native-keyboard-controller'
import { Portal, Text, useTheme } from 'react-native-paper'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import { composerLogoUrl } from '@/domain/composerApps'
import { mobileTokens } from '@/mobileTokens'
import type { RuntimeComposerApp } from '@/types/runtime'
import { LiquidGlassSurface } from './LiquidGlass'

const MENU_PEEK_HEIGHT = 336
const EDGE_INSET = 12
const ANCHOR_GAP = 8

export interface ComposerMenuAnchor {
  x: number
  y: number
  width: number
  height: number
}

interface ComposerContextMenuProps {
  anchor: ComposerMenuAnchor
  goalDraftActive: boolean
  onDismiss: () => void
  onLoadApps: () => Promise<RuntimeComposerApp[]>
  onPickDocument: () => void
  onPickPhoto: () => void
  onSelectApp: (app: RuntimeComposerApp) => void
  onSetGoal: () => void
  onSetPlanMode: () => void
  onTakePhoto: () => void
  planModeActive: boolean
  visible: boolean
}

export function ComposerContextMenu({
  anchor,
  goalDraftActive,
  onDismiss,
  onLoadApps,
  onPickDocument,
  onPickPhoto,
  onSelectApp,
  onSetGoal,
  onSetPlanMode,
  onTakePhoto,
  planModeActive,
  visible,
}: ComposerContextMenuProps) {
  const theme = useTheme()
  const tokens = mobileTokens(theme.dark)
  const { height, width } = useWindowDimensions()
  const insets = useSafeAreaInsets()
  const keyboardHeight = useKeyboardState(state => (state.isVisible ? state.height : 0))
  const [apps, setApps] = useState<RuntimeComposerApp[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!visible) return
    let active = true
    setLoading(true)
    setError(null)
    void onLoadApps()
      .then(items => {
        if (active) setApps(items)
      })
      .catch(cause => {
        if (active) setError(cause instanceof Error ? cause.message : String(cause))
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [onLoadApps, visible])

  const leftEdge = insets.left + EDGE_INSET
  const rightEdge = width - insets.right - EDGE_INSET
  const topEdge = insets.top + EDGE_INSET
  const bottomEdge = Math.min(
    anchor.y - ANCHOR_GAP,
    height - Math.max(insets.bottom, keyboardHeight) - EDGE_INSET
  )
  const menuWidth = Math.min(276, Math.max(0, rightEdge - leftEdge))
  const left = Math.max(leftEdge, Math.min(anchor.x, rightEdge - menuWidth))
  const menuHeight = Math.max(0, Math.min(MENU_PEEK_HEIGHT, bottomEdge - topEdge))
  const top = Math.max(topEdge, bottomEdge - menuHeight)

  const run = (action: () => void) => {
    onDismiss()
    action()
  }

  if (!visible) return null

  return (
    <Portal>
      <Pressable
        onPress={onDismiss}
        style={[
          styles.backdrop,
          { backgroundColor: theme.dark ? 'rgba(0, 0, 0, 0.36)' : 'rgba(15, 23, 42, 0.08)' },
        ]}
        testID="composer-menu-backdrop"
      >
        <Pressable
          onPress={event => event.stopPropagation()}
          style={[
            styles.positioner,
            styles.menuShadow,
            {
              top,
              height: menuHeight,
              left,
              width: menuWidth,
              shadowOpacity: theme.dark ? 0.48 : 0.16,
            },
          ]}
          testID="composer-menu-positioner"
        >
          <LiquidGlassSurface
            colorScheme={theme.dark ? 'dark' : 'light'}
            fallbackStyle={{
              backgroundColor: theme.dark ? 'rgba(28, 29, 34, 0.96)' : 'rgba(255, 255, 255, 0.96)',
              borderColor: theme.dark ? 'rgba(255, 255, 255, 0.12)' : 'rgba(0, 0, 0, 0.1)',
            }}
            glassEffectStyle="regular"
            isInteractive
            style={[
              styles.glassMenu,
              {
                borderColor: theme.dark ? 'rgba(255, 255, 255, 0.12)' : 'rgba(0, 0, 0, 0.08)',
              },
            ]}
            testID="composer-context-menu"
            tintColor={theme.dark ? 'rgba(28, 29, 34, 0.8)' : 'rgba(255, 255, 255, 0.84)'}
          >
            <ScrollView
              bounces={false}
              contentContainerStyle={styles.content}
              keyboardShouldPersistTaps="handled"
              showsVerticalScrollIndicator={false}
              testID="composer-menu-scroll"
            >
              <MenuAction
                active={planModeActive}
                icon="list-outline"
                label="方案模式"
                onPress={() => run(onSetPlanMode)}
                testID="composer-menu-plan"
              />
              <MenuAction
                active={goalDraftActive}
                icon="locate-outline"
                label="追求目标"
                onPress={() => run(onSetGoal)}
                testID="composer-menu-goal"
              />
              <View style={[styles.divider, { backgroundColor: tokens.separator }]} />
              <MenuAction
                icon="attach-outline"
                label="文件"
                onPress={() => run(onPickDocument)}
                testID="composer-menu-file"
              />
              <MenuAction
                icon="camera-outline"
                label="相机"
                onPress={() => run(onTakePhoto)}
                testID="composer-menu-camera"
              />
              <MenuAction
                icon="images-outline"
                label="照片"
                onPress={() => run(onPickPhoto)}
                testID="composer-menu-photos"
              />
              <View style={[styles.divider, { backgroundColor: tokens.separator }]} />
              <Text
                style={[styles.sectionLabel, { color: theme.colors.onSurfaceVariant }]}
                variant="labelSmall"
              >
                插件
              </Text>
              {loading ? (
                <View style={styles.statusRow}>
                  <ActivityIndicator color={theme.colors.onSurfaceVariant} size="small" />
                  <Text style={{ color: theme.colors.onSurfaceVariant }}>正在加载插件</Text>
                </View>
              ) : error ? (
                <ErrorNotice error={error} title="无法加载插件" testID="composer-plugins-error" />
              ) : apps.length ? (
                apps.map(app => (
                  <PluginAction
                    app={app}
                    key={app.reference}
                    onPress={() => run(() => onSelectApp(app))}
                  />
                ))
              ) : (
                <Text style={[styles.statusText, { color: theme.colors.onSurfaceVariant }]}>
                  当前 Executor 没有已安装且启用的插件
                </Text>
              )}
            </ScrollView>
          </LiquidGlassSurface>
        </Pressable>
      </Pressable>
    </Portal>
  )
}

function MenuAction({
  active = false,
  icon,
  label,
  onPress,
  testID,
}: {
  active?: boolean
  icon: keyof typeof Ionicons.glyphMap
  label: string
  onPress: () => void
  testID: string
}) {
  const theme = useTheme()
  const tokens = mobileTokens(theme.dark)
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      style={({ pressed }) => [styles.row, pressed && { backgroundColor: tokens.rowHighlight }]}
      testID={testID}
    >
      <View style={styles.iconSlot}>
        <Ionicons
          color={active ? tokens.accentInk : theme.colors.onSurface}
          name={icon}
          size={19}
        />
      </View>
      <Text
        numberOfLines={1}
        style={[styles.rowLabel, active && { color: tokens.accentInk, fontWeight: '600' }]}
        variant="bodyLarge"
      >
        {label}
      </Text>
      {active ? <Ionicons color={tokens.accentInk} name="checkmark" size={18} /> : null}
    </Pressable>
  )
}

function PluginAction({ app, onPress }: { app: RuntimeComposerApp; onPress: () => void }) {
  const theme = useTheme()
  const tokens = mobileTokens(theme.dark)
  const logoUrl = composerLogoUrl(app.logoUrl)
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      style={({ pressed }) => [
        styles.pluginRow,
        pressed && { backgroundColor: tokens.rowHighlight },
      ]}
      testID={`composer-menu-plugin-${app.id}`}
    >
      <View style={styles.pluginIcon}>
        {logoUrl ? (
          <Image source={{ uri: logoUrl }} style={styles.logo} />
        ) : (
          <Ionicons color={theme.colors.onSurface} name="extension-puzzle-outline" size={20} />
        )}
      </View>
      <View style={styles.pluginText}>
        <Text numberOfLines={1} style={styles.pluginTitle} variant="bodyMedium">
          {app.name}
        </Text>
        {app.description ? (
          <Text
            numberOfLines={1}
            style={{ color: theme.colors.onSurfaceVariant }}
            variant="bodySmall"
          >
            {app.description}
          </Text>
        ) : null}
      </View>
    </Pressable>
  )
}

const styles = StyleSheet.create({
  backdrop: { position: 'absolute', inset: 0 },
  positioner: { position: 'absolute', borderRadius: 22 },
  menuShadow: {
    shadowColor: '#000000',
    shadowRadius: 22,
    shadowOffset: { width: 0, height: 10 },
    elevation: 12,
  },
  glassMenu: {
    flex: 1,
    borderRadius: 22,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  content: { paddingHorizontal: 8, paddingVertical: 8 },
  row: {
    height: 44,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 11,
    borderRadius: 12,
    paddingHorizontal: 10,
  },
  iconSlot: {
    width: 22,
    alignItems: 'center',
    justifyContent: 'center',
  },
  divider: {
    height: StyleSheet.hairlineWidth ?? 1,
    marginHorizontal: 10,
    marginVertical: 5,
  },
  pluginRow: {
    minHeight: 48,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    borderRadius: 12,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  pluginIcon: {
    width: 30,
    height: 30,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
  },
  logo: { width: 30, height: 30, borderRadius: 8 },
  rowLabel: { flex: 1, fontSize: 16, letterSpacing: -0.25 },
  pluginTitle: { fontSize: 15, fontWeight: '500', letterSpacing: -0.2 },
  pluginText: { minWidth: 0, flex: 1, gap: 1 },
  sectionLabel: { marginBottom: 4, marginLeft: 10, marginTop: 4 },
  statusRow: {
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 12,
  },
  statusText: { paddingHorizontal: 12, paddingVertical: 10, fontSize: 13.5 },
})
