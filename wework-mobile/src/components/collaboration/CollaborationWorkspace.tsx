import { InterfaceIcon } from '../InterfaceIcon'
import { useIsFocused } from '@react-navigation/native'
import { createNativeStackNavigator } from '@react-navigation/native-stack'
import { useMemo, useState, useEffect } from 'react'
import { Keyboard, Platform, Pressable, View } from 'react-native'
import { Text } from 'react-native-paper'
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context'
import { useKeyboardState } from 'react-native-keyboard-controller'
import type { Collaboration, Project } from '@/services/collaboration'
import { FloatingTabBar, floatingTabLayout } from '../FloatingTabBar'
import { LiquidGlassSurface } from '../LiquidGlass'
import { WorkbenchGlassButton, WorkbenchMenuGlyph } from '../WorkbenchGlassControls'
import { useDrawer, useWorkspace } from '../workspaceContext'
import {
  Context,
  type CollaborationProps,
  type Routes,
  type Screen,
  useCollaboration,
  useResource,
} from './context'
import { Action, ResourceState, styles, usePalette } from './controls'
import { SearchField } from './FormControls'
import { MyWork, ProjectPage, Projects } from './MyWork'
import { Agents } from './Agents'
import { Compose } from './Compose'
import { Detail } from './Detail'
import { usePendingQueue } from '../pending/context'
import { PendingOverview, PendingDetailScreen } from '../pending/PendingScreens'
import { CollaborationViewport } from './CollaborationViewport'

const Stack = createNativeStackNavigator<Routes>()
const tabs = [
  { id: 'work', label: '我的工作', icon: 'briefcase', inactive: 'briefcase-outline' },
  { id: 'projects', label: '项目', icon: 'layers', inactive: 'layers-outline' },
  { id: 'agents', label: '智能体', icon: 'sparkles', inactive: 'sparkles-outline' },
] as const
type TabItem = (typeof tabs)[number]
type Tab = TabItem['id']
export default function CollaborationWorkspace(
  props: CollaborationProps & { service: Collaboration }
) {
  const { service } = props
  const queue = usePendingQueue()
  const active = useWorkspace()?.active
  const [catalog, setCatalog] = useState(active === 'collaboration')
  if (active === 'collaboration' && !catalog) setCatalog(true)
  const cloud = useResource(service.cloudProjects, catalog && !!service.personal)
  const local = useResource(service.localProjects, catalog && service.hasPhone)
  const projects = useMemo<Project[]>(
    () => [...(local.data ?? []), ...(cloud.data ?? [])],
    [local.data, cloud.data]
  )
  const events = useMemo(() => {
    type Listener = Parameters<NonNullable<React.ContextType<typeof Context>>['onChange']>[0]
    const listeners = new Set<Listener>()
    return {
      changed: (...args: Parameters<Listener>) => listeners.forEach(fn => fn(...args)),
      onChange: (fn: Listener) => {
        listeners.add(fn)
        return () => {
          listeners.delete(fn)
        }
      },
    }
  }, [])
  useEffect(
    () =>
      events.onChange(target =>
        queue.updateIssue(target.project?.project_store === 'local' ? 'local' : 'backend')
      ),
    [events, queue]
  )
  const { colors, accent } = usePalette()
  return (
    <Context.Provider value={{ ...props, service, projects, ...events }}>
      <Stack.Navigator
        screenLayout={({ route, children }) =>
          route.name === 'issue' ? (
            children
          ) : (
            <CollaborationViewport screen={route.name}>{children}</CollaborationViewport>
          )
        }
        screenOptions={{
          keyboardHandlingEnabled: true,
          headerTintColor: accent,
          gestureEnabled: true,
          headerTransparent: Platform.OS === 'ios',
          headerStyle: Platform.OS === 'ios' ? undefined : { backgroundColor: colors.background },
          headerTitleStyle: { color: colors.onBackground },
          headerBackButtonDisplayMode: 'minimal',
          headerShadowVisible: false,
          contentStyle: { backgroundColor: colors.background },
        }}
      >
        <Stack.Screen
          name="overview"
          component={WorkspaceOverview}
          options={{ headerShown: false }}
        />
        <Stack.Screen
          name="pendingDetail"
          component={PendingDetailScreen}
          options={({ route }) => ({
            title: route.params.history ? '处理记录' : '待办详情',
            headerTransparent: false,
            headerStyle: { backgroundColor: colors.background },
          })}
        />
        <Stack.Screen
          name="project"
          component={ProjectPage}
          options={({ route }) => ({ title: route.params.project.name })}
        />
        <Stack.Screen name="issue" component={Detail} options={{ title: '事项详情' }} />
        <Stack.Screen
          name="compose"
          component={Compose}
          options={{ title: '新建事项', presentation: 'modal' }}
        />
      </Stack.Navigator>
    </Context.Provider>
  )
}

function WorkspaceOverview(props: Screen<'overview'>) {
  const active = useWorkspace()?.active
  const [visited, setVisited] = useState(active === 'collaboration')
  if (active === 'collaboration' && !visited) setVisited(true)
  return (
    <>
      {visited && (
        <View style={{ flex: 1, display: active === 'collaboration' ? 'flex' : 'none' }}>
          <Overview {...props} />
        </View>
      )}
      {active === 'pending' && <PendingOverview {...props} />}
    </>
  )
}

function Overview({ navigation }: Screen<'overview'>) {
  const { service, onLogin } = useCollaboration()
  const drawer = useDrawer()
  const [search, setSearch] = useState(false)
  const [query, setQuery] = useState('')
  const [tab, setTab] = useState<Tab>('work')
  const [showProjects, setShowProjects] = useState(false)
  const [showAgents, setShowAgents] = useState(false)
  const { top, bottom } = useSafeAreaInsets()
  const focused = useIsFocused()
  const keyboardVisible = useKeyboardState(s => s.isVisible)
  const keyboard = focused && search && keyboardVisible
  const { colors, dark } = usePalette()
  const layout = floatingTabLayout(bottom, true)
  const bottomInset = (page: Tab) =>
    Platform.OS === 'ios' && !(page === tab && keyboard) ? layout.contentInset : 0
  const cloud = useResource(service.cloudProjects, !!service.personal)
  const local = useResource(service.localProjects, service.hasPhone)
  function select(key: Tab) {
    if (key === tab) return
    Keyboard.dismiss()
    setSearch(false)
    setQuery('')
    if (key === 'projects') setShowProjects(true)
    if (key === 'agents') setShowAgents(true)
    setTab(key)
  }
  const toolbar = (
    <View pointerEvents="box-none" style={{ paddingTop: top }}>
      <View
        pointerEvents="box-none"
        style={[styles.row, { paddingHorizontal: 16, paddingVertical: 8 }]}
      >
        <WorkbenchGlassButton label="打开侧边栏" onPress={drawer?.open} testID="collab-menu">
          <WorkbenchMenuGlyph />
        </WorkbenchGlassButton>
        <Text accessibilityRole="header" style={[styles.title, styles.fill]}>
          协作
        </Text>
        <WorkbenchGlassButton
          label={search ? '关闭搜索' : '搜索'}
          testID="collab-search"
          onPress={() => {
            setSearch(!search)
            setQuery('')
          }}
        >
          <InterfaceIcon name={search ? 'close' : 'search'} size={23} color={colors.onBackground} />
        </WorkbenchGlassButton>
        <WorkbenchGlassButton
          label="新建事项"
          testID="collab-new"
          onPress={() => navigation.navigate('compose')}
        >
          <InterfaceIcon name="add" size={23} color={colors.onBackground} />
        </WorkbenchGlassButton>
      </View>
      {search && (
        <View style={{ marginHorizontal: 16, marginVertical: 4 }}>
          <SearchField
            testID="collab-search-input"
            autoFocus
            value={query}
            onChangeText={setQuery}
            placeholder={
              tab === 'work'
                ? '搜索当前列表中已加载的事项'
                : tab === 'projects'
                  ? '搜索项目'
                  : '搜索智能体'
            }
          />
        </View>
      )}
      {tab !== 'agents' && (
        <View style={{ paddingHorizontal: 16 }}>
          {cloud.status === 'error' && (
            <ResourceState state={cloud} retry={service.cloudProjects.reload} id="cloud-projects" />
          )}
          {local.status === 'error' && (
            <ResourceState state={local} retry={service.localProjects.reload} id="local-projects" />
          )}
          {!service.personal && (
            <Action id="sign-in" label="登录后查看云端协作" onPress={onLogin} />
          )}
        </View>
      )}
    </View>
  )
  return (
    <SafeAreaView
      edges={['left', 'right']}
      style={[styles.page, { backgroundColor: colors.background }]}
    >
      <View style={{ flex: 1, display: tab === 'work' ? 'flex' : 'none' }}>
        <MyWork
          toolbar={tab === 'work' ? toolbar : null}
          bottomInset={bottomInset('work')}
          navigation={navigation}
          query={tab === 'work' ? query : ''}
          catalogPending={[cloud, local].some(s => s.status === 'loading')}
          catalogError={[cloud, local].some(s => s.status === 'error')}
        />
      </View>
      {showProjects && (
        <View style={{ flex: 1, display: tab === 'projects' ? 'flex' : 'none' }}>
          <Projects
            toolbar={tab === 'projects' ? toolbar : null}
            bottomInset={bottomInset('projects')}
            navigation={navigation}
            query={tab === 'projects' ? query : ''}
          />
        </View>
      )}
      {showAgents && (
        <View style={{ flex: 1, display: tab === 'agents' ? 'flex' : 'none' }}>
          <Agents
            toolbar={tab === 'agents' ? toolbar : null}
            bottomInset={bottomInset('agents')}
            navigation={navigation}
            query={tab === 'agents' ? query : ''}
          />
        </View>
      )}
      {!keyboard &&
        (Platform.OS === 'ios' ? (
          <FloatingTabBar
            layout={layout}
            items={tabs}
            selected={tabs.findIndex(item => item.id === tab)}
            testIDPrefix="collab-tab"
            onSelect={item => select(item.id)}
            renderItem={(item, active) => <TabLabel item={item} active={active} />}
          />
        ) : (
          <LiquidGlassSurface
            colorScheme={dark ? 'dark' : 'light'}
            style={{
              alignSelf: 'center',
              borderRadius: 36,
              marginBottom: layout.bottom,
              marginTop: 4,
            }}
            fallbackStyle={{ backgroundColor: colors.surface, borderColor: colors.outlineVariant }}
          >
            <View accessibilityRole="tablist" style={[styles.row, { gap: 1, padding: 6 }]}>
              {tabs.map(item => (
                <Pressable
                  accessibilityRole="tab"
                  accessibilityState={{ selected: item.id === tab }}
                  testID={'collab-tab-' + item.id}
                  key={item.id}
                  onPress={() => select(item.id)}
                  style={{
                    width: 88,
                    minHeight: 52,
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: 2,
                    borderRadius: 27,
                    backgroundColor:
                      item.id === tab ? (dark ? '#203652' : '#ebf3ff') : 'transparent',
                  }}
                >
                  <TabLabel item={item} active={item.id === tab} />
                </Pressable>
              ))}
            </View>
          </LiquidGlassSurface>
        ))}
    </SafeAreaView>
  )
}

function TabLabel({ item, active }: { item: TabItem; active: boolean }) {
  const { accent, sub } = usePalette()
  const color = active ? accent : sub
  return (
    <>
      <InterfaceIcon name={active ? item.icon : item.inactive} size={21} color={color} />
      <Text maxFontSizeMultiplier={1.6} style={{ fontSize: 12, color, fontWeight: '500' }}>
        {item.label}
      </Text>
    </>
  )
}
