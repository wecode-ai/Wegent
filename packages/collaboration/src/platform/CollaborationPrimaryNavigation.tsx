// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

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

type NavigationProps = {
  domain: CollaborationDomain
  host: CollaborationPlatformHostAdapter
  messages: PlatformMessages
  locale: CollaborationLocale
  workbench: boolean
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
  children,
}: {
  host: Pick<CollaborationPlatformHostAdapter, 'capabilities' | 'navigate'>
  domain: CollaborationDomain
  projectsLabel: string
  children: React.ReactNode
}) {
  const enabled =
    capabilities.projectNavigation === 'projects' &&
    capabilities.workspaceLocations?.includes('local')
  const navigation = useMemo(
    () =>
      enabled
        ? { projectsLabel, openProjects: () => navigate(rootLocation(domain, 'projects')) }
        : null,
    [enabled, projectsLabel, navigate, domain]
  )
  return (
    <ProjectWorkbenchContext.Provider value={navigation}>
      {children}
    </ProjectWorkbenchContext.Provider>
  )
}

function NavigationLink({
  domain,
  host,
  view,
  label,
  icon: Icon,
  shortLabel,
}: Pick<NavigationProps, 'domain' | 'host'> & {
  view: CollaborationPlatformRootView
  label: string
  icon: typeof Bot
  shortLabel?: string
}) {
  const selected =
    !host.location.workspaceId &&
    !host.location.projectId &&
    (host.location.rootView ?? 'home') === view
  return (
    <Button
      variant="unstyled"
      type="button"
      className={selected ? 'active' : undefined}
      aria-current={selected ? 'page' : undefined}
      aria-label={shortLabel ? label : undefined}
      data-testid={`collaboration-primary-${view}`}
      onClick={() => host.navigate(rootLocation(domain, view))}
    >
      <Icon aria-hidden="true" />
      <span className="truncate">{shortLabel ?? label}</span>
    </Button>
  )
}

function PersonalIssueLinks({ host, domain, messages, workbench, locale }: NavigationProps) {
  if (!host.renderIssueList) return null
  const entries = [
    ['issues-assigned', messages.assignedIssues, CircleUserRound],
    ['issues-created', messages.createdIssues, SquarePen],
    ['issues-participating', messages.participatingIssues, MessageSquare],
  ] as const
  const links = entries.map(([view, label, icon]) => (
    <NavigationLink
      key={view}
      domain={domain}
      host={host}
      view={view}
      label={label}
      icon={icon}
      shortLabel={workbench ? navigationMessages[locale].shortcuts[view] : undefined}
    />
  ))
  return workbench ? (
    <nav className="collaboration-work-shortcuts" aria-label={messages.myIssues}>
      {links}
    </nav>
  ) : (
    <>{links}</>
  )
}

export function CollaborationPrimaryNavigation(props: NavigationProps) {
  const { domain, host, messages, locale, workbench } = props
  const personal = Boolean(host.renderPersonalHome || host.createIndependentIssue)
  const CreateIcon = workbench ? Plus : FilePlus2
  const createIssue = host.createIndependentIssue && (
    <Button
      variant={workbench ? 'primary' : 'unstyled'}
      size="sm"
      type="button"
      className={workbench ? 'collaboration-create-issue' : undefined}
      onClick={host.createIndependentIssue}
      data-testid="collaboration-primary-create-issue"
    >
      <CreateIcon aria-hidden="true" />
      <span className="truncate">{messages.createIndependentIssue}</span>
    </Button>
  )
  return (
    <nav className="collaboration-primary-navigation" aria-label={messages.collaborationHome}>
      {workbench && createIssue}
      <NavigationLink
        domain={domain}
        host={host}
        view="home"
        label={
          workbench
            ? navigationMessages[locale].myWork
            : personal
              ? messages.personalHome
              : messages.home
        }
        icon={workbench ? Inbox : personal ? CircleUserRound : FilePlus2}
      />
      {workbench ? (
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
      ) : (
        <>
          {createIssue}
          <PersonalIssueLinks {...props} />
        </>
      )}
    </nav>
  )
}

export function CollaborationManagementNavigation(props: NavigationProps) {
  const { domain, host, messages, workbench } = props
  const [expanded, setExpanded] = useState(false)
  const menuId = useId()
  const link = (view: CollaborationPlatformRootView, label: string, icon: typeof Bot) => (
    <NavigationLink domain={domain} host={host} view={view} label={label} icon={icon} />
  )
  return (
    <>
      {workbench && <PersonalIssueLinks {...props} />}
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
          {!workbench && link('agents', messages.agents, Bot)}
          {link('teams', messages.teams, UsersRound)}
        </div>
      </nav>
    </>
  )
}
