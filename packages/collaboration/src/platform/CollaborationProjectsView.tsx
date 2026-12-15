// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { useContext, useRef, useState } from 'react'
import { ChevronLeft, ChevronRight, Folder, LayoutTemplate, PanelsTopLeft } from 'lucide-react'
import { collaborationMessages, type CollaborationLocale } from '../i18n'
import { Button } from '../markdown/Button'
import { canAssignCollaborationIssue } from '../permissions'
import { ProjectWorkbenchContext } from '../project-shell/ProjectShell'
import type { CollaborationProject } from '../types'
import { rootLocation } from './CollaborationPrimaryNavigation'
import { CollaborationSectionHeader } from './CollaborationSectionHeader'
import { ProjectCreationAction } from './ProjectCreationAction'
import { navigationMessages } from './navigationMessages'
import type { PlatformMessages } from './platformMessages'
import type { CollaborationDomain, CollaborationPlatformHostAdapter } from './types'

const projectsPerPage = 50

interface ProjectsViewProps {
  host: CollaborationPlatformHostAdapter
  domain: CollaborationDomain
  projects: CollaborationProject[]
  messages: PlatformMessages
  locale: CollaborationLocale
  supportsLocalImport: boolean
  navigationIncomplete?: boolean
  projectsLoading?: boolean
  onOpenProject(project: CollaborationProject): void
  onCreateProject(mode: 'blank' | 'folder' | 'existing'): void
}

export function CollaborationProjectsView({
  host,
  domain,
  projects,
  messages,
  locale,
  supportsLocalImport,
  navigationIncomplete,
  projectsLoading,
  onOpenProject,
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
  const pages = Math.ceil(projects.length / projectsPerPage)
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
          workbench &&
          host.templateStore &&
          host.templateNavigation && (
            <Button
              variant="ghost"
              size="sm"
              type="button"
              data-testid="collaboration-primary-templates"
              onClick={() => host.navigate(rootLocation(domain, 'templates'))}
            >
              <LayoutTemplate aria-hidden="true" />
              {messages.templates}
            </Button>
          )
        }
      />
      <div className="mx-auto max-w-[77em] px-4 py-4 md:px-6">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-heading-md font-medium">{messages.allProjects}</h2>
          <ProjectCreationAction
            className="collaboration-primary-button"
            testId="collaboration-projects-create"
            messages={messages}
            supportsLocalImport={supportsLocalImport}
            onSelect={mode => onCreateProject(mode)}
          />
        </div>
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
          className="divide-y divide-border"
        >
          {projects.slice(start, start + projectsPerPage).map(project => (
            <ProjectRow
              key={project.id}
              project={project}
              host={host}
              messages={messages}
              locale={locale}
              onOpenProject={onOpenProject}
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
  host,
  messages,
  locale,
  onOpenProject,
}: Pick<ProjectsViewProps, 'host' | 'messages' | 'locale' | 'onOpenProject'> & {
  project: CollaborationProject
}) {
  const local = project.project_store === 'local'
  return (
    <li className="flex min-w-0 flex-wrap items-center gap-2.5 py-2">
      <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-muted text-text-secondary">
        <PanelsTopLeft className="size-4" aria-hidden="true" />
      </span>
      <div className="min-w-0 flex-[1_1_12rem]">
        <Button
          variant="unstyled"
          type="button"
          className="block max-w-full truncate text-left font-medium hover:underline"
          title={project.name}
          data-testid={`collaboration-projects-open-${project.id}`}
          onClick={() => onOpenProject(project)}
        >
          {project.name}
        </Button>
        <div className="truncate text-sm text-text-secondary">
          {local ? messages.localSource : messages.cloudSource}
          {project.project_key && ` · ${project.project_key}`}
          {project.workspace_context?.name && ` · ${project.workspace_context.name}`}
        </div>
      </div>
      <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          aria-description={project.name}
          data-testid={`collaboration-projects-board-${project.id}`}
          onClick={() => onOpenProject(project)}
        >
          {collaborationMessages[locale].board}
        </Button>
        {host.issueHomeDraft && canAssignCollaborationIssue(project) && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-description={project.name}
            data-testid={`collaboration-projects-create-issue-${project.id}`}
            onClick={() => {
              host.issueHomeDraft?.onSelectProject(project.id)
              host.navigate(rootLocation(local ? 'local' : 'cloud', 'home'))
            }}
          >
            {messages.createIndependentIssue}
          </Button>
        )}
      </div>
    </li>
  )
}
