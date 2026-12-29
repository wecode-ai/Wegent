// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { useContext, useRef, useState } from 'react'
import {
  Workflow,
  ChevronLeft,
  ChevronRight,
  Folder,
  LayoutTemplate,
  Cloud,
  Monitor,
  Plus,
} from 'lucide-react'
import { collaborationMessages, type CollaborationLocale } from '../i18n'
import { AgentSearchField } from './AgentSearchField'
import { useProjectDirectory } from './useProjectDirectory'
import { SearchableSelect } from '../controls/SearchableSelect'
import { Button } from '../markdown/Button'
import { canAccessCollaborationProjectView, canAssignCollaborationIssue } from '../permissions'
import { ProjectWorkbenchContext } from '../project-shell/ProjectShell'
import type { CollaborationProject, CollaborationWorkspace } from '../types'
import { rootLocation } from './CollaborationPrimaryNavigation'
import section from './CollaborationSection.module.css'
import { CollaborationSectionHeader } from './CollaborationSectionHeader'
import { ProjectCreationAction } from './ProjectCreationAction'
import { navigationMessages } from './navigationMessages'
import type { PlatformMessages } from './platformMessages'
import type { CollaborationDomain, CollaborationPlatformHostAdapter } from './types'

const projectsPerPage = 50

interface ProjectsViewProps {
  host: CollaborationPlatformHostAdapter
  domain: CollaborationDomain
  workspaces: CollaborationWorkspace[]
  projects: CollaborationProject[]
  messages: PlatformMessages
  locale: CollaborationLocale
  navigationIncomplete?: boolean
  projectsLoading?: boolean
  onOpenProject(project: CollaborationProject): void
  onOpenAutomation?(project: CollaborationProject): void
  onCreateProject(opener: HTMLButtonElement): void
}

export function CollaborationProjectsView({
  host,
  domain,
  workspaces,
  projects,
  messages,
  locale,
  navigationIncomplete,
  projectsLoading,
  onOpenProject,
  onOpenAutomation,
  onCreateProject,
}: ProjectsViewProps) {
  const workbench = useContext(ProjectWorkbenchContext)
  const list = useRef<HTMLUListElement>(null)
  const viewport = useRef<HTMLElement>(null)
  const [pageIndex, setPageIndex] = useState(0)
  const changePage = (next: number) => {
    setPageIndex(next)
    list.current?.focus({ preventScroll: true })
    if (viewport.current) viewport.current.scrollTop = 0
  }
  const [query, setQuery] = useState('')
  const [group, setGroup] = useState('all')
  const { directory, scope, results, searching } = useProjectDirectory(
    projects,
    workspaces,
    host.capabilities.projectNavigation === 'projects'
      ? messages.defaultProjectWorkspace
      : undefined,
    messages,
    group,
    query
  )
  const pages = Math.ceil(results.length / projectsPerPage)
  const page = Math.max(0, Math.min(pageIndex, pages - 1))
  const start = page * projectsPerPage
  const labels = navigationMessages[locale]
  return (
    <section
      ref={viewport}
      className="h-full min-w-0 overflow-y-auto"
      data-testid="collaboration-projects-view"
    >
      <CollaborationSectionHeader
        icon={Folder}
        title={messages.projects}
        actions={
          <>
            {workbench && host.templateStore && host.templateNavigation && (
              <Button
                variant="ghost"
                size="sm"
                type="button"
                data-testid="collaboration-primary-templates"
                onClick={() => host.navigate(rootLocation(domain, 'templates'))}
              >
                <LayoutTemplate aria-hidden="true" />
                {labels.browseTemplates}
              </Button>
            )}
            <ProjectCreationAction
              className="collaboration-primary-button"
              testId="collaboration-projects-create"
              messages={messages}
              onSelect={onCreateProject}
            />
          </>
        }
      />
      <div className={section.body}>
        <div className="mb-4 flex flex-wrap items-center gap-3">
          <div className="min-w-0 flex-[1_1_18rem]">
            <AgentSearchField
              label={messages.searchProjects}
              clearLabel={messages.clearProjectSearch}
              value={query}
              onChange={value => {
                setQuery(value)
                setPageIndex(0)
              }}
              testId="collaboration-projects-search"
              clearTestId="collaboration-projects-clear"
            />
          </div>
          {directory.options.length > 1 && (
            <SearchableSelect
              options={directory.options}
              groupLimit={30}
              showAllLabel={(_, count) =>
                (locale === 'zh-CN' ? '显示全部' : 'Show all') + ' (' + count + ')'
              }
              value={scope}
              accessibleLabel={messages.allSpaces}
              searchPlaceholder={messages.searchSpaces}
              emptyLabel={messages.noProjectMatches}
              testId="collaboration-projects-group"
              menuTestId="collaboration-projects-group-menu"
              searchTestId="collaboration-projects-group-search"
              className="max-w-full"
              onChange={value => {
                setGroup(value)
                setPageIndex(0)
              }}
            />
          )}
        </div>
        <div className="flex items-center gap-2 border-b border-border pb-2 text-sm text-text-secondary">
          <span className="flex-1">
            {messages.projects} · {results.length}
          </span>
          <span className="hidden w-1/4 sm:block">{messages.projectGroup}</span>
          <span className="hidden w-28 sm:block">{messages.projectStorage}</span>
          <span className="hidden w-9 sm:block" />
        </div>
        {projects.length > 0 && !results.length && (
          <p role="status" className="py-8 text-center text-text-secondary">
            {searching ? messages.loading : messages.noProjectMatches}
          </p>
        )}
        {navigationIncomplete && (
          <p role="alert" className="py-4 text-text-secondary">
            {messages.navigationLoadFailed}
          </p>
        )}
        {!projects.length && !navigationIncomplete && (
          <p role="status" className="py-4 text-text-secondary">
            {projectsLoading ? messages.loading : messages.noProjects}
          </p>
        )}
        <ul
          ref={list}
          tabIndex={-1}
          aria-label={messages.allProjects}
          data-testid="collaboration-projects-list"
          className="@container divide-y divide-border"
        >
          {results.slice(start, start + projectsPerPage).map(project => (
            <ProjectRow
              key={project.id}
              project={project}
              groupName={directory.names.get(project) ?? '—'}
              host={host}
              messages={messages}
              locale={locale}
              onOpenProject={onOpenProject}
              onOpenAutomation={onOpenAutomation}
            />
          ))}
        </ul>
        {pages > 1 && (
          <div className="flex items-center justify-end gap-2 border-t border-border py-3">
            <Button
              variant="ghost"
              size="icon"
              type="button"
              data-testid="collaboration-projects-previous"
              aria-label={labels.previous}
              disabled={!page}
              onClick={() => changePage(page - 1)}
            >
              <ChevronLeft aria-hidden="true" />
            </Button>
            <span aria-live="polite" className="text-sm text-text-secondary tabular-nums">
              {page + 1} / {pages}
            </span>
            <Button
              variant="ghost"
              size="icon"
              type="button"
              data-testid="collaboration-projects-next"
              aria-label={labels.next}
              disabled={page + 1 === pages}
              onClick={() => changePage(page + 1)}
            >
              <ChevronRight aria-hidden="true" />
            </Button>
          </div>
        )}
      </div>
    </section>
  )
}

function ProjectRow({
  project,
  groupName,
  host,
  messages,
  locale,
  onOpenProject,
  onOpenAutomation,
}: Pick<
  ProjectsViewProps,
  'host' | 'messages' | 'locale' | 'onOpenProject' | 'onOpenAutomation'
> & {
  project: CollaborationProject
  groupName: string
}) {
  const local = project.project_store === 'local'
  const StorageIcon = local ? Monitor : Cloud
  return (
    <li className="group relative flex min-w-0 items-center gap-2 py-3 hover:bg-muted/50 focus-within:bg-muted/50">
      <div className="flex min-w-0 flex-1 items-center gap-3">
        <Folder aria-hidden="true" className="ml-2 size-4 shrink-0 text-text-secondary" />
        <div className="min-w-0 flex-1">
          <Button
            variant="unstyled"
            type="button"
            className="block max-w-full truncate text-left font-medium after:absolute after:inset-0"
            data-testid={`collaboration-projects-board-${project.id}`}
            aria-label={project.name + ' · ' + collaborationMessages[locale].board}
            onClick={() => onOpenProject(project)}
          >
            <span data-testid={`collaboration-projects-open-${project.id}`}>{project.name}</span>
          </Button>
          <div className="truncate text-xs text-text-secondary">
            {project.project_key}
            <span className="sm:hidden">
              {' '}
              · {groupName} · {local ? messages.localSource : messages.cloudSource}
            </span>
          </div>
        </div>
        {onOpenAutomation &&
          host.canOpenProject?.(project) !== false &&
          canAccessCollaborationProjectView(project, 'manage') && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="relative shrink-0 px-2 text-text-secondary max-md:min-w-11"
              aria-label={collaborationMessages[locale].automaticProcessing}
              tooltip={collaborationMessages[locale].automaticProcessing}
              aria-description={project.name}
              data-testid={`collaboration-projects-automation-${project.id}`}
              onClick={() => onOpenAutomation(project)}
            >
              <Workflow aria-hidden="true" />
              <span className="hidden @[48rem]:inline">
                {collaborationMessages[locale].automaticProcessing}
              </span>
            </Button>
          )}
      </div>
      <span className="hidden w-1/4 truncate text-sm text-text-secondary sm:block">
        {groupName}
      </span>
      <span className="hidden w-28 items-center gap-1.5 text-sm text-text-secondary sm:flex">
        <StorageIcon aria-hidden="true" className="size-4" />
        {local ? messages.localSource : messages.cloudSource}
      </span>
      <div className="relative w-9">
        {host.issueHomeDraft && canAssignCollaborationIssue(project) && (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={messages.createIndependentIssue}
            className="pointer-fine:opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
            aria-description={project.name}
            data-testid={`collaboration-projects-create-issue-${project.id}`}
            onClick={() => {
              host.issueHomeDraft?.onSelectProject(project.id)
              host.navigate(rootLocation(local ? 'local' : 'cloud', 'home'))
            }}
          >
            <Plus aria-hidden="true" className="size-4" />
          </Button>
        )}
      </div>
    </li>
  )
}
