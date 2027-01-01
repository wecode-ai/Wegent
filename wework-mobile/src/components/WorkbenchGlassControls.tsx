import {
  DRAWER_DOCK_HEIGHT,
  DRAWER_DOCK_HORIZONTAL_INSET,
  DRAWER_HEADER_BUTTON_SIZE,
} from '@/domain/drawerLayout'
import { useContext, type ReactNode } from 'react'
import { StyleSheet, View } from 'react-native'
import { Text, useTheme } from 'react-native-paper'
import { LiquidGlassButton, LiquidGlassSurface } from './LiquidGlass'
import { WorkbenchDockCoveredContext } from './workspaceContext'

interface GlassControlProps {
  children: ReactNode
  label?: string
  onPress?: () => void
  disabled?: boolean
  testID?: string
}

export function WorkbenchGlassButton(props: GlassControlProps & { size?: number }) {
  const size = props.size ?? DRAWER_HEADER_BUTTON_SIZE
  return (
    <WorkbenchGlassControl
      {...props}
      shape={{ width: size, height: size, borderRadius: size / 2 }}
      contentStyle={styles.round}
    />
  )
}

export function WorkbenchGlassTitle({
  title,
  leading,
  ...props
}: Omit<GlassControlProps, 'children'> & { title: string; leading: ReactNode }) {
  const { colors } = useTheme()

  return (
    <WorkbenchGlassControl {...props} shape={styles.title} contentStyle={styles.titleContent}>
      {leading}
      <Text numberOfLines={1} style={[styles.titleText, { color: colors.onSurface }]}>
        {title}
      </Text>
    </WorkbenchGlassControl>
  )
}

export function WorkbenchDockRow({ bottom, children }: { bottom?: number; children: ReactNode }) {
  // Native glass draws a rim outside its bounds. Keep layout stable while the picker covers it.
  const covered = useContext(WorkbenchDockCoveredContext)
  return (
    <View
      style={[
        styles.dockRow,
        bottom === undefined ? styles.inlineDock : [styles.floatingDock, { bottom }],
        covered && styles.coveredDock,
      ]}
    >
      {children}
    </View>
  )
}

export function WorkbenchGlassDock({
  leading,
  trailing,
  placeholder,
  centered,
  ...props
}: Omit<GlassControlProps, 'children'> & {
  leading: ReactNode
  trailing?: ReactNode
  placeholder: string
  centered?: boolean
}) {
  const { colors } = useTheme()

  return (
    <WorkbenchGlassControl {...props} shape={styles.dock} contentStyle={styles.dockContent}>
      {leading}
      <Text
        style={[
          styles.placeholder,
          { color: colors.onSurfaceVariant },
          centered && styles.centered,
        ]}
      >
        {placeholder}
      </Text>
      {trailing}
    </WorkbenchGlassControl>
  )
}

function WorkbenchGlassControl({
  children,
  label,
  onPress,
  disabled,
  testID,
  shape,
  contentStyle,
}: GlassControlProps & {
  shape: React.ComponentProps<typeof LiquidGlassSurface>['style']
  contentStyle: React.ComponentProps<typeof LiquidGlassButton>['contentStyle']
}) {
  const { dark, colors } = useTheme()
  const colorScheme = dark ? 'dark' : 'light'
  const fallbackStyle = { backgroundColor: colors.surface, borderColor: colors.outlineVariant }

  if (onPress) {
    return (
      <LiquidGlassButton
        accessibilityLabel={label}
        colorScheme={colorScheme}
        contentStyle={contentStyle}
        disabled={disabled}
        fallbackStyle={fallbackStyle}
        onPress={onPress}
        style={shape}
        testID={testID}
      >
        {children}
      </LiquidGlassButton>
    )
  }

  return (
    <LiquidGlassSurface
      colorScheme={colorScheme}
      fallbackStyle={fallbackStyle}
      isInteractive={false}
      style={shape}
      testID={testID}
    >
      <View style={contentStyle}>{children}</View>
    </LiquidGlassSurface>
  )
}

export function WorkbenchMenuGlyph() {
  const { colors } = useTheme()
  const line = { backgroundColor: colors.onBackground }
  return (
    <View style={styles.menuGlyph}>
      <View style={[styles.menuLine, styles.longMenuLine, line]} />
      <View style={[styles.menuLine, line]} />
    </View>
  )
}

const styles = StyleSheet.create({
  round: { width: '100%', height: '100%', alignItems: 'center', justifyContent: 'center' },
  title: { flexShrink: 1, minWidth: 0, borderRadius: DRAWER_HEADER_BUTTON_SIZE / 2 },
  titleContent: {
    minHeight: DRAWER_HEADER_BUTTON_SIZE,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
  },
  titleText: { fontSize: 16, fontWeight: '600', flexShrink: 1 },
  dockRow: { flexDirection: 'row', alignItems: 'center', gap: 8, height: DRAWER_DOCK_HEIGHT },
  floatingDock: {
    position: 'absolute',
    left: DRAWER_DOCK_HORIZONTAL_INSET,
    right: DRAWER_DOCK_HORIZONTAL_INSET,
  },
  inlineDock: { marginTop: 'auto', paddingHorizontal: DRAWER_DOCK_HORIZONTAL_INSET },
  coveredDock: { opacity: 0 },
  dock: { width: '100%', height: DRAWER_DOCK_HEIGHT, borderRadius: DRAWER_DOCK_HEIGHT / 2 },
  dockContent: {
    minHeight: DRAWER_DOCK_HEIGHT,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 14,
  },
  placeholder: { fontSize: 17, flex: 1 },
  centered: { textAlign: 'center' },
  menuGlyph: { width: 22, gap: 7, alignItems: 'flex-start' },
  menuLine: { width: 14, height: 2, borderRadius: 2 },
  longMenuLine: { width: 22 },
})
