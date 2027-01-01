import { useMemo } from 'react'
import { getKnownLocalExecutorDeviceId } from '@/desktop/localExecutor'
import { findWorkbenchDevice } from '@/lib/workbench-device'
import { resolveProjectRuntimeWorkspaceTargets } from '@/lib/workspace-target'
import { isRemoteTaskDevice } from '@/lib/device-capabilities'
import type { WorkspaceFileOpenRequest, WorkspaceTarget } from '@/types/workspace-files'
import { getWeworkDevInstanceInfo } from '@/lib/wework-dev-instance'
import { type WorkspacePanelRenderContext } from './desktopWorkbenchPaneTypes'
import { useWorkbenchPaneEnvironment } from './useWorkbenchPaneEnvironment'
import type { RuntimeTaskAddress } from '@/types/api'
import type { LocalHarnessWorkbenchSession } from './localHarnessWorkbench'
import { createBottomPanelWorkspaceKey } from './desktopWorkbenchMainHelpers'
import type { DesktopPaneWorkspaceSnapshot } from './desktopPaneWorkspaceState'
import type { WorkbenchPaneContextValue } from '@/features/workbench/workbenchContextTypes'
interface Input {
  activeLocalHarnessSession: LocalHarnessWorkbenchSession | null
  state: WorkbenchPaneContextValue['state']
  currentRuntimeTask: RuntimeTaskAddress | null
  activeDeviceId: string | undefined
  runtimeWork: WorkbenchPaneContextValue['state']['runtimeWork']
  currentRuntimeConversationSource: RuntimeTaskAddress | null
  workbenchTitle: string | null
  workspaceProject: ReturnType<typeof useWorkbenchPaneEnvironment>['workspaceProject']
  workspaceTarget: ReturnType<typeof useWorkbenchPaneEnvironment>['workspaceTarget']
  paneProjectWork: ReturnType<typeof useWorkbenchPaneEnvironment>['projectWork']
  devices: WorkbenchPaneContextValue['state']['devices']
  selectedFileWorkspaceTargetKey: DesktopPaneWorkspaceSnapshot['selectedFileWorkspaceTargetKey']
  selectedWorkspaceFile: DesktopPaneWorkspaceSnapshot['selectedWorkspaceFile']
  bottomPanelOpenByKey: Record<string, boolean>
  bottomPanelContexts: WorkspacePanelRenderContext[]
  openFileRequest: WorkspaceFileOpenRequest | null
}
export function useDesktopPaneWorkspaceTargets({
  activeLocalHarnessSession,
  state,
  currentRuntimeTask,
  activeDeviceId,
  runtimeWork,
  currentRuntimeConversationSource,
  workbenchTitle,
  workspaceProject,
  workspaceTarget,
  paneProjectWork,
  devices,
  selectedFileWorkspaceTargetKey,
  selectedWorkspaceFile,
  bottomPanelOpenByKey,
  bottomPanelContexts,
  openFileRequest,
}: Input) {
  const standaloneRootWorkspaceTarget = useMemo(
    () =>
      !workspaceProject && !workspaceTarget && activeDeviceId
        ? {
            deviceId: activeDeviceId,
            path: '/',
            source: 'runtime' as const,
            workspaceSource: 'remote',
          }
        : null,
    [activeDeviceId, workspaceProject, workspaceTarget]
  )
  const effectiveWorkspaceTarget = workspaceTarget ?? standaloneRootWorkspaceTarget
  const projectFileWorkspaceTargets = useMemo(
    () =>
      resolveProjectRuntimeWorkspaceTargets({
        currentProject: workspaceProject,
        runtimeWork,
      }),
    [runtimeWork, workspaceProject]
  )
  const fileWorkspaceTargets = useMemo(() => {
    const candidates = effectiveWorkspaceTarget
      ? [effectiveWorkspaceTarget, ...projectFileWorkspaceTargets]
      : projectFileWorkspaceTargets
    return candidates.filter(
      (candidate, index) =>
        candidates.findIndex(
          item => item.deviceId === candidate.deviceId && item.path === candidate.path
        ) === index
    )
  }, [effectiveWorkspaceTarget, projectFileWorkspaceTargets])
  const soleProjectWorkspaceTarget =
    projectFileWorkspaceTargets.length === 1 ? projectFileWorkspaceTargets[0] : null
  const fallbackDeviceId =
    workspaceTarget || state.standaloneWorkspacePath || soleProjectWorkspaceTarget
      ? undefined
      : activeDeviceId
  const soleActiveDeviceWorkspacePath = useMemo(() => {
    if (!runtimeWork || !fallbackDeviceId) return null
    const workspaces = [
      ...runtimeWork.chats,
      ...runtimeWork.projects.flatMap(project => project.deviceWorkspaces),
    ]
    const matches = workspaces.filter(workspace => workspace.deviceId === fallbackDeviceId)
    return matches.length === 1
      ? matches[0].workspacePath
      : workspaces.length === 1
        ? workspaces[0].workspacePath
        : null
  }, [fallbackDeviceId, runtimeWork])
  const composerWorkspaceTarget = useMemo(() => {
    if (workspaceTarget) return workspaceTarget
    if (activeDeviceId && state.standaloneWorkspacePath) {
      return {
        deviceId: activeDeviceId,
        path: state.standaloneWorkspacePath,
        source: 'runtime' as const,
      }
    }
    if (soleProjectWorkspaceTarget) return soleProjectWorkspaceTarget
    return activeDeviceId && soleActiveDeviceWorkspacePath
      ? {
          deviceId: activeDeviceId,
          path: soleActiveDeviceWorkspacePath,
          source: 'runtime' as const,
        }
      : null
  }, [
    workspaceTarget,
    activeDeviceId,
    state.standaloneWorkspacePath,
    soleProjectWorkspaceTarget,
    soleActiveDeviceWorkspacePath,
  ])
  const imageDeviceId = currentRuntimeConversationSource?.workspacePath
    ? currentRuntimeConversationSource.deviceId
    : composerWorkspaceTarget?.deviceId
  const imageWorkspacePath =
    currentRuntimeConversationSource?.workspacePath || composerWorkspaceTarget?.path
  const conversationImageTarget = useMemo(
    () =>
      imageDeviceId !== undefined && imageWorkspacePath !== undefined
        ? { deviceId: imageDeviceId, workspacePath: imageWorkspacePath }
        : null,
    [imageDeviceId, imageWorkspacePath]
  )
  const selectedFileWorkspaceTarget =
    fileWorkspaceTargets.find(
      target => `${target.deviceId}:${target.path}` === selectedFileWorkspaceTargetKey
    ) ?? null
  const fileWorkspaceTarget =
    openFileRequest?.target ??
    selectedFileWorkspaceTarget ??
    selectedWorkspaceFile?.target ??
    effectiveWorkspaceTarget
  const fileWorkspaceTargetKey = fileWorkspaceTarget
    ? `${fileWorkspaceTarget.deviceId}:${fileWorkspaceTarget.path}`
    : null
  const initialFileWorkspaceSelection =
    selectedWorkspaceFile &&
    `${selectedWorkspaceFile.target.deviceId}:${selectedWorkspaceFile.target.path}` ===
      fileWorkspaceTargetKey
      ? {
          path: selectedWorkspaceFile.path,
          isDirectory: selectedWorkspaceFile.isDirectory,
        }
      : null
  const localDeviceId = activeLocalHarnessSession && getKnownLocalExecutorDeviceId()
  const localSessionTarget = useMemo<WorkspaceTarget | null>(() => {
    if (!activeLocalHarnessSession) return null

    return {
      // A saved local terminal can reopen before its executor identity is known.
      deviceId: localDeviceId ?? '',
      path: activeLocalHarnessSession.cwd,
      source: 'project',
      workspaceSource: 'local',
    }
  }, [activeLocalHarnessSession, localDeviceId])
  const workspacePanelTarget = localSessionTarget ?? effectiveWorkspaceTarget
  const chatTarget = localSessionTarget ?? composerWorkspaceTarget
  const deviceId = chatTarget?.deviceId ?? activeDeviceId
  const workspacePath =
    localSessionTarget?.path ??
    (composerWorkspaceTarget?.path?.trim() || getWeworkDevInstanceInfo()?.worktree?.trim())
  const targetDevice = findWorkbenchDevice(devices, deviceId)
  const preferLocalWorkspaceTerminal =
    Boolean(localSessionTarget) ||
    (Boolean(workspacePath) &&
      !(targetDevice && isRemoteTaskDevice(targetDevice)) &&
      chatTarget?.workspaceSource !== 'remote')
  const bottomPanelWorkspaceKey = activeLocalHarnessSession
    ? `harness:${activeLocalHarnessSession.sessionId}`
    : createBottomPanelWorkspaceKey({
        currentRuntimeTask,
        workspaceProjectId: workspaceProject?.id,
        workspaceTarget: effectiveWorkspaceTarget,
        executionMode: paneProjectWork.executionMode,
        preferLocalTerminal: preferLocalWorkspaceTerminal,
      })
  const bottomPanelOpen = bottomPanelOpenByKey[bottomPanelWorkspaceKey] ?? false
  const taskId = activeLocalHarnessSession ? undefined : currentRuntimeTask?.taskId
  const activePanelContext = useMemo<WorkspacePanelRenderContext>(
    () => ({
      key: bottomPanelWorkspaceKey,
      taskId,
      currentProject: workspaceProject,
      devices,
      workspaceTarget: workspacePanelTarget,
      preferLocalTerminal: preferLocalWorkspaceTerminal,
      terminalContextTitle: workbenchTitle,
    }),
    [
      bottomPanelWorkspaceKey,
      taskId,
      workspaceProject,
      devices,
      workspacePanelTarget,
      preferLocalWorkspaceTerminal,
      workbenchTitle,
    ]
  )
  const inactivePanelContexts = bottomPanelContexts.filter(
    context => context.key !== bottomPanelWorkspaceKey
  )
  const bottomPanelContextsToRender = [...inactivePanelContexts, activePanelContext]
  return {
    activeDeviceId,
    effectiveWorkspaceTarget,
    fileWorkspaceTargets,
    composerWorkspaceTarget,
    conversationImageTarget,
    fileWorkspaceTarget,
    initialFileWorkspaceSelection,
    chatWorkspace:
      preferLocalWorkspaceTerminal && deviceId && workspacePath
        ? { deviceId, path: workspacePath }
        : null,
    workspacePanelTarget,
    bottomPanelWorkspaceKey,
    bottomPanelOpen,
    activePanelContext,
    bottomPanelContextsToRender,
  }
}
