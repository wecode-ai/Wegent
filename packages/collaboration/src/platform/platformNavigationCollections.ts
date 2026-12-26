// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { projectDirectory } from '../projectDirectory'
import type { ResourceScope } from './resourceCatalogModel'
import type { SharedWorkspaceApi } from '../ports/SharedWorkspaceApi'
import type {
  CollaborationGroup,
  CollaborationExecutionEnvironment,
  CollaborationWorkspaceMember,
  CollaborationOwnedAgent,
  CollaborationPlatformResources,
  CollaborationProject,
  CollaborationWorkspace,
  CollaborationWorkspaceNavigationContext,
} from '../types'
import type { WorkspaceMyWorkItem } from '../ports/SharedWorkspaceApi'
import type { WorkspaceProjectIssuesSnapshot } from './workspaceOperations'
export type ProjectListStatus = 'loading' | 'ready' | 'error'
export type ProjectLists = Partial<Record<'local' | 'cloud', ProjectListStatus>>

export function projectsLoading(lists: ProjectLists) {
  return lists.local === 'loading' || lists.cloud === 'loading'
}

export interface CollaborationPlatformState {
  workspaces: CollaborationWorkspace[]
  workspace: CollaborationWorkspace | null
  workspaceNavigationContext: CollaborationWorkspaceNavigationContext | null
  navigationProjects: CollaborationProject[]
  navigationIncomplete: boolean
  projectLists: ProjectLists
  projects: CollaborationProject[]
  projectIssues: Record<string, WorkspaceProjectIssuesSnapshot>
  myWork: WorkspaceMyWorkItem[]
  members: CollaborationWorkspaceMember[]
  agents: CollaborationOwnedAgent[]
  collaborationGroups: CollaborationGroup[]
  executionEnvironments: CollaborationExecutionEnvironment[]
  resources: CollaborationPlatformResources
  agentScope?: ResourceScope
  marketPending?: boolean
  loading: boolean
  error: string | null
}
export const emptyResources: CollaborationPlatformResources = {
  agents: [],
  execution_environments: [],
}
/** Keep each source's last successful response only while its market is open. */
export function createAgentCatalog() {
  const local = new Map<string, CollaborationOwnedAgent>()
  const cloud = new Map<string, CollaborationOwnedAgent>()
  const directory = (agent: CollaborationOwnedAgent) => (agent.location === 'local' ? local : cloud)
  let snapshot: CollaborationPlatformResources | undefined
  function publish(resources: CollaborationPlatformResources) {
    snapshot = { ...resources, agents: [...local.values(), ...cloud.values()] }
    return snapshot
  }
  return {
    get snapshot() {
      return snapshot
    },
    replace(resources: CollaborationPlatformResources) {
      const unavailable = resources.unavailableSource
      if (unavailable !== 'local') local.clear()
      if (unavailable !== 'cloud') cloud.clear()
      for (const agent of resources.agents) directory(agent).set(agent.id, agent)
      if (unavailable) return publish(resources)
      snapshot = resources
      return snapshot
    },
    remove(agent: CollaborationOwnedAgent) {
      if (snapshot && directory(agent).delete(agent.id)) publish(snapshot)
    },
  }
}

export function updateCurrentWorkspace(
  state: CollaborationPlatformState,
  update: (workspace: CollaborationWorkspace) => CollaborationWorkspace
) {
  if (!state.workspace) {
    return {
      workspace: null,
      workspaces: state.workspaces,
    }
  }
  const workspace = update(state.workspace)
  return {
    workspace,
    workspaces: state.workspaces.map(candidate =>
      candidate.id === workspace.id ? workspace : candidate
    ),
  }
}
export async function loadRootMyWork(api: SharedWorkspaceApi): Promise<WorkspaceMyWorkItem[]> {
  try {
    return (await api.myWork?.list()) ?? []
  } catch {
    return []
  }
}
export interface RootNavigationSnapshot {
  workspaces: CollaborationWorkspace[]
  projects: CollaborationProject[]
  myWork: WorkspaceMyWorkItem[]
  collaborationGroups: CollaborationGroup[]
}
export interface NavigationCollections {
  workspaces: CollaborationWorkspace[]
  projects: CollaborationProject[]
  complete: boolean
  successfulLoads: number
}
function collectByKey<T>(
  collections: T[][],
  keyFor: (item: T) => string,
  resolve?: (item: T) => T
) {
  const merged = new Map<string, T>()
  for (const collection of collections) {
    for (const item of collection) {
      const key = keyFor(item)
      if (!merged.has(key)) merged.set(key, resolve ? resolve(item) : item)
    }
  }
  return merged
}

export function mergeByKey<T>(collections: T[][], keyFor: (item: T) => string): T[] {
  return [...collectByKey(collections, keyFor).values()]
}
function sameViewerAccess(cached: CollaborationProject, next: CollaborationProject) {
  const workspace = next.workspace_context
  const previous = cached.workspace_context
  const sources = next.permission_sources
  return (
    (!('current_user_id' in next) || next.current_user_id === cached.current_user_id) &&
    (!('current_user_name' in next) || next.current_user_name === cached.current_user_name) &&
    (!('access_role' in next) || next.access_role === cached.access_role) &&
    (!('workspace_access_role' in next) ||
      next.workspace_access_role === cached.workspace_access_role) &&
    (!('workspace_context' in next) ||
      workspace === previous ||
      (workspace &&
        previous &&
        workspace.id === previous.id &&
        workspace.name === previous.name &&
        workspace.public_id === previous.public_id)) &&
    (!('permission_sources' in next) ||
      sources === cached.permission_sources ||
      (sources &&
        sources.length === cached.permission_sources?.length &&
        sources.every((source, index) => {
          const before = cached.permission_sources?.[index]
          return (
            before?.type === source.type &&
            before.role === source.role &&
            before.workspace_id === source.workspace_id
          )
        })))
  )
}

/** Keep the local partition intact when a directory refresh only rereads cloud projects. */
export function createNavigationProjectIndex() {
  let indexed: CollaborationProject[] | undefined
  let local = new Map<string, CollaborationProject>()
  let cloud: CollaborationProject[] = []
  function observe(projects: CollaborationProject[]) {
    if (indexed === projects) return
    indexed = projects
    local = new Map()
    cloud = []
    for (const project of projects) {
      if (project.project_store === 'local') local.set(project.id, project)
      else cloud.push(project)
    }
  }
  function replaceCloud(current: CollaborationProject[], incoming: CollaborationProject[]) {
    observe(current)
    const nextCloud = mergeNavigationProjects(
      [incoming.filter(project => !local.has(project.id))],
      cloud
    )
    if (
      nextCloud.length === cloud.length &&
      nextCloud.every((project, i) => project === cloud[i])
    ) {
      return current
    }
    cloud = nextCloud
    indexed = projectDirectory.withPrefix(local, cloud)
    return indexed
  }
  return { observe, replaceCloud }
}

function reconcileProject(project: CollaborationProject, cachedProject?: CollaborationProject) {
  if (
    !cachedProject ||
    cachedProject.project_store !== project.project_store ||
    (cachedProject.current_user_id !== undefined &&
      project.current_user_id !== undefined &&
      cachedProject.current_user_id !== project.current_user_id) ||
    !(cachedProject.version >= project.version)
  )
    return project
  // Viewer authorization is not versioned with the project resource.
  if (sameViewerAccess(cachedProject, project)) return cachedProject
  return {
    ...cachedProject,
    ...('current_user_id' in project ? { current_user_id: project.current_user_id } : {}),
    ...('current_user_name' in project ? { current_user_name: project.current_user_name } : {}),
    ...('access_role' in project ? { access_role: project.access_role } : {}),
    ...('workspace_access_role' in project
      ? { workspace_access_role: project.workspace_access_role }
      : {}),
    ...('permission_sources' in project ? { permission_sources: project.permission_sources } : {}),
    ...('workspace_context' in project ? { workspace_context: project.workspace_context } : {}),
  }
}

export function mergeNavigationProjects(
  collections: CollaborationProject[][],
  cached?: CollaborationProject[]
): CollaborationProject[] {
  const previous = cached && projectDirectory.byId(cached)
  const merged = collectByKey(
    collections,
    project => project.id,
    previous && (project => reconcileProject(project, previous.get(project.id)))
  )
  return projectDirectory.snapshot(merged)
}

export function mergeRootNavigationSnapshots(
  snapshots: RootNavigationSnapshot[],
  workspaces: CollaborationWorkspace[]
): RootNavigationSnapshot {
  return {
    workspaces,
    projects: mergeNavigationProjects(snapshots.map(snapshot => snapshot.projects)),
    myWork: mergeByKey(
      snapshots.map(snapshot => snapshot.myWork),
      item => item.id
    ),
    collaborationGroups: mergeByKey(
      snapshots.map(snapshot => snapshot.collaborationGroups),
      group => group.id
    ),
  }
}
export async function loadNavigationCollections(
  sources: SharedWorkspaceApi[],
  onProgress?: (collections: NavigationCollections) => void
): Promise<NavigationCollections> {
  const workspaceCollections: CollaborationWorkspace[][] = []
  const projectCollections: CollaborationProject[][] = []
  let successfulLoads = 0
  const snapshot = (complete = false): NavigationCollections => ({
    workspaces: mergeByKey(workspaceCollections, workspace => workspace.id),
    projects: mergeNavigationProjects(projectCollections),
    complete,
    successfulLoads,
  })
  const results = await Promise.allSettled(
    sources.flatMap(source => {
      const loads: Promise<void>[] = [
        source.projects.list().then(projects => {
          successfulLoads += 1
          projectCollections.push(projects)
          onProgress?.(snapshot())
        }),
      ]
      if (source.workspaces) {
        loads.push(
          source.workspaces.list().then(workspaces => {
            successfulLoads += 1
            workspaceCollections.push(workspaces)
            onProgress?.(snapshot())
          })
        )
      }
      return loads
    })
  )
  return snapshot(results.every(result => result.status === 'fulfilled'))
}
