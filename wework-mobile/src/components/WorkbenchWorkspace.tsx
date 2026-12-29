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
import { WorkspaceContext } from './workspaceContext'
import type { CollaborationProps } from './collaboration/context'

const CollaborationWorkspace = memo(lazy(() => import('./collaboration/CollaborationWorkspace')))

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
  runtime: Pick<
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
  const [active, setActive] = useState(false)
  const [visited, setVisited] = useState<string>()
  if (visited && visited !== accountScope) setVisited(undefined)
  const [badge, setBadge] = useState({ scope: accountScope, count: '' })
  const { api, devices, failures, retryFailure, cloudModels } = runtime
  const summary = useMemo(() => ({ api, devices, cloudModels }), [api, devices, cloudModels])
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
    (collaboration: boolean) => {
      Keyboard.dismiss()
      if (collaboration || active) setVisited(accountScope)
      setActive(collaboration)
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
      collaboration: active,
      select,
      count: badge.scope === accountScope ? badge.count : '',
      setCount,
    }),
    [active, select, badge, accountScope, setCount]
  )
  return (
    <WorkspaceContext.Provider value={context}>
      <WorkbenchDrawer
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
        <View style={{ flex: 1, display: active ? 'none' : 'flex' }}>{children}</View>
        {(active || visited === accountScope) && (
          <View style={{ flex: 1, display: active ? 'flex' : 'none' }}>
            <Suspense fallback={<ActivityIndicator style={{ flex: 1 }} />}>
              <CollaborationWorkspace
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
