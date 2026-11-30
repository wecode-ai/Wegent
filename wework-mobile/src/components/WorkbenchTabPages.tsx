import discussionImage from '../../assets/assistant-preview/discussion.png'
import requirementsImage from '../../assets/assistant-preview/requirements.png'
import critiqueImage from '../../assets/assistant-preview/critique.png'
import teamImage from '../../assets/assistant-preview/team.png'
import protoImage from '../../assets/assistant-preview/proto.png'
import landingImage from '../../assets/assistant-preview/landing.png'
import primaryImage from '../../assets/assistant-preview/primary.png'
import {
  DRAWER_DOCK_HEIGHT,
  DRAWER_DOCK_HORIZONTAL_INSET,
  DRAWER_EDGE_INSET,
  DRAWER_HEADER_BUTTON_SIZE,
  DRAWER_HEADER_HEIGHT,
  DRAWER_HEADER_HORIZONTAL_INSET,
  drawerTopPadding,
} from '@/domain/drawerLayout'
import Ionicons from '@expo/vector-icons/Ionicons'
import { useState, type ComponentProps } from 'react'
import { Image, Platform, ScrollView, StyleSheet, View } from 'react-native'
import { Text, useTheme } from 'react-native-paper'
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context'
import {
  WorkbenchGlassButton,
  WorkbenchGlassDock,
  WorkbenchMenuGlyph,
} from './WorkbenchGlassControls'
import { WorkbenchTabContent } from './WorkbenchTabContent'
import { WorkbenchSidebar } from './WorkbenchSidebar'

const assistantPreview = [
  {
    title: '想法收束',
    detail: '。',
    date: '星期三',
    avatar: discussionImage,
  },
  {
    title: '需求官',
    detail: '你好。想法经过质询、核心收束之后，我…',
    date: '11月19日',
    avatar: requirementsImage,
  },
  {
    title: '质询',
    detail: '你好。把要质询的想法放过来，主张写…',
    date: '11月19日',
    avatar: critiqueImage,
    unread: true,
  },
  {
    title: '智囊团',
    detail: '「其他人类员工都是用来兜底的」，这句…',
    date: '11月19日',
    avatar: teamImage,
  },
  {
    title: 'Proto Bot',
    detail: '你在用下面哪些？',
    date: '11月18日',
    avatar: protoImage,
    unread: true,
  },
  {
    title: 'Landing Page Critic',
    detail: '还要安装哪些工具吗？',
    date: '11月18日',
    avatar: landingImage,
  },
]

type IconName = ComponentProps<typeof Ionicons>['name']
type SidebarProps = Pick<
  ComponentProps<typeof WorkbenchSidebar>,
  'failures' | 'onRetryFailure' | 'onSettings' | 'userLabel'
>

export function WorkbenchAssistantScreen({
  userLabel,
  bottomDockOffset,
}: {
  userLabel: string
  bottomDockOffset?: number
}) {
  const aligned = bottomDockOffset !== undefined
  const insets = useSafeAreaInsets()
  const floatingTop = aligned
    ? drawerTopPadding(insets.top) + (DRAWER_HEADER_HEIGHT - DRAWER_HEADER_BUTTON_SIZE) / 2
    : undefined
  const { dark, colors } = useTheme()

  return (
    <SafeAreaView
      edges={aligned ? ['left', 'right'] : ['top', 'left', 'right']}
      style={styles.page}
      testID="workbench-assistant"
    >
      <WorkbenchPageControls floatingTop={floatingTop}>
        <RoundControl label="个人资料">
          <Text style={[styles.initials, { color: colors.onSurfaceVariant }]}>
            {userLabel.trim().slice(0, 2).toUpperCase() || 'W'}
          </Text>
        </RoundControl>
        <RoundControl icon="add" label="新建助理会话" />
      </WorkbenchPageControls>
      <WorkbenchTabContent>
        <ScrollView
          contentContainerStyle={[
            styles.assistantContent,
            aligned && {
              paddingTop: insets.top,
              paddingBottom: bottomDockOffset + DRAWER_DOCK_HEIGHT + DRAWER_EDGE_INSET,
            },
          ]}
        >
          <View style={styles.profile}>
            <Image accessible={false} source={primaryImage} style={styles.profileAvatar} />
            <Text style={styles.profileName}>Jamie</Text>
          </View>
          {assistantPreview.map(item => (
            <View key={item.title} style={styles.assistantRow}>
              <Image accessible={false} source={item.avatar} style={styles.rowAvatar} />
              <View style={styles.rowBody}>
                <View style={styles.rowLine}>
                  <Text numberOfLines={1} style={styles.rowTitle}>
                    {item.title}
                  </Text>
                  <Text
                    style={[styles.rowDate, { color: dark ? '#616165' : colors.onSurfaceVariant }]}
                  >
                    {item.date}
                  </Text>
                </View>
                <View style={styles.rowLine}>
                  <Text
                    numberOfLines={1}
                    style={[styles.rowDetail, { color: colors.onSurfaceVariant }]}
                  >
                    {item.detail}
                  </Text>
                  {item.unread ? <View style={styles.unreadDot} /> : null}
                </View>
              </View>
            </View>
          ))}
        </ScrollView>
      </WorkbenchTabContent>
      <View
        pointerEvents="none"
        style={[
          styles.unreadBadge,
          aligned && { bottom: bottomDockOffset + DRAWER_DOCK_HEIGHT + 44 },
        ]}
      >
        <Text style={styles.unreadLabel}>5 个未读</Text>
        <Ionicons name="chevron-down" size={16} color="#fff" />
      </View>
      <View
        style={aligned ? [styles.alignedDock, { bottom: bottomDockOffset }] : styles.assistantDock}
      >
        {aligned ? null : <RoundControl icon="grid-outline" label="助理团队" />}
        <View style={styles.searchSlot}>
          <SearchPreview accessory={aligned ? 'grid-outline' : undefined} />
        </View>
      </View>
    </SafeAreaView>
  )
}

export function WorkbenchAppsScreen({
  bottomDockOffset,
  ...props
}: SidebarProps & { bottomDockOffset?: number }) {
  const aligned = bottomDockOffset !== undefined
  const insets = useSafeAreaInsets()
  const floatingTop = aligned
    ? drawerTopPadding(insets.top) + (DRAWER_HEADER_HEIGHT - DRAWER_HEADER_BUTTON_SIZE) / 2
    : undefined
  const { colors, dark } = useTheme()
  const [sidebarVisible, setSidebarVisible] = useState(false)

  return (
    <SafeAreaView
      edges={aligned ? ['left', 'right'] : ['top', 'left', 'right']}
      style={[styles.page, { backgroundColor: colors.background }]}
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
      <WorkbenchTabContent>
        <ScrollView
          contentContainerStyle={[
            styles.appGrid,
            floatingTop !== undefined && {
              paddingTop: floatingTop + DRAWER_HEADER_BUTTON_SIZE + DRAWER_EDGE_INSET,
            },
            aligned && { paddingBottom: bottomDockOffset + DRAWER_DOCK_HEIGHT + DRAWER_EDGE_INSET },
          ]}
        >
          <View style={styles.appColumn}>
            <View
              style={[
                styles.appTile,
                { backgroundColor: dark ? '#212121' : colors.surfaceVariant },
              ]}
              testID="workbench-app-meeting-recording"
            >
              <Text style={styles.appName}>会议录音</Text>
              <View style={styles.appIcon}>
                <Ionicons name="mic" size={17} color="#fff" />
              </View>
            </View>
          </View>
        </ScrollView>
      </WorkbenchTabContent>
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
  initials: { fontSize: 16, fontWeight: '700' },
  assistantContent: { paddingHorizontal: 22, paddingBottom: 24 },
  profile: { alignItems: 'center', paddingTop: 31, paddingBottom: 23, gap: 9 },
  profileAvatar: { width: 96, height: 96 },
  profileName: { fontSize: 14 },
  assistantRow: { flexDirection: 'row', minHeight: 83, alignItems: 'center', gap: 15 },
  rowAvatar: { width: 50, height: 50 },
  rowBody: { flex: 1, gap: 3 },
  rowLine: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  rowTitle: { flex: 1, fontSize: 17, fontWeight: '500' },
  rowDate: { fontSize: 13 },
  rowDetail: { flex: 1, fontSize: 15 },
  unreadDot: { width: 10, height: 10, borderRadius: 5, backgroundColor: '#0875df' },
  unreadBadge: {
    position: 'absolute',
    bottom: 94,
    alignSelf: 'center',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 14,
    minHeight: 38,
    borderRadius: 19,
    backgroundColor: '#126dc8',
  },
  unreadLabel: { color: '#fff', fontSize: 15, fontWeight: '500' },
  appGrid: { flexDirection: 'row', paddingHorizontal: 16 },
  appColumn: { width: '50%', paddingRight: 8 },
  appTile: {
    minHeight: 122,
    borderRadius: 25,
    padding: 21,
    justifyContent: 'space-between',
    gap: 16,
  },
  appName: { fontSize: 17, fontWeight: '500' },
  appIcon: {
    width: 24,
    height: 24,
    borderRadius: 8,
    backgroundColor: '#fa536b',
    alignItems: 'center',
    justifyContent: 'center',
  },
  alignedDock: {
    position: 'absolute',
    left: DRAWER_DOCK_HORIZONTAL_INSET,
    right: DRAWER_DOCK_HORIZONTAL_INSET,
    height: DRAWER_DOCK_HEIGHT,
    flexDirection: 'row',
  },
  appDock: { flexDirection: 'row', paddingHorizontal: 16 },
  assistantDock: { flexDirection: 'row', gap: 12, paddingHorizontal: 28 },
  searchSlot: { flex: 1 },
})
