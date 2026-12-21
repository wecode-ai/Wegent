// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { createContext, useState, type ReactNode } from 'react'
import { createTeamGroups } from './agentTeamRoles'
import type { SharedWorkspaceApi } from '../ports/SharedWorkspaceApi'
import type { CollaborationLocale } from '../i18n'
import type { CollaborationAgent, CollaborationGroup, CollaborationWorkspace } from '../types'
import type { CollaborationPlatformHostAdapter } from './types'
import { platformMessages } from './platformMessages'
import {
  createRootAgent,
  editRootAgent,
  PlatformAgentForm,
  type RootAgentForm,
} from './PlatformAgentForm'
import styles from '../agent-form/AgentManagementPage.module.css'

interface PageHost {
  api: SharedWorkspaceApi
  host: CollaborationPlatformHostAdapter
  locale: CollaborationLocale
  workspaces: CollaborationWorkspace[]
  isCurrent(): boolean
}

export const ProjectAgentPageContext = createContext<
  (PageHost & { target: HTMLDivElement | null }) | null
>(null)

// Keep the settings controller and its permission scope mounted during the subpage.
export function ProjectAgentPages({ children, ...context }: PageHost & { children: ReactNode }) {
  const [target, setTarget] = useState<HTMLDivElement | null>(null)
  return (
    <ProjectAgentPageContext.Provider value={{ ...context, target }}>
      <div className={styles.origin}>{children}</div>
      <div className={styles.subpage} ref={setTarget} />
    </ProjectAgentPageContext.Provider>
  )
}

type EditorVisit = { id: string | null }

export function createProjectAgentGroups(
  projectId: string,
  list: NonNullable<SharedWorkspaceApi['projects']['listCollaborationGroups']>,
  local: boolean
) {
  let embedded: CollaborationGroup[] | undefined
  let backendVersion: number | undefined | null = null
  let revision: symbol | undefined
  let active: EditorVisit | undefined
  let savedVisit: EditorVisit | undefined
  // Consume invalidations on the next visit, never while editing.
  const invalidate = () => {
    revision = Symbol('team refresh')
  }
  const observeBackendVersion = (version?: number) => {
    if (backendVersion !== null && backendVersion !== version) invalidate()
    backendVersion = version
  }
  const source = createTeamGroups(projectId, async () => embedded ?? list(projectId))
  return {
    getRosterSnapshot: source.getRosterSnapshot,
    reload: source.reload,
    invalidate,
    observeBackendVersion,
    // A visit lasts across tab changes. The list owns the initial read and a
    // confirmed write supplies the first read back for that same agent.
    forEditor(visit: EditorVisit, version?: number) {
      return {
        ...source,
        local,
        invalidate,
        subscribe(listener: () => void) {
          if (local) return source.subscribe(listener)
          // The editor can subscribe before its parent in the same React commit.
          observeBackendVersion(version)
          if (active === visit) return source.subscribe(listener)
          if (
            active &&
            (savedVisit !== active || active.id !== visit.id) &&
            source.getRosterSnapshot().status !== 'loading'
          )
            invalidate()
          active = visit
          return source.subscribe(listener, revision)
        },
        saveTeam(saved: CollaborationGroup, creating: boolean) {
          // Keep a reopened editor on its original write version until it reloads.
          const preserveDraft =
            active !== visit &&
            active?.id === visit.id &&
            source.getRosterSnapshot().status === 'ready'
          if (active === visit) savedVisit = visit
          source.saveTeam(saved, creating, preserveDraft ? invalidate : undefined)
        },
      }
    },
    acknowledgeLocalSave(groups: CollaborationGroup[] | undefined) {
      embedded = groups
    },
    subscribeRoster(listener: () => void, groups?: CollaborationGroup[]) {
      if (!local) {
        // A retained settings page can miss roster writes while hidden, even
        // without a project version change. Share the new read with its editor.
        if (source.hasSubscribers()) return source.subscribe(listener)
        backendVersion = null
        active = undefined
        savedVisit = undefined
        invalidate()
      } else if (groups !== embedded) {
        // New local snapshots must not detach the editor's in-flight save.
        embedded = groups
        invalidate()
      }
      return source.subscribe(listener, revision)
    },
  }
}

export type ProjectAgentGroups = ReturnType<typeof createProjectAgentGroups>

export type AgentProject = {
  id: string
  name: string
  local: boolean
  agents: CollaborationAgent[]
  groups?: ReturnType<ProjectAgentGroups['forEditor']>
  editor?: { id: string; content: ReactNode; backLabel: string }
  bind?(agent: { name: string; teamId: number }): Promise<string | false>
  refresh(): Promise<void>
}

export function ProjectAgentPage({
  context,
  project,
  onClose,
  onSaved,
  onRefresh,
}: {
  context: PageHost
  project: AgentProject
  onClose(): void
  onSaved(): Promise<void>
  onRefresh(): Promise<void>
}) {
  const { host, locale } = context
  const [form, setForm] = useState<RootAgentForm>(() => createRootAgent(platformMessages[locale]))
  return (
    <PlatformAgentForm
      {...context}
      form={form}
      project={project}
      onClose={onClose}
      onSaved={onSaved}
      onEdit={agent => setForm(editRootAgent(agent, host))}
      onRefresh={onRefresh}
    />
  )
}
