import { useUnifiedWorkspace } from '@/features/workspace-tabs/useUnifiedWorkspace'
import type { RuntimeTaskAddress } from '@/types/api'
import { WORKBENCH_MAIN_HEADER_PORTAL_ID } from '@/components/topnav/TitlebarActionsPortal'
import {
  usePortalTargetRef,
  useWorkspaceTabPortalTargetId,
} from '@/components/topnav/workspaceTabPortalOwnership'
import {
  defaultAppearance,
  getWorkbenchBackground,
  useOptionalAppearance,
} from '@/features/appearance'
import { useWorkbenchPaneContext } from '@/features/workbench/useWorkbench'
import {
  DEFAULT_EMBEDDED_BROWSER_LABEL,
  type EmbeddedBrowserOpenRequest,
} from '@/lib/embedded-browser'
import { closeLocalTerminal } from '@/lib/local-terminal'
import { isDesktopRuntime } from '@/lib/runtime-environment'
import { cn } from '@/lib/utils'
import { memo, useCallback, useMemo, useState, useSyncExternalStore } from 'react'
import { DesktopWorkbenchFrame } from './DesktopWorkbenchFrame'
import {
  DEFAULT_ENVIRONMENT_INFO_VISIBILITY,
  type DesktopWorkbenchMainProps,
  type EnvironmentInfoVisibilityState,
  getWorkbenchPaneBrowserLabel,
  browserLabelForTask,
} from './desktopWorkbenchMainHelpers'
import { DesktopWorkbenchPane } from './DesktopWorkbenchPane'
import { createDesktopWorkbenchWorkspaceSource } from './desktopWorkbenchWorkspaceSource'
import type {
  LocalHarnessSessionRegistrationOptions,
  LocalHarnessWorkbenchSession,
} from './localHarnessWorkbench'
import {
  indexRuntimeWorkbenchPanes,
  getWorkbenchPaneKey,
  resolveRuntimeWorkbenchPane,
  type WorkbenchPaneIdentity,
} from './workbenchPaneIdentity'
import { SingleWorkbenchPane } from './workbenchPanePresentation'
import { SplitWorkbenchPaneStack } from './workbenchPaneStack'
import { getActiveWorkbenchLayout } from './workbenchSplitGroups'
const assistantPane: WorkbenchPaneIdentity = {
  surface: 'assistant',
  currentRuntimeTask: null,
  currentProject: null,
}
const assistantPaneKey = getWorkbenchPaneKey(assistantPane)

export const DesktopWorkbenchMain = memo(function DesktopWorkbenchMain(
  props: DesktopWorkbenchMainProps
) {
  const { state, services, projectChat, openRuntimeTask, refreshWorkLists } =
    useWorkbenchPaneContext()
  const { onLocalHarnessSessionStarted, onLocalHarnessSessionClose, onLocalHarnessSessionExit } =
    props
  const appearanceContext = useOptionalAppearance()
  const appearance = appearanceContext?.appearance ?? defaultAppearance
  const background = getWorkbenchBackground(appearance, appearanceContext?.resolvedMode ?? 'light')
  const hasMainBackground = Boolean(background.imagePath && background.inMain)
  const isDesktop = isDesktopRuntime()
  const unified = useUnifiedWorkspace()
  const mainHeaderPortalId = useWorkspaceTabPortalTargetId(WORKBENCH_MAIN_HEADER_PORTAL_ID)
  const mainHeaderPortalRef = usePortalTargetRef(mainHeaderPortalId)
  const splitGroups = props.splitGroups
  const assistantSurface = props.assistantSurface
  const assistantRetained = assistantSurface !== undefined
  const assistantSelected = assistantSurface?.active === true
  const assistantVisible = props.visible !== false && assistantSelected
  const retainTaskPanes = props.retainTaskPanes !== false
  const taskVisible = retainTaskPanes && props.visible !== false && !assistantVisible
  const splitMode = !assistantVisible && (splitGroups?.splitMode ?? false)
  const [environmentInfoVisibilityByPane, setEnvironmentInfoVisibilityByPane] = useState<
    Record<string, EnvironmentInfoVisibilityState>
  >({})
  const [internalHarnessSessions, setInternalHarnessSessions] = useState<
    LocalHarnessWorkbenchSession[]
  >([])
  const [internalActiveHarnessSessionId, setInternalActiveHarnessSessionId] = useState<
    string | null
  >(null)
  const localHarnessSessions = props.localHarnessSessions ?? internalHarnessSessions
  const activeLocalHarnessSessionId =
    props.activeLocalHarnessSessionId === undefined
      ? internalActiveHarnessSessionId
      : props.activeLocalHarnessSessionId
  const activeLocalHarnessSession =
    localHarnessSessions.find(session => session.sessionId === activeLocalHarnessSessionId) ?? null
  const registerLocalHarnessSession = useCallback(
    (session: LocalHarnessWorkbenchSession, options?: LocalHarnessSessionRegistrationOptions) => {
      if (onLocalHarnessSessionStarted) {
        onLocalHarnessSessionStarted(session, options)
        return
      }
      setInternalHarnessSessions(current => [
        session,
        ...current.filter(candidate => candidate.sessionId !== session.sessionId),
      ])
      if (options?.activate !== false) {
        setInternalActiveHarnessSessionId(session.sessionId)
      }
    },
    [onLocalHarnessSessionStarted]
  )
  const handleLocalHarnessSessionExit = useCallback(
    (sessionId: string) => {
      if (onLocalHarnessSessionExit) {
        onLocalHarnessSessionExit(sessionId)
        return
      }
      const proxyToken = localHarnessSessions.find(
        session => session.sessionId === sessionId
      )?.proxyToken
      if (proxyToken) void services?.localHarnessModelApi?.unregisterProxy(proxyToken)
      setInternalHarnessSessions(current =>
        current.map(session =>
          session.sessionId === sessionId ? { ...session, proxyToken: undefined } : session
        )
      )
    },
    [localHarnessSessions, onLocalHarnessSessionExit, services?.localHarnessModelApi]
  )
  const closeHarnessSession = useCallback(
    async (sessionId: string) => {
      if (onLocalHarnessSessionClose) {
        await onLocalHarnessSessionClose(sessionId)
        return
      }
      await closeLocalTerminal(sessionId)
      handleLocalHarnessSessionExit(sessionId)
      setInternalHarnessSessions(current =>
        current.filter(session => session.sessionId !== sessionId)
      )
      setInternalActiveHarnessSessionId(current => (current === sessionId ? null : current))
    },
    [onLocalHarnessSessionClose, handleLocalHarnessSessionExit]
  )

  const runtimePanes = useMemo(
    () => indexRuntimeWorkbenchPanes(state.runtimeWork),
    [state.runtimeWork]
  )
  const runtimePaneKeys = useMemo(() => [...runtimePanes.keys()], [runtimePanes])
  const taskPaneKey = getWorkbenchPaneKey(props.activePane)
  const activePaneKey = assistantVisible ? assistantPaneKey : taskPaneKey
  const resolvePane = useCallback(
    (paneKey: string) => {
      if (paneKey === taskPaneKey) return props.activePane
      const resolvedPane = resolveRuntimeWorkbenchPane(state.runtimeWork, paneKey)
      if (resolvedPane) return resolvedPane

      const activeLayout = props.splitGroups?.activeLayout
      const canShowBlankStartupPane =
        state.runtimeWork !== null &&
        props.activePane.currentRuntimeTask === null &&
        activeLayout?.root.type === 'pane' &&
        activeLayout.root.paneKey === paneKey &&
        paneKey.startsWith('runtime:') &&
        !runtimePanes.has(paneKey)
      return canShowBlankStartupPane ? props.activePane : null
    },
    [
      taskPaneKey,
      props.activePane,
      props.splitGroups?.activeLayout,
      runtimePanes,
      state.runtimeWork,
    ]
  )
  const paneForBrowserLabel = useMemo(() => {
    let byLabel: Map<string, string> | undefined
    return (label: string) => {
      if (!byLabel) {
        byLabel = new Map()
        for (const [key, { task }] of runtimePanes) {
          const browserLabel = browserLabelForTask(task.taskId)
          if (!byLabel.has(browserLabel)) byLabel.set(browserLabel, key)
        }
      }
      return byLabel.get(label) ?? null
    }
  }, [runtimePanes])
  const activeTaskBrowserLabel = getWorkbenchPaneBrowserLabel(props.activePane, taskPaneKey)
  const resolveBrowserOpenRequestPaneKey = useCallback(
    (request: EmbeddedBrowserOpenRequest) => {
      const requestBaseLabel = request.baseLabel || request.label || DEFAULT_EMBEDDED_BROWSER_LABEL
      if (assistantRetained && requestBaseLabel === getWorkbenchPaneBrowserLabel(assistantPane)) {
        return assistantPaneKey
      }
      if (requestBaseLabel === DEFAULT_EMBEDDED_BROWSER_LABEL) {
        return props.visible === false ? null : activePaneKey
      }
      if (requestBaseLabel === activeTaskBrowserLabel) return taskPaneKey
      return paneForBrowserLabel(requestBaseLabel)
    },
    [
      activePaneKey,
      assistantRetained,
      props.visible,
      activeTaskBrowserLabel,
      paneForBrowserLabel,
      taskPaneKey,
    ]
  )
  const refreshRuntimeWorkForBrowserOpen = useCallback(
    () => refreshWorkLists?.({ syncCloud: false, refreshDevices: false }) ?? Promise.resolve(),
    [refreshWorkLists]
  )
  const [workspaceSource] = useState(createDesktopWorkbenchWorkspaceSource)
  const runtimePaneKeysKey = useMemo(() => JSON.stringify(runtimePaneKeys), [runtimePaneKeys])
  const { setResourceOwnersByPane, markBrowserOpenRequestHandled } = workspaceSource
  const workspaceObservation = workspaceSource.observe({
    activePaneKey,
    runtimePaneKeysKey,
    resolveBrowserOpenRequestPaneKey,
    refreshRuntimeWork: refreshRuntimeWorkForBrowserOpen,
  })
  const { resourceOwnersByPane, pendingBrowserOpenRequests } = useSyncExternalStore(
    workspaceObservation.subscribe,
    workspaceSource.getSnapshot,
    workspaceSource.getSnapshot
  )

  const retainedResourceKeys = useMemo(() => {
    const keys = new Set([
      ...Object.keys(resourceOwnersByPane).filter(key => resourceOwnersByPane[key].length > 0),
      ...Object.keys(pendingBrowserOpenRequests),
    ])
    keys.delete(assistantPaneKey)
    return [...keys]
  }, [pendingBrowserOpenRequests, resourceOwnersByPane])
  const setPaneResourceRetained = useCallback(
    (paneKey: string, owner: string, retained: boolean) => {
      setResourceOwnersByPane(current => {
        const owners = current[paneKey] ?? []
        const nextOwners = retained
          ? owners.includes(owner)
            ? owners
            : [...owners, owner]
          : owners.filter(candidate => candidate !== owner)
        if (
          nextOwners.length === owners.length &&
          nextOwners.every((value, index) => value === owners[index])
        ) {
          return current
        }
        if (nextOwners.length === 0) {
          const next = { ...current }
          delete next[paneKey]
          return next
        }
        return { ...current, [paneKey]: nextOwners }
      })
    },
    [setResourceOwnersByPane]
  )
  const rememberPaneWorkspaceState = workspaceSource.rememberPaneWorkspaceState
  const transferPaneWorkspaceState = workspaceSource.transferPaneWorkspaceState
  const updateEnvironmentInfoVisibility = useCallback(
    (paneId: string, patch: Partial<EnvironmentInfoVisibilityState>) => {
      setEnvironmentInfoVisibilityByPane(current => ({
        ...current,
        [paneId]: {
          ...(current[paneId] ?? DEFAULT_ENVIRONMENT_INFO_VISIBILITY),
          ...patch,
        },
      }))
    },
    []
  )

  const focusPane = useCallback(
    (pane: WorkbenchPaneIdentity) => {
      if (pane.currentRuntimeTask) void openRuntimeTask(pane.currentRuntimeTask)
    },
    [openRuntimeTask]
  )
  const focusLayoutPane = props.splitGroups?.focusPane
  const focusBrowserPane = useCallback(
    (paneId: string, pane: WorkbenchPaneIdentity) => {
      if (pane.surface === 'assistant') return
      focusLayoutPane?.(paneId)
      focusPane(pane)
    },
    [focusLayoutPane, focusPane]
  )
  const groupLaunchedTasks = splitGroups?.groupLaunchedTasks
  const onParallelTasksReady = useCallback(
    (sourcePaneKey: string, addresses: readonly RuntimeTaskAddress[]) =>
      groupLaunchedTasks?.(
        addresses.map(currentRuntimeTask =>
          getWorkbenchPaneKey({ currentRuntimeTask, currentProject: null })
        ),
        sourcePaneKey
      ),
    [groupLaunchedTasks]
  )
  const renderWorkbenchPane = useCallback(
    (pane: WorkbenchPaneIdentity) => (
      <DesktopWorkbenchPane
        workspaceSource={workspaceSource}
        pane={pane}
        renderAssistantContent={pane.surface === 'assistant' ? assistantSurface?.render : undefined}
        workbenchVisible={pane.surface === 'assistant' ? assistantVisible : taskVisible}
        sidebarCollapsed={props.sidebarCollapsed}
        sidebarResizing={props.sidebarResizing ?? false}
        presentation={props.presentation ?? 'workbench'}
        workspaceSessionApi={services?.workspaceSessionApi}
        environmentInfoVisibilityByPane={environmentInfoVisibilityByPane}
        onSidebarCollapsedChange={props.onSidebarCollapsedChange}
        onFocusPane={focusBrowserPane}
        onEnvironmentInfoVisibilityChange={updateEnvironmentInfoVisibility}
        onPaneResourceRetained={setPaneResourceRetained}
        pendingBrowserOpenRequest={pendingBrowserOpenRequests[getWorkbenchPaneKey(pane)] ?? null}
        onBrowserOpenRequestHandled={markBrowserOpenRequestHandled}
        initialWorkspaceState={workspaceSource.readPaneWorkspaceState(getWorkbenchPaneKey(pane))}
        onWorkspaceStateChange={rememberPaneWorkspaceState}
        onRuntimeTaskCreated={transferPaneWorkspaceState}
        onParallelTasksReady={groupLaunchedTasks ? onParallelTasksReady : undefined}
        onLocalHarnessSessionStarted={registerLocalHarnessSession}
        localHarnessSessions={localHarnessSessions}
        activeLocalHarnessSession={
          getWorkbenchPaneKey(pane) === taskPaneKey ? activeLocalHarnessSession : null
        }
        onLocalHarnessSessionClose={closeHarnessSession}
        onLocalHarnessSessionExit={handleLocalHarnessSessionExit}
      />
    ),
    [
      workspaceSource,
      assistantSurface,
      assistantVisible,
      taskVisible,
      props.sidebarCollapsed,
      props.sidebarResizing,
      props.presentation,
      props.onSidebarCollapsedChange,
      focusBrowserPane,
      services?.workspaceSessionApi,
      environmentInfoVisibilityByPane,
      updateEnvironmentInfoVisibility,
      setPaneResourceRetained,
      pendingBrowserOpenRequests,
      markBrowserOpenRequestHandled,
      rememberPaneWorkspaceState,
      transferPaneWorkspaceState,
      groupLaunchedTasks,
      onParallelTasksReady,
      registerLocalHarnessSession,
      localHarnessSessions,
      taskPaneKey,
      activeLocalHarnessSession,
      closeHarnessSession,
      handleLocalHarnessSessionExit,
    ]
  )
  const paneStack = splitGroups ? (
    <SplitWorkbenchPaneStack
      devices={state.devices}
      activePane={props.activePane}
      layout={splitGroups.activeLayout}
      models={projectChat.models}
      showWorkbenchBackground={hasMainBackground}
      validRuntimeKeys={runtimePaneKeys}
      retainedResourceKeys={retainedResourceKeys}
      activeTestId={taskVisible ? 'desktop-workbench-main' : null}
      workbenchVisible={taskVisible}
      resolvePane={resolvePane}
      runtimeWork={state.runtimeWork}
      onPaneFocus={focusPane}
      onLayoutFocus={splitGroups.focusPane}
      onLayoutClose={paneId => getActiveWorkbenchLayout(splitGroups.closePane(paneId))}
      onLayoutSplit={splitGroups.splitPane}
      onLayoutPlace={splitGroups.placeTask}
      onLayoutSizesChange={splitGroups.updateSizes}
      renderPane={renderWorkbenchPane}
    />
  ) : (
    <SingleWorkbenchPane
      pane={props.activePane}
      devices={state.devices}
      visible={taskVisible}
      renderPane={renderWorkbenchPane}
    />
  )

  const mainContent = (
    <div
      data-testid="desktop-workbench-pane-stack-container"
      className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden"
    >
      {retainTaskPanes && (
        <div
          className={assistantSelected ? 'hidden' : 'contents'}
          aria-hidden={assistantVisible}
          inert={assistantVisible}
        >
          {paneStack}
        </div>
      )}
      {assistantSurface && (
        <div
          className={assistantSelected ? 'contents' : 'hidden'}
          aria-hidden={!assistantVisible}
          inert={!assistantVisible}
        >
          <SingleWorkbenchPane
            pane={assistantPane}
            visible={assistantVisible}
            renderPane={renderWorkbenchPane}
          />
        </div>
      )}
    </div>
  )

  if (!isDesktop) return mainContent

  const showWorkbenchChrome = (props.presentation ?? 'workbench') === 'workbench'
  return (
    <DesktopWorkbenchFrame
      elevated={showWorkbenchChrome}
      testId={assistantVisible ? 'stand-in-workbench-frame' : undefined}
    >
      {!unified && retainTaskPanes && !assistantVisible && !splitMode && showWorkbenchChrome ? (
        <header
          ref={mainHeaderPortalRef}
          id={mainHeaderPortalId}
          data-testid="workbench-main-header"
          className={cn(
            'relative z-chrome flex h-[38px] shrink-0 items-center overflow-hidden border-b border-border/40',
            background.imagePath && background.inTopBar ? 'bg-background/20' : 'bg-background/95'
          )}
        />
      ) : null}
      {mainContent}
    </DesktopWorkbenchFrame>
  )
})
