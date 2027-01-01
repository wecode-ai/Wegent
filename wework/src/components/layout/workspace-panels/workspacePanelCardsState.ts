import { getRuntimeConfig } from '@/config/runtime'
import type {
  DeviceSurfaceLaunchAction,
  DeviceSurfaceWorkspaceMenuItem,
} from '@/extensions/device-surface-contract'
import type { WorkspaceSessionApi } from '@/features/workbench/workbenchServices'
import {
  closeLocalTerminal,
  getLocalExecutorDeviceId,
  localPathExists,
  startLocalTerminal,
} from '@/lib/local-terminal'
import { closeRemoteTerminal } from '@/lib/remote-terminal-socket'
import { formatTerminalStartError } from '@/lib/terminal-start-error'
import type { ProjectWithTasks } from '@/types/api'
import {
  buildLocalTerminalEnv,
  getTerminalSessionLabel,
  type WorkspacePanelMenuActions,
  type WorkspaceTerminalSession,
} from './workspace-panel-tools'

export interface WorkspacePanelCardsContext {
  launchKey: string
  currentProject: ProjectWithTasks | null
  activeWorkspaceDeviceId?: string
  activeWorkspacePath?: string
  activeWorkspaceTaskId?: string
  hasWorkspaceContext: boolean
  localTerminalSupported: boolean
  localTerminalRuntimeAvailable: boolean
  localTerminalCheckKey: string
  projectTerminalAvailable: boolean
  useDeviceTerminalSession: boolean
  panelActive: boolean
  panelVisible: boolean
  terminalContextTitle?: string | null
  workspaceSessionApi?: WorkspaceSessionApi
  showTerminalEntry: boolean
  deviceSurfaceAvailable: boolean
  deviceSurfaceMenuItem: DeviceSurfaceWorkspaceMenuItem | null
  deviceOnline: boolean
  unavailableMessage: string
  localUnavailableMessage: string
  onTerminalTitleChange?: (title: string) => void
  onMenuActionsChange?: (actions: WorkspacePanelMenuActions | null) => void
  onRequestClose?: () => void
}
interface LocalTerminalCheck {
  key: string
  executorDeviceId: string | null
  pathExists: boolean
}
type CloseReason = 'workspace-panel-unmount' | 'workspace-target-changed' | 'session-exited'
interface LaunchOwner {
  closeReason?: CloseReason
}
const emptyCheck = (): LocalTerminalCheck => ({
  key: '',
  executorDeviceId: null,
  pathExists: false,
})
function closeSession(session: WorkspaceTerminalSession, reason: CloseReason) {
  if (session.kind === 'remote') {
    const { client } = session
    // Allow the exit listener to acknowledge the server before releasing its socket.
    if (reason === 'session-exited') queueMicrotask(() => client.dispose())
    else closeRemoteTerminal(client)
    return
  }
  void closeLocalTerminal(session.sessionId, {
    reason,
    taskId: session.taskId,
    workspacePath: session.cwd,
  }).catch(error => console.error('Failed to close local terminal:', error))
}
async function launchLocal(
  input: WorkspacePanelCardsContext,
  check: LocalTerminalCheck
): Promise<WorkspaceTerminalSession> {
  const sessionId = await startLocalTerminal({
    cwd: input.activeWorkspacePath,
    env: buildLocalTerminalEnv({
      title: input.terminalContextTitle,
      projectName: input.currentProject?.name,
      workspacePath: input.activeWorkspacePath,
    }),
    diagnosticContext: {
      taskId: input.activeWorkspaceTaskId,
      workspacePath: input.activeWorkspacePath,
    },
  })
  return {
    kind: 'local',
    sessionId,
    taskId: input.activeWorkspaceTaskId,
    deviceId: input.activeWorkspaceDeviceId ?? check.executorDeviceId ?? 'local',
    workspacePath: input.activeWorkspacePath,
    cwd: input.activeWorkspacePath,
  }
}

async function launchRemote(input: WorkspacePanelCardsContext): Promise<WorkspaceTerminalSession> {
  const api = input.workspaceSessionApi
  if (!api) throw new Error('Remote workspace session service is unavailable')
  let started
  if (input.useDeviceTerminalSession) {
    if (!input.activeWorkspaceDeviceId || !input.activeWorkspacePath)
      throw new Error('Remote workspace target is missing')
    started = await api.startDeviceTerminal(
      input.activeWorkspaceDeviceId,
      input.activeWorkspacePath
    )
  } else {
    if (!input.currentProject) throw new Error('Remote workspace target is missing')
    started = await api.startProjectTerminal(input.currentProject.id)
  }
  if (started.transport !== 'socketio')
    throw new Error('Terminal session transport is not supported')
  return {
    kind: 'remote',
    sessionId: started.session_id,
    taskId: input.activeWorkspaceTaskId,
    deviceId: started.device_id,
    workspacePath: input.activeWorkspacePath,
    cwd: started.path || input.activeWorkspacePath,
    client: api.createRemoteTerminalClient(started.session_id),
  }
}

function sameFields(first: object | null, second: object | null): boolean {
  if (!first || !second) return first === second
  const keys = Object.keys(first)
  return (
    keys.length === Object.keys(second).length &&
    keys.every(key => Object.is(Reflect.get(first, key), Reflect.get(second, key)))
  )
}

/** A tab owns one shell. Its workspace target only governs launches and the tools menu. */
export function createWorkspacePanelCardsState() {
  const sessionListeners = new Set<() => void>()
  const toolListeners = new Set<() => void>()
  let context: WorkspacePanelCardsContext | undefined
  let launch: LaunchOwner | null = null
  let defaultOpenedKey: string | null = null
  let automaticScheduled = false
  let extensionAction: DeviceSurfaceLaunchAction | null = null
  let checkRequest: { key: string; promise: Promise<LocalTerminalCheck> } | null = null
  let session: WorkspaceTerminalSession | null = null
  let pendingTitle: string | undefined
  let tools = {
    launchKey: '',
    availableTools: { terminal: true },
    error: null as string | null,
    loadingTool: null as 'terminal' | 'extension' | null,
    localTerminalCheck: emptyCheck(),
    menuActions: {
      terminal: { visible: false, disabled: true },
      extension: null,
    } as WorkspacePanelMenuActions,
  }
  let lastMenu:
    | {
        callback: WorkspacePanelCardsContext['onMenuActionsChange']
        actions: WorkspacePanelMenuActions
      }
    | undefined
  let lastTitle:
    | { callback: WorkspacePanelCardsContext['onTerminalTitleChange']; title: string }
    | undefined
  const active = () => sessionListeners.size > 0
  const scoped = (key: string) => active() && context?.launchKey === key
  const report = () => {
    if (!active() || !context) return
    if (
      !lastMenu ||
      lastMenu.callback !== context.onMenuActionsChange ||
      lastMenu.actions !== tools.menuActions
    ) {
      lastMenu = { callback: context.onMenuActionsChange, actions: tools.menuActions }
      context.onMenuActionsChange?.(tools.menuActions)
    }
    const title = getTerminalSessionLabel(session)
    if (!title) lastTitle = undefined
    else if (
      !lastTitle ||
      lastTitle.callback !== context.onTerminalTitleChange ||
      lastTitle.title !== title
    ) {
      lastTitle = { callback: context.onTerminalTitleChange, title }
      context.onTerminalTitleChange?.(title)
    }
  }
  const runExtension = async () => {
    await extensionAction?.({ notifyOpened: false })
  }
  const publishTools = (patch: Partial<typeof tools>) => {
    const next = { ...tools, ...patch }
    const disabled = !context?.hasWorkspaceContext || Boolean(next.loadingTool)
    const menu: WorkspacePanelMenuActions = {
      terminal: {
        visible: context?.showTerminalEntry ?? false,
        disabled: disabled || !context?.projectTerminalAvailable || !next.availableTools.terminal,
        title: context?.projectTerminalAvailable ? undefined : context?.unavailableMessage,
      },
      extension:
        context?.deviceSurfaceAvailable && context.deviceSurfaceMenuItem
          ? {
              ...context.deviceSurfaceMenuItem,
              visible: true,
              disabled: disabled || !context.deviceOnline,
              run: runExtension,
            }
          : null,
    }
    next.menuActions =
      sameFields(menu.terminal, tools.menuActions.terminal) &&
      sameFields(menu.extension, tools.menuActions.extension)
        ? tools.menuActions
        : menu
    if (!sameFields(next, tools)) {
      tools = next
      toolListeners.forEach(listener => listener())
    }
    report()
    scheduleDefault()
  }
  const publishSession = (next: WorkspaceTerminalSession | null) => {
    pendingTitle = undefined
    session = next
    sessionListeners.forEach(listener => listener())
    report()
    scheduleDefault()
  }
  const canUseCheck = (check: LocalTerminalCheck, input: WorkspacePanelCardsContext) =>
    input.localTerminalSupported &&
    input.localTerminalRuntimeAvailable &&
    check.key === input.localTerminalCheckKey &&
    (Boolean(
      input.activeWorkspaceDeviceId && check.executorDeviceId === input.activeWorkspaceDeviceId
    ) ||
      check.pathExists ||
      !input.activeWorkspacePath?.trim())
  const readCheck = (input: WorkspacePanelCardsContext): Promise<LocalTerminalCheck> => {
    if (checkRequest?.key === input.localTerminalCheckKey) return checkRequest.promise
    const promise = Promise.all([
      getLocalExecutorDeviceId(getRuntimeConfig().apiBaseUrl),
      localPathExists(input.activeWorkspacePath),
    ]).then(
      ([executorDeviceId, pathExists]) => ({
        key: input.localTerminalCheckKey,
        executorDeviceId,
        pathExists,
      }),
      () => ({ key: input.localTerminalCheckKey, executorDeviceId: null, pathExists: false })
    )
    const request = { key: input.localTerminalCheckKey, promise }
    checkRequest = request
    void promise.then(check => {
      if (active() && checkRequest === request && context?.localTerminalCheckKey === check.key)
        publishTools({ localTerminalCheck: check })
    })
    return promise
  }
  async function startTerminal(launchKey: string) {
    const input = context
    if (
      !input ||
      !scoped(launchKey) ||
      session ||
      !input.hasWorkspaceContext ||
      tools.loadingTool ||
      !input.projectTerminalAvailable ||
      !tools.availableTools.terminal
    )
      return
    const owner: LaunchOwner = {}
    launch = owner
    const owns = () => launch === owner && scoped(launchKey)
    publishTools({ loadingTool: 'terminal', error: null })
    try {
      let check = tools.localTerminalCheck
      if (
        input.localTerminalSupported &&
        input.localTerminalRuntimeAvailable &&
        check.key !== input.localTerminalCheckKey
      )
        check = await readCheck(input)
      if (!owns()) return
      if (input.localTerminalSupported && !canUseCheck(check, input)) {
        publishTools({ availableTools: { terminal: false }, error: input.localUnavailableMessage })
        return
      }
      const started = input.localTerminalSupported
        ? await launchLocal(input, check)
        : await launchRemote(input)
      if (!owns()) closeSession(started, owner.closeReason ?? 'workspace-target-changed')
      else publishSession(started)
    } catch (error) {
      if (!owns()) return
      publishTools({ error: formatTerminalStartError(error, input.activeWorkspacePath) })
    } finally {
      if (launch === owner) {
        launch = null
        if (tools.loadingTool === 'terminal') publishTools({ loadingTool: null })
      }
    }
  }
  function scheduleDefault() {
    if (session || automaticScheduled || !active()) return
    automaticScheduled = true
    queueMicrotask(() => {
      automaticScheduled = false
      const input = context
      if (
        !input ||
        !active() ||
        !input.panelActive ||
        defaultOpenedKey === input.launchKey ||
        session ||
        !input.hasWorkspaceContext ||
        tools.loadingTool ||
        !input.projectTerminalAvailable ||
        !tools.availableTools.terminal ||
        (input.localTerminalSupported &&
          input.localTerminalRuntimeAvailable &&
          tools.localTerminalCheck.key !== input.localTerminalCheckKey)
      )
        return
      defaultOpenedKey = input.launchKey
      void startTerminal(input.launchKey)
    })
  }
  return {
    getSessionSnapshot: () => session,
    getToolsSnapshot: () => tools,
    subscribeSession(listener: () => void) {
      sessionListeners.add(listener)
      return () => {
        sessionListeners.delete(listener)
        if (active()) return
        if (launch) launch.closeReason = 'workspace-panel-unmount'
        launch = null
        checkRequest = null
        if (session) closeSession(session, 'workspace-panel-unmount')
        session = null
        pendingTitle = undefined
        tools = { ...tools, loadingTool: null }
        defaultOpenedKey = null
        context?.onMenuActionsChange?.(null)
        lastMenu = lastTitle = undefined
      }
    },
    subscribeTools(listener: () => void, next: WorkspacePanelCardsContext) {
      toolListeners.add(listener)
      if (
        context &&
        (context.launchKey !== next.launchKey ||
          (!next.localTerminalSupported &&
            context.workspaceSessionApi !== next.workspaceSessionApi))
      ) {
        if (launch) launch.closeReason = 'workspace-target-changed'
        launch = null
        tools = {
          ...tools,
          launchKey: next.launchKey,
          loadingTool: null,
          error: null,
          availableTools: { terminal: true },
          localTerminalCheck:
            tools.localTerminalCheck.key === next.localTerminalCheckKey
              ? tools.localTerminalCheck
              : emptyCheck(),
        }
        defaultOpenedKey = null
        extensionAction = null
      }
      if (context?.onMenuActionsChange && context.onMenuActionsChange !== next.onMenuActionsChange)
        context.onMenuActionsChange(null)
      context = next
      if (next.panelVisible && pendingTitle && session)
        publishSession({ ...session, title: pendingTitle })
      publishTools({ launchKey: next.launchKey })
      if (
        !session &&
        next.localTerminalSupported &&
        next.localTerminalRuntimeAvailable &&
        tools.localTerminalCheck.key !== next.localTerminalCheckKey
      )
        void readCheck(next)
      return () => {
        toolListeners.delete(listener)
      }
    },
    startTerminal,
    exited(sessionId: string) {
      if (!active() || session?.sessionId !== sessionId) return
      defaultOpenedKey = context?.launchKey ?? null
      closeSession(session, 'session-exited')
      publishSession(null)
      context?.onRequestClose?.()
    },
    titleChanged(sessionId: string, title: string) {
      if (!active() || session?.sessionId !== sessionId) return
      const normalized = title.trim()
      if (!normalized) return
      if (!context?.panelVisible) {
        pendingTitle = normalized === session.title ? undefined : normalized
      } else if (normalized !== session.title) publishSession({ ...session, title: normalized })
    },
    extensionBusy(key: string, busy: boolean) {
      if (scoped(key))
        publishTools({
          loadingTool: busy
            ? 'extension'
            : tools.loadingTool === 'extension'
              ? null
              : tools.loadingTool,
        })
    },
    extensionError(key: string, error: string | null) {
      if (scoped(key)) publishTools({ error })
    },
    extensionOpened(key: string) {
      if (scoped(key)) context?.onRequestClose?.()
    },
    setExtensionAction(key: string, action: DeviceSurfaceLaunchAction | null) {
      if (scoped(key)) extensionAction = action
    },
  }
}
