import { leaveWorkbench } from '@wegent/collaboration/project-workbench'
import { reportInvitedIssueViewed } from '@/telemetry/businessEvents'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { createWeworkProjectSession } from './weworkProjectSession'
import { createWorkingMethodsRefresh } from './workingMethodsRefresh'
import { RuntimeTaskLifecycleContext } from '@/features/workbench/runtimeTaskLifecycle/internalContext'
import { useStableEvent } from '@/features/workbench/useStableEvent'

import { DesktopProjectSettingsPages } from './DesktopProjectSettingsPages'

import { prepareIssueRuntimeTask } from './prepareIssueRuntimeTask'

import { PersonalHomeIssuePanel } from './PersonalHomeIssuePanel'

import { ProjectCoordinatorConversation } from './ProjectCoordinatorConversation'
import { useProgramAccount } from './programAccount'
import { ProjectSpaceChatSidebar } from './ProjectSpaceChatSidebar'
import { ArrowUpRight, Maximize2, Minimize2, MessageSquare } from 'lucide-react'
import { Tooltip } from '@/components/ui/tooltip'
import { StandInPopover } from './StandInPopover'

import { useCallback, useContext, useMemo, useState, useSyncExternalStore } from 'react'
import {
  CollaborationApp,
  createCollaborationTranslator,
  IssueConversationDrawers,
  type CollaborationHostAdapter,
  type CollaborationIssueDetailRenderContext,
  type CollaborationIssue,
  type SharedWorkspaceApi,
  type WorkspaceTaskBinding,
} from '@wegent/collaboration'

import { ProjectWebActions } from './ProjectWebActions'
import { type CloudLoopItem, type CloudProject } from '@/api/deliveries'
import { loopItemLocalProject } from '@/api/localProjectAssociation'
import { useTranslation } from '@/hooks/useTranslation'

import { useAppPreferencesState } from '@/features/app-preferences/useAppPreferencesState'
import { useExperimentalFeaturesEnabled } from '@/features/experimental-features/useExperimentalFeaturesEnabled'
import { getChangeRequestMonitor } from '@/features/workbench/changeRequestMonitor'

import { TransientNotice } from '@/components/common/TransientNotice'
import { resolveDeviceResourceSettingsOptions } from './deviceResourceSettings'

import { normalizeClipboardImageFiles } from '@/lib/clipboard-images'

import { createWeworkProjectAgentConfigurationHost } from '@/features/collaboration/WeworkProjectAgentConfigurationHost'

import { issueDispatchPersonalTaskInput } from '@/features/notifications/NotificationTaskSourceContext'
import { humanTaskDispatchInput } from './humanTaskDispatch'

import { useOptionalCloudConnection } from '@/features/cloud-connection/useCloudConnection'
import { useCloudIssueApis } from './useCloudIssueApis'
import { SharedIssueSourceButton } from './SharedIssueSourceButton'

import { getIssueExecutionDeviceNames } from '@/lib/workbench-device'
import { runtimeConversationKey } from '@/features/workbench/runtimeConversationCache'
import { WORKSPACE_TAB_LIST_ID } from '@/features/workspace-tabs/workspaceTabs'
import { isRuntimeTaskExecutionRunning } from '@/features/workbench/runtimeTaskLifecycle/projection'
import { AiChatModal } from './AiChatModal'
import { ProjectIssueCard } from './ProjectIssueCard'
import {
  useIssueTaskExecutionStates,
  useIssueTaskLifecycleLookup,
} from './issueTaskExecutionStates'
import { TodoEditor } from './IssueEditorViews'

import { workItemComposerReference } from './workItemTaskInput'
import {
  loadProjectSpaceCodeWorkspacePreference,
  saveProjectSpaceCodeWorkspacePreference,
} from './projectSpaceCodeWorkspacePreference'

import { toWeworkIssueTaskBinding, issueExecutionAddress } from './weworkCollaborationRuntime'
import type { WeworkSharedProjectProps } from './weworkCollaborationTypes'
export function WeworkSharedProject({
  workspaceActive,
  api,
  detailServices,
  devices,
  focusedCommentId,
  focusedCommentRequestKey,
  focusedItemId,
  localProjects,
  locale,
  location,
  onFocusedItemHandled,
  onOpenSettings,
  onOpenStandInSettings,
  standInDeviceId,
  onOpenRuntimeTask,
  onCancelRuntimeTask,
  project,
  conversationRequest,
  onOpenProjectConversation,
  runtimeTaskLifecycle,
  runtimeWork,
  runtimePort,
  services,
  setLocation,
  userId,
  workspace,
  personalIssue,
  workbenchSettings,
}: WeworkSharedProjectProps) {
  const { t } = useTranslation('common')
  const preferences = useAppPreferencesState()
  const experimentalFeaturesEnabled = useExperimentalFeaturesEnabled()
  const activeFocusedTarget =
    focusedItemId && focusedCommentRequestKey
      ? `${focusedItemId}:${focusedCommentRequestKey}`
      : null
  const [issueOpenState, setIssueOpenState] = useState(() => ({
    issueId: activeFocusedTarget ? (focusedItemId ?? '') : '',
    sequence: activeFocusedTarget ? 1 : 0,
    lastFocusedTarget: activeFocusedTarget,
  }))
  if (activeFocusedTarget !== issueOpenState.lastFocusedTarget) {
    setIssueOpenState(current =>
      activeFocusedTarget && focusedItemId
        ? {
            issueId: focusedItemId,
            sequence: current.sequence + 1,
            lastFocusedTarget: activeFocusedTarget,
          }
        : {
            ...current,
            lastFocusedTarget: null,
          }
    )
  }
  const recordIssueOpen = useCallback((issueId: string) => {
    setIssueOpenState(current => ({
      ...current,
      issueId,
      sequence: current.sequence + 1,
    }))
  }, [])
  const [closedConversationRequestKey, setClosedConversationRequestKey] = useState<string>()
  const conversationRequestKey = conversationRequest?.key
  const projectChatOpen = Boolean(
    conversationRequestKey && conversationRequestKey !== closedConversationRequestKey
  )
  const issueChangeRequestMonitor =
    services.deviceApi && (preferences?.preferences.changeRequestStatusEnabled ?? true)
      ? getChangeRequestMonitor(services.deviceApi)
      : null
  const [localDetailExpanded, setLocalDetailExpanded] = useState(false)
  const detailExpanded = personalIssue?.detailExpanded ?? localDetailExpanded
  const setDetailExpanded = personalIssue?.onDetailExpandedChange ?? setLocalDetailExpanded
  const cloudConnection = useOptionalCloudConnection()
  const personalIssuesApi = useCloudIssueApis(cloudConnection)?.personal
  const lifecycle = useContext(RuntimeTaskLifecycleContext)
  const sessionOwner = [
    lifecycle,
    project.id,
    project.project_store,
    userId,
    cloudConnection.apiBaseUrl,
    cloudConnection.user?.id,
  ]
  const createSession = () => ({
    owner: sessionOwner,
    source: createWeworkProjectSession({ project, userId }),
    workingMethods: createWorkingMethodsRefresh(lifecycle),
  })
  const [ownedSession, setOwnedSession] = useState(createSession)
  let currentSession = ownedSession
  if (ownedSession.owner.some((value, index) => value !== sessionOwner[index])) {
    currentSession = createSession()
    setOwnedSession(currentSession)
  }
  const { source: session, workingMethods } = currentSession
  const closeTaskConversation = session.closeConversation
  const notify = session.notify
  const clearNotice = session.clearNotice
  const [pinnedProgressIssueId, setPinnedProgressIssueId] = useState<string | null>(null)
  if (location.issueId && pinnedProgressIssueId !== null) setPinnedProgressIssueId(null)
  const workspaceId =
    project.workspace_id === undefined ? (workspace?.id ?? null) : project.workspace_id
  // Viewer roles can change without a new project version. Resolving the
  // workspace directory alone must not reset an already open Issue.
  const viewer = useMemo(
    () => ({
      api,
      session,
      workspaceId,
      role: project.access_role,
      workspaceRole: project.workspace_access_role,
    }),
    [api, session, workspaceId, project.access_role, project.workspace_access_role]
  )
  const readCatalogScope = useStableEvent((owner: typeof viewer) => {
    if (owner !== viewer) return null
    const full = workspaceId && workspace?.id === workspaceId && 'access_role' in workspace
    return { project, listWorkspaceId: full ? workspaceId : undefined }
  })
  const scopedApi = useMemo<SharedWorkspaceApi>(
    () => ({
      ...api,
      projects: {
        ...api.projects,
        listForIssueHierarchy: () => api.projects.list(),
        list: async () => {
          const before = readCatalogScope(viewer)
          if (!before) return []
          const projects = await api.projects.list(before.listWorkspaceId)
          const after = readCatalogScope(viewer)
          if (!after) return []
          if (before.listWorkspaceId) return after.listWorkspaceId ? projects : [after.project]
          return projects.filter(candidate => String(candidate.id) === String(after.project.id))
        },
        create: input =>
          api.projects.create({
            ...input,
            ...(workspaceId ? { workspaceId } : {}),
          }),
      },
      issues: {
        ...api.issues,
        async getBoardSnapshot(projectId) {
          const snapshot = await api.issues.getBoardSnapshot(projectId)
          session.reconcileBindings(
            snapshot.taskBindings.map(binding => ({
              deviceId: binding.deviceId,
              taskId: binding.taskId,
            }))
          )
          return snapshot
        },
      },
    }),
    [api, viewer, workspaceId, readCatalogScope, session]
  )
  const projectAgentConfiguration = useMemo(
    () =>
      createWeworkProjectAgentConfigurationHost(
        services.agentResourceApi,
        services.localProjectChatAgentApi,
        project.project_store === 'local' ? detailServices?.modelApi : undefined,
        services.pluginApi,
        services.deviceApi,
        project.project_store !== 'local' && detailServices
          ? { agents: api.agents, modelApi: detailServices.modelApi, name: project.name }
          : undefined,
        {
          userId: Number(cloudConnection.user?.id ?? userId),
          standInApi: services.standInApi,
          personalAssistantAccountApi: services.personalAssistantAccountApi,
          getLocalRuntimeSidebarIdentity: services.getLocalRuntimeSidebarIdentity,
        }
      ),
    [
      cloudConnection.user?.id,
      userId,
      services.standInApi,
      services.personalAssistantAccountApi,
      services.getLocalRuntimeSidebarIdentity,
      services.agentResourceApi,
      services.localProjectChatAgentApi,
      project.project_store,
      services.pluginApi,
      services.deviceApi,
      api.agents,
      detailServices,
      project.name,
    ]
  )
  const account = useProgramAccount()
  const integrationDevice = useMemo(() => {
    if (!account) return
    return async () => {
      const { projectIntegrationDevice } = await import('./projectIntegrations')
      account.throwIfAborted()
      return projectIntegrationDevice({
        project,
        userId,
        services,
        account,
        cloud: cloudConnection,
      })
    }
  }, [account, project, userId, services, cloudConnection])
  const projectHost = useMemo<CollaborationHostAdapter>(
    () => ({
      settingsPages: DesktopProjectSettingsPages,
      integrationDevice,
      workbenchSettings,
      issueCreateDialog: {
        suspended: workspaceActive === false,
        persistentElements: [`#${WORKSPACE_TAB_LIST_ID}`],
      },
      onInvitedIssueViewed: reportInvitedIssueViewed,
      renderBoardToolbarAction: onOpenProjectConversation
        ? () => (
            <Tooltip label={t('workbench.project_space_chat.open')} side="bottom" onlyWhenTruncated>
              <ControlButton
                variant="unstyled"
                type="button"
                data-testid="project-space-chat-open"
                aria-label={t('workbench.project_space_chat.open')}
                aria-expanded={projectChatOpen}
                onClick={() => {
                  if (projectChatOpen) setClosedConversationRequestKey(conversationRequestKey)
                  else onOpenProjectConversation()
                }}
                className="project-board-compact-action inline-flex min-h-11 shrink-0 items-center gap-2 whitespace-nowrap rounded-lg border border-border bg-background px-3 text-sm text-text-secondary hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-8"
              >
                <MessageSquare className="h-4 w-4" aria-hidden="true" />
                <span className="project-board-action-label">
                  {t('workbench.project_space_chat.open')}
                </span>
              </ControlButton>
            </Tooltip>
          )
        : undefined,
      renderProjectHeaderAction: currentProject => (
        <div className="flex items-center gap-2">
          <ProjectWebActions project={currentProject} />
          {experimentalFeaturesEnabled && (
            <ProjectCoordinatorConversation
              key={`${currentProject.project_store}:${currentProject.id}:${userId}`}
              api={scopedApi}
              project={currentProject}
              services={services}
              userId={Number(userId)}
              devices={devices ?? []}
              onOpenTask={onOpenRuntimeTask}
              onPublished={() => session.requestRefresh()}
              onOpenIssue={issueId => {
                session.closeConversation()
                recordIssueOpen(issueId)
                setLocation(current => ({ ...current, projectView: 'board', issueId }))
                if (focusedItemId) onFocusedItemHandled?.()
              }}
              onOpenGroupSettings={() => {
                session.closeConversation()
                setLocation(current => ({
                  ...current,
                  projectView: 'board',
                  projectId: null,
                  workspaceId: null,
                  workspaceView: 'home',
                  projectSettingsSection: null,
                  rootView: 'agents',
                  agentTeamProjectId: currentProject.id,
                  issueId: null,
                }))
              }}
            />
          )}
          <StandInPopover
            key={currentProject.id}
            project={currentProject}
            devices={devices}
            services={services}
            userId={Number(userId)}
            onOpenPersonalSettings={onOpenStandInSettings}
            initialDeviceId={standInDeviceId}
          />
        </div>
      ),
      capabilities: {
        automation: true,
        dingtalkAitable: true,
        projectLocation: project.project_store === 'local' ? 'local' : 'cloud',
      },
      location: {
        projectId: String(project.id),
        issueId: personalIssue?.issue.id ?? location.issueId,
        view: location.projectView,
        rootView: 'home',
        projectSettingsSection: location.projectSettingsSection,
      },
      navigate: next =>
        leaveWorkbench(String(project.id), () => {
          if (session.openPersonalIssue(next.issueId)) return
          session.retainConversationForIssue(next.issueId)
          if (next.issueId) recordIssueOpen(next.issueId)
          setLocation(current => ({
            ...current,
            workspaceId: next.projectId === project.id ? workspaceId : null,
            workspaceView: 'projects',
            projectId: next.projectId,
            projectView: next.view,
            projectSettingsSection:
              next.view === 'manage' ? (next.projectSettingsSection ?? null) : null,
            issueId: next.issueId,
          }))
          if (!next.issueId && focusedItemId && next.projectId === project.id)
            onFocusedItemHandled?.()
        }),
      notify,
      ...(onOpenSettings
        ? {
            manageResource: (kind: 'agents' | 'environments', resourceId?: string) => {
              if (kind !== 'environments') return
              onOpenSettings(
                resolveDeviceResourceSettingsOptions(
                  resourceId,
                  project.project_store === 'local' ? 'local' : 'cloud'
                )
              )
            },
          }
        : {}),
      projectAgentConfiguration: {
        ...projectAgentConfiguration,
        subscribeWorkingMethods: workingMethods.subscribeWorkingMethods,
        reviewWorkingMethods: onOpenProjectConversation
          ? (agent, preview) => onOpenProjectConversation({ agent, preview })
          : undefined,
      },
    }),
    [
      session,
      workspaceActive,
      personalIssue,
      workbenchSettings,
      integrationDevice,
      focusedItemId,
      devices,
      experimentalFeaturesEnabled,
      onOpenProjectConversation,
      projectChatOpen,
      conversationRequestKey,
      t,
      scopedApi,
      onOpenRuntimeTask,
      onFocusedItemHandled,
      services,
      projectAgentConfiguration,
      workingMethods,
      userId,
      location.issueId,
      location.projectSettingsSection,
      location.projectView,
      onOpenSettings,
      onOpenStandInSettings,
      standInDeviceId,
      notify,
      project.id,
      project.project_store,
      recordIssueOpen,
      setLocation,
      workspaceId,
    ]
  )
  const editorProject = useMemo(
    () =>
      ({
        ...project,
        location: project.project_store === 'local' ? 'local' : 'cloud',
      }) as unknown as CloudProject,
    [project]
  )
  const taskOwnerUserId = project.project_store === 'local' ? 0 : userId
  const deviceNamesById = useMemo(
    () =>
      getIssueExecutionDeviceNames(
        devices ?? [],
        runtimeWork,
        t('workbench.runtime_config_current_device_source')
      ),
    [devices, runtimeWork, t]
  )
  const issueTaskExecutionStates = useIssueTaskExecutionStates(runtimeTaskLifecycle)
  const getIssueTaskLifecycle = useIssueTaskLifecycleLookup(runtimeTaskLifecycle)
  const runtimeRunningByAddress = useMemo(() => {
    const running = new Map<string, boolean>()
    const workspaces = [
      ...(runtimeWork?.projects ?? []).flatMap(item => item.deviceWorkspaces),
      ...(runtimeWork?.chats ?? []),
    ]
    for (const runtimeWorkspace of workspaces) {
      for (const task of runtimeWorkspace.tasks) {
        const key = runtimeConversationKey({
          deviceId: runtimeWorkspace.deviceId,
          taskId: task.taskId,
        })
        running.set(key, isRuntimeTaskExecutionRunning(task))
      }
    }
    return running
  }, [runtimeWork])
  const isBoundTaskRunning = useCallback(
    ({ deviceId, taskId }: WorkspaceTaskBinding) => {
      const address = { deviceId, taskId }
      const lifecycle = getIssueTaskLifecycle(address)
      return lifecycle
        ? lifecycle.execution.running || lifecycle.turn.active
        : (runtimeRunningByAddress.get(runtimeConversationKey(address)) ?? false)
    },
    [getIssueTaskLifecycle, runtimeRunningByAddress]
  )
  const isIssueRunning = useCallback(
    (_issue: CollaborationIssue, bindings: WorkspaceTaskBinding[]) =>
      bindings.some(isBoundTaskRunning),
    [isBoundTaskRunning]
  )
  // Local archives require the Runtime to stop first. Cloud archives own the
  // tombstone and cancellation transaction in the Backend before stopping work.
  const prepareIssueArchive = useCallback(
    async (issue: CollaborationIssue) => {
      if (!onCancelRuntimeTask) return
      const bindings = await scopedApi.taskBindings.list(issue.id)
      const running = bindings.filter(isBoundTaskRunning)
      await Promise.all(
        running.map(binding =>
          onCancelRuntimeTask({ deviceId: binding.deviceId, taskId: binding.taskId })
        )
      )
    },
    [isBoundTaskRunning, onCancelRuntimeTask, scopedApi]
  )
  const sessionInput = useMemo(
    () => ({
      project,
      api,
      projectChatClient: detailServices?.projectChatClient,
      standInApi: services.standInApi,
      runtimeAvailable: Boolean(runtimePort),
      personalIssue,
      focusedItemId,
      runtimeWork,
      runtimeTaskLifecycle,
      detailExpanded,
      locationIssueId: projectHost.location.issueId,
      navigateIssue: (issueId: string) =>
        projectHost.navigate({ ...projectHost.location, issueId }),
      onOpenRuntimeTask,
      t,
    }),
    [
      project,
      api,
      detailServices?.projectChatClient,
      services.standInApi,
      runtimePort,
      personalIssue,
      focusedItemId,
      runtimeWork,
      runtimeTaskLifecycle,
      detailExpanded,
      projectHost,
      onOpenRuntimeTask,
      t,
    ]
  )
  const subscribeSession = useCallback(
    (listener: () => void) => session.subscribe(listener, sessionInput),
    [session, sessionInput]
  )
  const { taskComposer, notice, refreshProjectRequestKey, executionProject } = useSyncExternalStore(
    subscribeSession,
    session.getSnapshot,
    session.getSnapshot
  )
  const openNewTaskConversation = session.openNewConversation
  const openBoundTaskConversation = session.openBoundConversation
  const codeWorkspacePreference = loadProjectSpaceCodeWorkspacePreference(userId, {
    projectStore: project.project_store,
    projectId: String(project.id),
  })
  const issueLocalProjectId = taskComposer
    ? (loopItemLocalProject(taskComposer.issue as unknown as CloudLoopItem)?.id ?? null)
    : null
  const initialLocalProjectId =
    issueLocalProjectId ?? codeWorkspacePreference?.localProjectId ?? null
  const initialDeviceWorkspaceId =
    initialLocalProjectId === codeWorkspacePreference?.localProjectId
      ? (codeWorkspacePreference?.deviceWorkspaceId ?? null)
      : null
  const conversationPanel =
    taskComposer && runtimePort ? (
      <AiChatModal
        key={taskComposer.conversationKey}
        project={executionProject as unknown as CloudProject}
        localProjects={localProjects}
        task={taskComposer.issue as unknown as CloudLoopItem}
        initialLocalProjectId={initialLocalProjectId}
        initialDeviceWorkspaceId={initialDeviceWorkspaceId}
        initialTaskRequest={taskComposer.taskRequest}
        taskTitle={taskComposer.dispatch?.taskTitle}
        open
        embedded
        initialTaskInput={
          taskComposer.dispatch
            ? `${workItemComposerReference(project, taskComposer.issue)} ${issueDispatchPersonalTaskInput(taskComposer.dispatch)}`
            : workItemComposerReference(project, taskComposer.issue)
        }
        initialAddress={taskComposer.address}
        onClose={closeTaskConversation}
        onAddressChange={address => {
          session.updateConversationAddress(taskComposer.conversationKey, address)
        }}
        onOpenRuntimeTask={onOpenRuntimeTask}
        prepareTask={address =>
          prepareIssueRuntimeTask({
            port: runtimePort,
            project,
            address,
            issues: scopedApi.issues,
            onStatusError: error => notify(error || t('task_board_status_update_failed'), 'error'),
            issueId: taskComposer.issue.id,
            title: taskComposer.dispatch?.taskTitle ?? taskComposer.issue.title,
            dispatch: taskComposer.dispatch
              ? {
                  humanAssignmentId: taskComposer.dispatch.humanAssignmentId,
                  dispatchId: taskComposer.dispatch.dispatchId,
                  dispatchRoundId: taskComposer.dispatch.roundId,
                  assignmentId: taskComposer.dispatch.assignmentId,
                }
              : (taskComposer.humanTaskBinding ?? null),
          })
        }
        onTaskCreated={async (address, localProject, deviceWorkspaceId) => {
          if (localProject) {
            saveProjectSpaceCodeWorkspacePreference(
              userId,
              {
                projectStore: project.project_store,
                projectId: String(project.id),
              },
              {
                localProjectId: localProject.id,
                deviceWorkspaceId,
              }
            )
          }
          session.updateConversationAddress(taskComposer.conversationKey, address)
          session.requestRefresh()
        }}
      />
    ) : null

  const renderIssueEditor = (
    {
      commentBoard,
      api: issueApi,
      issue,
      allIssues,
      assignments,
      taskBindings,
      onRead,
      onChange,
      onCreateTask,
      onDelete,
      onOpenRelatedIssue,
      onAddChild,
    }: CollaborationIssueDetailRenderContext,
    closeDrawers: () => void
  ) => (
    <TodoEditor
      commentBoard={commentBoard}
      key={issue.id}
      getRuntimeTranscript={services.runtimeWorkApi?.getRuntimeTranscript}
      mode="edit"
      focusedCommentId={focusedItemId === issue.id ? focusedCommentId : null}
      focusedCommentRequestKey={focusedItemId === issue.id ? focusedCommentRequestKey : null}
      sharedApi={issueApi}
      api={services.deliveryApi}
      presentation="workspace-panel"
      workspacePanelFill
      readFirst
      showPanelControls
      showFullscreenControl={!personalIssue}
      headerActions={
        <>
          {project.project_store === 'backend' &&
            personalIssuesApi &&
            Number(cloudConnection.user?.id) === issue.created_by_user_id && (
              <SharedIssueSourceButton
                key={issue.id}
                api={personalIssuesApi}
                issueId={issue.id}
                onOpen={closeDrawers}
              />
            )}
          {personalIssue?.onDetailExpandedChange || personalIssue?.presentation === 'drawer' ? (
            <ControlButton
              variant="unstyled"
              type="button"
              data-testid="personal-issue-detail-expand"
              aria-label={t(
                detailExpanded
                  ? 'workbench.restore_right_workspace_panel'
                  : 'workbench.expand_right_workspace_panel'
              )}
              aria-pressed={detailExpanded}
              onClick={() => setDetailExpanded(!detailExpanded)}
              className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-md md:h-8 md:w-8 text-text-secondary hover:bg-muted hover:text-text-primary"
            >
              {detailExpanded ? (
                <Minimize2 aria-hidden="true" className="h-4 w-4" />
              ) : (
                <Maximize2 aria-hidden="true" className="h-4 w-4" />
              )}
            </ControlButton>
          ) : null}
          {personalIssue?.onOpenInProject ? (
            <Tooltip label={t('personalHome.openInProject')} side="bottom">
              <ControlButton
                variant="unstyled"
                type="button"
                data-testid="personal-home-open-in-project"
                aria-label={t('personalHome.openInProject')}
                onClick={personalIssue.onOpenInProject}
                className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-md md:h-8 md:w-8 text-text-secondary hover:bg-muted hover:text-text-primary"
              >
                <ArrowUpRight aria-hidden="true" className="h-4 w-4" />
              </ControlButton>
            </Tooltip>
          ) : null}
        </>
      }
      item={issue as unknown as CloudLoopItem}
      project={editorProject}
      allItems={allIssues as unknown as CloudLoopItem[]}
      showChildren={false}
      onOpenRelatedIssue={related => onOpenRelatedIssue(related as unknown as CollaborationIssue)}
      onAddChild={onAddChild}
      projectChatAgentApi={detailServices?.projectChatAgentApi}
      projectChatClient={detailServices?.projectChatClient}
      selfManagedExecution={project.project_store === 'local'}
      currentUserId={editorProject.current_user_id ?? userId}
      currentAssignment={
        assignments
          .filter(assignment => assignment.status === 'active')
          .sort((left, right) => left.updated_at.localeCompare(right.updated_at))
          .at(-1) ?? null
      }
      localProjects={localProjects}
      initialTaskBindings={taskBindings.map(toWeworkIssueTaskBinding)}
      taskExecutionStates={issueTaskExecutionStates(taskBindings)}
      deviceNamesById={deviceNamesById}
      selectedTaskId={
        taskComposer?.issue.id === issue.id ? (taskComposer.address?.taskId ?? null) : null
      }
      aitableApi={project.task_provider === 'dingtalk_aitable' ? services.aitableApi : undefined}
      existingTaskSource={
        runtimePort
          ? {
              work: runtimeWork,
              loadCloudWork: services.cloudBackgroundApi?.listRuntimeWork,
              port: runtimePort,
            }
          : undefined
      }
      onCreateTask={onCreateTask}
      onDelete={onDelete}
      deleteLabel={createCollaborationTranslator(locale)('todo.archive_issue')}
      onOpenRuntimeTask={
        runtimePort
          ? address => session.openIssueExecutionConversation(issue, address)
          : onOpenRuntimeTask
      }
      onStartHumanTaskFromReply={({ issueId, dispatch }) =>
        String(issueId) === String(issue.id)
          ? openNewTaskConversation(issue, humanTaskDispatchInput(dispatch))
          : undefined
      }
      onReviewTaskApproval={
        onOpenRuntimeTask
          ? task =>
              void onOpenRuntimeTask(
                issueExecutionAddress(
                  task,
                  runtimeWork,
                  String(project.id),
                  issue.id,
                  project.project_store
                )
              )
          : undefined
      }
      onOpenTaskConversation={
        runtimePort
          ? task =>
              void openBoundTaskConversation(
                issue,
                issueExecutionAddress(
                  task,
                  runtimeWork,
                  String(project.id),
                  issue.id,
                  project.project_store
                )
              )
          : onOpenRuntimeTask
            ? task =>
                onOpenRuntimeTask(
                  issueExecutionAddress(
                    task,
                    runtimeWork,
                    String(project.id),
                    issue.id,
                    project.project_store
                  )
                )
            : undefined
      }
      onEscape={taskComposer?.issue.id === issue.id ? closeTaskConversation : closeDrawers}
      onUpdated={updated => {
        if (import.meta.env.MODE === 'e2e' || import.meta.env.VITE_WEWORK_E2E === 'true') {
          console.info(
            '[wework-board-refresh] ' +
              JSON.stringify({
                source: 'issue-replacement',
                issueId: updated.id,
                issueVersion: updated.version,
                displayedVersion: issue.version,
                timestampMs: Date.now(),
              })
          )
        }
        onChange(updated as unknown as CollaborationIssue)
      }}
      onRead={updated => onRead(updated as unknown as CollaborationIssue)}
      onClose={closeDrawers}
    />
  )

  const renderIssueDetail = (context: CollaborationIssueDetailRenderContext) => (
    <IssueConversationDrawers
      active={workspaceActive}
      embedded={Boolean(personalIssue)}
      key={context.issue.id}
      label={createCollaborationTranslator(locale)('todo.issue_details')}
      conversation={taskComposer?.issue.id === context.issue.id ? conversationPanel : null}
      conversationKey={taskComposer?.conversationKey}
      openRequestKey={
        issueOpenState.issueId === context.issue.id && issueOpenState.sequence > 0
          ? String(issueOpenState.sequence)
          : undefined
      }
      onClose={() => {
        closeTaskConversation()
        context.onClose()
      }}
      onCloseConversation={closeTaskConversation}
    >
      {closeDrawers => renderIssueEditor(context, closeDrawers)}
    </IssueConversationDrawers>
  )

  return (
    <div
      className="issue-drawer-workspace relative flex h-full min-h-0 min-w-0"
      data-testid="issue-drawer-workspace"
    >
      <TransientNotice
        message={notice?.message ?? null}
        tone={notice?.tone}
        onClear={clearNotice}
      />
      <div className="min-w-0 flex-1">
        {personalIssue ? (
          <IssueConversationDrawers
            embedded
            key={personalIssue.issue.id}
            label={createCollaborationTranslator(locale)('todo.issue_details')}
            conversation={
              taskComposer?.issue.id === personalIssue.issue.id ? conversationPanel : null
            }
            conversationKey={taskComposer?.conversationKey}
            onClose={() => {
              closeTaskConversation()
              personalIssue.onClose?.()
            }}
            onCloseConversation={closeTaskConversation}
          >
            {closeDrawers => (
              <PersonalHomeIssuePanel
                {...personalIssue}
                onClose={closeDrawers}
                api={scopedApi}
                locale={locale}
                dialogOptions={projectHost.issueCreateDialog}
                normalizePastedFiles={normalizeClipboardImageFiles}
                onCreateError={message => notify(message, 'error')}
                renderDetail={context => renderIssueEditor(context, closeDrawers)}
                refreshKey={refreshProjectRequestKey}
                onCreateTask={runtimePort ? issue => openNewTaskConversation(issue) : undefined}
              />
            )}
          </IssueConversationDrawers>
        ) : (
          <>
            <CollaborationApp
              participationUserId={
                project.project_store === 'local'
                  ? (services.localParticipationIdentity?.viewerUserIds ?? taskOwnerUserId)
                  : taskOwnerUserId
              }
              isIssueRunning={isIssueRunning}
              parentGroupingEnabled
              api={scopedApi}
              initialProject={project}
              onProjectChange={session.projectUpdated}
              host={projectHost}
              locale={locale}
              showProjectBack={false}
              refreshProjectRequestKey={refreshProjectRequestKey}
              issueArchiveEnabled
              normalizePastedFiles={normalizeClipboardImageFiles}
              onPrepareIssueArchive={
                project.project_store === 'local' ? prepareIssueArchive : undefined
              }
              onCreateTask={
                runtimePort
                  ? async (_taskProject, issue) => openNewTaskConversation(issue)
                  : undefined
              }
              renderIssueDetail={renderIssueDetail}
              renderBoardIssueCard={({
                metadata,
                childrenAction,
                display,
                focused,
                issue,
                onOpen,
                onDelete,
                taskBindings,
              }) => (
                <ProjectIssueCard
                  issue={issue}
                  projectStore={project.project_store}
                  userId={userId}
                  taskBindings={taskBindings.length ? taskBindings : undefined}
                  runtimeWork={taskBindings.length ? runtimeWork : undefined}
                  runtimeRunningByAddress={
                    taskBindings.length ? runtimeRunningByAddress : undefined
                  }
                  metadata={metadata}
                  childrenAction={childrenAction}
                  display={display}
                  focused={focused}
                  projectChatClient={detailServices?.projectChatClient}
                  getRuntimeTranscript={services.runtimeWorkApi?.getRuntimeTranscript}
                  onOpen={onOpen}
                  onDelete={onDelete}
                  archiveLabel={t('todo.archive_issue', '归档任务')}
                  onOpenRuntimeTask={
                    runtimePort
                      ? address => {
                          void openBoundTaskConversation(issue, address)
                        }
                      : onOpenRuntimeTask
                  }
                  issueChangeRequestMonitor={issueChangeRequestMonitor}
                />
              )}
            />
          </>
        )}
      </div>
      {projectChatOpen && (
        <ProjectSpaceChatSidebar
          key={`${project.project_store}:${project.id}:${conversationRequestKey}`}
          project={editorProject}
          localProjects={localProjects}
          localExecution
          startNew
          review={conversationRequest?.review}
          onReviewAddress={workingMethods.onReviewAddress}
          onClose={() => setClosedConversationRequestKey(conversationRequestKey)}
        />
      )}
    </div>
  )
}
