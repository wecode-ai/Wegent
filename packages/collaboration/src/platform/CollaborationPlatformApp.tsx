import { IssueStatusProjects } from '../issue-detail/ChildIssueStatus'
import { ProjectLinkActions } from '../WebLinkActions'
import { AgreementCenter } from './AgreementCenter'
import { Button as ControlButton } from '../markdown/Button'
import { PlatformInvitedIssueAccess } from './PlatformInvitedIssueAccess'
import { useInvitedIssueRoute } from './useInvitedIssueRoute'
// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { useCallback, useMemo, useState, useSyncExternalStore } from 'react'
import { IssueHomeLauncher } from './PlatformIssueHomeLauncher'
import { RootTeamEditor } from './PlatformRootTeamEditor'
import { renderPlatformWorkspaceContent } from './PlatformWorkspaceContent'
import { PlatformProjectCreateDialog } from './PlatformProjectCreateDialog'
import {
  PageHeader,
  EmptyState,
  FirstWorkStarter,
  WorkItemsPage,
  WorkspaceProjectPicker,
} from './PlatformWorkspaceViews'
import { createWorkspaceAgentConfigurationApi } from './platformWorkspaceAgentApi'
import { useIssueHomeProjects, usePlatformCreationState } from './usePlatformCreationState'
import { createPlatformIssueCreationState } from './platformIssueCreationState'
import { CollaborationTemplateContext } from '../templates/context'
import { ProjectTemplates } from './ProjectTemplates'
import { ProjectNavigationUpdates } from '../projectNavigationUpdates'
import { projectDirectory } from '../projectDirectory'
import { CollaborationCollapsedSidebarControl } from './CollaborationSidebarControl'
import { useDeviceCatalog } from './useDeviceCatalog'
import { platformMessages } from './platformMessages'
import { projectsLoading } from './platformNavigationCollections'
import { CollaborationProjectsView } from './CollaborationProjectsView'
import { ProjectAgentPages } from './ProjectAgentPages'
import { AgentMarketPages } from './AgentMarketPages'
import { createRootAgent, editRootAgent, type RootAgentForm } from './PlatformAgentForm'
import { ResourceCatalogPage } from './ResourceCatalogPage'
import type { ResourceCatalogKind, ResourceSource } from './resourceCatalogModel'
import { CollaborationApp } from '../CollaborationApp'
import { ProjectLoadingSkeleton } from '../project-shell'
import { ProjectArchiveDialog } from './ProjectArchiveDialog'
import { WorkspaceCreateDialog } from './WorkspaceCreateDialog'
import { collaborationMessages, createCollaborationTranslator } from '../i18n'
import type { WorkspaceMyWorkItem } from '../ports/SharedWorkspaceApi'
import type {
  CollaborationOwnedAgent,
  CollaborationProject,
  ProjectSettingsSectionId,
} from '../types'
import type { CollaborationDomain, CollaborationWorkspaceView } from './types'
import { navigateWithin } from './workspaceNavigation'
import { CollaborationPlatformNavigation } from './CollaborationPlatformNavigation'
import { currentRootView, ProjectWorkbench, rootLocation } from './CollaborationPrimaryNavigation'
import { MyWorkRouteContext } from './MyWorkControls'
import { useCollaborationPlatformController } from './useCollaborationPlatformController'
import { isCurrentDeviceCollaborationAgent } from './useGroupConfiguration'
import { workspaceIssueOperationState } from './workspaceOperations'

export type {
  CollaborationProjectRendererContext,
  CollaborationProjectRendererWorkspaceContext,
} from './platformAppTypes'
import type { CollaborationPlatformAppProps } from './platformAppTypes'

export function CollaborationPlatformApp(
  props: React.ComponentProps<typeof CollaborationPlatformAppContent>
) {
  return (
    <CollaborationTemplateContext.Provider
      key={props.host.accountScope}
      value={props.host.templateStore ?? null}
    >
      <AgreementCenter
        api={props.host.currentUser?.id ? props.api.resources?.agentAccess?.agreements : undefined}
        locale={props.locale ?? 'zh-CN'}
      >
        <CollaborationPlatformAppContent {...props} />
      </AgreementCenter>
    </CollaborationTemplateContext.Provider>
  )
}

function CollaborationPlatformAppContent({
  api,
  refreshKey,
  delegationOpen,
  navigationApis,
  host,
  locale = 'zh-CN',
  onCreateTask,
  onReady,
  renderProject,
  renderShell,
  sidebarFooter,
  normalizePastedFiles,
}: CollaborationPlatformAppProps) {
  const messages = platformMessages[locale]
  const translate = createCollaborationTranslator(locale)
  const rootPage = currentRootView(host.location)
  const isMarketPage = rootPage === 'agents'
  const teamProjectId =
    isMarketPage && api.projects.listCollaborationGroups
      ? host.location.agentTeamProjectId
      : undefined
  const isDevicePage = rootPage === 'devices'
  const isStandInPage = rootPage === 'stand-in' && Boolean(host.renderStandInPage)
  const isTemplatePage = rootPage === 'templates' && Boolean(host.templateStore)
  const isPersonalIssuesPage = Boolean(host.renderIssueList && rootPage?.startsWith('issues-'))
  const isIssuePage = Boolean(host.location.projectId && host.location.issueId)
  const deviceCatalog = useDeviceCatalog(api, isDevicePage, refreshKey, host.currentUser)
  const { state, commands, teamAgents } = useCollaborationPlatformController({
    api,
    navigationApis,
    location: host.location,
    loadFailedMessage: messages.loadFailed,
    delegationOpen,
    refreshKey,
  })
  const { domainProjects, rootIssueProject, onSelectProject, hasDraft, onDraftDirtyChange } =
    useIssueHomeProjects(state, host, rootPage === 'home')
  const showComposer = Boolean(domainProjects.length || hasDraft)
  const ownsPageRequests =
    isDevicePage || isStandInPage || isTemplatePage || isPersonalIssuesPage || isIssuePage
  const keepContent = ownsPageRequests || hasDraft
  const navigationLoading = state.navigationPending || projectsLoading(state.projectLists)
  const navigationFailed = state.navigationIncomplete && !navigationLoading
  const defaultProjectWorkspace = useMemo(
    () =>
      state.workspaces.find(
        workspace =>
          workspace.location === 'cloud' &&
          workspace.is_system_default &&
          workspace.access_role === 'Owner'
      ),
    [state.workspaces]
  )
  const {
    creation,
    workspaceDialogOpen,
    projectDialogOpen,
    projectDialogOpener,
    standaloneProjectLocation,
    projectTemplate,
    projectWorkspaceId,
    projectWorkspaceMembers,
    projectWorkspaceAgents,
    projectWorkspaceGroups,
    projectCreationResources,
    projectEnvironmentLoading,
    projectEnvironmentError,
    workspacePickerOpen,
  } = usePlatformCreationState(api, {
    defaultProjectWorkspaceId: defaultProjectWorkspace?.id,
    defaultProject: domainProjects[0],
    state,
    commands,
    host,
    messages,
    ownsPageRequests,
    onReady,
  })
  const { openWorkspaceProjectCreator, startProjectCreation, startStandaloneProjectCreation } =
    creation
  const [mobileNavigationOpen, setMobileNavigationOpen] = useState(false)
  const [archiveProject, setArchiveProject] = useState<CollaborationProject | null>(null)
  const [rootAgentForm, setRootAgentForm] = useState<RootAgentForm | null>(null)
  if (rootAgentForm && !isMarketPage) setRootAgentForm(null)
  const [invitedAgent, setInvitedAgent] = useState<CollaborationOwnedAgent | null>(null)
  if (invitedAgent && !isMarketPage) setInvitedAgent(null)
  const [rootDeviceCreator, setRootDeviceCreator] = useState<{
    source: ResourceSource
    workspaceId?: string
  } | null>(null)
  const [rootTeamCreationWorkspaceId, setRootTeamCreationWorkspaceId] = useState<string | null>(
    null
  )
  const [rootTeamEditingId, setRootTeamEditingId] = useState<string>()
  const projectWorkspace =
    projectWorkspaceId == null
      ? null
      : (state.workspaces.find(workspace => workspace.id === projectWorkspaceId) ??
        (state.workspace?.id === projectWorkspaceId ? state.workspace : null))
  const projectWorkspaceOwnerLabel =
    projectWorkspace == null
      ? null
      : (host.workspaceOwnerOptions?.find(option => option.namespace === projectWorkspace.namespace)
          ?.label ??
        (projectWorkspace.namespace === 'default'
          ? messages.personalOwner
          : projectWorkspace.namespace))
  const projectCreateLocation =
    projectWorkspace?.location ??
    (host.capabilities.projectNavigation === 'projects'
      ? standaloneProjectLocation
      : (host.capabilities.projectLocation ?? 'cloud'))
  const workspaceLocations = host.capabilities.workspaceLocations ?? ['cloud']
  const canCreateCloudWorkspace = workspaceLocations.includes('cloud')
  const collaborationDomain: CollaborationDomain =
    host.location.collaborationDomain ??
    state.workspace?.location ??
    (host.capabilities.projectLocation === 'local' ? 'local' : 'cloud')
  const scopedApi = useMemo(
    () => creation.scopedApi(host.location.workspaceId, host.location.projectId),
    [creation, host.location.projectId, host.location.workspaceId]
  )
  const issueCreation = useMemo(() => createPlatformIssueCreationState(api), [api])
  const issueCreationInput = useMemo(
    () => ({ host, project: rootIssueProject, messages }),
    [host, rootIssueProject, messages]
  )
  const subscribeIssueCreation = useCallback(
    (listener: () => void) => issueCreation.subscribe(issueCreationInput, listener),
    [issueCreation, issueCreationInput]
  )
  const { rootIssueLoading, createdHomeIssue, standInRetry, standInRetrying } =
    useSyncExternalStore(
      subscribeIssueCreation,
      issueCreation.getSnapshot,
      issueCreation.getSnapshot
    )
  const selectedProject = host.location.projectId
    ? commands.projectForBoard(host.location.projectId, state.projects)
    : undefined
  const invitedIssueRoute = useInvitedIssueRoute({
    api: scopedApi,
    projectId: host.location.projectId,
    issueId: host.location.issueId,
    projectReady: Boolean(selectedProject),
    enabled: Boolean(renderProject),
    failureLabel: collaborationMessages[locale].issueUnavailable,
  })
  const invitedRouteMatches = invitedIssueRoute.invited
  const workspaceAgentConfigurationApi = useMemo(
    () =>
      host.location.workspaceId
        ? createWorkspaceAgentConfigurationApi(api, host.location.workspaceId)
        : api,
    [api, host.location.workspaceId]
  )
  const projectResourceAgents = useMemo(() => {
    const agents = new Map<string, CollaborationOwnedAgent>()
    for (const agent of [
      ...state.resources.agents,
      ...state.agents,
      ...projectWorkspaceAgents,
      ...projectCreationResources.agents,
    ]) {
      agents.set(agent.id, agent)
    }
    return [...agents.values()]
  }, [
    projectWorkspaceAgents,
    projectCreationResources.agents,
    state.agents,
    state.resources.agents,
  ])
  const selectedProjectResourceAgents = projectResourceAgents
  const defaultProjectAgentResourceIds = useMemo(
    () =>
      selectedProjectResourceAgents
        .filter(isCurrentDeviceCollaborationAgent)
        .map(agent => agent.id),
    [selectedProjectResourceAgents]
  )
  const openProject = (project: CollaborationProject, section?: ProjectSettingsSectionId) => {
    navigateWithin(host, {
      collaborationDomain: project.project_store === 'local' ? 'local' : 'cloud',
      workspaceId: project.workspace_id ?? null,
      workspaceView: 'projects',
      projectId: project.id,
      projectView: section ? 'manage' : 'board',
      projectSettingsSection: section ?? null,
      issueId: null,
    })
  }
  const automationAvailable = Boolean(host.capabilities.automation && api.automations)
  const openMyWorkItem = (item: WorkspaceMyWorkItem) => {
    const project = projectDirectory.byId(state.projects).get(item.cloud_project_id)
    if (!project && !(item.invited_only && item.cloud_project_id)) {
      host.notify?.(messages.loadFailed, 'error')
      return
    }
    navigateWithin(host, {
      collaborationDomain: project?.project_store === 'local' ? 'local' : 'cloud',
      workspaceId: project?.workspace_id ?? null,
      workspaceView: 'projects',
      projectId: item.cloud_project_id,
      projectView: 'board',
      issueId: item.id,
    })
  }
  const openResourceWorkspace = (workspaceId: string, kind: ResourceCatalogKind) => {
    const workspaceViews: Record<ResourceCatalogKind, CollaborationWorkspaceView> = {
      agents: 'agents',
      teams: 'collaboration-groups',
      devices: 'execution-environments',
    }
    navigateWithin(host, {
      workspaceId,
      workspaceView: workspaceViews[kind],
      projectId: null,
      projectView: 'board',
      issueId: null,
    })
  }
  const bindRootResource = async (
    workspaceId: string,
    kind: ResourceCatalogKind,
    resourceId: string
  ) => {
    if (!api.workspaces) throw new Error('Workspace API is unavailable')
    try {
      if (kind === 'agents') {
        const agent = state.resources.agents.find(candidate => candidate.id === resourceId)
        if (agent?.location === 'local') {
          const workspace = state.workspaces.find(candidate => candidate.id === workspaceId)
          if (workspace?.location !== 'local') {
            throw new Error(
              locale === 'zh-CN'
                ? '本地智能体只能在本地分组中使用'
                : 'Local Agents can only be used in the local space'
            )
          }
          host.notify?.(messages.bindingsSaved, 'success')
          return
        }
        if (!agent?.team_id) throw new Error('Agent cannot be authorized')
        await api.workspaces.addAgent(workspaceId, { teamId: agent.team_id })
      } else if (kind === 'devices') {
        const environment = (
          isDevicePage ? deviceCatalog.items : state.resources.execution_environments
        ).find(candidate => candidate.id === resourceId)
        if (!environment?.device_id) {
          throw new Error('Execution environment cannot be authorized')
        }
        await api.workspaces.addExecutionEnvironment(workspaceId, {
          deviceId: environment.device_id,
        })
      } else {
        openResourceWorkspace(workspaceId, kind)
        return
      }
      if (!creation.isAccountCurrent()) return
      await Promise.all([
        commands.reload(),
        kind === 'devices' && isDevicePage && deviceCatalog.refreshCloud(),
      ])
      if (!creation.isAccountCurrent()) return
      host.notify?.(messages.bindingsSaved, 'success')
    } catch (error) {
      if (creation.isAccountCurrent()) host.notify?.(messages.bindingsSaveFailed, 'error')
      throw error
    }
  }
  const manageRootResource = (
    kind: ResourceCatalogKind,
    resourceId?: string,
    source?: ResourceSource
  ) => {
    if (kind === 'devices') {
      host.manageResource?.('environments', resourceId, source)
      return
    }
    if (kind === 'teams') {
      const group = state.collaborationGroups.find(candidate => candidate.id === resourceId)
      if (group) {
        if (group.owner_type === 'project') {
          host.navigate({
            ...rootLocation(collaborationDomain, 'agents'),
            agentTeamProjectId: group.owner_id,
          })
          return
        }
        setRootTeamEditingId(group.id)
        setRootTeamCreationWorkspaceId(group.workspace_id)
      }
      return
    }
    const agent = state.resources.agents.find(candidate => candidate.id === resourceId)
    if (!agent) return
    const config = host.projectAgentConfiguration
    if (
      config &&
      (agent.location === 'local'
        ? config.renderProjectAgentEditor
        : agent.team_id && (config.renderAgentEditor || api.resources?.agentAccess))
    ) {
      setRootAgentForm(editRootAgent(agent, host))
    } else {
      host.manageResource?.('agents', resourceId, source)
    }
  }
  let content: React.ReactNode
  const refreshingHome = state.refreshing && rootPage === 'home' && host.renderPersonalHome
  if (state.loading && !refreshingHome && !keepContent) {
    content = (
      <ProjectLoadingSkeleton
        label={translate('common.loading', '正在加载…')}
        layout={host.location.projectId && host.location.projectView === 'board' ? 'board' : 'list'}
      />
    )
  } else if (state.error && !keepContent && !isMarketPage) {
    content = (
      <div className="flex items-start gap-2">
        <CollaborationCollapsedSidebarControl className="ml-3 mt-2.5" />
        <div className="collaboration-alert min-w-0 flex-1" role="alert">
          {state.error}
        </div>
      </div>
    )
  } else if (
    host.location.projectId &&
    (isIssuePage ||
      state.workspace ||
      state.workspaceNavigationContext ||
      (selectedProject && !selectedProject.workspace_id))
  ) {
    const workspaceContext = state.workspace ?? state.workspaceNavigationContext
    content =
      renderProject && isIssuePage && !selectedProject && !invitedRouteMatches ? (
        <PlatformInvitedIssueAccess
          error={invitedIssueRoute.error}
          loadError={state.error}
          retry={invitedIssueRoute.retry}
          translate={translate}
        />
      ) : selectedProject && renderProject && !invitedRouteMatches ? (
        renderProject({ project: selectedProject, workspace: workspaceContext })
      ) : (
        <CollaborationApp
          parentGroupingEnabled
          api={scopedApi}
          initialProject={selectedProject}
          issueArchiveEnabled
          normalizePastedFiles={normalizePastedFiles}
          locale={locale}
          showProjectBack={false}
          host={{
            renderProjectHeaderAction: project => (
              <ProjectLinkActions
                project={project}
                translate={translate}
                openInWework={collaborationMessages[locale].openInWework}
              />
            ),
            settingsPages: host.settingsPages,
            workbenchSettings: selectedProject
              ? host.workbenchSettings?.(selectedProject)
              : undefined,
            onInvitedIssueViewed: host.onInvitedIssueViewed,
            capabilities: {
              automation: host.capabilities.automation,
              dingtalkAitable: host.capabilities.dingtalkAitable,
              projectLocation: host.capabilities.projectLocation,
            },
            location: {
              projectId: host.location.projectId,
              issueId: host.location.issueId,
              view: host.location.projectView,
              projectSettingsSection: host.location.projectSettingsSection,
            },
            navigate: location =>
              navigateWithin(host, {
                projectId: location.projectId,
                issueId: location.issueId,
                projectView: location.view,
                ...(host.renderProjectWorkbench && location.view === 'board' && !location.issueId
                  ? { explicitBoard: true }
                  : {}),
                projectSettingsSection: location.projectSettingsSection,
                workspaceView: 'projects',
              }),
            notify: host.notify,
            openExternal: host.openExternal,
            manageResource: host.manageResource,
            projectAgentConfiguration: host.projectAgentConfiguration,
            projectAgentResourceContext: {
              name: workspaceContext?.name ?? selectedProject?.name ?? '',
              namespace:
                workspaceContext && 'namespace' in workspaceContext
                  ? workspaceContext.namespace
                  : 'default',
            },
            defaultAssistant: host.defaultAssistant,
          }}
          onCreateTask={onCreateTask}
        />
      )
    content = (
      <ProjectNavigationUpdates.Provider value={commands}>
        {content}
      </ProjectNavigationUpdates.Provider>
    )
    if (
      selectedProject?.project_store === 'backend' &&
      host.renderProjectWorkbench &&
      !renderProject &&
      !isIssuePage &&
      !invitedRouteMatches
    ) {
      content = host.renderProjectWorkbench(
        selectedProject,
        <ProjectWorkbench
          host={host}
          domain={collaborationDomain}
          projectsLabel={messages.projects}
          projectSurface
        >
          {content}
        </ProjectWorkbench>
      )
    }
  } else if (host.location.projectId) {
    // Opening one project holds the frame instead of painting the workspace
    // home while the project's workspace is still on its way.
    content = (
      <div
        className="collaboration-platform-panel relative flex min-h-32 items-center justify-center p-6"
        data-testid="collaboration-platform-opening-project"
      >
        <div className="flex items-center justify-center text-sm text-text-secondary" role="status">
          {messages.loading}
        </div>
        <CollaborationCollapsedSidebarControl className="absolute left-4 top-3 z-10" />
      </div>
    )
  } else if (
    !state.workspace ||
    isDevicePage ||
    isTemplatePage ||
    host.location.rootView === 'stand-in'
  ) {
    const rootView = host.location.rootView ?? 'home'
    content =
      rootView === 'projects' ? (
        <CollaborationProjectsView
          workspaces={state.workspaces}
          host={host}
          domain={collaborationDomain}
          projects={state.navigationProjects}
          messages={messages}
          locale={locale}
          navigationIncomplete={navigationFailed}
          projectsLoading={navigationLoading}
          onCreateProject={startProjectCreation}
          onOpenProject={openProject}
          onOpenAutomation={
            automationAvailable
              ? project => openProject(project, 'automatic-processing')
              : undefined
          }
        />
      ) : rootView === 'templates' && host.templateStore ? (
        <ProjectTemplates
          key={host.templateStore.library.scope}
          store={host.templateStore}
          api={api}
          navigationApis={navigationApis}
          agentConfiguration={host.projectAgentConfiguration}
          canOpenProject={host.canOpenProject}
          locale={locale}
          onBack={() => host.navigate(rootLocation(collaborationDomain, 'projects'))}
          onCreate={creation.useTemplate}
          catalog={{
            projects: state.navigationProjects,
            loading: state.loading || navigationLoading,
            error: navigationFailed || Boolean(state.error),
            retry: commands.reload,
          }}
          onApplied={(project, hasRule) => {
            commands.registerProject(project)
            openProject(
              project,
              hasRule && automationAvailable ? 'automatic-processing' : undefined
            )
          }}
        />
      ) : rootView === 'stand-in' && host.renderStandInPage ? (
        host.renderStandInPage({
          projects: state.navigationProjects,
          onClose: () =>
            host.navigate({
              ...host.location,
              rootView: 'home',
              workspaceId: null,
              projectId: null,
              issueId: null,
            }),
        })
      ) : rootView === 'agents' || rootView === 'teams' || rootView === 'devices' ? (
        <ResourceCatalogPage
          api={api}
          navigationApis={navigationApis}
          onNavigate={host.navigate}
          domain={collaborationDomain}
          cloudAccess={host.cloudAccess}
          kind={rootView}
          agents={rootView === 'teams' ? (teamAgents.data?.agents ?? []) : state.resources.agents}
          teamAgents={rootView === 'teams' ? teamAgents : undefined}
          unavailableSource={state.resources.unavailableSource}
          agentScope={state.agentScope}
          marketPending={state.marketPending}
          onAgentScopeChange={commands.selectAgentScope}
          loadError={isMarketPage ? state.error : null}
          onRetry={commands.retryMarket}
          groups={state.collaborationGroups}
          environments={
            rootView === 'devices' ? deviceCatalog.items : state.resources.execution_environments
          }
          deviceCatalog={rootView === 'devices' ? deviceCatalog : undefined}
          preferences={
            rootView === 'devices' ? host.renderExecutionEnvironmentPreferences?.() : undefined
          }
          locale={locale}
          currentUserId={host.currentUser?.id}
          onDeleteDevice={
            api.resources?.removeDevice
              ? async device => {
                  try {
                    await api.resources!.removeDevice!(device)
                    if (creation.isAccountCurrent()) deviceCatalog.remove(device.id)
                  } catch (error) {
                    if (creation.isAccountCurrent()) void deviceCatalog.refreshCloud()
                    throw error
                  }
                }
              : undefined
          }
          translate={translate}
          canCreateDevice={Boolean(host.renderDeviceCreator)}
          workspaces={state.workspaces}
          projects={state.navigationProjects}
          ownerOptions={host.workspaceOwnerOptions}
          messages={messages}
          onAddToWorkspace={bindRootResource}
          agentInstances={host.agentInstances}
          onDelegateAgent={
            host.delegateIssue
              ? (agent, instanceId) => {
                  if (agent.team_id && agent.location !== 'local')
                    host.delegateIssue?.({
                      kind: 'agent',
                      id: agent.team_id,
                      ...(instanceId && { instanceId }),
                    })
                }
              : undefined
          }
          onInviteAgent={host.projectAgentConfiguration ? setInvitedAgent : undefined}
          copyToAssistant={host.projectAgentConfiguration?.copyToAssistant}
          onCreateAgent={
            host.projectAgentConfiguration?.renderAgentCreator
              ? () => setRootAgentForm(createRootAgent(messages))
              : undefined
          }
          onCreateDevice={(source, workspaceId) => setRootDeviceCreator({ source, workspaceId })}
          onCreateTeam={workspaceId => {
            setRootTeamEditingId(undefined)
            setRootTeamCreationWorkspaceId(workspaceId)
          }}
          onDeleteAgent={async agent => {
            if (!api.resources?.removeAgent) {
              throw new Error(messages.deleteFailed)
            }
            await api.resources.removeAgent(agent)
            if (!creation.isAccountCurrent()) return
            await commands.refreshAfterAgentRemoval(agent)
          }}
          onDeleteTeam={async group => {
            if (group.owner_type === 'project') {
              if (!api.projects.removeCollaborationGroup) {
                throw new Error(messages.deleteFailed)
              }
              await api.projects.removeCollaborationGroup(group.owner_id, group.id)
            } else {
              if (!api.workspaces) {
                throw new Error(messages.deleteFailed)
              }
              await api.workspaces.removeCollaborationGroup(group.workspace_id, group.id)
            }
            await commands.reload()
          }}
          onManageResource={manageRootResource}
        />
      ) : rootView.startsWith('issues-') && host.renderIssueList ? (
        host.renderIssueList({
          scope:
            rootView === 'issues-created'
              ? 'created'
              : rootView === 'issues-assigned'
                ? 'assigned'
                : 'participating',
          projects: state.navigationProjects,
          onOpenIssue: openMyWorkItem,
        })
      ) : rootView === 'inbox' ? (
        <WorkItemsPage
          title={messages.inbox}
          subtitle={messages.needsYourAction}
          empty={messages.noInboxItems}
          items={state.myWork.filter(item => {
            const operation = workspaceIssueOperationState(item)
            return item.is_unread || operation === 'failed' || operation === 'review'
          })}
          locale={locale}
          messages={messages}
          onOpenItem={openMyWorkItem}
        />
      ) : host.renderPersonalHome && host.createIndependentIssue && !showComposer ? null : (
        <div
          className={
            host.renderPersonalHome || (host.renderIssueComposer && showComposer)
              ? 'collaboration-task-home-page'
              : 'collaboration-platform-page collaboration-home-page'
          }
        >
          {!state.workspaces.length &&
          !host.createIndependentIssue &&
          host.capabilities.projectNavigation !== 'projects' ? (
            <>
              <PageHeader title={messages.issueHomeTitle} subtitle={messages.issueHomeHint} />
              <EmptyState
                title={messages.noSpaces}
                description={messages.noSpacesHint}
                action={
                  canCreateCloudWorkspace ? (
                    <ControlButton
                      variant="unstyled"
                      type="button"
                      className="collaboration-primary-button"
                      onClick={creation.openWorkspaceDialog}
                    >
                      {messages.createWorkspace}
                    </ControlButton>
                  ) : null
                }
              />
            </>
          ) : !showComposer ? (
            <FirstWorkStarter
              onCreateIssue={host.createIndependentIssue}
              messages={messages}
              onCreate={startProjectCreation}
            />
          ) : (
            <IssueHomeLauncher
              embedded={Boolean(host.renderPersonalHome)}
              onTaskCreated={(issue, task, confirmed) => {
                const project = projectDirectory.byId(domainProjects).get(issue.cloud_project_id)
                if (project) issueCreation.recordCreatedTask(project, issue, task, confirmed)
              }}
              draft={host.issueHomeDraft}
              onDraftDirtyChange={onDraftDirtyChange}
              renderTaskComposer={host.renderIssueComposer}
              currentUserId={
                host.renderPersonalHome
                  ? (rootIssueProject?.current_user_id ?? host.currentUser?.id)
                  : undefined
              }
              api={api}
              locale={locale}
              messages={messages}
              projects={domainProjects}
              selectedProjectId={rootIssueProject?.id ?? ''}
              workspaces={state.workspaces}
              onSelectProject={onSelectProject}
              pending={rootIssueLoading}
              onCreateIssue={issueCreation.startRootIssueCreation}
              onOpenExecutionEnvironments={project => openProject(project, 'environments')}
            />
          )}
        </div>
      )
    if (rootView === 'home' && host.renderPersonalHome) {
      content = host.renderPersonalHome({
        contentVisible: !mobileNavigationOpen,
        projects: state.navigationProjects,
        actions: {
          createIssue: host.createIndependentIssue,
          browseTemplates:
            host.templateStore && host.templateNavigation
              ? () => host.navigate(rootLocation(collaborationDomain, 'templates'))
              : undefined,
        },
        createIssue: content,
        createdIssue: createdHomeIssue,
        onCreatedIssueHandled: issueCreation.acknowledgeCreatedIssue,
        onOpenIssue: openMyWorkItem,
      })
    }
  } else {
    content = renderPlatformWorkspaceContent({
      workspace: state.workspace,
      creation,
      openProject,
      state,
      commands,
      host,
      api,
      messages,
      locale,
      translate,
      workspaceAgentConfigurationApi,
      openWorkspaceProjectCreator,
    })
  }

  if (isPersonalIssuesPage) {
    content = (
      <MyWorkRouteContext.Provider
        value={scope => host.navigate(rootLocation(collaborationDomain, `issues-${scope}`))}
      >
        {content}
      </MyWorkRouteContext.Provider>
    )
  }
  content = <IssueStatusProjects projects={state.navigationProjects}>{content}</IssueStatusProjects>
  const sidebar = (
    <CollaborationPlatformNavigation
      locale={locale}
      mobileNavigationOpen={mobileNavigationOpen}
      onMobileNavigationOpenChange={setMobileNavigationOpen}
      domain={collaborationDomain}
      host={host}
      messages={messages}
      workspaces={state.workspaces}
      workspaceNavigationContext={state.workspaceNavigationContext}
      projects={state.navigationProjects}
      navigationIncomplete={navigationFailed || (keepContent && Boolean(state.error))}
      onRetryNavigation={commands.reload}
      canCreateWorkspace={canCreateCloudWorkspace}
      onCreateWorkspace={creation.openWorkspaceDialog}
      onCreateProject={openWorkspaceProjectCreator}
      onCreateStandaloneProject={startStandaloneProjectCreation}
      onArchiveProject={setArchiveProject}
      footer={sidebarFooter}
    />
  )
  const main = (
    <main className="collaboration-platform-main">
      {standInRetry && (
        <div
          role="alert"
          data-testid="stand-in-run-error"
          className="flex items-center gap-2 p-3 text-sm text-text-secondary"
        >
          <span>
            {translate('standIn.start_failed')} {standInRetry.error}
          </span>
          <ControlButton
            variant="unstyled"
            type="button"
            data-testid="stand-in-run-retry"
            disabled={standInRetrying}
            onClick={() => void issueCreation.retryStandIn()}
            className="shrink-0 rounded-md px-2 py-1 hover:bg-muted"
          >
            {translate('standIn.retry')}
          </ControlButton>
        </div>
      )}
      {isMarketPage ? (
        <AgentMarketPages
          api={api}
          host={host}
          state={state}
          commands={commands}
          creation={creation}
          navigationApis={navigationApis}
          locale={locale}
          collaborationDomain={collaborationDomain}
          teamProjectId={teamProjectId}
          rootAgentForm={rootAgentForm}
          setRootAgentForm={setRootAgentForm}
          invitedAgent={invitedAgent}
          setInvitedAgent={setInvitedAgent}
          openProject={openProject}
        >
          {content}
        </AgentMarketPages>
      ) : host.location.projectId ? (
        <ProjectAgentPages
          api={api}
          host={host}
          locale={locale}
          workspaces={state.workspaces}
          isCurrent={creation.isAccountCurrent}
        >
          {content}
        </ProjectAgentPages>
      ) : (
        content
      )}
      {archiveProject && (
        <ProjectArchiveDialog
          project={archiveProject}
          locale={locale}
          onClose={() => setArchiveProject(null)}
          onArchive={() => creation.archiveProject(archiveProject)}
        />
      )}
    </main>
  )

  return (
    <section
      className={renderShell ? undefined : 'collaboration-platform-app'}
      data-testid="collaboration-platform-root"
      style={renderShell ? { height: '100%', minHeight: 0 } : undefined}
    >
      <ProjectWorkbench host={host} domain={collaborationDomain} projectsLabel={messages.projects}>
        {renderShell ? (
          renderShell({
            main,
            sidebar,
            mobileNavigation: {
              open: mobileNavigationOpen,
              setOpen: setMobileNavigationOpen,
            },
          })
        ) : (
          <>
            {sidebar}
            {main}
          </>
        )}
      </ProjectWorkbench>
      {workspaceDialogOpen ? (
        <WorkspaceCreateDialog
          messages={messages}
          ownerOptions={host.workspaceOwnerOptions}
          onClose={creation.closeWorkspaceDialog}
          onCreate={creation.createWorkspace}
        />
      ) : null}
      {workspacePickerOpen ? (
        <WorkspaceProjectPicker
          messages={messages}
          workspaces={state.workspaces}
          cloudAccess={host.cloudAccess}
          canCreateCloudWorkspace={canCreateCloudWorkspace}
          onClose={creation.closeWorkspacePicker}
          onCreateCloudWorkspace={creation.createPickerWorkspace}
          onSelect={creation.selectPickerWorkspace}
        />
      ) : null}
      <PlatformProjectCreateDialog
        api={api}
        creation={creation}
        commands={commands}
        state={state}
        host={host}
        locale={locale}
        messages={messages}
        projectDialogOpen={projectDialogOpen}
        projectDialogOpener={projectDialogOpener}
        projectTemplate={projectTemplate?.document ?? null}
        projectCreateLocation={projectCreateLocation}
        projectWorkspaceId={projectWorkspaceId}
        defaultProjectWorkspace={defaultProjectWorkspace}
        projectWorkspace={projectWorkspace}
        projectWorkspaceOwnerLabel={projectWorkspaceOwnerLabel}
        projectWorkspaceMembers={projectWorkspaceMembers}
        selectedProjectResourceAgents={selectedProjectResourceAgents}
        defaultProjectAgentResourceIds={defaultProjectAgentResourceIds}
        projectWorkspaceGroups={projectWorkspaceGroups}
        projectCreationResources={projectCreationResources}
        projectEnvironmentLoading={projectEnvironmentLoading}
        projectEnvironmentError={projectEnvironmentError}
      />
      {rootDeviceCreator && host.renderDeviceCreator
        ? host.renderDeviceCreator({
            source: rootDeviceCreator.source,
            workspaceId: rootDeviceCreator.workspaceId,
            hasCloudDevice: deviceCatalog.items.some(
              environment => environment.kind === 'cloud_host'
            ),
            onClose: () => setRootDeviceCreator(null),
            onCreated: async deviceId => {
              if (!creation.isAccountCurrent()) return
              if (deviceId && rootDeviceCreator.workspaceId && api.workspaces) {
                await api.workspaces.addExecutionEnvironment(rootDeviceCreator.workspaceId, {
                  deviceId,
                })
              }
              if (!creation.isAccountCurrent()) return
              setRootDeviceCreator(null)
              await deviceCatalog.refresh()
              await creation.resourceSaved()
            },
          })
        : null}
      {rootTeamCreationWorkspaceId
        ? (() => {
            const workspace = state.workspaces.find(
              candidate => candidate.id === rootTeamCreationWorkspaceId
            )
            if (!workspace) return null
            return (
              <RootTeamEditor
                key={rootTeamEditingId ?? 'create'}
                groupId={rootTeamEditingId}
                onAgentAdded={teamAgents.refresh}
                api={api}
                host={host}
                workspace={workspace}
                groups={state.collaborationGroups.filter(
                  group => group.workspace_id === workspace.id
                )}
                locale={locale}
                onClose={() => setRootTeamCreationWorkspaceId(null)}
                onCreated={async () => {
                  await creation.resourceSaved()
                }}
              />
            )
          })()
        : null}
    </section>
  )
}
