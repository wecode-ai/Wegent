// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { createContext, useCallback, useContext, type ReactNode } from 'react'
import { localizeStandardStatusName, type CollaborationTranslate } from '../i18n'
import { createIdIndex, projectDirectory } from '../projectDirectory'
import type { CollaborationIssue, CollaborationProject, CollaborationStatus } from '../types'

const ProjectLookup = createContext<(id: string) => CollaborationProject | undefined>(
  () => undefined
)

const statusDirectory = createIdIndex<CollaborationStatus>()

// Project navigation covers other workspaces. A scoped board can supply fresher
// project settings. Index either snapshot only if a related row needs it.
export function IssueStatusProjects({
  projects,
  children,
}: {
  projects: readonly CollaborationProject[]
  children: ReactNode
}) {
  const outer = useContext(ProjectLookup)
  const lookup = useCallback(
    (id: string) => projectDirectory.byId(projects).get(id) ?? outer(id),
    [outer, projects]
  )
  return <ProjectLookup.Provider value={lookup}>{children}</ProjectLookup.Provider>
}

export function ChildIssueStatus({
  child,
  project,
  translate,
}: {
  child: CollaborationIssue
  project?: CollaborationProject
  translate: CollaborationTranslate
}) {
  const lookup = useContext(ProjectLookup)
  const owner = project?.id === child.cloud_project_id ? project : lookup(child.cloud_project_id)
  const statuses = owner?.board_config?.statuses
  const name = statuses && statusDirectory.byId(statuses).get(child.status)?.name
  if (name) return localizeStandardStatusName(child.status, name, translate)
  return translate(
    `todo.status_${child.status}`,
    child.status.startsWith('status-') ? translate('todo.execution_unknown') : child.status
  )
}
