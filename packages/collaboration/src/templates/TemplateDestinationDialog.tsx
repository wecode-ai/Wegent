// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { useCallback, useMemo, useRef, useState, type ComponentProps } from 'react'
import { ChevronRight, Cloud, Monitor } from 'lucide-react'
import { CollaborationProjectSummary } from '../CollaborationProjectSummary'
import { ListPagination } from '../controls/ListPagination'
import { Button } from '../markdown/Button'
import { AgentSearchField } from '../platform/AgentSearchField'
import { navigationMessages } from '../platform/navigationMessages'
import { platformMessages } from '../platform/platformMessages'
import { usePanelData } from '../platform/usePanelData'
import { useProjectDirectory } from '../platform/useProjectDirectory'
import type { SharedWorkspaceApi } from '../ports/SharedWorkspaceApi'
import { projectDirectory } from '../projectDirectory'
import type { CollaborationProject, CollaborationWorkspace } from '../types'
import { templateMessages } from './messages'
import { ProjectTemplateApplyDialog } from './ProjectTemplateApplyDialog'
import { TemplateDialog } from './TemplateDialog'
import type { TemplateRecord } from './types'

type DestinationProps = Omit<
  ComponentProps<typeof ProjectTemplateApplyDialog>,
  'projectId' | 'document'
> & {
  record: TemplateRecord
  navigationApis?: SharedWorkspaceApi[]
  onCreate(): void
  intent?: 'choose' | 'existing'
  canOpenProject?(project: CollaborationProject): boolean
  catalog?: {
    projects: CollaborationProject[]
    loading: boolean
    error: boolean
    retry(): void
  }
}

const noWorkspaces: CollaborationWorkspace[] = []
const pageSize = 50

function useDestinations(
  projects: CollaborationProject[] | undefined,
  api: SharedWorkspaceApi,
  navigationApis?: SharedWorkspaceApi[],
  canOpenProject?: DestinationProps['canOpenProject']
) {
  const source = (location: 'local' | 'cloud') =>
    navigationApis
      ? navigationApis.find(item => (item.projects.location ?? 'cloud') === location)
      : api
  const local = source('local')
  const cloud = source('cloud')
  return useMemo(() => {
    const byId = new Map<string, CollaborationProject>()
    let missingSource = false
    const apiFor = (project: CollaborationProject) =>
      project.project_store === 'local' ? local : cloud
    for (const project of projects ?? []) {
      if (project.status !== 'active' || canOpenProject?.(project) === false) continue
      if (project.access_role !== 'Owner' && project.access_role !== 'Maintainer') continue
      if (apiFor(project)) byId.set(project.id, project)
      else missingSource = true
    }
    return { rows: projectDirectory.snapshot(byId), missingSource, apiFor }
  }, [projects, local, cloud, canOpenProject])
}

export function TemplateDestinationDialog({
  record,
  onCreate,
  intent = 'choose',
  catalog,
  navigationApis,
  canOpenProject,
  ...props
}: DestinationProps) {
  const { locale, api, onClose } = props
  const m = templateMessages[locale]
  const [selected, select] = useState<CollaborationProject>()
  const load = useCallback(() => api.projects.list(), [api])
  const remote = usePanelData(load, !catalog)
  const { projects, loading, error, retry } = catalog ?? {
    projects: remote.data,
    loading: remote.loading,
    error: remote.error !== undefined,
    retry: remote.refresh,
  }
  const { rows, missingSource, apiFor } = useDestinations(
    projects,
    api,
    navigationApis,
    canOpenProject
  )
  const incomplete = error || missingSource
  const choices = useProjectChoices(rows, locale)
  const project = selected && projectDirectory.byId(rows).get(selected.id)
  const source = project && apiFor(project)
  const choose = intent === 'choose'
  if (project && source && project.project_store === selected?.project_store)
    return (
      <ProjectTemplateApplyDialog
        {...props}
        api={source}
        currentUserId={project.current_user_id ?? props.currentUserId}
        projectId={project.id}
        document={record.document}
        onClose={() => select(undefined)}
      />
    )
  return (
    <TemplateDialog
      title={choose ? m.destination : m.existingProject}
      description={record.document.spec.displayName}
      closeLabel={m.close}
      onClose={onClose}
    >
      {(choose || (!loading && !rows.length)) && (
        <>
          <Button
            type="button"
            variant="primary"
            className="collaboration-primary-button"
            data-testid="template-create-project"
            onClick={onCreate}
          >
            {m.newProject}
          </Button>
          {choose && <h3 className="mt-6 mb-3">{m.existingProject}</h3>}
        </>
      )}
      {incomplete && (
        <p role="alert">
          {platformMessages[locale].navigationLoadFailed}{' '}
          <Button
            variant="ghost"
            type="button"
            data-testid="template-destination-retry"
            onClick={retry}
          >
            {m.retry}
          </Button>
        </p>
      )}
      {loading && <p role="status">{m.loading}</p>}
      {rows.length ? (
        <ProjectChoices choices={choices} locale={locale} onSelect={select} />
      ) : !loading && !incomplete ? (
        <p>{m.noProjects}</p>
      ) : null}
    </TemplateDialog>
  )
}

function useProjectChoices(projects: CollaborationProject[], locale: DestinationProps['locale']) {
  const [query, setQuery] = useState('')
  const [index, setIndex] = useState(0)
  const { results, searching } = useProjectDirectory(
    projects,
    noWorkspaces,
    undefined,
    platformMessages[locale],
    'all',
    query
  )
  const pages = Math.ceil(results.length / pageSize)
  const page = Math.max(0, Math.min(index, pages - 1))
  return { results, searching, page, pages, query, setQuery, setIndex }
}

function ProjectChoices({
  choices,
  locale,
  onSelect,
}: Pick<DestinationProps, 'locale'> & {
  choices: ReturnType<typeof useProjectChoices>
  onSelect(project: CollaborationProject): void
}) {
  const { results, searching, page, pages, query, setQuery, setIndex } = choices
  const messages = platformMessages[locale]
  const list = useRef<HTMLDivElement>(null)
  return (
    <div className="grid gap-3">
      <AgentSearchField
        value={query}
        label={messages.searchProjects}
        clearLabel={messages.clearProjectSearch}
        testId="template-destination-search"
        clearTestId="template-destination-clear"
        onChange={value => {
          setQuery(value)
          setIndex(0)
        }}
      />
      <div ref={list} tabIndex={-1} className="grid min-w-0 gap-1">
        {!results.length && (
          <p role="status">{searching ? messages.loading : messages.noProjectMatches}</p>
        )}
        {results.slice(page * pageSize, (page + 1) * pageSize).map(project => {
          const local = project.project_store === 'local'
          const Icon = local ? Monitor : Cloud
          return (
            <Button
              variant="ghost"
              type="button"
              key={project.id}
              data-testid={`template-project-${project.id}`}
              className="min-w-0 justify-between py-2 text-left"
              onClick={() => onSelect(project)}
            >
              <CollaborationProjectSummary
                project={project}
                description={[
                  project.project_key,
                  project.workspace_context?.name,
                  local ? messages.localSource : messages.cloudSource,
                ]
                  .filter(Boolean)
                  .join(' · ')}
                leading={<Icon aria-hidden="true" />}
              />
              <ChevronRight aria-hidden="true" />
            </Button>
          )
        })}
      </div>
      <ListPagination
        page={page}
        pages={pages}
        testId="template-destination"
        navigation={navigationMessages[locale]}
        openPage={next => {
          setIndex(next)
          list.current?.focus()
        }}
      />
    </div>
  )
}
