// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { createAsyncResource, subscribeIdleResource } from '@wegent/chat-core/async-resource'
import { useMemo, useSyncExternalStore } from 'react'
import { buildWorkspaceNavigation } from './workspaceNavigation'
import type { CollaborationProject, CollaborationWorkspace } from '../types'
import type { PlatformMessages } from './platformMessages'
import { createAgentSearch, searchCandidates, useAgentSearch } from './agentSearch'

type Project = CollaborationProject

// Keep completed searches local to one scope. Longer terms can only narrow
// a matching prefix, and backspacing can reuse the exact previous result.
const maxRecentTerms = 8

function createProjectSearch(rows: Project[], names: Map<Project, string>) {
  const recent = new Map<string, Project[]>()
  const normalized = new Map<Project, string>()
  const index = createAgentSearch(rows, item => {
    const text = [item.name, item.project_key, names.get(item)].join(' ').toLocaleLowerCase()
    normalized.set(item, text)
    return [text]
  })

  async function search(data: Map<string, Project[]>, term: string, signal: AbortSignal) {
    const cached = recent.get(term)
    if (cached) return cached
    let candidates = searchCandidates(data, term)
    for (const [prefix, rows] of recent) {
      if (rows.length < candidates.length && term.startsWith(prefix)) candidates = rows
    }
    const matches: Project[] = []
    let start = performance.now()
    for (const item of candidates) {
      if (normalized.get(item)?.includes(term)) matches.push(item)
      if (performance.now() - start >= 4) {
        await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
        signal.throwIfAborted()
        start = performance.now()
      }
    }
    recent.set(term, matches)
    if (recent.size > maxRecentTerms) {
      const first = recent.keys().next()
      if (!first.done) recent.delete(first.value)
    }
    return matches
  }
  return { index, search }
}

export function useProjectDirectory(
  projects: Project[],
  workspaces: CollaborationWorkspace[],
  defaultGroupName: string | undefined,
  messages: PlatformMessages,
  group: string,
  query: string
) {
  const directory = useMemo(() => {
    const { workspaces: entries, projectsByWorkspace: groups } = buildWorkspaceNavigation(
      workspaces,
      projects,
      null,
      defaultGroupName
    )
    const names = new Map<Project, string>()
    const options: {
      value: string
      label: string
      testId: string
      group?: string
    }[] = [{ value: 'all', label: messages.allSpaces, testId: 'project-filter-all' }]
    for (const { workspace } of entries) {
      const rows = groups.get(workspace.id)
      if (!rows) continue
      for (const project of rows) names.set(project, workspace.name)
      options.push({
        value: workspace.id,
        label: workspace.name,
        group: messages.projectGroup,
        testId: 'project-filter-' + workspace.id,
      })
    }
    return { groups, options, names }
  }, [projects, workspaces, defaultGroupName, messages.allSpaces, messages.projectGroup])
  const scope = directory.groups.has(group) ? group : 'all'
  const rows = directory.groups.get(scope) ?? projects
  const term = query.trim().toLocaleLowerCase()
  const catalog = useMemo(() => createProjectSearch(rows, directory.names), [rows, directory.names])
  const { data } = useAgentSearch(catalog.index, term)
  const narrow = useMemo(
    () =>
      createAsyncResource('project-matches', signal =>
        data ? catalog.search(data, term, signal) : Promise.resolve([])
      ),
    [catalog, data, term]
  )
  const match = useSyncExternalStore(
    data && term.length > 2 ? narrow.subscribe : subscribeIdleResource,
    narrow.getSnapshot,
    narrow.getSnapshot
  )
  const results = !term ? rows : term.length <= 2 ? data?.get(term) : match.data
  return {
    directory,
    scope,
    results: results ?? [],
    searching: !!term && (!data || (term.length > 2 && !match.data)),
  }
}
