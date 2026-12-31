import {
  lazy,
  memo,
  Suspense,
  useMemo,
  useState,
  useCallback,
  useLayoutEffect,
  useRef,
  type ReactNode,
} from 'react'
import { ActivityIndicator, Keyboard, View } from 'react-native'
import type { MobileRuntimeState } from '@/hooks/useMobileRuntime'
import { WorkbenchDrawer } from './WorkbenchDrawer'
import { SidebarQuota } from './SidebarQuota'
import { WorkspaceContext, type WorkspaceName } from './workspaceContext'
import type { CollaborationProps } from './collaboration/context'

const Workspaces = memo(lazy(() => import('./pending/Workspaces')))

export function WorkbenchWorkspace({
  children,
  accountScope,
  devicePinScope,
  runtime,
  userId,
  userLabel,
  phone,
  onSettings,
  onLogin,
  openTask,
}: CollaborationProps & {
  accountScope: string
  devicePinScope: string
  children: ReactNode
  runtime: import('@/services/pendingQueue').PendingRuntime &
    Pick<
      MobileRuntimeState,
      | 'failures'
      | 'retryFailure'
      | 'cloudConnected'
      | 'selectDevice'
      | 'selectAllDevices'
      | 'selectedDeviceId'
      | 'allDevicesSelected'
      | 'refreshDevices'
    >
  onSettings: () => void
}) {
  const [active, setActive] = useState<WorkspaceName>('home')
  const [opened, setOpened] = useState({ scope: accountScope, version: 0 })
  const onOpen = useCallback(
    () => setOpened(prev => ({ scope: accountScope, version: prev.version + 1 })),
    [accountScope]
  )
  const [visited, setVisited] = useState<string>()
  if (visited && visited !== accountScope) setVisited(undefined)
  const [badge, setBadge] = useState({ scope: accountScope, count: '' })
  const {
    api,
    devices,
    failures,
    retryFailure,
    cloudModels,
    captureReceipt,
    subscribeRevocations,
    cloudConnected,
    pendingSignals,
    taskRunningByKey,
    issueTasks,
  } = runtime
  const summary = useMemo(
    () => ({
      api,
      devices,
      cloudModels,
      captureReceipt,
      subscribeRevocations,
      cloudConnected,
      pendingSignals,
      taskRunningByKey,
      issueTasks,
    }),
    [
      api,
      devices,
      cloudModels,
      captureReceipt,
      subscribeRevocations,
      cloudConnected,
      pendingSignals,
      taskRunningByKey,
      issueTasks,
    ]
  )
  const [pendingBadge, setPendingBadge] = useState({ scope: accountScope, count: '' })
  const setPendingCount = useCallback(
    (count: string) =>
      setPendingBadge(old =>
        old.scope === accountScope && old.count === count ? old : { scope: accountScope, count }
      ),
    [accountScope]
  )
  const actions = useRef({ onSettings, onLogin, openTask })
  useLayoutEffect(() => {
    actions.current = { onSettings, onLogin, openTask }
  }, [onSettings, onLogin, openTask])
  const handlers = useMemo(
    () => ({
      onSettings: () => actions.current.onSettings(),
      onLogin: () => actions.current.onLogin(),
      openTask: (item: Parameters<typeof openTask>[0]) => actions.current.openTask(item),
    }),
    []
  )
  const select = useCallback(
    (next: WorkspaceName) => {
      Keyboard.dismiss()
      if (next !== 'home' || active !== 'home') setVisited(accountScope)
      setActive(next)
    },
    [accountScope, active]
  )
  const setCount = useCallback(
    (count: string) =>
      setBadge(old =>
        old.scope === accountScope && old.count === count ? old : { scope: accountScope, count }
      ),
    [accountScope]
  )
  const context = useMemo(
    () => ({
      active,
      pendingCount: pendingBadge.scope === accountScope ? pendingBadge.count : '',
      select,
      count: badge.scope === accountScope ? badge.count : '',
      setCount,
    }),
    [active, select, badge, accountScope, setCount, pendingBadge]
  )
  return (
    <WorkspaceContext.Provider value={context}>
      <WorkbenchDrawer
        quota={<SidebarQuota api={cloudConnected && userId ? api : null} phone={phone} />}
        onOpen={onOpen}
        accountScope={accountScope}
        devicePinScope={devicePinScope}
        devices={runtime.cloudConnected ? devices : undefined}
        allDevicesSelected={runtime.allDevicesSelected}
        selectedDeviceId={runtime.selectedDeviceId}
        onRefreshDevices={runtime.refreshDevices}
        onSelectDevice={runtime.selectDevice}
        onSelectAllDevices={runtime.selectAllDevices}
        userLabel={userLabel}
        failures={failures}
        onRetryFailure={retryFailure}
        onSettings={handlers.onSettings}
      >
        <View style={{ flex: 1, display: active === 'home' ? 'flex' : 'none' }}>{children}</View>
        {(active !== 'home' ||
          visited === accountScope ||
          (opened.version > 0 && opened.scope === accountScope)) && (
          <View style={{ flex: 1, display: active === 'home' ? 'none' : 'flex' }}>
            <Suspense fallback={<ActivityIndicator style={{ flex: 1 }} />}>
              <Workspaces
                opened={opened.version}
                backendScope={devicePinScope}
                show={active !== 'home' || visited === accountScope}
                setPendingCount={setPendingCount}
                key={accountScope}
                runtime={summary}
                userId={userId}
                userLabel={userLabel}
                phone={phone}
                onLogin={handlers.onLogin}
                openTask={handlers.openTask}
              />
            </Suspense>
          </View>
        )}
      </WorkbenchDrawer>
    </WorkspaceContext.Provider>
  )
}
