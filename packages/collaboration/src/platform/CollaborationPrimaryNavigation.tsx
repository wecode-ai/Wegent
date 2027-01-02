// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { AgreementBadge } from './AgreementCenter'
import {
  Bot,
  ChevronRight,
  FilePlus2,
  Folder,
  Inbox,
  LayoutTemplate,
  Monitor,
  Plus,
  Settings,
  UsersRound,
} from 'lucide-react'
import { useId, useMemo, useState } from 'react'
import { ProjectWorkbenchContext } from '../project-shell/ProjectShell'
import { Button } from '../markdown/Button'
import { isMyWorkView } from './MyWorkControls'
import { useCollaborationLink } from './CollaborationPageNavigation'
import type { PlatformMessages } from './platformMessages'
import type {
  CollaborationDomain,
  CollaborationPlatformHostAdapter,
  CollaborationPlatformLocation,
  CollaborationPlatformRootView,
} from './types'

type NavigationProps = {
  domain: CollaborationDomain
  host: CollaborationPlatformHostAdapter
  messages: PlatformMessages
}

export function rootLocation(
  collaborationDomain: CollaborationDomain,
  rootView: CollaborationPlatformRootView
): CollaborationPlatformLocation {
  return {
    platformView: 'spaces',
    collaborationDomain,
    rootView,
    workspaceId: null,
    workspaceView: 'home',
    projectId: null,
    projectView: 'board',
    issueId: null,
  }
}

export function ProjectWorkbench({
  host: { capabilities, navigate },
  domain,
  projectsLabel,
  projectSurface = false,
  children,
}: {
  host: Pick<CollaborationPlatformHostAdapter, 'capabilities' | 'navigate'>
  domain: CollaborationDomain
  projectsLabel: string
  projectSurface?: boolean
  children: React.ReactNode
}) {
  const enabled =
    capabilities.projectNavigation === 'projects' &&
    (projectSurface || capabilities.workspaceLocations?.includes('local'))
  const navigation = useMemo(
    () =>
      enabled
        ? {
            projectsLabel,
            openProjects: () => navigate(rootLocation(domain, 'projects')),
          }
        : null,
    [enabled, projectsLabel, navigate, domain]
  )
  return (
    <ProjectWorkbenchContext.Provider value={navigation}>
      {children}
    </ProjectWorkbenchContext.Provider>
  )
}

export function currentRootView({
  workspaceId,
  projectId,
  rootView,
}: CollaborationPlatformLocation) {
  return workspaceId || projectId ? null : (rootView ?? 'home')
}

function NavigationLink({
  domain,
  host,
  view,
  label,
  icon: Icon,
}: Pick<NavigationProps, 'domain' | 'host'> & {
  view: CollaborationPlatformRootView
  label: string
  icon: typeof Bot
}) {
  const active = currentRootView(host.location)
  const link = useCollaborationLink()
  const selected = view === 'home' ? isMyWorkView(active) : active === view
  return (
    <Button
      variant="unstyled"
      type="button"
      className={selected ? 'active' : undefined}
      aria-current={selected ? 'page' : undefined}
      data-testid={`collaboration-primary-${view}`}
      {...link(() => rootLocation(domain, view), label, host.navigate)}
    >
      <Icon aria-hidden="true" />
      <span className="truncate">{label}</span>
      {view === 'agents' && <AgreementBadge />}
    </Button>
  )
}

export function CollaborationPrimaryNavigation({
  domain,
  host,
  messages,
  homeLabel,
}: NavigationProps & { homeLabel: string }) {
  const personal = Boolean(
    host.renderPersonalHome || host.createIndependentIssue || host.renderIssueList
  )
  return (
    <nav className="collaboration-primary-navigation" aria-label={messages.collaborationHome}>
      {host.createIndependentIssue && !host.SidebarHeader && (
        <Button
          variant="primary"
          size="sm"
          type="button"
          className="collaboration-create-issue"
          onClick={host.createIndependentIssue}
          data-testid="collaboration-primary-create-issue"
        >
          <Plus aria-hidden="true" />
          <span className="truncate">{messages.createIndependentIssue}</span>
        </Button>
      )}
      <NavigationLink
        domain={domain}
        host={host}
        view="home"
        label={personal ? homeLabel : messages.home}
        icon={personal ? Inbox : FilePlus2}
      />
      {host.capabilities.projectNavigation === 'projects' && (
        <>
          <NavigationLink
            domain={domain}
            host={host}
            view="projects"
            label={messages.projects}
            icon={Folder}
          />
          <NavigationLink
            domain={domain}
            host={host}
            view="agents"
            label={messages.agents}
            icon={Bot}
          />
        </>
      )}
    </nav>
  )
}

export function CollaborationManagementNavigation({
  domain,
  host,
  messages,
  includeAgents,
}: NavigationProps & { includeAgents: boolean }) {
  const [expanded, setExpanded] = useState(false)
  const menuId = useId()
  const link = (view: CollaborationPlatformRootView, label: string, icon: typeof Bot) => (
    <NavigationLink domain={domain} host={host} view={view} label={label} icon={icon} />
  )
  return (
    <nav
      className="collaboration-primary-navigation collaboration-management"
      aria-label={messages.collaborationManagement}
    >
      <Button
        variant="unstyled"
        type="button"
        data-testid="collaboration-management-toggle"
        aria-expanded={expanded}
        aria-controls={menuId}
        onClick={() => setExpanded(value => !value)}
      >
        <Settings aria-hidden="true" />
        <span className="truncate">{messages.collaborationManagement}</span>
        <ChevronRight aria-hidden="true" className={expanded ? 'rotate-90' : undefined} />
      </Button>
      <div id={menuId} className="collaboration-management-navigation" hidden={!expanded}>
        {link('devices', messages.devices, Monitor)}
        {host.templateStore && host.templateNavigation
          ? link('templates', messages.templates, LayoutTemplate)
          : null}
        {includeAgents && link('agents', messages.agents, Bot)}
        {link('teams', messages.teams, UsersRound)}
      </div>
    </nav>
  )
}
