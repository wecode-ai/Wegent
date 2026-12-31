// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { memo, useContext, useId, useMemo, useRef, useState } from 'react'
import { Button as ControlButton } from '../markdown/Button'
import { useEscapeKey } from '../markdown/useEscapeKey'
import { useDOMEvent, useFocusRequest } from '../dom-events'
import {
  CloudOff,
  ChevronRight,
  FolderOpen,
  FolderPlus,
  PanelsTopLeft,
  Pin,
  PinOff,
  Plus,
  Settings,
} from 'lucide-react'
import { ActionMenu, type ActionMenuItem } from '../controls/ActionMenu'
import { ProjectWorkbenchContext } from '../project-shell/ProjectShell'
import { useCollaborationLink } from './CollaborationPageNavigation'
import {
  CollaborationPrimaryNavigation,
  CollaborationManagementNavigation,
} from './CollaborationPrimaryNavigation'
import type { CollaborationLocale } from '../i18n'
import { canAccessCollaborationProjectView } from '../permissions'
import type {
  CollaborationProject,
  CollaborationWorkspace,
  CollaborationWorkspaceNavigationContext,
} from '../types'
import type {
  CollaborationDomain,
  CollaborationPlatformHostAdapter,
  CollaborationPlatformLocation,
} from './types'
import type { PlatformMessages } from './platformMessages'
import { createExpansionStore, ProjectSection, WorkspaceExpansion } from './WorkspaceExpansion'
import { WorkspaceSections, WorkspaceRowMenu } from './WorkspaceManager'
import { type useSidebarDrag, workspaceKey } from './sidebarLayout'
import { SidebarProjectList, projectPinKey } from './SidebarProjectList'
import { useWorkspaceGroups } from './useWorkspaceGroups'
import { navigationMessages } from './navigationMessages'
import { buildWorkspaceNavigation } from './workspaceNavigation'
import './collaborationNavigation.css'
import { Tooltip } from '../controls/Tooltip'
import {
  CollaborationSidebarToggleButton,
  useCollaborationSidebarControl,
} from './CollaborationSidebarControl'

function DefaultSidebarList({
  primary,
  children,
}: {
  primary: React.ReactNode
  children: React.ReactNode
}) {
  return (
    <>
      {primary}
      <div className="collaboration-projects-scroll" data-testid="collaboration-projects-scroll">
        {children}
      </div>
    </>
  )
}

export const CollaborationPlatformNavigation = memo(function CollaborationPlatformNavigation({
  domain,
  locale,
  mobileNavigationOpen,
  onMobileNavigationOpenChange: setMobileNavigationOpen,
  host: sourceHost,
  messages,
  workspaces,
  workspaceNavigationContext,
  projects,
  navigationIncomplete,
  onRetryNavigation,
  canCreateWorkspace,
  onCreateWorkspace: createWorkspace,
  onCreateProject: createProject,
  onCreateStandaloneProject: createStandaloneProject,
  onArchiveProject: archiveProject,
  footer,
}: {
  domain: CollaborationDomain
  locale: CollaborationLocale
  mobileNavigationOpen: boolean
  onMobileNavigationOpenChange(open: boolean): void
  host: CollaborationPlatformHostAdapter
  messages: PlatformMessages
  workspaces: CollaborationWorkspace[]
  workspaceNavigationContext: CollaborationWorkspaceNavigationContext | null
  projects: CollaborationProject[]
  navigationIncomplete: boolean
  onRetryNavigation(): Promise<void>
  canCreateWorkspace: boolean
  onCreateWorkspace(): void
  onCreateProject(workspaceId: string): void
  onCreateStandaloneProject(location: CollaborationDomain): void
  onArchiveProject(project: CollaborationProject): void
  footer?: React.ReactNode
}) {
  const navigationId = useId()
  const navigationRef = useRef<HTMLDivElement>(null)
  const toggleRef = useRef<HTMLButtonElement>(null)
  const sidebarControl = useCollaborationSidebarControl()
  const closeNavigation = () => {
    setMobileNavigationOpen(false)
    if (
      navigationRef.current?.contains(document.activeElement) &&
      toggleRef.current?.getClientRects().length
    )
      toggleRef.current.focus()
  }
  useEscapeKey(closeNavigation, mobileNavigationOpen, navigationRef)
  const mobileMedia = useMemo(
    () => (typeof window === 'undefined' ? null : window.matchMedia('(max-width: 767px)')),
    []
  )
  useDOMEvent<MediaQueryListEvent>(mobileMedia, 'change', event => {
    if (!event.matches) setMobileNavigationOpen(false)
  })
  const host = sourceHost
  const navigationHost: CollaborationPlatformHostAdapter = {
    ...sourceHost,
    navigate: location => {
      closeNavigation()
      sourceHost.navigate(location)
    },
    createIndependentIssue: sourceHost.createIndependentIssue
      ? () => {
          closeNavigation()
          sourceHost.createIndependentIssue!()
        }
      : undefined,
  }
  const onCreateWorkspace = () => {
    closeNavigation()
    createWorkspace()
  }
  const onCreateProject: typeof createProject = (...args) => {
    closeNavigation()
    createProject(...args)
  }
  const onCreateStandaloneProject: typeof createStandaloneProject = (...args) => {
    closeNavigation()
    createStandaloneProject(...args)
  }
  const onArchiveProject: typeof archiveProject = (...args) => {
    closeNavigation()
    archiveProject(...args)
  }
  const { workspaces: navigationWorkspaces, projectsByWorkspace } = useMemo(
    () =>
      buildWorkspaceNavigation(
        workspaces,
        projects,
        workspaceNavigationContext,
        host.capabilities.projectNavigation === 'projects'
          ? messages.defaultProjectWorkspace
          : undefined
      ),
    [
      projects,
      workspaces,
      workspaceNavigationContext,
      host.capabilities.projectNavigation,
      messages.defaultProjectWorkspace,
    ]
  )
  const projectFirst = host.capabilities.projectNavigation === 'projects'
  const localSupport = host.capabilities.workspaceLocations?.includes('local')
  const workbench = useContext(ProjectWorkbenchContext) !== null
  const projectPins = projectFirst ? host.projectPins : undefined
  const pinnedHeading = workbench
    ? navigationMessages[locale].frequentProjects
    : projectPins?.heading
  const pinnedKeys = useMemo(() => new Set(projectPins?.keys), [projectPins?.keys])
  const expansion = useMemo(() => createExpansionStore(host.accountScope), [host.accountScope])
  const groups = useWorkspaceGroups(
    projectFirst ? host.accountScope : null,
    locale,
    navigationWorkspaces,
    id => expansion.write(expansion.prefix + 'section:' + id, true)
  )
  const { pinnedProjects, groupedProjects, workspaceByProject } = useMemo(() => {
    const pinned = new Map<string, CollaborationProject>()
    const groupedProjects = new Map<string, CollaborationProject[]>()
    const workspaceByProject = new Map<string, string>()
    for (const [workspaceId, items] of projectsByWorkspace) {
      const group: CollaborationProject[] = []
      for (const project of items) {
        workspaceByProject.set(project.id, workspaceId)
        const key = projectPinKey(project)
        if (pinnedKeys.has(key)) pinned.set(key, project)
        else group.push(project)
      }
      groupedProjects.set(workspaceId, group)
    }
    const pinnedProjects = [...pinnedKeys].flatMap(key => pinned.get(key) ?? [])
    return { pinnedProjects, groupedProjects, workspaceByProject }
  }, [projectsByWorkspace, pinnedKeys])
  const selectedProjectWorkspaceId = host.location.projectId
    ? workspaceByProject.get(host.location.projectId)
    : null
  const selectedWorkspaceId = selectedProjectWorkspaceId ?? host.location.workspaceId ?? null
  const autoExpandedWorkspaceId =
    selectedWorkspaceId ?? navigationWorkspaces[0]?.workspace.id ?? null
  const [pinErrorScope, setPinErrorScope] = useState<string>()
  const [pinFocusRequest, setPinFocusRequest] = useState<{
    key: string
    scope: string
  }>()
  const [workspacesExpanded, setWorkspacesExpanded] = useState(true)
  const [retryingNavigation, setRetryingNavigation] = useState(false)
  const fullSidebar = host.capabilities.sidebarPresentation !== 'context'
  const SidebarList = host.SidebarList ?? DefaultSidebarList
  const projectSettings = Boolean(host.location.projectId && host.location.projectView === 'manage')
  const link = useCollaborationLink()
  const localWorkspace = workspaces.find(
    workspace => localSupport !== false && workspace.location === 'local'
  )
  const createWorkspaceButton = canCreateWorkspace ? (
    <ControlButton
      variant="unstyled"
      type="button"
      className="collaboration-sidebar-action"
      aria-label={projectFirst ? groups.labels.createWorkspaceLabel : messages.createWorkspace}
      title={projectFirst ? groups.labels.createWorkspaceLabel : messages.createWorkspace}
      data-testid="collaboration-workspace-create"
      onClick={onCreateWorkspace}
    >
      <span data-testid="collaboration-workspace-sidebar-create">
        <FolderPlus aria-hidden="true" />
      </span>
    </ControlButton>
  ) : null
  const renderWorkspaceActions = (
    entry: (typeof navigationWorkspaces)[number],
    canManage: boolean
  ) => {
    const { workspace: candidate, isDefault, canOpen } = entry
    return (
      <WorkspaceRowMenu
        entry={entry}
        groups={projectFirst ? groups : undefined}
        label={
          projectFirst ? candidate.name + ' · ' + groups.labels.manageGroups : messages.settings
        }
        business={
          canManage
            ? [
                {
                  label: messages.addProject,
                  icon: Plus,
                  testId: 'collaboration-workspace-nav-create-project',
                  disabled:
                    isDefault &&
                    (host.capabilities.projectLocation ?? domain) === 'local' &&
                    !localWorkspace,
                  onSelect: () =>
                    isDefault
                      ? onCreateStandaloneProject(host.capabilities.projectLocation ?? domain)
                      : onCreateProject(candidate.id),
                },
                ...(canOpen
                  ? [
                      {
                        separator: true,
                        label: '',
                        testId: 'collaboration-workspace-nav-project-separator',
                      },
                      {
                        label: messages.settings,
                        icon: Settings,
                        testId: 'collaboration-workspace-nav-settings',
                        onSelect: () => {
                          navigationHost.navigate({
                            platformView: 'spaces',
                            workspaceId: candidate.id,
                            collaborationDomain: candidate.location,
                            workspaceView: 'settings',
                            projectId: null,
                            projectView: 'board',
                            issueId: null,
                          })
                        },
                      },
                    ]
                  : []),
              ]
            : []
        }
        testId={
          host.location.workspaceId === candidate.id
            ? 'collaboration-workspace-actions'
            : `collaboration-workspace-actions-${candidate.id}`
        }
      />
    )
  }
  const renderWorkspaceGroup = (
    entry: (typeof navigationWorkspaces)[number],
    section?: (typeof groups.sections)[number]
  ) => {
    const { workspace: candidate, canOpen, isDefault } = entry
    const groupKey = workspaceKey(entry)
    if (projectFirst && groups.hidden.has(groupKey)) return null
    const storageKey = expansion.prefix + groupKey
    const candidateProjects = groupedProjects.get(candidate.id) ?? []
    const workspaceActive = host.location.workspaceId === candidate.id && !host.location.projectId
    const canManageWorkspace =
      isDefault ||
      (canOpen &&
        'access_role' in candidate &&
        (candidate.access_role === 'Owner' || candidate.access_role === 'Maintainer'))
    const showActions = canManageWorkspace || (projectFirst && canOpen)
    const renderGroup = (expanded: boolean, toggle?: () => void) => (
      <section
        key={storageKey}
        className="collaboration-workspace-group"
        data-testid={`collaboration-workspace-tree-${candidate.id}`}
      >
        <div
          {...(section
            ? groups.draggable(section.id, groupKey, () => section.entries.map(workspaceKey))
            : {})}
          className={`collaboration-workspace-row${
            workspaceActive ? ' active' : ''
          }${showActions ? ' has-actions' : ''}`}
        >
          {canOpen ? (
            <ControlButton
              variant="unstyled"
              type="button"
              className="collaboration-workspace-identity"
              data-testid={
                host.location.workspaceId === candidate.id
                  ? 'collaboration-workspace-nav-projects'
                  : `collaboration-workspace-home-${candidate.id}`
              }
              aria-current={workspaceActive ? 'page' : undefined}
              {...link(
                (): CollaborationPlatformLocation => ({
                  platformView: 'spaces',
                  collaborationDomain: candidate.location,
                  workspaceId: candidate.id,
                  workspaceView: 'home',
                  projectId: null,
                  projectView: 'board',
                  issueId: null,
                }),
                candidate.name,
                navigationHost.navigate
              )}
            >
              <span className="collaboration-workspace-folder" aria-hidden="true">
                {groups.pinned.has(groupKey) ? <Pin /> : <FolderOpen />}
              </span>
              <span
                className="collaboration-workspace-title-block"
                data-testid={`collaboration-workspace-${candidate.id}`}
              >
                <span className="collaboration-workspace-title">{candidate.name}</span>
              </span>
            </ControlButton>
          ) : (
            <div
              className="collaboration-workspace-identity"
              data-testid="collaboration-project-parent-workspace-context"
            >
              <span className="collaboration-workspace-folder" aria-hidden="true">
                {groups.pinned.has(groupKey) ? <Pin /> : <FolderOpen />}
              </span>
              <span
                className="collaboration-workspace-title-block"
                data-testid={`collaboration-workspace-${candidate.id}`}
              >
                <span className="collaboration-workspace-title">{candidate.name}</span>
              </span>
            </div>
          )}
          {showActions ? (
            <div className="collaboration-workspace-actions">
              {renderWorkspaceActions(entry, !!canManageWorkspace)}
            </div>
          ) : null}
          {toggle ? (
            <ControlButton
              variant="unstyled"
              type="button"
              className="collaboration-sidebar-action collaboration-workspace-toggle"
              aria-expanded={expanded}
              aria-label={expanded ? messages.collapseWorkspace : messages.expandWorkspace}
              data-testid={`collaboration-workspace-toggle-${candidate.id}`}
              onClick={toggle}
            >
              <ChevronRight aria-hidden="true" />
            </ControlButton>
          ) : null}
        </div>
        {expanded ? (
          <nav
            className="collaboration-workspace-project-list"
            aria-label={`${candidate.name} · ${messages.projects}`}
          >
            {renderProjects(groupKey, candidateProjects)}
          </nav>
        ) : null}
      </section>
    )
    if (!candidateProjects.length)
      return renderGroup(!projectFirst && candidate.id === autoExpandedWorkspaceId)
    return (
      <WorkspaceExpansion
        expansion={expansion}
        key={storageKey}
        storageKey={storageKey}
        defaultExpanded={projectFirst || candidate.id === autoExpandedWorkspaceId}
      >
        {renderGroup}
      </WorkspaceExpansion>
    )
  }
  const renderProjects = (list: string, projects: CollaborationProject[]) =>
    projectFirst ? (
      <SidebarProjectList
        key={host.accountScope + ':' + list}
        scope={host.accountScope}
        list={list}
        projects={projects}
        registered={groups.projectLists.has(list)}
        register={groups.register}
        failedLabel={groups.labels.orderError}
        renderRow={renderProjectRow}
      />
    ) : (
      projects.map(project => renderProjectRow(project))
    )
  const renderProjectRow = (
    project: CollaborationProject,
    drag?: ReturnType<ReturnType<typeof useSidebarDrag>>
  ) => {
    const key = projectPinKey(project)
    const pinned = pinnedKeys.has(key)
    return (
      <ProjectNavigationRow
        key={key}
        project={project}
        drag={drag}
        pinnedInWorkbench={workbench && pinned}
        host={navigationHost}
        messages={messages}
        onArchiveProject={onArchiveProject}
        focusRequest={
          pinFocusRequest?.scope === host.accountScope && pinFocusRequest.key === key
            ? pinFocusRequest
            : undefined
        }
        onFocusRestored={() => setPinFocusRequest(undefined)}
        pinAction={
          projectPins && {
            label: pinned ? projectPins.unpinLabel : projectPins.pinLabel,
            icon: pinned ? PinOff : Pin,
            testId: `collaboration-project-pin-${project.id}`,
            onSelect: async () => {
              const focusOwner = document.activeElement
              try {
                await projectPins.setPinned(key, !pinned)
              } catch {
                setPinErrorScope(host.accountScope)
                return
              }
              setPinErrorScope(undefined)
              if (
                focusOwner &&
                (document.activeElement === focusOwner ||
                  (!focusOwner.isConnected && document.activeElement === document.body))
              ) {
                setPinFocusRequest({ key, scope: host.accountScope })
              }
            },
          }
        }
      />
    )
  }
  return (
    <aside
      className={`collaboration-platform-sidebar collaboration-platform-sidebar-${host.capabilities.sidebarPresentation ?? 'full'}${projectSettings ? ' collaboration-platform-sidebar-settings' : ''}${mobileNavigationOpen ? ' is-mobile-open' : ''}`}
      data-testid="collaboration-platform-sidebar"
      data-navigation-expanded={mobileNavigationOpen}
    >
      {fullSidebar || projectSettings ? (
        <ControlButton
          variant="unstyled"
          ref={toggleRef}
          type="button"
          className={`collaboration-mobile-navigation-toggle${projectSettings ? ' collaboration-settings-navigation-toggle' : ''}`}
          data-testid={
            projectSettings
              ? 'collaboration-settings-navigation-toggle'
              : 'collaboration-navigation-toggle'
          }
          aria-expanded={mobileNavigationOpen}
          aria-controls={navigationId}
          onClick={() => setMobileNavigationOpen(!mobileNavigationOpen)}
        >
          <span>{projectSettings ? messages.settingsNavigation : messages.navigation}</span>
          <ChevronRight aria-hidden="true" />
        </ControlButton>
      ) : null}
      <div
        ref={navigationRef}
        id={navigationId}
        className="collaboration-navigation-content"
        data-testid="collaboration-navigation-content"
      >
        {fullSidebar &&
          (host.SidebarHeader ? (
            <host.SidebarHeader
              actions={host.sidebarHeaderActions}
              createIssue={navigationHost.createIndependentIssue}
              createIssueLabel={messages.createIndependentIssue}
            />
          ) : (
            <div className="collaboration-platform-brand">
              <span>{messages.collaborationHome}</span>
              <div className="collaboration-platform-brand-actions">
                {sidebarControl?.onCollapse ? (
                  <CollaborationSidebarToggleButton
                    collapsed={false}
                    label={sidebarControl.collapseLabel}
                    onClick={sidebarControl.onCollapse}
                    testId="collaboration-collapse-sidebar"
                  />
                ) : null}
                {host.sidebarHeaderActions}
              </div>
            </div>
          ))}
        <SidebarList
          primary={
            fullSidebar && (
              <CollaborationPrimaryNavigation
                domain={domain}
                host={navigationHost}
                messages={messages}
                homeLabel={workbench ? navigationMessages[locale].myWork : messages.personalHome}
              />
            )
          }
        >
          {!projectFirst ? (
            <div className="collaboration-workspace-section-heading">
              {fullSidebar ? (
                <span
                  className="collaboration-workspace-section-title"
                  data-testid="collaboration-workspaces-section-title"
                >
                  {messages.collaborationSpaces}
                </span>
              ) : (
                <ControlButton
                  variant="unstyled"
                  type="button"
                  className="collaboration-workspace-section-toggle"
                  aria-expanded={workspacesExpanded}
                  data-testid="collaboration-workspaces-section-toggle"
                  onClick={() => setWorkspacesExpanded(expanded => !expanded)}
                >
                  <span>{messages.collaborationSpaces}</span>
                  <ChevronRight className="collaboration-section-icon" aria-hidden="true" />
                </ControlButton>
              )}
              <div className="collaboration-workspace-section-actions">{createWorkspaceButton}</div>
            </div>
          ) : null}
          {navigationIncomplete ? (
            <div
              className="collaboration-navigation-error"
              role="alert"
              data-testid="collaboration-navigation-error"
            >
              <span>{messages.navigationLoadFailed}</span>
              <ControlButton
                variant="unstyled"
                type="button"
                className="collaboration-link-button"
                data-testid="collaboration-navigation-retry"
                disabled={retryingNavigation}
                onClick={async () => {
                  setRetryingNavigation(true)
                  try {
                    await onRetryNavigation()
                  } finally {
                    setRetryingNavigation(false)
                  }
                }}
              >
                {messages.retryNavigation}
              </ControlButton>
            </div>
          ) : null}
          {projectFirst ? (
            <>
              {projectPins && pinErrorScope === host.accountScope ? (
                <div className="collaboration-navigation-error" role="alert">
                  {projectPins.saveError}
                </div>
              ) : null}
              {projectPins && pinnedProjects.length > 0 ? (
                <section
                  className="collaboration-pinned-projects"
                  data-testid="collaboration-pinned-projects"
                >
                  <ProjectSection
                    expansion={expansion}
                    section="pinned"
                    title={pinnedHeading ?? projectPins.heading}
                  >
                    {() => (
                      <nav
                        aria-label={pinnedHeading}
                        className="collaboration-workspace-project-list collaboration-ungrouped-projects"
                      >
                        {renderProjects('pinned', pinnedProjects)}
                      </nav>
                    )}
                  </ProjectSection>
                </section>
              ) : null}
              <WorkspaceSections
                groups={groups}
                messages={messages}
                expansion={expansion}
                createWorkspace={createWorkspaceButton}
                renderGroup={renderWorkspaceGroup}
              />
            </>
          ) : null}
          {!projectFirst && (fullSidebar || workspacesExpanded) ? (
            <div className="collaboration-workspace-tree">
              {navigationWorkspaces.map(entry => renderWorkspaceGroup(entry))}
            </div>
          ) : null}
        </SidebarList>
        {fullSidebar && !workbench ? (
          <CollaborationManagementNavigation
            includeAgents={!projectFirst}
            domain={domain}
            host={navigationHost}
            messages={messages}
          />
        ) : null}
        {footer ? <div className="collaboration-platform-sidebar-footer">{footer}</div> : null}
      </div>
    </aside>
  )
})

function ProjectNavigationRow({
  project,
  drag,
  pinnedInWorkbench,
  host,
  messages,
  onArchiveProject,
  pinAction,
  focusRequest,
  onFocusRestored,
}: {
  project: CollaborationProject
  drag?: ReturnType<ReturnType<typeof useSidebarDrag>>
  pinnedInWorkbench: boolean
  host: CollaborationPlatformHostAdapter
  messages: PlatformMessages
  onArchiveProject(project: CollaborationProject): void
  pinAction?: ActionMenuItem
  focusRequest?: object
  onFocusRestored(): void
}) {
  const rowButton = useRef<HTMLButtonElement>(null)
  const link = useCollaborationLink()
  useFocusRequest(rowButton, focusRequest, { enabled: Boolean(focusRequest) })
  const isLocal = project.project_store === 'local'
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null)
  const board = (): CollaborationPlatformLocation => ({
    platformView: 'spaces',
    workspaceId: project.workspace_id ?? null,
    collaborationDomain: isLocal ? 'local' : 'cloud',
    workspaceView: 'projects',
    projectId: project.id,
    projectView: 'board',
    issueId: null,
  })
  const items: ActionMenuItem[] = pinAction ? [pinAction] : []
  if (canAccessCollaborationProjectView(project, 'manage')) {
    items.push(
      {
        label: messages.projectSettings,
        icon: Settings,
        testId: `collaboration-project-settings-${project.id}`,
        onSelect: () =>
          host.navigate({ ...board(), projectView: 'manage', projectSettingsSection: 'members' }),
      },
      {
        label: messages.archiveProject,
        testId: `collaboration-project-archive-${project.id}`,
        onSelect: () => onArchiveProject(project),
      }
    )
  }
  const menuId = `collaboration-project-menu-${project.id}`
  const { onClick, onContextMenu } = link(
    board,
    project.name,
    host.navigate,
    items,
    `${menuId}-menu`
  )
  return (
    <div
      {...drag}
      onContextMenu={event => {
        if (onContextMenu) {
          if (event.defaultPrevented) return
          const target = event.target
          if (!(target instanceof Element) || !event.currentTarget.contains(target)) return
          const button = target.closest('button')
          if (button && button !== rowButton.current) return
          if (onContextMenu(event)) return
        }
        if (!pinAction) return
        event.preventDefault()
        event.stopPropagation()
        setPosition({ left: event.clientX, top: event.clientY })
      }}
      className={`collaboration-workspace-project-row${isLocal ? ' has-offline-project' : ''}`}
    >
      <ControlButton
        variant="unstyled"
        ref={rowButton}
        onFocus={focusRequest ? onFocusRestored : undefined}
        type="button"
        className={`collaboration-workspace-project${
          host.location.projectId === project.id ? ' active' : ''
        }`}
        aria-current={host.location.projectId === project.id ? 'page' : undefined}
        aria-label={project.name}
        data-testid={`collaboration-workspace-project-${project.id}`}
        onClick={onClick}
      >
        {host.renderProjectSidebarBadge?.(project) ??
          (pinnedInWorkbench && !isLocal && <PanelsTopLeft aria-hidden="true" />)}
        <span>{project.name}</span>
      </ControlButton>
      {isLocal ? (
        host.convertLocalProjectToCloud ? (
          <ControlButton
            variant="unstyled"
            type="button"
            className="collaboration-sidebar-action collaboration-project-offline"
            data-testid={`collaboration-project-convert-${project.id}`}
            aria-label={messages.convertProjectToCloud}
            onClick={() => host.convertLocalProjectToCloud?.(project)}
          >
            <CloudOff aria-hidden="true" />
          </ControlButton>
        ) : (
          <Tooltip label={messages.offlineProject ?? ''} onlyWhenTruncated="not-full">
            <span
              className="collaboration-sidebar-action collaboration-project-offline"
              role="img"
              aria-label={messages.offlineProject}
            >
              <CloudOff aria-hidden="true" />
            </span>
          </Tooltip>
        )
      ) : null}
      <div className="collaboration-project-row-actions">
        {items.length > 0 && (
          <ActionMenu
            contextMenuPosition={position}
            onContextMenuClose={() => setPosition(null)}
            ariaLabel={`${messages.projectActions} · ${project.name}`}
            testId={menuId}
            density="dense"
            showTriggerTooltip={false}
            triggerClassName="collaboration-sidebar-action"
            items={items}
          />
        )}
      </div>
    </div>
  )
}
