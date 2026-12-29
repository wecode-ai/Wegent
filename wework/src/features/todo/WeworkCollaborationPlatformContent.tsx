import {
  observeWorkspace,
  observeProjectChat,
  observePersonalIssues,
} from './collaborationTelemetry'
import type { WorkingMethodsReview } from './workingMethodsReview'
import { leaveWorkbench } from '@wegent/collaboration/project-workbench'
import type { InitialIssueAssignee } from '@wegent/collaboration/platform'
import { reportInvitedIssueViewed, trackBusinessEvent } from '@/telemetry/businessEvents'
import { useScopedDraft } from '@/features/workbench/scopedDraftStore'
import { DialogSurface } from '@wegent/collaboration/controls/DialogSurface'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { useWindowEvent } from '@wegent/collaboration/dom-events'
import { GlobalTodoSearch } from './GlobalTodoSearch'
import { resolveIssueReference } from './resolveIssueReference'
import { Search } from 'lucide-react'
import { Tooltip } from '@/components/ui/tooltip'
import { createWeworkPlatformNavigation } from './weworkPlatformNavigation'
import { createWeworkProjectMigration } from './weworkProjectMigration'
import { createAsyncResource } from '@wegent/chat-core/async-resource'
import { DefaultRunnerSetting } from '@/components/settings/DefaultRunnerSetting'
import { DesktopProjectSettingsPages } from './DesktopProjectSettingsPages'
import { IndependentIssuesProvider } from './IndependentIssuesProvider'
import { useCloudIssueApis } from './useCloudIssueApis'
import { PersonalIssuesView } from './PersonalIssuesView'
import { ConfirmDialog } from '@/components/common/ConfirmDialog'
import { PersonalHomeTaskComposer } from './PersonalHomeTaskComposer'
import { issueRuntimePort } from './issueRuntimePort'
import { useStandInProjects } from './useStandInProjects'
import { CloudConnectorAuthCard } from '@/components/chat/ConnectorAuthCard'
import {
  listWegentConnectorApps,
  registerPersonalMcp,
  disconnectWegentConnector,
  notifyConnectorAuthorizationChanged,
} from '@/api/cloud/connectorApps'
import { AgentMcpConnections, StandInIcon } from '@wegent/collaboration'
import { bindProjectStandInApi } from '@/api/standIn'
import { WeworkPersonalHome, type PersonalHomeIssueDetailContext } from './WeworkPersonalHome'
import { PersonalStandInWorkspace } from './PersonalStandInWorkspace'
import { LOCAL_USER } from '@/api/local/localSession'
import { WorkspaceRunnerRegistrationDialog } from '@/features/collaboration/WorkspaceRunnerRegistrationDialog'
import { navigateTo } from '@/lib/navigation'
import { createLocalWorkspaceApi } from './localWorkspaceApi'
import { createWeworkPlatformApi, adaptWeworkWorkspaceApi } from './weworkPlatformApi'
import { useCollaborationTemplates } from './useCollaborationTemplates'
import {
  useCallback,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type Dispatch,
  type SetStateAction,
} from 'react'
import {
  CollaborationPlatformApp,
  type CollaborationPlatformLocation,
  type CollaborationProject,
  type SharedWorkspaceApi,
} from '@wegent/collaboration'
import { DEFAULT_WORK_ITEM_PROJECT_ID } from '@/api/deliveries'
import { useTranslation } from '@/hooks/useTranslation'
import { AddCloudDeviceDialog } from '@/components/settings/AddCloudDeviceDialog'
import { resolveDeviceResourceSettingsOptions } from './deviceResourceSettings'
import { normalizeClipboardImageFiles } from '@/lib/clipboard-images'
import { DesktopSidebarAccount } from '@/components/layout/DesktopSidebarAccount'
import { SidebarTools } from '@/components/layout/SidebarTools'
import { useUnifiedWorkspace } from '@/features/workspace-tabs/useUnifiedWorkspace'
import { useIsDesktop } from '@/hooks/useIsDesktop'
import {
  DesktopCollaborationHeader,
  DesktopCollaborationList,
  DesktopCollaborationShell,
} from './DesktopCollaborationShell'
import { createWeworkProjectAgentConfigurationHost } from '@/features/collaboration/WeworkProjectAgentConfigurationHost'
import { generateCollaborationGroupDraft } from '@/features/collaboration/collaborationGroupDraftGeneration'
import { useOptionalCloudConnection } from '@/features/cloud-connection/useCloudConnection'
import { getNewChatModelSelection } from '@/features/workbench/workbenchProviderHelpers'
import {
  defaultNewChatModelSelection,
  modelSelectionIdentityOptions,
  supportsLocalTextGeneration,
} from '@/features/workbench/runtimeModelSelection'
import { getDefaultModelOptions, getModelDisplayLabel } from '@/lib/model-ui'
import { WeworkCollaborationEmbeddedBrowserHost } from './WeworkCollaborationEmbeddedBrowserHost'
import { WeworkIssueHomeComposer } from './WeworkIssueHomeComposer'
import { CloudConnectionDialog } from '@/features/cloud-connection/CloudConnectionDialog'
import { routeProjectLocation } from './weworkCollaborationRuntime'
import type { WeworkCollaborationPlatformProps } from './weworkCollaborationTypes'
import { DesktopProjectWorkbench } from './DesktopProjectWorkbench'
import { WeworkSharedProject } from './WeworkSharedProject'
import { useCollaborationProjectPins } from './useCollaborationProjectPins'
const DEFAULT_LOCAL_VIEWER_IDS = [LOCAL_USER.id]

export function WeworkCollaborationPlatformContent(props: WeworkCollaborationPlatformProps) {
  const { apiBaseUrl, token, isConnected } = useOptionalCloudConnection()
  const connections = useMemo(() => {
    if (!isConnected || !apiBaseUrl || !token) return null
    return {
      manage: () => navigateTo('/settings/external-systems'),
      list: (signal: AbortSignal, slug?: string) =>
        listWegentConnectorApps(apiBaseUrl, token, signal, slug),
      register: async (url: string, signal: AbortSignal) => {
        const app = await registerPersonalMcp(apiBaseUrl, token, url, signal)
        if (!signal.aborted) notifyConnectorAuthorizationChanged(app.slug)
        return app
      },
      authorize: (slug: string, name: string, done: () => void) => (
        <CloudConnectorAuthCard
          configurationName={name}
          slug={slug}
          apiBaseUrl={apiBaseUrl}
          token={token}
          onSuccess={done}
        />
      ),
      disconnect: async (slug: string) => {
        await disconnectWegentConnector(apiBaseUrl, token, slug)
        notifyConnectorAuthorizationChanged(slug)
      },
    }
  }, [isConnected, apiBaseUrl, token])

  return (
    <AgentMcpConnections.Provider value={connections}>
      <PlatformContent {...props} />
    </AgentMcpConnections.Provider>
  )
}

function PlatformContent(props: WeworkCollaborationPlatformProps) {
  const { i18n, t } = useTranslation('common')
  const loadProjectCollaborationGroupGenerationModels = useCallback(async () => {
    const response = await props.services.modelApi.listModels()
    const models = response.data.filter(supportsLocalTextGeneration)
    const defaultSelection =
      getNewChatModelSelection(props.user) ?? defaultNewChatModelSelection(models)
    return {
      models: models.map(model => ({
        modelName: model.name,
        modelType: model.type,
        displayName: getModelDisplayLabel(model),
        options: {
          ...getDefaultModelOptions(model),
          ...modelSelectionIdentityOptions(model),
        },
      })),
      defaultSelection,
    }
  }, [props.services.modelApi, props.user])
  const unified = useUnifiedWorkspace()
  const wide = useIsDesktop()
  const issueLeave = useRef<((proceed: () => void) => void) | null>(null)
  const [issueSearchOpen, setIssueSearchOpen] = useState(false)
  const [issueSearchQuery, setIssueSearchQuery] = useState('')
  useWindowEvent(
    'keydown',
    event => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        setIssueSearchOpen(true)
      } else if (event.key === 'Escape') setIssueSearchOpen(false)
    },
    { enabled: props.workspaceActive !== false }
  )
  const standInProjects = useStandInProjects(props.services, props.devices, Number(props.user.id))
  const cloudConnection = useOptionalCloudConnection()
  const locale = i18n.language.startsWith('zh') ? 'zh-CN' : 'en'
  const authenticated =
    cloudConnection.isConnected && Boolean(props.services.sharedWorkspaceApi?.workspaces)
  const {
    templateScope,
    templateBackend,
    templateStore,
    resumeTemplate,
    projectTemplateRequest,
    requestError,
  } = useCollaborationTemplates(cloudConnection, Number(props.user.id), locale, authenticated)
  const [independentSelection, setIndependentSelection] = useState<{
    scope: string
    selection: string | null | undefined
    embedded?: boolean
    delegated?: boolean
    assignee?: InitialIssueAssignee
    projectId?: string
  }>({ scope: '', selection: undefined })
  const focusKey = props.focusedPersonalIssueId
    ? (props.focusedCommentRequestKey ?? props.focusedPersonalIssueId)
    : null
  const [appliedFocus, setAppliedFocus] = useState<{ scope: string; key: string | null }>()
  const personal = useCloudIssueApis(cloudConnection)?.personal
  const cloudUserId = cloudConnection.user?.id
  const personalIssuesApi = useMemo(
    () => (personal ? observePersonalIssues(personal, cloudUserId) : null),
    [personal, cloudUserId]
  )
  if (
    personalIssuesApi &&
    (appliedFocus?.scope !== templateScope || appliedFocus.key !== focusKey)
  ) {
    setAppliedFocus({ scope: templateScope, key: focusKey })
    if (props.focusedPersonalIssueId)
      setIndependentSelection({ scope: templateScope, selection: props.focusedPersonalIssueId })
  }
  const { draftStore, setInputForScope } = props.homeDraft
  const issueDraftScope = `collaboration-home:${templateScope}`
  const issueProjectScope = `collaboration-home-project:${templateScope}`
  const issueProject = useScopedDraft(draftStore, issueProjectScope)
  const issueHomeDraft = useMemo(
    () => ({
      get value() {
        return draftStore.read(issueDraftScope).value
      },
      subscribe: (listener: () => void) => draftStore.subscribe(issueDraftScope, listener),
      getRevision: () => draftStore.read(issueDraftScope).revision,
      projectId: issueProject.value || null,
      onSelectProject: (projectId: string) => setInputForScope(issueProjectScope, projectId),
      onChange: (value: string) => setInputForScope(issueDraftScope, value),
    }),
    [draftStore, issueDraftScope, issueProjectScope, issueProject.value, setInputForScope]
  )
  const projectPins = useCollaborationProjectPins(templateScope)
  const independentIssueSelection =
    independentSelection.scope === templateScope ? independentSelection.selection : undefined
  const setIndependentIssueSelection = (selection: string | null | undefined) =>
    setIndependentSelection({
      scope: templateScope,
      selection,
      embedded: selection === null && unified,
      assignee:
        selection &&
        independentSelection.scope === templateScope &&
        independentSelection.assignee?.kind === 'agent' &&
        independentSelection.assignee.instanceId &&
        (independentSelection.selection === null || independentSelection.selection === selection)
          ? independentSelection.assignee
          : undefined,
      delegated:
        selection != null &&
        independentSelection.scope === templateScope &&
        independentSelection.delegated,
    })
  const [cloudLoginIntent, setCloudLoginIntent] = useState<
    'general' | 'issue' | 'resume-issue' | { templateKey: string } | null
  >(null)
  if (cloudLoginIntent === 'resume-issue' && personalIssuesApi) {
    setIndependentIssueSelection(null)
    setCloudLoginIntent(null)
  }
  const [migration] = useState(createWeworkProjectMigration)
  const [conversationRequest, setConversationRequest] = useState<{
    projectId: string
    projectStore: CollaborationProject['project_store']
    accountScope: string
    key: string
    review?: WorkingMethodsReview
  }>()
  const openProjectConversation = useCallback(
    (project: CollaborationProject, review?: WorkingMethodsReview) => {
      setConversationRequest({
        review,
        projectId: project.id,
        projectStore: project.project_store,
        accountScope: templateScope,
        key: crypto.randomUUID(),
      })
    },
    [templateScope]
  )
  const cloudApi = props.services.sharedWorkspaceApi
  const api = useMemo(
    () => cloudApi && observeWorkspace(cloudApi, 'cloud', cloudUserId),
    [cloudApi, cloudUserId]
  )
  const details = props.services.projectSpaceDetailServices
  const observedDetails = useMemo(
    () => ({
      local: observeProjectChat(details?.local, 'local'),
      cloud: observeProjectChat(details?.cloud, 'cloud'),
    }),
    [details]
  )
  const collaborationUserName =
    props.user.user_name.trim().toLowerCase() === 'local'
      ? locale === 'zh-CN'
        ? '我'
        : 'Me'
      : props.user.user_name
  const personalOwnerLabel = locale === 'zh-CN' ? '个人' : 'Personal'
  const ownerGroupsResource = useMemo(
    () =>
      createAsyncResource(templateScope, async () => {
        const groups = (await props.services.agentResourceApi?.listOwnerGroups?.()) ?? []
        return groups.map(group => ({ label: group.displayName, namespace: group.name }))
      }),
    [templateScope, props.services.agentResourceApi]
  )
  const ownerGroupsSnapshot = useSyncExternalStore(
    ownerGroupsResource.subscribe,
    ownerGroupsResource.getSnapshot,
    ownerGroupsResource.getSnapshot
  )
  const workspaceOwnerOptions = useMemo(
    () => [
      { label: personalOwnerLabel, namespace: 'default' },
      ...(ownerGroupsSnapshot.data ?? []),
    ],
    [ownerGroupsSnapshot.data, personalOwnerLabel]
  )
  const projectAgentConfiguration = useMemo(
    () =>
      createWeworkProjectAgentConfigurationHost(
        props.services.agentResourceApi,
        props.services.localProjectChatAgentApi,
        props.services.projectSpaceDetailServices?.local?.modelApi,
        props.services.pluginApi,
        props.services.deviceApi,
        undefined,
        {
          userId: Number(cloudConnection.user?.id ?? props.user.id),
          devices: props.devices,
          standInApi: props.services.standInApi,
          personalAssistantAccountApi: props.services.personalAssistantAccountApi,
          getLocalRuntimeSidebarIdentity: props.services.getLocalRuntimeSidebarIdentity,
        }
      ),
    [
      cloudConnection.user?.id,
      props.user.id,
      props.devices,
      props.services.standInApi,
      props.services.personalAssistantAccountApi,
      props.services.getLocalRuntimeSidebarIdentity,
      props.services.agentResourceApi,
      props.services.deviceApi,
      props.services.projectSpaceDetailServices?.local?.modelApi,
      props.services.pluginApi,
      props.services.localProjectChatAgentApi,
    ]
  )
  const localApi = useMemo(
    () =>
      createLocalWorkspaceApi(
        props.services.projectSpaceApis?.local,
        Number(props.user.id),
        collaborationUserName,
        props.user.email ?? null,
        props.services.projectSpaceDetailServices?.local,
        locale
      ),
    [
      props.services.projectSpaceApis?.local,
      props.services.projectSpaceDetailServices?.local,
      props.user.email,
      props.user.id,
      collaborationUserName,
      locale,
    ]
  )
  const localProjectApi = useMemo(() => localApi && observeWorkspace(localApi, 'local'), [localApi])
  const personalHomeTaskDrafts = props.homeDraft.personalHomeTaskDraftStore.get(templateScope, [
    cloudApi,
    props.services.projectSpaceApis?.local,
  ])
  const activeProject =
    String(props.activeProjectRef?.projectId) === DEFAULT_WORK_ITEM_PROJECT_ID
      ? null
      : (props.activeProjectRef ?? null)
  const [navigationOwner, setNavigationOwner] = useState(() => ({
    scope: templateScope,
    source: createWeworkPlatformNavigation({
      api: null,
      activeProject,
      focusedItemId: props.focusedItemId,
      focusedCommentId: props.focusedCommentId,
      focusedCommentRequestKey: props.focusedCommentRequestKey,
      onActiveProjectChange: props.onActiveProjectChange,
      startupActive: props.startupActive,
    }),
  }))
  let currentNavigation = navigationOwner
  if (navigationOwner.scope !== templateScope) {
    currentNavigation = {
      scope: templateScope,
      source: createWeworkPlatformNavigation({
        api: null,
        activeProject,
        focusedItemId: props.focusedItemId,
        focusedCommentId: props.focusedCommentId,
        focusedCommentRequestKey: props.focusedCommentRequestKey,
        onActiveProjectChange: props.onActiveProjectChange,
        startupActive: props.startupActive,
      }),
    }
    setNavigationOwner(currentNavigation)
  }
  const navigation = currentNavigation.source
  const platformApi = useMemo(() => {
    const platform = createWeworkPlatformApi(api, localProjectApi, navigation.getProjectStore)
    if (!platform || !props.services.standInApi || !props.services.getLocalRuntimeSidebarIdentity)
      return platform
    const standIn = async (projectId: string) => {
      const project = await platform.projects.get(projectId)
      return bindProjectStandInApi(
        props.services.standInApi!,
        Number(props.user.id),
        project.project_store === 'local' ? 'local' : 'cloud',
        props.services.getLocalRuntimeSidebarIdentity!
      )
    }
    return {
      ...platform,
      standIn: {
        get: async (projectId: string, deviceId?: string, id?: string) =>
          (await standIn(projectId)).get(projectId, deviceId, id),
        save: async (
          projectId: string,
          settings: import('@wegent/collaboration').WorkspaceStandInSettings,
          deviceId?: string
        ) => (await standIn(projectId)).save(projectId, settings, deviceId),
        run: async (projectId: string, issueId: string, deviceId: string, id?: string) =>
          (await standIn(projectId)).run!(projectId, issueId, deviceId, id),
      },
    }
  }, [api, localProjectApi, navigation, props.services, props.user.id])
  const navigationApis = useMemo(
    () =>
      [
        localProjectApi,
        cloudConnection.isConnected && api?.workspaces ? adaptWeworkWorkspaceApi(api) : undefined,
      ].filter((candidate): candidate is SharedWorkspaceApi => Boolean(candidate)),
    [api, cloudConnection.isConnected, localProjectApi]
  )
  const navigationInput = useMemo(
    () => ({
      api: platformApi,
      workspaceActive: props.workspaceActive,
      issueSelection: independentIssueSelection,
      issueLogin: cloudLoginIntent === 'issue',
      activeProject,
      focusedItemId: props.focusedItemId,
      focusedCommentId: props.focusedCommentId,
      focusedCommentRequestKey: props.focusedCommentRequestKey,
      onActiveProjectChange: props.onActiveProjectChange,
      startupActive: props.startupActive,
    }),
    [
      platformApi,
      activeProject,
      props.focusedItemId,
      props.focusedCommentId,
      props.focusedCommentRequestKey,
      props.onActiveProjectChange,
      props.startupActive,
      props.workspaceActive,
      independentIssueSelection,
      cloudLoginIntent,
    ]
  )
  const subscribeNavigation = useCallback(
    (listener: () => void) => navigation.subscribe(listener, navigationInput),
    [navigation, navigationInput]
  )
  const { location, personalHomeEntryKey } = useSyncExternalStore(
    subscribeNavigation,
    navigation.getSnapshot,
    navigation.getSnapshot
  )
  const setLocation: Dispatch<SetStateAction<CollaborationPlatformLocation>> = next => {
    const current = navigation.getSnapshot().location
    const target = typeof next === 'function' ? next(current) : next
    if (target.projectId && target.projectId !== current.projectId) navigation.navigate(target)
    else navigation.updateLocation(target)
  }
  const navigatePlatform = useCallback<typeof navigation.navigate>(
    (...args) => {
      const current = navigation.getSnapshot().location
      leaveWorkbench(current.projectId ?? undefined, () => navigation.navigate(...args))
    },
    [navigation]
  )
  const navigateFromSidebar = useCallback<typeof navigation.navigate>(
    (...args) => {
      if (issueLeave.current) issueLeave.current(() => navigatePlatform(...args))
      else navigatePlatform(...args)
    },
    [navigatePlatform]
  )
  const openIndependentIssueProject = (projectId: string, issueId: string) => {
    const next = routeProjectLocation({ projectStore: 'backend', projectId }, issueId)
    if (next) navigatePlatform(next)
  }
  const handleReady = navigation.handleReady
  const migrationInput = useMemo(
    () => ({
      scope: templateScope,
      backend: templateBackend,
      token: cloudConnection.token,
      userId: Number(cloudConnection.user?.id ?? props.user.id),
      cloudUserId: cloudConnection.user?.id,
      localApi: localProjectApi,
      cloudApi: api,
      services: props.services,
      onMigrated: (project: CollaborationProject) =>
        navigation.navigate(
          routeProjectLocation({ projectStore: 'backend', projectId: project.id }, null)!
        ),
      t,
    }),
    [
      templateScope,
      templateBackend,
      cloudConnection.token,
      cloudConnection.user?.id,
      props.user.id,
      localProjectApi,
      api,
      props.services,
      navigation,
      t,
    ]
  )
  const subscribeMigration = useCallback(
    (listener: () => void) => migration.subscribe(listener, migrationInput),
    [migration, migrationInput]
  )
  const {
    project: migrationProject,
    pending: migrationPending,
    error: migrationError,
    stage: migrationStage,
    revision: migrationRevision,
  } = useSyncExternalStore(subscribeMigration, migration.getSnapshot, migration.getSnapshot)
  if (!platformApi) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-text-muted">
        协作服务当前不可用
      </div>
    )
  }

  const renderPersonalIssueDetail = (context: PersonalHomeIssueDetailContext) => {
    const projectApi = context.project.project_store === 'local' ? localProjectApi : api
    if (!projectApi) return null
    return (
      <WeworkSharedProject
        workspaceActive={props.workspaceActive}
        api={projectApi}
        project={context.project}
        personalIssue={{
          ...context,
          onOpenInProject: () => {
            navigation.openKnownProject(context.project, context.issue.id)
          },
        }}
        projectCatalogApi={platformApi.projects}
        detailServices={
          observedDetails[context.project.project_store === 'local' ? 'local' : 'cloud']
        }
        devices={props.devices}
        localProjects={props.localProjects}
        locale={locale}
        location={location}
        setLocation={setLocation}
        userId={props.user.id}
        services={props.services}
        workspace={{
          id: context.project.workspace_id ?? '',
          public_id: '',
          location: 'cloud',
          name: context.project.name,
        }}
        runtimePort={issueRuntimePort(context.project.project_store, props.services)}
        runtimeWork={props.runtimeWork}
        runtimeTaskLifecycle={props.runtimeTaskLifecycle}
        onOpenRuntimeTask={props.onOpenRuntimeTask}
        onOpenSettings={props.onOpenSettings}
      />
    )
  }

  return (
    <div className="h-full min-h-0 flex-1" data-testid="wework-collaboration-platform">
      {issueSearchOpen && props.workspaceActive !== false && (
        <GlobalTodoSearch
          key={`issue-reference-search:${templateScope}`}
          referenceOnly
          projects={[]}
          projectItems={{}}
          projectMembers={{}}
          query={issueSearchQuery}
          onQueryChange={setIssueSearchQuery}
          onClose={() => setIssueSearchOpen(false)}
          onSelectProject={() => {}}
          onResolveReference={reference =>
            resolveIssueReference(reference, [
              ...(localProjectApi ? [{ location: 'local' as const, api: localProjectApi }] : []),
              ...(cloudConnection.isConnected && api ? [{ location: 'cloud' as const, api }] : []),
            ])
          }
          onSelectItem={(project, item) => {
            if (item.can_view_detail === false) return
            const next = routeProjectLocation(
              { projectStore: project.project_store, projectId: String(project.id) },
              item.id
            )
            if (next) {
              navigateFromSidebar(next, project)
              setIssueSearchOpen(false)
            }
          }}
        />
      )}
      <ConfirmDialog
        open={Boolean(migrationProject && cloudConnection.isConnected)}
        title={t('localProjectMigration.title')}
        description={`${t('localProjectMigration.description', { name: migrationProject?.name, account: cloudConnection.user?.user_name ?? collaborationUserName })}${migrationPending ? `\n${t(`localProjectMigration.${migrationStage}`)}` : ''}${migrationError ? `\n${migrationError}` : ''}`}
        confirmLabel={t('localProjectMigration.confirm')}
        cancelLabel={t('cancel')}
        confirmTestId="local-project-migration-confirm"
        dialogTestId="local-project-migration-dialog"
        pending={migrationPending}
        onClose={migration.close}
        onConfirm={migration.confirm}
      />
      {requestError}
      {cloudLoginIntent && cloudLoginIntent !== 'resume-issue' && (
        <CloudConnectionDialog
          open
          intent={cloudLoginIntent === 'issue' ? 'independent-issue' : undefined}
          onlineCloudDeviceCount={0}
          onClose={() => setCloudLoginIntent(null)}
          onConnected={() => {
            if (typeof cloudLoginIntent === 'object') resumeTemplate(cloudLoginIntent.templateKey)
            setCloudLoginIntent(cloudLoginIntent === 'issue' ? 'resume-issue' : null)
          }}
          onOpenSettings={() => {
            setCloudLoginIntent(null)
            props.onOpenSettings?.({ settingsPage: 'connections' })
          }}
        />
      )}
      <IndependentIssuesProvider
        key={templateScope}
        api={personalIssuesApi}
        collaborationApi={api ?? undefined}
        userId={Number(cloudConnection.user?.id ?? props.user.id)}
        selection={independentIssueSelection}
        embedded={Boolean(independentSelection.embedded)}
        leaveRef={issueLeave}
        projectId={
          independentSelection.scope === templateScope ? independentSelection.projectId : undefined
        }
        assignee={
          independentSelection.scope === templateScope ? independentSelection.assignee : undefined
        }
        onSelect={setIndependentIssueSelection}
        onLogin={() => setCloudLoginIntent('issue')}
        onOpenProjectIssue={openIndependentIssueProject}
      >
        <CollaborationPlatformApp
          api={platformApi}
          delegationOpen={independentIssueSelection !== undefined && independentSelection.delegated}
          refreshKey={`${Boolean(props.startupActive)}:${migrationRevision}`}
          navigationApis={navigationApis}
          locale={locale}
          onReady={handleReady}
          normalizePastedFiles={normalizeClipboardImageFiles}
          renderShell={shell => (
            <DesktopCollaborationShell
              {...shell}
              unified={unified}
              wide={wide}
              active={props.workspaceActive !== false}
            />
          )}
          host={{
            settingsPages: DesktopProjectSettingsPages,
            onInvitedIssueViewed: reportInvitedIssueViewed,
            onProjectCreationStep: (source, step) =>
              queueMicrotask(() => trackBusinessEvent('collaboration_funnel', { source, step })),
            convertLocalProjectToCloud: project => {
              migration.select(project)
              if (!cloudConnection.isConnected) setCloudLoginIntent('general')
            },
            accountScope: templateScope,
            issueHomeDraft,
            templateStore,
            projectTemplateRequest,
            templateNavigation: true,
            agentInstances: personalIssuesApi?.agentInstances,
            delegateIssue: (assignee, projectId) =>
              personalIssuesApi
                ? setIndependentSelection({
                    scope: templateScope,
                    selection: null,
                    embedded: true,
                    delegated: true,
                    assignee,
                    projectId,
                  })
                : setCloudLoginIntent('issue'),
            createIndependentIssue: () => {
              if (independentIssueSelection === null) return
              if (!personalIssuesApi) return setCloudLoginIntent('issue')
              leaveWorkbench(location.projectId ?? undefined, () =>
                setIndependentIssueSelection(null)
              )
            },
            renderIssueList: list => (
              <PersonalIssuesView
                key={list.scope}
                {...list}
                renderIssueDetail={renderPersonalIssueDetail}
                onOpenProject={project => {
                  const next = routeProjectLocation(
                    { projectStore: project.project_store, projectId: String(project.id) },
                    null
                  )
                  if (next) navigatePlatform(next)
                }}
                sources={navigationApis}
                userId={Number(props.user.id)}
                currentUserName={
                  props.user.id !== LOCAL_USER.id && props.user.user_name !== LOCAL_USER.user_name
                    ? props.user.user_name
                    : undefined
                }
                localUserIds={
                  props.services.localParticipationIdentity?.viewerUserIds ??
                  DEFAULT_LOCAL_VIEWER_IDS
                }
                active={props.workspaceActive ?? true}
              />
            ),
            renderPersonalHome: ({ contentVisible, ...home }) => (
              <WeworkPersonalHome
                onSearchIssues={() => setIssueSearchOpen(true)}
                key={templateScope}
                entryRequestKey={personalHomeEntryKey}
                userId={Number(props.user.id)}
                currentUserName={
                  props.user.id !== LOCAL_USER.id && props.user.user_name !== LOCAL_USER.user_name
                    ? props.user.user_name
                    : undefined
                }
                localUserIds={
                  props.services.localParticipationIdentity?.viewerUserIds ??
                  DEFAULT_LOCAL_VIEWER_IDS
                }
                active={(props.workspaceActive ?? true) && contentVisible}
                {...home}
                sources={navigationApis}
                draftScope={personalHomeTaskDrafts}
                renderIssueDetail={renderPersonalIssueDetail}
                onOpenProjectIssue={openIndependentIssueProject}
                conversation={(active, collaborationWork) => (
                  <PersonalStandInWorkspace
                    homeProjects={home.projects}
                    collaborationWork={collaborationWork}
                    services={props.services}
                    user={props.user}
                    devices={props.devices ?? []}
                    active={active}
                    contentRoute="/stand-in"
                    embedded
                    onClose={() => {}}
                    onOpenTask={props.onOpenRuntimeTask}
                  />
                )}
              />
            ),
            openProjectConversation,
            projectPins: {
              ...projectPins,
              heading: t('workbench.pinned'),
              pinLabel: t('workbench.pin_project'),
              unpinLabel: t('workbench.unpin_project'),
              saveError: t('workbench.collaboration_project_pin_save_failed'),
            },
            renderProjectSidebarBadge: project => {
              const enabled = standInProjects.has(
                `${project.project_store === 'local' ? 'local' : 'cloud'}:${project.id}`
              )
              if (!enabled) return null

              return (
                <Tooltip label={t('standIn.project_enabled') ?? ''} onlyWhenTruncated="not-full">
                  <span
                    className="collaboration-project-sidebar-badge flex shrink-0 text-text-secondary"
                    aria-label={t('standIn.project_enabled')}
                    data-testid={`stand-in-project-${project.id}`}
                  >
                    <StandInIcon enabled className="h-4 w-4" />
                  </span>
                </Tooltip>
              )
            },
            currentUser: {
              id: Number(cloudConnection.user?.id ?? props.user.id),
              name: collaborationUserName,
            },
            cloudAccess: {
              authenticated,
              requestLogin: templateKey =>
                setCloudLoginIntent(templateKey ? { templateKey } : 'general'),
            },
            renderExecutionEnvironmentPreferences: () => <DefaultRunnerSetting />,
            renderIssueComposer: composerProps => (
              <WeworkIssueHomeComposer
                {...composerProps}
                renderTaskComposer={draft => {
                  const project = draft.selectedProject
                  const taskApi = project?.project_store === 'local' ? localProjectApi : api
                  return taskApi ? (
                    <PersonalHomeTaskComposer
                      draft={draft}
                      api={taskApi}
                      services={props.services}
                      drafts={personalHomeTaskDrafts}
                    />
                  ) : null
                }}
              />
            ),
            loadProjectCollaborationGroupGenerationModels,
            generateProjectCollaborationGroupDraft: (input, onProgress, onEvent) =>
              generateCollaborationGroupDraft({
                input,
                textGenerationApi: props.services.textGenerationApi,
                onProgress,
                onEvent,
              }),
            location,
            capabilities: {
              automation: true,
              dingtalkAitable: true,
              projectLocation: 'cloud',
              workspaceLocations: ['local', 'cloud'],
              sidebarPresentation: 'full',
              projectNavigation: 'projects',
            },
            navigate: navigateFromSidebar,
            manageResource: (kind, resourceId, source) => {
              if (kind === 'environments') {
                props.onOpenSettings?.(resolveDeviceResourceSettingsOptions(resourceId, source))
                return
              }
              setLocation(current => ({
                ...current,
                collaborationDomain: source ?? current.collaborationDomain,
                rootView: current.workspaceId ? current.rootView : 'agents',
                workspaceView: current.workspaceId ? 'agents' : 'home',
                projectId: null,
                projectSettingsSection: null,
                issueId: null,
              }))
            },
            renderDeviceCreator: ({ source, workspaceId, hasCloudDevice, onClose, onCreated }) =>
              source === 'cloud' && workspaceId && api?.workspaces?.registerRunner ? (
                <WorkspaceRunnerRegistrationDialog
                  workspaceId={workspaceId}
                  register={api.workspaces.registerRunner}
                  onClose={onClose}
                  onDone={() => onCreated()}
                />
              ) : source === 'cloud' ? (
                <AddCloudDeviceDialog
                  open
                  cloudConnection={cloudConnection}
                  hasCloudDevice={hasCloudDevice}
                  onClose={onClose}
                  onCreated={(_devices, createdDeviceId) => onCreated(createdDeviceId)}
                />
              ) : (
                <div
                  className="fixed inset-0 z-modal flex items-center justify-center bg-black/35 p-4"
                  data-testid="local-device-resource-dialog"
                  role="presentation"
                  onClick={event => {
                    if (event.target === event.currentTarget) onClose()
                  }}
                >
                  <DialogSurface
                    onClose={onClose}
                    render={
                      <section
                        aria-labelledby="local-device-resource-title"
                        className="w-full max-w-lg rounded-lg border border-border bg-popover p-5 shadow-lg"
                      />
                    }
                  >
                    <h2
                      id="local-device-resource-title"
                      className="text-sm font-semibold text-text-primary"
                    >
                      {locale === 'zh-CN' ? '本地设备' : 'Local device'}
                    </h2>
                    <p className="mt-2 text-sm leading-6 text-text-secondary">
                      {t('collaboration.local_device_hint')}
                    </p>
                    <div className="mt-5 flex justify-end">
                      <ControlButton
                        variant="unstyled"
                        className="inline-flex h-8 items-center rounded-md bg-text-primary px-4 text-sm text-background"
                        data-testid="local-device-resource-confirm"
                        onClick={onClose}
                        type="button"
                      >
                        {locale === 'zh-CN' ? '知道了' : 'Done'}
                      </ControlButton>
                    </div>
                  </DialogSurface>
                </div>
              ),
            SidebarHeader: unified ? DesktopCollaborationHeader : undefined,
            SidebarList: wide ? DesktopCollaborationList : undefined,
            sidebarHeaderActions: (
              <Tooltip label={t('todo.search_issues', '搜索事项')}>
                <ControlButton
                  variant="unstyled"
                  type="button"
                  data-testid="collaboration-issue-search-open"
                  aria-label={t('todo.search_issues', '搜索事项')}
                  onClick={() => setIssueSearchOpen(true)}
                  className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-text-secondary hover:bg-muted focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-focus"
                >
                  <Search className="h-4 w-4" />
                </ControlButton>
              </Tooltip>
            ),
            workspaceOwnerOptions,
            projectAgentConfiguration,
          }}
          sidebarFooter={
            props.onOpenSettings && props.onLogout ? (
              <DesktopSidebarAccount
                trailingActions={unified ? <SidebarTools placement="account" /> : undefined}
                user={props.user}
                onOpenSettings={props.onOpenSettings}
                onLogout={props.onLogout}
              />
            ) : null
          }
          renderProject={({ project, workspace }) => {
            const projectApi = project.project_store === 'local' ? localProjectApi : api
            if (!projectApi) return null
            const runtimePort = issueRuntimePort(project.project_store, props.services)
            return (
              <DesktopProjectWorkbench
                projectContentRoute={props.projectContentRoute}
                key={JSON.stringify([templateScope, project.project_store, project.id])}
                workspaceActive={props.workspaceActive}
                api={projectApi}
                projectCatalogApi={platformApi?.projects}
                detailServices={
                  observedDetails[project.project_store === 'local' ? 'local' : 'cloud']
                }
                devices={props.devices}
                focusedCommentId={props.focusedCommentId}
                focusedCommentRequestKey={props.focusedCommentRequestKey}
                focusedItemId={props.focusedItemId}
                localProjects={props.localProjects}
                locale={locale}
                location={location}
                onFocusedItemHandled={props.onFocusedItemHandled}
                onOpenSettings={props.onOpenSettings}
                onOpenStandInSettings={(roleId, deviceId) => {
                  const query = new URLSearchParams({
                    profileId: roleId,
                    ...(roleId !== '@primary' && deviceId ? { deviceId } : {}),
                    settingsRequest: crypto.randomUUID(),
                  })
                  navigateTo(`/stand-in?${query}`)
                }}
                onOpenRuntimeTask={props.onOpenRuntimeTask}
                sendRuntimePaneMessage={props.sendRuntimePaneMessage}
                project={project}
                onOpenProjectConversation={review => openProjectConversation(project, review)}
                conversationRequest={
                  conversationRequest?.projectId === project.id &&
                  conversationRequest.projectStore === project.project_store &&
                  conversationRequest.accountScope === templateScope
                    ? conversationRequest
                    : undefined
                }
                runtimeTaskLifecycle={props.runtimeTaskLifecycle}
                runtimeWork={props.runtimeWork}
                runtimePort={runtimePort}
                services={props.services}
                setLocation={setLocation}
                userId={props.user.id}
                workspace={workspace}
              />
            )
          }}
        />
      </IndependentIssuesProvider>
      <WeworkCollaborationEmbeddedBrowserHost workspaceActive={props.workspaceActive ?? true} />
    </div>
  )
}
