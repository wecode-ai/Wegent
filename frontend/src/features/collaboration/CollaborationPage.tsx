// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

'use client'

import type { InitialIssueAssignee } from '@wegent/collaboration/platform'

import { createBrowserRuntimeDeviceAccess } from './runtimeDeviceAccess'
import type { InstalledPlugin } from '@wegent/chat-core/installed-plugin-types'

import { deviceApis } from '@/apis/devices'
import {
  projectViewFromQuery,
  type ProjectSurfaceFeatureFlags,
} from '@wegent/collaboration/project-shell'

import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
  type ComponentProps,
} from 'react'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import {
  CollaborationPlatformApp,
  RunnerUiContext,
  RunnerSelectionHost,
  saveBrowserIssueAttachment,
  type CollaborationLocale,
  type CollaborationPlatformHostAdapter,
  type CollaborationPlatformLocation,
  type CollaborationView,
  type ProjectSettingsSectionId,
  type CollaborationWorkspaceView,
} from '@wegent/collaboration'
import {
  BrowserPersonalHomeIssue,
  createPersonalIssueTranslator,
  IndependentIssueDialog,
  type IndependentIssueDialogProps,
  type IssueBindingHost,
  IssueBindingFields,
  useIssueBindings,
  PersonalIssuesView,
  PersonalIssueTranslation,
} from '@wegent/collaboration/platform'
import { toast } from 'sonner'
import { CollaborationTheme, useDocumentTheme } from '@wegent/collaboration/theme'
import {
  isBoardDefault,
  IssueWorkbenchScope,
  leaveWorkbench,
  retainBoardSummary,
} from '@wegent/collaboration/project-workbench'
import { GitAccountConfigurationProvider } from '@wegent/collaboration/controls'

import {
  createProjectChatClient,
  createCloudRuntimeIpcClient,
  createRuntimeConversationClient,
} from '@wegent/chat-core'
import { getToken } from '@/apis/user'
import { fetchRuntimeConfig, getSocketUrl } from '@/lib/runtime-config'

import { ApiError, apiClient } from '@/apis/client'
import { toAttachmentResponse } from '@wegent/chat-core/attachment-response'
import { listRuntimeModels } from './runtimeModels'
import { createRuntimeComposerApi } from '@wegent/chat-core/runtime-composer-api'
import { createWebComposerQuickPhrases } from './composerQuickPhrases'
import { paths } from '@/config/paths'
import { uploadAttachment, deleteAttachment, fetchAttachmentFile } from '@/apis/attachments'
import { readRuntimeWorkspaceFile } from './runtimeWorkspaceFiles'
import { createRuntimeConversationApi } from '@wegent/chat-core/runtime-conversation-api'
import { listGroups } from '@/apis/groups'
import TopNavigation from '@/features/layout/TopNavigation'
import { useTranslation } from '@/hooks/useTranslation'
import { CollaborationContextSidebar } from '@/features/collaboration/CollaborationContextSidebar'
import { webPersonalIssuesApi } from './webPersonalIssues'
import type { SharedWorkspaceApi } from '@wegent/collaboration'
import { createWebSharedWorkspaceApi } from '@/features/collaboration/shared-api'
import { webProjectAgentConfigurationHost } from '@/features/collaboration/ProjectAgentConfigurationHost'
import { useUser } from '@/features/common/UserContext'
import LoadingState from '@/features/common/LoadingState'
import { useCollaborationTemplates } from '@/features/resource-library/useCollaborationTemplates'
import {
  templateIdentity,
  localizeBuiltinTemplateRecord,
  templateMessages,
  type CollaborationTemplate,
} from '@wegent/collaboration/templates'
import {
  collaborationLocationPath,
  collaborationRootViewForPath,
  parseWorkbenchLocation,
  workbenchPath,
} from '@/features/collaboration/routes'
import {
  useWebWorkbenchClient,
  WebProjectWorkbench,
  WebWorkbenchSettings,
} from './WebProjectWorkbench'
import { ResizableSidebar } from '@/features/tasks/components/sidebar'
import '@/app/tasks/tasks.css'
import '@/features/common/scrollbar.css'

function workspaceViewFromPath(pathname: string): CollaborationWorkspaceView {
  if (pathname.endsWith('/projects')) return 'projects'
  if (pathname.endsWith('/members')) return 'members'
  if (pathname.endsWith('/agents')) return 'agents'
  if (pathname.endsWith('/participants')) return 'collaboration-participants'
  if (pathname.endsWith('/collaboration-groups')) return 'collaboration-groups'
  if (pathname.endsWith('/execution-environments')) return 'execution-environments'
  if (pathname.endsWith('/settings')) return 'settings'
  return 'home'
}

function CollaborationWebShell({
  main,
  sidebar,
  mobileNavigation,
}: {
  main: ReactNode
  sidebar: ReactNode
  mobileNavigation?: { open: boolean; setOpen(open: boolean): void }
}) {
  const { t } = useTranslation('common')

  const setOpen = mobileNavigation?.setOpen
  useEffect(() => {
    if (!mobileNavigation?.open || !setOpen) return
    const wide = window.matchMedia('(min-width: 768px)')
    const close = () => {
      if (wide.matches) setOpen(false)
    }
    close()
    wide.addEventListener('change', close)
    return () => wide.removeEventListener('change', close)
  }, [mobileNavigation?.open, setOpen])

  return (
    <div className="web-workbench-layout flex smart-h-screen bg-base text-text-primary box-border">
      {mobileNavigation?.open ? (
        <div className="fixed inset-0 z-50 flex md:hidden">
          <button
            type="button"
            className="absolute inset-0 bg-black/30"
            aria-label={t('collaboration_sidebar.close_navigation')}
            onClick={() => mobileNavigation.setOpen(false)}
          />
          <div className="relative h-full">
            <CollaborationContextSidebar workspaceTree={sidebar} mobile />
          </div>
        </div>
      ) : (
        <ResizableSidebar flush projectLayout storageKey="collaboration-sidebar-width">
          <CollaborationContextSidebar workspaceTree={sidebar} />
        </ResizableSidebar>
      )}
      <div
        data-collaboration-workbench=""
        className="web-workbench-main flex min-w-0 flex-1 flex-col overflow-hidden"
      >
        <div className="md:hidden">
          <TopNavigation
            variant="with-sidebar"
            onMobileSidebarToggle={
              mobileNavigation ? () => mobileNavigation.setOpen(true) : undefined
            }
            isSidebarCollapsed={false}
          />
        </div>
        <div
          className="min-h-0 min-w-0 flex-1 overflow-hidden"
          data-testid="collaboration-page-main"
        >
          {main}
        </div>
      </div>
    </div>
  )
}

export function CollaborationPage({
  featureFlags,
}: { featureFlags?: ProjectSurfaceFeatureFlags } = {}) {
  const theme = useDocumentTheme()
  const { user, isLoading: userLoading } = useUser()
  const accountScope = String(apiClient.getCacheScope())
  const [issueCreation, setIssueCreation] = useState<{
    scope: string
    assignee?: InitialIssueAssignee
    projectId?: string
  }>()
  const [personalIssueRevision, setPersonalIssueRevision] = useState(0)
  const [directIssuePath, setDirectIssuePath] = useState<string>()
  const templateStore = useCollaborationTemplates()
  const router = useRouter()
  const pathname = usePathname()
  const searchParams = useSearchParams()
  const { getCurrentLanguage, t } = useTranslation('common')
  const templateLocale = getCurrentLanguage().startsWith('zh') ? 'zh-CN' : 'en'
  const requestedTemplate = searchParams.get('template')
  const [templateRequest, setTemplateRequest] = useState<{
    key: string
    scope: string
    document: CollaborationTemplate
  } | null>(null)
  const [templateRequestError, setTemplateRequestError] = useState(false)
  const [templateRequestAttempt, setTemplateRequestAttempt] = useState(0)
  useEffect(() => {
    setTemplateRequest(null)
    setTemplateRequestError(false)
    if (!requestedTemplate || !templateStore) return
    let active = true
    void templateStore
      .load()
      .then(() => {
        const record = templateStore
          .getSnapshot()
          .records.find(record => templateIdentity(record) === requestedTemplate)
        if (!record) throw new Error('template_unavailable')
        if (active)
          setTemplateRequest({
            key: requestedTemplate,
            scope: templateStore.library.scope,
            document: localizeBuiltinTemplateRecord(record, templateLocale).document,
          })
      })
      .catch(() => {
        if (active) setTemplateRequestError(true)
      })
    return () => {
      active = false
    }
  }, [requestedTemplate, templateStore, templateLocale, templateRequestAttempt])
  // accountScope keys the lifecycle of clients that read credentials lazily.
  // Scope changes must replace and dispose the previous clients.
  const api = useMemo(() => {
    const socketOptions = {
      socketBaseUrl: async () => {
        const config = await fetchRuntimeConfig()
        return config.socketDirectUrl || getSocketUrl()
      },
      socketPath: '/socket.io',
      getToken,
      clientOrigin: 'web' as const,
    }
    const ipc = createCloudRuntimeIpcClient(socketOptions)
    return {
      ...createWebSharedWorkspaceApi(apiClient),
      connectionDirectory: {
        devices: async () => (await deviceApis.getAllDevices()).items,
        providers: device =>
          ipc.request('runtime.connections.catalog', { checkAccounts: false }, device),
        resources: (device, providerId, kind, query, cursor) =>
          ipc.request('runtime.connections.resources', { providerId, kind, query, cursor }, device),
      } satisfies NonNullable<SharedWorkspaceApi['connectionDirectory']>,
      activity: createProjectChatClient(socketOptions),
      runtime: {
        checkDeviceAccess: createBrowserRuntimeDeviceAccess(
          async () => (await deviceApis.getAllDevices()).items
        ),
        quickPhrases: createWebComposerQuickPhrases(apiClient),
        composer: createRuntimeComposerApi(
          ipc,
          async deviceId =>
            (
              await apiClient.get<{ items: InstalledPlugin[] }>(
                `/plugins/installed?device_id=${encodeURIComponent(deviceId)}`
              )
            ).items
        ),
        work: createRuntimeConversationApi(apiClient),
        executeCommand: deviceApis.executeCommand,
        fileChangesFromError: (cause: unknown) => {
          if (!(cause instanceof ApiError) || typeof cause.detail !== 'object' || !cause.detail)
            return undefined
          return (cause.detail as Record<string, unknown>).file_changes
        },
        ...createRuntimeConversationClient(ipc),
        listDevices: async () => (await deviceApis.getAllDevices()).items,
        listModels: (deviceId: string) => listRuntimeModels(ipc, deviceId),
        uploadAttachment: async (file: File, onProgress?: (progress: number) => void) =>
          toAttachmentResponse(await uploadAttachment(file, onProgress), file),
        deleteAttachment,
        openModelSettings: () =>
          window.open(paths.settings.models.getHref(), '_blank', 'noopener,noreferrer'),
        readAttachment: fetchAttachmentFile,
        readWorkspaceFile: readRuntimeWorkspaceFile,
      },
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountScope])
  useEffect(
    () => () => {
      api.activity.dispose()
      api.runtime.dispose()
    },
    [api]
  )
  const locale: CollaborationLocale = getCurrentLanguage().startsWith('zh') ? 'zh-CN' : 'en'
  const issueTranslate = useMemo(() => createPersonalIssueTranslator(locale), [locale])
  const personalOwnerLabel = locale === 'zh-CN' ? '个人' : 'Personal'
  const [workspaceOwnerOptions, setWorkspaceOwnerOptions] = useState([
    { label: personalOwnerLabel, namespace: 'default' },
  ])

  useEffect(() => {
    let active = true
    void listGroups({ page: 1, limit: 100 })
      .then(response => {
        if (!active) return
        setWorkspaceOwnerOptions([
          { label: personalOwnerLabel, namespace: 'default' },
          ...response.items
            .filter(group => ['Owner', 'Maintainer', 'Developer'].includes(group.my_role ?? ''))
            .map(group => ({
              label: group.display_name || group.name,
              namespace: group.name,
            })),
        ])
      })
      .catch(() => {
        if (active) {
          setWorkspaceOwnerOptions([{ label: personalOwnerLabel, namespace: 'default' }])
        }
      })
    return () => {
      active = false
    }
  }, [personalOwnerLabel])

  const segments = pathname.split('/').filter(Boolean)
  const workspaceRoute = segments[1] === 'workspaces'
  const workspaceId = workspaceRoute && segments[2] ? decodeURIComponent(segments[2]) : null
  const projectRoute = workspaceRoute && segments[3] === 'projects'
  const workspaceProjectId = projectRoute && segments[4] ? decodeURIComponent(segments[4]) : null
  const workspaceIssueId =
    projectRoute && segments[5] === 'issues' && segments[6] ? decodeURIComponent(segments[6]) : null
  const removedRootRoute = [
    '/collaboration/resources',
    '/collaboration/my-work',
    '/collaboration/runs',
  ].includes(pathname)
  const parsedRootView = collaborationRootViewForPath(pathname)
  const rootView = parsedRootView ?? 'home'
  const legacyProjectId =
    !workspaceRoute && segments[1] && !parsedRootView && !removedRootRoute
      ? decodeURIComponent(segments[1])
      : null
  const legacyIssueId =
    legacyProjectId && segments[2] === 'issues' && segments[3]
      ? decodeURIComponent(segments[3])
      : null
  const directPath = JSON.stringify([accountScope, pathname])
  const openDirectIssue = !!legacyIssueId && directIssuePath === directPath
  const projectId = openDirectIssue ? legacyProjectId : workspaceProjectId
  const issueId = openDirectIssue ? legacyIssueId : workspaceIssueId
  const projectView = projectViewFromQuery(searchParams, {
    'collab.projectSurfaces.v1':
      featureFlags?.['collab.projectSurfaces.v1'] ??
      process.env.NEXT_PUBLIC_COLLAB_PROJECT_SURFACES_V1 === 'true',
  }) as CollaborationView
  const agentTeamProjectId =
    rootView === 'agents' ? (searchParams.get('teamProject') ?? undefined) : undefined
  const section = searchParams.get('section')
  const projectSettingsSection =
    projectView === 'manage' &&
    section &&
    [
      'project',
      'agents',
      'members',
      'environments',
      'automatic-processing',
      'configuration-sharing',
      'workbenches',
      'data-sources',
      'connections',
    ].includes(section)
      ? (section as ProjectSettingsSectionId)
      : null
  useEffect(() => {
    if (removedRootRoute) {
      router.replace('/collaboration')
      return
    }
    if (!legacyProjectId) return
    let active = true
    void api.projects
      .get(legacyProjectId)
      .then(project => {
        if (!active) return
        if (!project.workspace_id) {
          if (legacyIssueId) {
            setDirectIssuePath(directPath)
            return
          }
          toast.error('该项目未关联协作空间')
          router.replace('/collaboration')
          return
        }
        const canonical = collaborationLocationPath({
          platformView: 'spaces',
          workspaceId: project.workspace_id,
          workspaceView: 'projects',
          projectId: project.id,
          projectView,
          issueId: legacyIssueId,
        })
        router.replace(
          legacyIssueId || projectView !== 'board'
            ? canonical
            : workbenchPath(canonical, parseWorkbenchLocation(searchParams))
        )
      })
      .catch(error => {
        if (!active) return
        if (legacyIssueId && error instanceof ApiError && [403, 404].includes(error.status)) {
          // The Issue's own authorization can permit an invitee without a project grant.
          setDirectIssuePath(directPath)
          return
        }
        toast.error(error instanceof Error ? error.message : '项目加载失败')
        router.replace('/collaboration')
      })
    return () => {
      active = false
    }
  }, [
    api,
    directPath,
    legacyIssueId,
    legacyProjectId,
    projectView,
    removedRootRoute,
    router,
    searchParams,
  ])

  const renderPersonalIssues = useCallback(
    (
      scope: ComponentProps<typeof PersonalIssuesView>['scope'],
      projects: ComponentProps<typeof PersonalIssuesView>['projects'],
      onOpenIssue: ComponentProps<typeof PersonalIssuesView>['onOpenIssue'],
      home?: ComponentProps<typeof PersonalIssuesView>['home']
    ) => {
      if (!user) return null
      const open = (id?: string) => {
        const params = new URLSearchParams(searchParams.toString())
        if (id) params.set('personalIssueId', id)
        else params.delete('personalIssueId')
        router.push(params.size ? `${pathname}?${params}` : pathname)
      }
      return (
        <PersonalIssuesView
          key={`${accountScope}:${scope}`}
          scope={scope}
          sources={[api]}
          projects={projects}
          userId={user.id}
          currentUserName={user.user_name}
          active={home?.contentVisible ?? true}
          home={home}
          language={locale}
          translate={issueTranslate}
          onOpenIssue={issue => {
            if (!home) {
              onOpenIssue(issue)
            } else if (issue.cloud_project_id && issue.can_view_detail !== false) {
              router.push(
                `/collaboration/${encodeURIComponent(issue.cloud_project_id)}/issues/${encodeURIComponent(issue.id)}`
              )
            }
          }}
          renderIssueDetail={
            home
              ? context => (
                  <BrowserPersonalHomeIssue
                    api={api}
                    locale={locale}
                    context={context}
                    translate={issueTranslate}
                  />
                )
              : undefined
          }
          onOpenProject={project => router.push(`/collaboration/${encodeURIComponent(project.id)}`)}
          independent={{
            api: webPersonalIssuesApi,
            userId: user.id,
            revision: personalIssueRevision,
            create: () => setIssueCreation({ scope: accountScope }),
          }}
          independentSelection={{
            id: searchParams.get('personalIssueId') ?? undefined,
            select: open,
          }}
          renderIndependentIssue={drawer => (
            <WebIndependentIssueDialog
              locale={locale}
              key={drawer.issueId}
              {...drawer}
              api={webPersonalIssuesApi}
              collaborationApi={api}
              userId={user.id}
              presentation="embedded"
              saveAttachment={saveBrowserIssueAttachment}
              onMovedToProject={(project, issue) =>
                router.replace(
                  `/collaboration/${encodeURIComponent(project)}/issues/${encodeURIComponent(issue)}`
                )
              }
            />
          )}
        />
      )
    },
    [
      accountScope,
      api,
      issueTranslate,
      locale,
      pathname,
      personalIssueRevision,
      router,
      searchParams,
      user,
    ]
  )

  const workbenchClient = useWebWorkbenchClient(projectId, accountScope)
  useEffect(() => {
    if (issueId && workbenchClient) return retainBoardSummary(workbenchClient)
  }, [issueId, workbenchClient])
  const platformHost = useMemo<CollaborationPlatformHostAdapter>(
    () => ({
      accountScope,
      renderProjectWorkbench:
        user && workbenchClient
          ? (project, native) => (
              <WebProjectWorkbench
                key={JSON.stringify([accountScope, project.id])}
                api={api}
                project={project}
                currentView={projectView}
                locale={locale}
                theme={theme}
                client={workbenchClient}
              >
                {native}
              </WebProjectWorkbench>
            )
          : undefined,
      workbenchSettings:
        workbenchClient && user
          ? project => ({
              label: t('projectWorkbench.settings'),
              content: (
                <WebWorkbenchSettings
                  project={project}
                  api={api}
                  key={JSON.stringify([accountScope, projectId])}
                  client={workbenchClient}
                  locale={locale}
                />
              ),
            })
          : undefined,
      templateStore: templateStore ?? undefined,
      projectTemplateRequest:
        templateRequest &&
        templateStore?.library.scope === templateRequest.scope &&
        requestedTemplate === templateRequest.key
          ? {
              ...templateRequest,
              onHandled() {
                const params = new URLSearchParams(searchParams.toString())
                params.delete('template')
                router.replace(`${pathname}${params.size ? `?${params}` : ''}`, { scroll: false })
              },
            }
          : undefined,
      ...(user
        ? {
            currentUser: {
              id: user.id,
              name: user.user_name,
            },
          }
        : {}),
      capabilities: {
        automation: true,
        dingtalkAitable: false,
        projectLocation: 'cloud',
        workspaceLocations: ['cloud'],
        sidebarPresentation: 'full',
        projectNavigation: 'projects',
      },
      templateNavigation: true,
      delegateIssue: user
        ? (assignee: InitialIssueAssignee, projectId?: string) =>
            setIssueCreation({ scope: accountScope, assignee, projectId })
        : undefined,
      createIndependentIssue: user ? () => setIssueCreation({ scope: accountScope }) : undefined,
      renderPersonalHome: home =>
        renderPersonalIssues('home', home.projects, home.onOpenIssue, home),
      renderIssueList: ({ scope, projects, onOpenIssue }) =>
        renderPersonalIssues(scope, projects, onOpenIssue),
      location: {
        platformView: 'spaces',
        rootView,
        workspaceId,
        workspaceView: workspaceViewFromPath(pathname),
        projectId,
        projectView,
        ...(agentTeamProjectId !== undefined ? { agentTeamProjectId } : {}),
        ...(projectSettingsSection ? { projectSettingsSection } : {}),
        issueId,
      } satisfies CollaborationPlatformLocation,
      navigate(nextLocation) {
        leaveWorkbench(projectId ?? undefined, () => {
          const sameProject =
            Boolean(projectId) &&
            nextLocation.platformView === 'spaces' &&
            nextLocation.workspaceId === workspaceId &&
            nextLocation.projectId === projectId
          const updatesCurrentIssueDrawer =
            sameProject &&
            nextLocation.projectView === projectView &&
            nextLocation.issueId !== issueId
          const boardRequested = updatesCurrentIssueDrawer
            ? searchParams.get('view') === 'board'
            : nextLocation.explicitBoard
          const nextPath = collaborationLocationPath({
            ...nextLocation,
            explicitBoard: boardRequested && !(workbenchClient && isBoardDefault(workbenchClient)),
          })
          if (updatesCurrentIssueDrawer) {
            window.history.pushState(null, '', nextPath)
            return
          }
          // Settings sections share a mounted page; a delayed route focus must not close its pickers.
          if (sameProject && projectView === 'manage' && nextLocation.projectView === 'manage') {
            router.push(nextPath, { scroll: false })
            return
          }
          router.push(nextPath)
        })
      },
      manageResource(kind, resourceId) {
        if (kind === 'agents') {
          const library = paths.settings.team.getHref()
          router.push(resourceId ? library : `${library}&action=create-agent`)
          return
        }
        router.push(
          resourceId ? `/devices?deviceId=${encodeURIComponent(resourceId)}` : '/devices?register=1'
        )
      },
      openExternal(url) {
        window.open(url, '_blank', 'noopener,noreferrer')
      },
      notify(message, kind) {
        if (kind === 'success') toast.success(message)
        else toast.error(message)
      },
      workspaceOwnerOptions,
      projectAgentConfiguration: webProjectAgentConfigurationHost,
    }),
    [
      accountScope,
      workbenchClient,
      api,
      t,
      locale,
      theme,
      issueId,
      pathname,
      projectId,
      projectView,
      projectSettingsSection,
      agentTeamProjectId,
      rootView,
      renderPersonalIssues,
      router,
      user,
      workspaceId,
      workspaceOwnerOptions,
      templateStore,
      templateRequest,
      requestedTemplate,
      searchParams,
    ]
  )

  if (userLoading && !user) {
    return (
      <CollaborationWebShell sidebar={<div />} main={<LoadingState message={t('loading')} />} />
    )
  }

  if (requestedTemplate && templateRequestError) {
    const m = templateMessages[templateLocale]
    return (
      <CollaborationWebShell
        sidebar={<div />}
        main={
          <div role="alert" className="p-6">
            {m.failed}{' '}
            <button
              type="button"
              data-testid="template-request-retry"
              onClick={() => setTemplateRequestAttempt(value => value + 1)}
            >
              {m.retry}
            </button>
          </div>
        }
      />
    )
  }

  if (legacyProjectId && !openDirectIssue) {
    return (
      <CollaborationWebShell
        sidebar={<div className="h-full" />}
        main={
          <div className="flex h-full items-center justify-center text-sm text-text-muted">
            正在进入协作空间…
          </div>
        }
      />
    )
  }

  return (
    <CollaborationTheme mode={theme}>
      <GitAccountConfigurationProvider
        value={{
          baseUrl: typeof window === 'undefined' ? undefined : window.location.origin,
          openUrl: url => {
            window.open(url, '_blank', 'noopener,noreferrer')
          },
        }}
      >
        <IssueWorkbenchScope
          value={
            workbenchClient && user
              ? {
                  api,
                  client: workbenchClient,
                  activity: api.activity,
                  theme,
                  locale,
                  open: next =>
                    router.push(
                      workbenchPath(
                        '/collaboration/' + encodeURIComponent(workbenchClient.projectId),
                        next
                      )
                    ),
                }
              : null
          }
        >
          <PersonalIssueTranslation.Provider value={issueTranslate}>
            {user && (
              <RunnerUiContext.Provider value={{ t }}>
                <RunnerSelectionHost key={accountScope} />
              </RunnerUiContext.Provider>
            )}
            <CollaborationPlatformApp
              api={api}
              host={platformHost}
              locale={locale}
              renderShell={shell => <CollaborationWebShell {...shell} />}
            />
            {user && issueCreation?.scope === accountScope ? (
              <WebIndependentIssueDialog
                locale={locale}
                api={webPersonalIssuesApi}
                collaborationApi={api}
                issueId={null}
                initialProjectId={issueCreation.projectId}
                initialAssignee={issueCreation.assignee}
                userId={user.id}
                saveAttachment={saveBrowserIssueAttachment}
                onClose={() => setIssueCreation(undefined)}
                onOpenChildTask={issue => {
                  setIssueCreation(undefined)
                  router.push(
                    `/collaboration/created?personalIssueId=${encodeURIComponent(issue.id)}`
                  )
                }}
                onSaved={() => setPersonalIssueRevision(value => value + 1)}
                onOpenProjectIssue={(targetProject, targetIssue) =>
                  router.push(
                    `/collaboration/${encodeURIComponent(targetProject)}/issues/${encodeURIComponent(targetIssue)}`
                  )
                }
              />
            ) : null}
          </PersonalIssueTranslation.Provider>
        </IssueWorkbenchScope>
      </GitAccountConfigurationProvider>
    </CollaborationTheme>
  )
}

const issueBindingHost: IssueBindingHost = {
  models: webProjectAgentConfigurationHost,
  devices: async () => (await deviceApis.getAllDevices()).items,
  offers: team => apiClient.get('/v1/collaboration-agents/' + team + '/routing'),
}

function WebIndependentIssueDialog(props: IndependentIssueDialogProps) {
  const { bindings, bind, clear } = useIssueBindings(props.issueId)
  return (
    <IndependentIssueDialog
      {...props}
      bindings={bindings}
      clearBindings={clear}
      onSaved={issue => {
        clear()
        props.onSaved(issue)
      }}
      renderExecutionSettings={(projectId, busy, resource, _fixed, bindingIssueId) => {
        if (projectId || resource?.kind !== 'agent' || !resource.team_id) return null
        const team = resource.team_id
        return (
          <IssueBindingFields
            key={team}
            team={team}
            issueId={bindingIssueId ?? null}
            api={props.api}
            host={issueBindingHost}
            locale={props.locale ?? 'en'}
            busy={busy}
            value={bindings?.get(team)}
            onChange={value => bind(team, value)}
          />
        )
      }}
    />
  )
}
