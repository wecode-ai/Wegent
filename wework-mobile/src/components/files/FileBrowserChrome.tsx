import Ionicons from '@expo/vector-icons/Ionicons'
import { useState, type ReactElement, type ReactNode } from 'react'
import {
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  useWindowDimensions,
  View,
} from 'react-native'
import { Menu, Portal, Text, useTheme } from 'react-native-paper'
import Animated, { ZoomIn } from 'react-native-reanimated'
import { SafeAreaView } from 'react-native-safe-area-context'
import { mobileTokens } from '@/mobileTokens'
import { LiquidGlassButton, LiquidGlassSurface } from '../LiquidGlass'
import { ErrorNotice } from '../errors/ErrorNotice'
import type { ImageNavigation } from './FilePreviewContext'

export interface FileMenuAction {
  label: string
  icon: React.ComponentProps<typeof Ionicons>['name']
  testID: string
  disabled?: boolean
  selected?: boolean
  onPress: () => void
}

export function FileBrowserHeader({
  title,
  path,
  detail,
  subtitle,
  gallery,
  onBack,
  onClose,
  actions,
  share,
}: {
  title: string
  path: string
  detail?: string
  subtitle?: ReactNode
  gallery?: ImageNavigation
  onBack?: () => void
  onClose: () => void
  actions: FileMenuAction[]
  share?: FileMenuAction
}) {
  const theme = useTheme()
  const tokens = mobileTokens(theme.dark)
  const { height } = useWindowDimensions()
  const centeredMenu = !onBack && Platform.OS === 'ios'
  const [trailingWidth, setTrailingWidth] = useState(60)
  const [headerHeight, setHeaderHeight] = useState(0)
  const [visible, setVisible] = useState(false)
  const position = gallery && `${gallery.index + 1} / ${gallery.count}`
  return (
    <View
      style={styles.headerWrapper}
      testID="file-browser-header"
      onLayout={
        centeredMenu ? event => setHeaderHeight(event.nativeEvent.layout.height) : undefined
      }
    >
      {!gallery && (
        <View style={styles.grabberRow}>
          <View style={[styles.grabber, { backgroundColor: tokens.sheetHandle }]} />
        </View>
      )}
      <View style={styles.header}>
        {onBack ? (
          <FileGlassAction
            label="返回"
            icon="chevron-back"
            testID="file-preview-back"
            onPress={onBack}
          />
        ) : (
          <View style={{ width: trailingWidth }} />
        )}
        <View style={[styles.title, !onBack && styles.centeredTitle]}>
          <FileTitleMenu
            visible={visible}
            onDismiss={() => setVisible(false)}
            centered={centeredMenu}
            top={headerHeight}
            anchor={
              <Pressable
                onPress={() => setVisible(value => !value)}
                accessibilityRole="button"
                accessibilityLabel={`${title}，更多文件操作`}
                accessibilityValue={gallery && { text: position }}
                accessibilityActions={
                  gallery && [
                    { name: 'increment', label: '下一张' },
                    { name: 'decrement', label: '上一张' },
                  ]
                }
                onAccessibilityAction={({ nativeEvent: { actionName } }) => {
                  if (actionName === 'increment') gallery?.onStep(1)
                  if (actionName === 'decrement') gallery?.onStep(-1)
                }}
                testID="file-preview-more"
                style={[styles.titleButton, !onBack && styles.centeredTitle]}
              >
                <View style={styles.titleRow}>
                  <Text
                    variant="titleMedium"
                    style={styles.titleText}
                    numberOfLines={1}
                    ellipsizeMode="middle"
                    testID="file-preview-title"
                  >
                    {title}
                  </Text>
                  {!onBack && subtitle ? (
                    <Ionicons name="chevron-down" size={16} color={theme.colors.onSurface} />
                  ) : null}
                </View>
                {gallery ? (
                  <Text testID="file-preview-image-count" variant="labelMedium">
                    {position}
                  </Text>
                ) : (
                  subtitle
                )}
              </Pressable>
            }
          >
            <ScrollView style={{ maxHeight: height * 0.65 }} keyboardShouldPersistTaps="handled">
              <View style={styles.metadata}>
                <Text
                  selectable
                  variant="bodySmall"
                  style={{ color: theme.colors.onSurfaceVariant }}
                  testID="file-preview-full-path"
                >
                  {path}
                </Text>
                {detail ? (
                  <Text variant="labelSmall" style={{ color: theme.colors.onSurfaceVariant }}>
                    {detail}
                  </Text>
                ) : null}
              </View>
              {actions.map(action => (
                <Menu.Item
                  key={action.testID}
                  testID={action.testID}
                  title={action.label}
                  titleStyle={theme.fonts.bodyMedium}
                  disabled={action.disabled}
                  accessibilityState={{
                    disabled: Boolean(action.disabled),
                    checked: action.selected,
                  }}
                  style={styles.menuItem}
                  contentStyle={styles.menuLabel}
                  leadingIcon={({ size, color }) => (
                    <Ionicons name={action.icon} size={size} color={color} />
                  )}
                  trailingIcon={action.selected ? 'check' : undefined}
                  onPress={() => {
                    setVisible(false)
                    action.onPress()
                  }}
                />
              ))}
            </ScrollView>
          </FileTitleMenu>
        </View>
        <View
          style={styles.trailingActions}
          onLayout={
            centeredMenu ? event => setTrailingWidth(event.nativeEvent.layout.width) : undefined
          }
        >
          {share ? (
            <LiquidGlassSurface
              colorScheme={theme.dark ? 'dark' : 'light'}
              fallbackStyle={{
                backgroundColor: tokens.cardSurface,
                borderColor: tokens.cardBorder,
              }}
              style={styles.headerCapsule}
              testID="file-preview-share-close"
            >
              <FileAction {...share} />
              <Pressable
                accessibilityLabel="关闭文件"
                accessibilityRole="button"
                onPress={onClose}
                style={({ pressed }) => [styles.capsuleDoneButton, pressed && { opacity: 0.65 }]}
                testID="file-preview-close"
              >
                <Text style={[styles.doneLabel, { color: theme.colors.onSurface }]}>完成</Text>
              </Pressable>
            </LiquidGlassSurface>
          ) : (
            <LiquidGlassButton
              accessibilityLabel="关闭文件"
              colorScheme={theme.dark ? 'dark' : 'light'}
              contentStyle={styles.doneButtonContent}
              fallbackStyle={{
                backgroundColor: tokens.cardSurface,
                borderColor: tokens.cardBorder,
              }}
              onPress={onClose}
              style={styles.doneButton}
              testID="file-preview-close"
            >
              <Text style={[styles.doneLabel, { color: theme.colors.onSurface }]}>完成</Text>
            </LiquidGlassButton>
          )}
        </View>
      </View>
    </View>
  )
}

// Mount the native effect with a nonzero scale from the first frame.
const fileMenuEntry = ZoomIn.duration(180).withInitialValues({ scale: 0.94 })

function FileTitleMenu({
  anchor,
  visible,
  onDismiss,
  centered,
  top,
  children,
}: {
  anchor: ReactElement
  visible: boolean
  onDismiss: () => void
  centered: boolean
  top: number
  children: ReactNode
}) {
  const theme = useTheme()
  const tokens = mobileTokens(theme.dark)
  const { width } = useWindowDimensions()
  const fallback = { backgroundColor: tokens.cardSurface, borderColor: tokens.cardBorder }

  if (!centered) {
    return (
      <Menu
        anchor={anchor}
        visible={visible}
        onDismiss={onDismiss}
        anchorPosition="bottom"
        style={styles.menuPosition}
        statusBarHeight={0}
        contentStyle={[styles.menu, fallback, { width: Math.min(320, width - 32) }]}
      >
        {children}
      </Menu>
    )
  }

  // The header starts at the top of the iOS sheet. Keep the title and menu
  // on the same safe-area centerline, including during the opening animation.
  return (
    <>
      {anchor}
      {visible ? (
        <Portal>
          <View
            style={StyleSheet.absoluteFill}
            accessibilityViewIsModal
            onAccessibilityEscape={onDismiss}
          >
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="关闭文件操作菜单"
              testID="file-menu-dismiss"
              style={StyleSheet.absoluteFill}
              onPress={onDismiss}
            />
            <SafeAreaView
              edges={['left', 'right', 'bottom']}
              pointerEvents="box-none"
              style={styles.menuArea}
            >
              <View pointerEvents="box-none" style={[styles.menuBounds, { marginTop: top }]}>
                <Animated.View
                  entering={fileMenuEntry}
                  style={[styles.menuAnchor, theme.dark ? styles.darkMenu : styles.lightMenu]}
                >
                  <LiquidGlassSurface
                    colorScheme={theme.dark ? 'dark' : 'light'}
                    fallbackStyle={fallback}
                    isInteractive={false}
                    style={styles.glassMenu}
                    testID="file-title-menu"
                  >
                    {children}
                  </LiquidGlassSurface>
                </Animated.View>
              </View>
            </SafeAreaView>
          </View>
        </Portal>
      ) : null}
    </>
  )
}

export function FileGlassAction({
  label,
  icon,
  testID,
  disabled,
  onPress,
  large = false,
}: FileMenuAction & { large?: boolean }) {
  const theme = useTheme()
  return (
    <LiquidGlassButton
      accessibilityLabel={label}
      colorScheme={theme.dark ? 'dark' : 'light'}
      fallbackStyle={{ backgroundColor: theme.colors.elevation.level2 }}
      style={[styles.glassAction, large && styles.largeGlassAction]}
      contentStyle={[styles.action, large && styles.largeGlassAction]}
      disabled={disabled}
      onPress={onPress}
      testID={testID}
    >
      <Ionicons
        name={icon}
        size={large ? 24 : 26}
        color={theme.colors.onSurface}
        style={disabled ? { opacity: 0.35 } : undefined}
      />
    </LiquidGlassButton>
  )
}

export function FileAction({ label, icon, testID, disabled, selected, onPress }: FileMenuAction) {
  const theme = useTheme()
  return (
    <Pressable
      accessibilityLabel={label}
      accessibilityRole="button"
      accessibilityState={{ disabled: Boolean(disabled), selected }}
      disabled={disabled}
      onPress={onPress}
      testID={testID}
      style={({ pressed }) => [
        styles.action,
        disabled && { opacity: 0.35 },
        (pressed || selected) && { backgroundColor: theme.colors.surfaceVariant },
      ]}
    >
      <Ionicons name={icon} size={24} color={theme.colors.onSurface} />
    </Pressable>
  )
}

export function FileSegments<T extends string>({
  value,
  items,
  onChange,
}: {
  value: T
  items: { value: T; label: string; testID: string }[]
  onChange: (value: T) => void
}) {
  const theme = useTheme()
  const trackBg = theme.dark ? 'rgba(118, 118, 128, 0.28)' : 'rgba(118, 118, 128, 0.14)'
  const selectedBg = theme.dark ? '#2c2c2e' : '#ffffff'
  const selectedBorder = theme.dark ? 'rgba(255, 255, 255, 0.1)' : 'rgba(0, 0, 0, 0.06)'
  const inactiveText = theme.dark ? 'rgba(255, 255, 255, 0.68)' : 'rgba(0, 0, 0, 0.62)'
  return (
    <View style={styles.segments}>
      <View pointerEvents="none" style={[styles.segmentTrack, { backgroundColor: trackBg }]} />
      {items.map(item => (
        <Pressable
          key={item.value}
          testID={item.testID}
          accessibilityRole="tab"
          accessibilityState={{ selected: value === item.value }}
          onPress={() => onChange(item.value)}
          style={styles.segment}
        >
          <View
            style={[
              styles.segmentLabel,
              value === item.value && [
                styles.segmentSelected,
                { backgroundColor: selectedBg, borderColor: selectedBorder },
              ],
            ]}
          >
            <Text
              variant="bodyMedium"
              style={{
                fontWeight: value === item.value ? '600' : '500',
                color: value === item.value ? theme.colors.onSurface : inactiveText,
              }}
            >
              {item.label}
            </Text>
          </View>
        </Pressable>
      ))}
    </View>
  )
}

export function FilePreviewModes({
  value,
  onChange,
}: {
  value: 'preview' | 'source'
  onChange: (value: 'preview' | 'source') => void
}) {
  return (
    <View style={styles.previewModes} testID="file-preview-modes">
      <FileSegments
        value={value}
        onChange={onChange}
        items={[
          { value: 'preview', label: '预览', testID: 'file-mode-preview' },
          { value: 'source', label: '源码', testID: 'file-mode-source' },
        ]}
      />
    </View>
  )
}

export function FileErrorState({
  title,
  message,
  testID,
  retryTestID,
  onRetry,
  compact = false,
}: {
  title: string
  message: string
  testID: string
  retryTestID: string
  onRetry: () => void
  compact?: boolean
}) {
  const theme = useTheme()
  return (
    <View style={[styles.error, compact && styles.compactError]} testID={testID}>
      {!compact ? (
        <View style={[styles.errorIcon, { backgroundColor: theme.colors.surfaceVariant }]}>
          <Ionicons name="document-outline" size={24} color={theme.colors.onSurfaceVariant} />
        </View>
      ) : null}
      <ErrorNotice
        error={message}
        title={title}
        testID={`${testID}-notice`}
        retryTestID={retryTestID}
        detailsTestID={`${testID}-details-toggle`}
        onRetry={onRetry}
      />
    </View>
  )
}

export function FileTextAction({
  label,
  testID,
  onPress,
  primary = false,
}: {
  label: string
  testID: string
  onPress: () => void
  primary?: boolean
}) {
  const theme = useTheme()
  const tokens = mobileTokens(theme.dark)
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      onPress={onPress}
      style={({ pressed }) => [
        styles.textAction,
        primary
          ? { backgroundColor: tokens.primaryFill }
          : { backgroundColor: tokens.compactTagBg },
        pressed && { opacity: 0.7 },
      ]}
    >
      <Text
        variant="labelMedium"
        style={{
          fontWeight: '600',
          color: primary ? tokens.primaryInk : theme.colors.onSurface,
        }}
      >
        {label}
      </Text>
    </Pressable>
  )
}

const styles = StyleSheet.create({
  headerWrapper: {
    paddingTop: 10,
  },
  grabberRow: {
    alignItems: 'center',
    paddingBottom: 2,
  },
  grabber: {
    width: 36,
    height: 4,
    borderRadius: 2,
  },
  header: {
    height: 54,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 14,
    paddingBottom: 6,
    gap: 10,
  },
  trailingActions: { minWidth: 60, alignItems: 'flex-end', justifyContent: 'center' },
  title: { flex: 1, minWidth: 0 },
  centeredTitle: { alignItems: 'center' },
  titleButton: { minHeight: 44, justifyContent: 'center' },
  titleRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  titleText: { fontWeight: '600', flexShrink: 1 },
  headerCapsule: {
    minHeight: 44,
    paddingHorizontal: 4,
    borderRadius: 22,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
  },
  capsuleDoneButton: {
    minHeight: 44,
    paddingHorizontal: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  doneButton: { height: 34, borderRadius: 17, overflow: 'hidden' },
  doneButtonContent: {
    height: 34,
    paddingHorizontal: 14,
    alignItems: 'center',
    justifyContent: 'center',
  },
  doneLabel: { fontSize: 15, fontWeight: '600', letterSpacing: -0.2 },
  glassAction: { width: 44, height: 44, borderRadius: 22 },
  largeGlassAction: { width: 48, height: 48, borderRadius: 24 },
  action: {
    minWidth: 44,
    minHeight: 44,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center',
  },
  menuArea: { flex: 1 },
  menuBounds: { flex: 1, alignItems: 'center', marginHorizontal: 16, marginBottom: 16 },
  menuAnchor: {
    width: '100%',
    maxWidth: 320,
    flexShrink: 1,
    transformOrigin: 'center top',
    borderRadius: 18,
    shadowColor: '#000000',
    shadowRadius: 16,
    shadowOffset: { width: 0, height: 6 },
  },
  // Keep labels legible even when UIKit has not drawn the glass backdrop.
  lightMenu: { backgroundColor: 'rgba(255, 255, 255, 0.92)', shadowOpacity: 0.14 },
  darkMenu: { backgroundColor: 'rgba(23, 24, 28, 0.92)', shadowOpacity: 0.45 },
  glassMenu: { borderRadius: 18, overflow: 'hidden', paddingVertical: 4, flexShrink: 1 },
  menuPosition: { left: 16, right: 16, alignItems: 'center' },
  menu: { borderRadius: 16, borderWidth: StyleSheet.hairlineWidth, paddingVertical: 4 },
  menuItem: { minHeight: 44, borderRadius: 10, marginHorizontal: 4, maxWidth: '100%' },
  menuLabel: { flex: 1, minWidth: 0, maxWidth: '100%' },
  metadata: { paddingHorizontal: 16, paddingVertical: 12, gap: 4 },
  previewModes: { alignSelf: 'center', width: 200, maxWidth: '100%', paddingBottom: 8 },
  segments: { flexDirection: 'row', position: 'relative' },
  segmentTrack: { position: 'absolute', top: 6, bottom: 6, left: 0, right: 0, borderRadius: 22 },
  segment: { flex: 1, minWidth: 64, minHeight: 44, paddingHorizontal: 3, paddingVertical: 8 },
  segmentLabel: {
    flex: 1,
    borderRadius: 20,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 12,
  },
  segmentSelected: {
    borderWidth: StyleSheet.hairlineWidth,
    shadowColor: '#000000',
    shadowOpacity: 0.12,
    shadowRadius: 4,
    shadowOffset: { width: 0, height: 1.5 },
    elevation: 2,
  },
  error: { width: '100%', alignItems: 'center', padding: 24, gap: 12 },
  compactError: { paddingHorizontal: 16, paddingVertical: 12, gap: 4 },
  errorIcon: {
    width: 48,
    height: 48,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 4,
  },
  textAction: {
    minWidth: 44,
    minHeight: 44,
    paddingHorizontal: 16,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
})
