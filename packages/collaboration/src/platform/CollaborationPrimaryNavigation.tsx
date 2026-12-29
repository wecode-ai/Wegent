// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { AgreementBadge } from './AgreementCenter'
import {
  Bot,
  ChevronRight,
  CircleUserRound,
  FilePlus2,
  Folder,
  Inbox,
  LayoutTemplate,
  MessageSquare,
  Monitor,
  Plus,
  Settings,
  SquarePen,
  UsersRound,
} from 'lucide-react'
import { useId, useMemo, useState } from 'react'
import { CollapsiblePanel, CollapsibleRoot, CollapsibleTrigger } from '../controls/Collapsible'
import { ProjectWorkbenchContext } from '../project-shell/ProjectShell'
import { Button } from '../markdown/Button'
import type { CollaborationLocale } from '../i18n'
import { navigationMessages } from './navigationMessages'
import type { PlatformMessages } from './platformMessages'
import type {
  CollaborationDomain,
  CollaborationPlatformHostAdapter,
  CollaborationPlatformLocation,
  CollaborationPlatformRootView,
} from './types'
import { Tooltip } from '../controls/Tooltip'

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
  disclosure,
}: Pick<NavigationProps, 'domain' | 'host'> & {
  view: CollaborationPlatformRootView
  label: string
  icon: typeof Bot
  disclosure?: { id: string; expanded: boolean }
}) {
  const selected = currentRootView(host.location) === view
  const current = selected ? 'page' : undefined
  return (
    <Button
      variant="unstyled"
      type="button"
      className={current ? 'active' : undefined}
      aria-current={current}
      aria-expanded={disclosure?.expanded}
      aria-controls={disclosure?.id}
      data-testid={`collaboration-primary-${view}`}
      onClick={() => host.navigate(rootLocation(domain, view))}
    >
      <Icon aria-hidden="true" />
      <span className="truncate">{label}</span>
      {view === 'agents' && <AgreementBadge />}
    </Button>
  )
}

function PersonalIssueLinks({ host, domain, messages }: NavigationProps) {
  const entries = [
    ['issues-assigned', messages.assignedIssues, CircleUserRound],
    ['issues-created', messages.createdIssues, SquarePen],
    ['issues-participating', messages.participatingIssues, MessageSquare],
  ] as const
  return entries.map(([view, label, icon]) => (
    <NavigationLink key={view} domain={domain} host={host} view={view} label={label} icon={icon} />
  ))
}

function MyWorkNavigation({ host, domain, messages, locale, homeLabel }: PrimaryNavigationProps) {
  const labels = navigationMessages[locale]
  const menuId = useId()
  const view = currentRootView(host.location)
  const active = view === 'home' || Boolean(view?.startsWith('issues-'))
  const [expandedElsewhere, setExpandedElsewhere] = useState(false)
  if (active && expandedElsewhere) setExpandedElsewhere(false)
  const home = { domain, host, view: 'home', label: homeLabel, icon: Inbox } as const
  if (!host.renderIssueList) return <NavigationLink {...home} />

  const expanded = active || expandedElsewhere
  const toggleLabel = expanded ? labels.collapseMyWork : labels.expandMyWork
  return (
    <CollapsibleRoot open={expanded} onOpenChange={setExpandedElsewhere}>
      <div className="collaboration-my-work-row">
        <NavigationLink {...home} disclosure={{ id: menuId, expanded }} />
        {active ? (
          <ChevronRight aria-hidden="true" className="size-4 rotate-90 place-self-center" />
        ) : (
          <Tooltip label={toggleLabel ?? ''} onlyWhenTruncated="not-full">
            <CollapsibleTrigger
              className="collaboration-my-work-toggle"
              data-testid="collaboration-my-work-toggle"
              aria-label={toggleLabel}
            />
          </Tooltip>
        )}
      </div>
      <CollapsiblePanel className="collaboration-my-work-panel">
        <div
          id={menuId}
          role="group"
          aria-label={messages.myIssues}
          className="collaboration-my-work-links"
        >
          <PersonalIssueLinks domain={domain} host={host} messages={messages} />
        </div>
      </CollapsiblePanel>
    </CollapsibleRoot>
  )
}

type PrimaryNavigationProps = NavigationProps & {
  locale: CollaborationLocale
  homeLabel: string
}

export function CollaborationPrimaryNavigation(props: PrimaryNavigationProps) {
  const { domain, host, messages } = props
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
      {personal ? (
        <MyWorkNavigation {...props} />
      ) : (
        <NavigationLink
          domain={domain}
          host={host}
          view="home"
          label={messages.home}
          icon={FilePlus2}
        />
      )}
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
