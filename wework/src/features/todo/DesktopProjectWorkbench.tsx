import { useContext, useMemo, useState } from 'react'
import {
  canAccessCollaborationProjectView,
  workbenchNativeViews,
  type CollaborationIssue,
  type WorkspaceMyWorkItem,
} from '@wegent/collaboration'
import {
  IssueWorkbenchScope,
  createWorkbenchClient,
  leaveWorkbench,
  notifyWorkbenchIssue,
  ProjectWorkbenchHost,
  WorkbenchMemberPicker,
  useWorkbenchActions,
  ProjectWorkbenchSettings,
  type FeedDevice,
  type WorkbenchLocation,
} from '@wegent/collaboration/project-workbench'
import { useDocumentTheme } from '@wegent/collaboration/theme'
import { CloudConnectionContext } from '@/features/cloud-connection/CloudConnectionContext'
import { useOptionalWorkspaceTabs } from '@/features/workspace-tabs/workspaceTabsContextValue'
import { workspaceTabRoute } from '@/features/workspace-tabs/workspaceTabs'
import { openProjectWorkbenchTask } from '@/features/harness-apps/smartAppBuilder'
import { useTranslation } from '@/hooks/useTranslation'
import { navigateTo, replaceTo } from '@/lib/navigation'
import { useProgramAccount } from './programAccount'
import { ProjectSpaceChatSidebar } from './ProjectSpaceChatSidebar'
import { toWeworkCloudProject } from './cloudTodoWorkspaceSupport'
import { CloudTodoModal } from './CloudTodoModal'
import { WeworkSharedProject } from './WeworkSharedProject'
import { projectSpaceContentRoute, projectSpaceRouteParam } from './projectSpaceRoute'
import { routeProjectLocation } from './weworkCollaborationRuntime'
import type { WeworkSharedProjectProps } from './weworkCollaborationTypes'

export function DesktopProjectWorkbench(props: WeworkSharedProjectProps) {
  const { project, services } = props
  if (project.project_store !== 'backend' || !services.projectWorkbenchRequest) {
    return <WeworkSharedProject {...props} />
  }
  return <CloudWorkbench {...props} request={services.projectWorkbenchRequest} />
}

function CloudWorkbench(
  props: WeworkSharedProjectProps & {
    request: NonNullable<WeworkSharedProjectProps['services']['projectWorkbenchRequest']>
  }
) {
  const { request, project, locale, api, location, setLocation } = props
  const { t } = useTranslation('common')
  const theme = useDocumentTheme()
  const projectId = String(project.id)
  const client = useMemo(() => createWorkbenchClient(projectId, request), [projectId, request])
  const cloud = useContext(CloudConnectionContext)
  const account = useProgramAccount()
  const userId = cloud?.user?.id
  const apiBaseUrl = cloud?.apiBaseUrl
  const token = cloud?.token
  const { services } = props
  const feedDevice = useMemo<FeedDevice | undefined>(() => {
    if (!account || userId == null) return
    return {
      account,
      userId: String(userId),
      models: async () => (await import('./workbenchFeedModels')).workbenchFeedModels(services),
    }
  }, [account, services, userId])
  const tabs = useOptionalWorkspaceTabs()
  const tab = tabs?.activeTab
  const active = props.workspaceActive !== false
  const contentRoute = props.projectContentRoute ?? (tab?.kind === 'board' ? tab.contentRoute : '')
  const route =
    projectSpaceRouteParam(contentRoute, 'projectId') === projectId &&
    projectSpaceRouteParam(contentRoute, 'projectStore') === 'backend'
      ? contentRoute
      : ''
  const [localTarget, setLocalTarget] = useState<WorkbenchLocation>({})
  const [issue, setIssue] = useState<WorkspaceMyWorkItem | null>(null)
  const [assistant, setAssistant] = useState(false)
  const selected = projectSpaceRouteParam(route, 'workbench')
  const explicitNative = Boolean(
    location.issueId ||
    props.focusedItemId ||
    location.projectView !== 'board' ||
    location.explicitBoard
  )
  const target =
    explicitNative || selected === 'native'
      ? { native: true }
      : route
        ? {
            installationId: selected ?? undefined,
            loc: projectSpaceRouteParam(route, 'loc') ?? undefined,
          }
        : localTarget

  const owner = active ? (target.native ? 'native' : target.installationId || 'default') : null
  const {
    attach,
    picker,
    closePicker,
    selectMember,
    signal: getSignal,
  } = useWorkbenchActions(client, owner)

  function navigate(next: WorkbenchLocation, replace = false) {
    if (!active) return
    if (next.native || next.installationId !== target.installationId) {
      setIssue(null)
      setAssistant(false)
    }
    if (explicitNative && !next.native) {
      if (props.focusedItemId) props.onFocusedItemHandled?.()
      setLocation(current => ({
        ...current,
        issueId: null,
        projectView: 'board',
        explicitBoard: false,
        projectSettingsSection: null,
      }))
    }
    if (!tab || tab.kind !== 'board') {
      setLocalTarget(next)
      return
    }
    const path = projectSpaceContentRoute({ projectStore: 'backend', projectId })
    const params = new URLSearchParams()
    if (next.native) params.set('workbench', 'native')
    else if (next.installationId) {
      params.set('workbench', next.installationId)
      if (next.loc !== undefined) params.set('loc', next.loc)
    }
    const url = workspaceTabRoute({
      ...tab,
      contentRoute: params.size ? path + '&' + params : path,
    })
    if (replace) replaceTo(url)
    else navigateTo(url)
  }

  function showIssue(item: CollaborationIssue) {
    if (item.cloud_project_id !== project.id || item.can_view_detail === false)
      throw new Error('ISSUE_UNAVAILABLE')
    setIssue({
      ...item,
      project_name: project.name,
      project_key: project.project_key,
      has_active_task: false,
    })
  }

  async function hostAction(method: string, params: Record<string, unknown>) {
    const signal = getSignal()
    if (method === 'ui.openIssue' && typeof params.issueId === 'string') {
      const detail = await api.issues.get(params.issueId)
      signal.throwIfAborted()
      showIssue(detail)
      return null
    }
    if (method === 'ui.selectMember') return selectMember()
    if (method === 'ui.openAssistant') {
      setAssistant(true)
      return null
    }
    throw new Error('UNSUPPORTED_ACTION')
  }

  const nativeViews = workbenchNativeViews(project, locale, Boolean(api.milestones))
  function openNative(id: string) {
    const view = id === 'manage' ? id : nativeViews.find(item => item.id === id)?.id
    if (!view || !active) return
    if (props.focusedItemId) props.onFocusedItemHandled?.()
    setLocation(current => ({
      ...current,
      issueId: null,
      projectView: view,
      explicitBoard: false,
      projectSettingsSection: view === 'manage' ? 'workbenches' : null,
    }))
    navigate({ native: true })
  }

  const settings = canAccessCollaborationProjectView(project, 'manage')
    ? {
        label: t('workbench.workspace_tab_workbenches'),
        content: (
          <div data-testid="desktop-project-workbench-manage">
            <ProjectWorkbenchSettings
              client={client}
              discoverConnectors={
                apiBaseUrl && token && account
                  ? async () => {
                      const { listWegentConnectorApps, listReadOnlyConnectorTools } =
                        await import('@/api/cloud/connectorApps')
                      account.throwIfAborted()
                      const apps = await listWegentConnectorApps(apiBaseUrl, token)
                      account.throwIfAborted()
                      return apps
                        .filter(
                          app => app.auth_type === 'none' || app.connection.status === 'connected'
                        )
                        .map(({ slug, name }) => ({
                          slug,
                          name,
                          tools: () => listReadOnlyConnectorTools(apiBaseUrl, token, slug, account),
                        }))
                    }
                  : undefined
              }
              locale={locale}
              nativeViews={nativeViews}
              onCreateWithAI={() =>
                openProjectWorkbenchTask(
                  t('workbench.smart_apps_builder_name'),
                  t('workbench.project_workbench_task_prompt', { project: project.name })
                )
              }
              onNativeView={openNative}
              onOpen={installationId => navigate({ installationId })}
            />
          </div>
        ),
      }
    : undefined

  return (
    <IssueWorkbenchScope
      value={{
        client,
        locale,
        theme,
        active,
        activity: props.detailServices?.projectChatClient ?? api.activity,
        open: next => {
          setIssue(null)
          navigate(next)
        },
      }}
    >
      <div ref={attach} className="relative flex h-full min-h-0 min-w-0 flex-1">
        <ProjectWorkbenchHost
          feedDevice={feedDevice}
          currentView={location.projectView}
          nativeViews={nativeViews}
          onNativeView={openNative}
          onManage={() => openNative('manage')}
          activity={props.detailServices?.projectChatClient ?? api.activity}
          active={active}
          client={client}
          locale={locale}
          theme={theme}
          location={target}
          onNavigate={navigate}
          onHostAction={hostAction}
        >
          <div className="min-h-0 flex-1">
            <WeworkSharedProject {...props} workbenchSettings={settings} />
          </div>
        </ProjectWorkbenchHost>
        {active && assistant && (
          <ProjectSpaceChatSidebar
            project={toWeworkCloudProject(project)}
            localProjects={props.localProjects}
            localExecution
            startNew
            onClose={() => setAssistant(false)}
          />
        )}
        {active && issue && (
          <div className="absolute inset-0 z-content">
            <WeworkSharedProject
              {...props}
              personalIssue={{
                presentation: 'drawer',
                issue,
                project,
                active,
                onUpdated: updated => {
                  if (
                    updated.cloud_project_id !== project.id ||
                    updated.can_view_detail === false
                  ) {
                    setIssue(null)
                    return
                  }
                  setIssue(updated)
                  notifyWorkbenchIssue(client, updated.id, updated.version)
                },
                onOpenIssue: related => {
                  if (related.cloud_project_id === project.id) return showIssue(related)
                  if (!related.cloud_project_id || related.can_view_detail !== true) return
                  const target = routeProjectLocation(
                    { projectStore: project.project_store, projectId: related.cloud_project_id },
                    related.id
                  )
                  if (target) leaveWorkbench(projectId, () => setLocation(target))
                },
                onClose: () => setIssue(null),
              }}
            />
          </div>
        )}
        {picker && (
          <CloudTodoModal
            title={t('workbench.workbench_choose_member')}
            closeLabel={t('common.close')}
            onClose={closePicker}
          >
            <WorkbenchMemberPicker
              members={api.members}
              projectId={picker.projectId}
              locale={locale}
              prefix="project-workbench"
              onSelect={picker.finish}
            />
          </CloudTodoModal>
        )}
      </div>
    </IssueWorkbenchScope>
  )
}
