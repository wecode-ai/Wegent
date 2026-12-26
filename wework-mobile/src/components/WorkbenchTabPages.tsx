import {
  DRAWER_DOCK_HEIGHT,
  DRAWER_DOCK_HORIZONTAL_INSET,
  DRAWER_HEADER_BUTTON_SIZE,
  DRAWER_HEADER_HEIGHT,
  DRAWER_HEADER_HORIZONTAL_INSET,
  drawerTopPadding,
} from '@/domain/drawerLayout'
import Ionicons from '@expo/vector-icons/Ionicons'
import { useState, type ComponentProps } from 'react'
import { Platform, StyleSheet, View } from 'react-native'
import { useTheme } from 'react-native-paper'
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context'
import { mobileTokens } from '@/mobileTokens'
import {
  WorkbenchGlassButton,
  WorkbenchGlassDock,
  WorkbenchMenuGlyph,
} from './WorkbenchGlassControls'
import { WorkbenchSidebar } from './WorkbenchSidebar'

type IconName = ComponentProps<typeof Ionicons>['name']
type SidebarProps = Pick<
  ComponentProps<typeof WorkbenchSidebar>,
  'failures' | 'onRetryFailure' | 'onSettings' | 'userLabel'
>

export function WorkbenchAppsScreen({
  bottomDockOffset,
  ...props
}: SidebarProps & { bottomDockOffset?: number }) {
  const aligned = bottomDockOffset !== undefined
  const insets = useSafeAreaInsets()
  const floatingTop = aligned
    ? drawerTopPadding(insets.top) + (DRAWER_HEADER_HEIGHT - DRAWER_HEADER_BUTTON_SIZE) / 2
    : undefined
  const { dark } = useTheme()
  const tokens = mobileTokens(dark)
  const [sidebarVisible, setSidebarVisible] = useState(false)

  return (
    <SafeAreaView
      edges={aligned ? ['left', 'right'] : ['top', 'left', 'right']}
      style={[styles.page, { backgroundColor: tokens.canvasMist }]}
      testID="workbench-apps"
    >
      <WorkbenchPageControls floatingTop={floatingTop}>
        <RoundControl
          icon={aligned ? undefined : 'menu-outline'}
          label="打开侧边栏"
          onPress={() => setSidebarVisible(true)}
          testID="workbench-apps-menu"
        >
          <WorkbenchMenuGlyph />
        </RoundControl>
        <RoundControl
          icon="settings-outline"
          label="设置"
          onPress={props.onSettings}
          testID="workbench-apps-settings"
        />
      </WorkbenchPageControls>
      <WorkbenchSidebar
        {...props}
        visible={sidebarVisible}
        onDismiss={() => setSidebarVisible(false)}
        onSettings={() => {
          setSidebarVisible(false)
          props.onSettings()
        }}
      />
      <View style={aligned ? [styles.alignedDock, { bottom: bottomDockOffset }] : styles.appDock}>
        <SearchPreview accessory="mic-outline" centered />
      </View>
    </SafeAreaView>
  )
}

function WorkbenchPageControls({
  floatingTop,
  children,
}: {
  floatingTop?: number
  children: React.ReactNode
}) {
  if (floatingTop === undefined) return <View style={styles.header}>{children}</View>

  return (
    <View pointerEvents="box-none" style={[styles.floatingHeader, { top: floatingTop }]}>
      {children}
    </View>
  )
}

function RoundControl({
  icon,
  ...props
}: Omit<ComponentProps<typeof WorkbenchGlassButton>, 'children'> & {
  icon?: IconName
  children?: React.ReactNode
}) {
  const { colors } = useTheme()
  return (
    <WorkbenchGlassButton {...props} size={roundControlSize}>
      {icon ? <Ionicons name={icon} size={27} color={colors.onBackground} /> : props.children}
    </WorkbenchGlassButton>
  )
}

function SearchPreview({ accessory, centered }: { accessory?: IconName; centered?: boolean }) {
  const { colors } = useTheme()
  return (
    <WorkbenchGlassDock
      placeholder="搜索"
      centered={centered}
      leading={<Ionicons name="search-outline" size={26} color={colors.onBackground} />}
      trailing={
        accessory ? <Ionicons name={accessory} size={24} color={colors.onBackground} /> : null
      }
    />
  )
}

const roundControlSize = Platform.OS === 'ios' ? DRAWER_HEADER_BUTTON_SIZE : 46

const styles = StyleSheet.create({
  page: { flex: 1 },
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingTop: 8,
    paddingBottom: 16,
  },
  floatingHeader: {
    position: 'absolute',
    left: DRAWER_HEADER_HORIZONTAL_INSET,
    right: DRAWER_HEADER_HORIZONTAL_INSET,
    zIndex: 1,
    flexDirection: 'row',
    justifyContent: 'space-between',
  },
  alignedDock: {
    position: 'absolute',
    left: DRAWER_DOCK_HORIZONTAL_INSET,
    right: DRAWER_DOCK_HORIZONTAL_INSET,
    height: DRAWER_DOCK_HEIGHT,
    flexDirection: 'row',
  },
  appDock: { marginTop: 'auto', flexDirection: 'row', paddingHorizontal: 16 },
})
