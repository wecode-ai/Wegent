// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { createContext, useState, type ReactNode } from 'react'
import { AgentStudioContext } from '../agent-form/AgentManagementPage'
import type { SharedWorkspaceApi } from '../ports/SharedWorkspaceApi'
import type { CollaborationLocale } from '../i18n'
import type { CollaborationWorkspace } from '../types'
import type { CollaborationPlatformHostAdapter } from './types'
import { agentOwnerOptions } from './agentOwnerOptions'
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

export type CreationProject = {
  id: string
  name: string
  local: boolean
  bind(agent: { name: string; teamId: number }): Promise<boolean>
}

export function ProjectAgentCreation({
  context,
  project,
  onClose,
  onSaved,
  onRefresh,
}: {
  context: PageHost
  project: CreationProject
  onClose(): void
  onSaved(): Promise<void>
  onRefresh(): Promise<void>
}) {
  const { host, locale, workspaces } = context
  const [form, setForm] = useState<RootAgentForm>(() =>
    createRootAgent(
      platformMessages[locale],
      agentOwnerOptions(platformMessages[locale], workspaces, host.workspaceOwnerOptions)
    )
  )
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

// A project editor can only update its scoped definition. The host still owns its
// load/save lifecycle, while layout and capability controls come from the studio.
export function ProjectAgentEditor({
  locale,
  projectName,
  backLabel,
  children,
}: {
  locale: CollaborationLocale
  projectName: string
  backLabel: string
  children: ReactNode
}) {
  return (
    <AgentStudioContext.Provider
      value={{
        locale,
        projectName,
        backLabel,
        creating: false,
        maintainer: projectName,
        tab: 'basics',
        select: () => {},
        dirtyAccess: false,
        savingAccess: false,
      }}
    >
      {children}
    </AgentStudioContext.Provider>
  )
}
