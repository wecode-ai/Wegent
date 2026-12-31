// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { projectDirectory } from '../projectDirectory'
import type { ResourceScope } from './resourceCatalogModel'
import { createRequestCache } from '@wegent/chat-core/request-cache'
import type { SharedWorkspaceApi } from '../ports/SharedWorkspaceApi'
import type {
  CollaborationGroup,
  CollaborationOwnedAgent,
  CollaborationProject,
  CollaborationWorkspace,
} from '../types'
import type { CollaborationDomain, CollaborationPlatformLocation } from './types'
import type { SetStateAction } from 'react'
import { createCollaborationPlatformMutations } from './collaborationPlatformMutations'
import {
  type CollaborationPlatformState,
  type ProjectLists,
  projectsLoading,
  createAgentCatalog,
  createNavigationProjectIndex,
  emptyResources,
  loadRootMyWork,
  type RootNavigationSnapshot,
  type NavigationCollections,
  mergeByKey,
  mergeNavigationProjects,
  loadNavigationCollections,
} from './platformNavigationCollections'
export interface PlatformLocationObservation {
  location: CollaborationPlatformLocation
  loadFailedMessage: string
  refreshKey?: string
  delegationOpen?: boolean
}
export interface PlatformNavigationCache {
  cache: { workspaces: CollaborationWorkspace[]; projects: CollaborationProject[] }
  status: 'unsettled' | 'partial' | 'cloud-stale' | 'complete'
  pending: object | null
}
export interface PlatformMutationOwner {
  api: SharedWorkspaceApi
  navigation: PlatformNavigationCache
  location(): CollaborationPlatformLocation
  publish(update: (current: CollaborationPlatformState) => CollaborationPlatformState): void
  publishWorkspace(
    workspaceId: string | null,
    update: (current: CollaborationPlatformState) => CollaborationPlatformState
  ): void
  registerProject(project: CollaborationProject): void
  refreshPendingNavigation(): void
  reload(): Promise<void>
}
function projectVisible(
  project: CollaborationProject,
  state: CollaborationPlatformState,
  location: CollaborationPlatformLocation
) {
  const workspaceId =
    location.workspaceId ??
    state.workspace?.id ??
    (location.projectId
      ? projectDirectory.byId(state.navigationProjects).get(location.projectId)?.workspace_id
      : undefined)
  return (
    (!location.projectId && !workspaceId) ||
    location.projectId === project.id ||
    workspaceId === project.workspace_id
  )
}
export function createCollaborationPlatformSource(
  api: SharedWorkspaceApi,
  inputSources: SharedWorkspaceApi[],
  initial: PlatformLocationObservation
) {
  const sources = [...inputSources]
  // Share only outstanding reads across root tabs. Completed navigation stays
  // under the platform's existing refresh and account-scope policy.
  const rootReads = createRequestCache()
  const projectIndex = createNavigationProjectIndex()
  // Embedded boards publish edits to their own host. Keep the latest metadata
  // only for the lifetime of its existing, authorized directory entry.
  const edits = new WeakMap<CollaborationProject, CollaborationProject>()
  let state: CollaborationPlatformState = {
    workspaces: [],
    workspace: null,
    workspaceNavigationContext: null,
    navigationProjects: [],
    navigationIncomplete: false,
    navigationPending: false,
    projectLists: {},
    projects: [],
    projectIssues: {},
    myWork: [],
    members: [],
    agents: [],
    collaborationGroups: [],
    executionEnvironments: [],
    resources: emptyResources,
    loading: true,
    error: null,
  }
  const listeners = new Set<() => void>()
  let observation: PlatformLocationObservation | undefined
  let observedKeys: readonly unknown[] | undefined
  let observedRefresh = initial.refreshKey
  let loadRevision = 0
  const projectRetries = new Map<CollaborationDomain, () => Promise<void>>()
  let marketRevision = 0
  let marketCatalog: ReturnType<typeof createAgentCatalog> | undefined
  const navigation: PlatformNavigationCache = {
    cache: { workspaces: [], projects: [] },
    status: 'unsettled',
    pending: null,
  }
  const setState = (value: SetStateAction<CollaborationPlatformState>) => {
    if (!listeners.size) return
    state = typeof value === 'function' ? value(state) : value
    if (!state.loading && state.refreshing) state = { ...state, refreshing: false }
    if (navigation.status === 'complete') projectIndex.observe(state.navigationProjects)
    listeners.forEach(listener => listener())
  }
  function refreshMarket(scope: ResourceScope = state.agentScope ?? 'all') {
    if (!api.resources || !observation) return
    const revision = ++marketRevision
    const route = loadRevision
    const current = () =>
      listeners.size > 0 && route === loadRevision && revision === marketRevision
    const { loadFailedMessage } = observation
    setState(state => ({ ...state, agentScope: scope, marketPending: true, error: null }))
    void api.resources.list({ market: true, discovery: scope !== 'mine' }).then(
      response => {
        if (!current()) return
        marketCatalog ??= createAgentCatalog()
        const resources = marketCatalog.replace(response)
        setState(state => ({
          ...state,
          resources,
          marketPending: false,
          loading: false,
          error: null,
        }))
      },
      () => {
        if (current())
          setState(state => ({
            ...state,
            marketPending: false,
            error: loadFailedMessage,
            loading: false,
          }))
      }
    )
  }
  const load = async (force = false, sameRoute = false, unavailableMessage?: string) => {
    if (!listeners.size || !observation) return
    const { location, loadFailedMessage } = observation
    const revision = ++loadRevision
    projectRetries.clear()
    const isCurrent = () => listeners.size > 0 && revision === loadRevision
    if (force) {
      navigation.status = 'unsettled'
      rootReads.invalidate()
    }
    const collectNavigation = async <T>(collection: Promise<T>): Promise<T> => {
      const request = {}
      navigation.pending = request
      try {
        return await collection
      } finally {
        if (navigation.pending === request) {
          navigation.pending = null
        }
      }
    }
    const rootView = location.rootView ?? 'home'
    const atRoot = !location.workspaceId && !location.projectId
    const teams =
      rootView === 'agents' &&
      location.agentTeamProjectId !== undefined &&
      !!api.projects.listCollaborationGroups
    const market = rootView === 'agents' && atRoot && !teams ? api.resources : undefined
    // Only inbox and team directories collect extra data during the navigation read.
    const needsRootData = rootView === 'inbox' || rootView === 'teams'
    // A failed directory refresh invalidates only the cloud project partition.
    const staleCloud = navigation.status === 'cloud-stale'
    const cachedRoot =
      atRoot && !force && !needsRootData && (navigation.status === 'complete' || staleCloud)
    if (!market) marketCatalog = undefined
    const marketResources = marketCatalog?.snapshot
    const projectLists: ProjectLists = {}
    const refreshCloudProjects = cachedRoot && (rootView === 'projects' || staleCloud)
    if (refreshCloudProjects) {
      for (const source of sources) projectLists[source.projects.location ?? 'cloud'] = 'ready'
      if (staleCloud) projectLists.cloud = 'loading'
    }
    if (atRoot && !cachedRoot) {
      for (const source of sources) projectLists[source.projects.location ?? 'cloud'] = 'loading'
    }
    if (market || cachedRoot) {
      setState(current => ({
        ...current,
        workspace: null,
        workspaceNavigationContext: null,
        projects: current.navigationProjects,
        projectIssues: {},
        members: [],
        agents: [],
        collaborationGroups: [],
        executionEnvironments: [],
        agentScope: marketResources ? current.agentScope : 'all',
        resources: marketResources ?? emptyResources,
        navigationPending: !cachedRoot,
        navigationIncomplete: false,
        loading: Boolean(market && !marketResources),
        refreshing: false,
        projectLists: { ...projectLists },
        error: null,
      }))
      // The market settles independently of navigation. A refresh keeps the
      // current cards until this same account's next successful response.
      if (market) refreshMarket()
      if (cachedRoot && !refreshCloudProjects) return
    }
    let workspaceId = location.workspaceId
    let requestedProject =
      location.projectId && !unavailableMessage
        ? projectDirectory.byId(navigation.cache.projects).get(location.projectId)
        : undefined
    let requestedProjectAuthorized = false
    if (!workspaceId && location.projectId) {
      try {
        requestedProject = await collectNavigation(api.projects.get(location.projectId))
        requestedProjectAuthorized = true
        workspaceId = requestedProject.workspace_id ?? null
      } catch {
        workspaceId = null
      }
      if (!isCurrent()) return
    }
    if (requestedProjectAuthorized && requestedProject && !workspaceId) {
      const project = requestedProject
      navigation.cache.projects = mergeNavigationProjects([[project], navigation.cache.projects])
      setState(current => ({
        ...current,
        workspace: null,
        workspaceNavigationContext: null,
        navigationPending: force || navigation.status !== 'complete',
        navigationIncomplete: false,
        projects: [project],
        projectLists: {},
        navigationProjects: mergeNavigationProjects([[project], current.navigationProjects]),
        projectIssues: {},
        members: [],
        agents: [],
        collaborationGroups: [],
        executionEnvironments: [],
        loading: false,
        error: null,
      }))
      const publishStandaloneNavigation = (collections: NavigationCollections) => {
        if (!isCurrent()) return
        const projects = mergeNavigationProjects([collections.projects, [project]])
        navigation.cache = {
          workspaces: collections.workspaces,
          projects,
        }
        setState(current => ({
          ...current,
          workspaces: collections.workspaces,
          navigationProjects: projects,
        }))
      }
      if (!force && navigation.status === 'complete') {
        publishStandaloneNavigation({
          ...navigation.cache,
          complete: true,
          successfulLoads: 1,
        })
      } else {
        void collectNavigation(loadNavigationCollections(sources, publishStandaloneNavigation))
          .then(collections => {
            if (!isCurrent()) return
            publishStandaloneNavigation(collections)
            navigation.status = collections.complete ? 'complete' : 'partial'
            setState(current => ({
              ...current,
              navigationPending: false,
              navigationIncomplete: !collections.complete,
            }))
          })
          .catch(() => {
            if (isCurrent())
              setState(current => ({
                ...current,
                navigationPending: false,
                navigationIncomplete: true,
              }))
          })
      }
      return
    }
    if (!api.workspaces && !market) {
      if (!isCurrent()) return
      setState(current => ({
        ...current,
        navigationPending: false,
        navigationIncomplete: true,
        projectLists: {},
        loading: false,
        error: loadFailedMessage,
      }))
      return
    }
    if (!market && !refreshCloudProjects)
      setState(current => ({
        ...current,
        projectLists: { ...projectLists },
        navigationPending: true,
        navigationIncomplete: false,
        workspace: workspaceId ? current.workspace : null,
        workspaceNavigationContext: workspaceId ? current.workspaceNavigationContext : null,
        loading: workspaceId
          ? current.workspace?.id !== workspaceId
          : navigation.status !== 'complete',
        refreshing: sameRoute && !current.error && (!current.loading || current.refreshing),
        error: null,
      }))
    if (!workspaceId) {
      const snapshots = sources.map<RootNavigationSnapshot>(() => ({
        workspaces: [],
        projects: [],
        myWork: [],
        collaborationGroups: [],
      }))
      let successfulNavigationLoads = 0
      let workspaces: CollaborationWorkspace[] = []
      let refreshedProjects: CollaborationProject[] = []
      let myWork: RootNavigationSnapshot['myWork'] = []
      let collaborationGroups: CollaborationGroup[] = []
      const initialWorkspaces = state.workspaces
      let partialWorkspaces = initialWorkspaces
      let primaryNavigationSettled = refreshCloudProjects
      let workspacesComplete = refreshCloudProjects
      const navigationIncomplete = () =>
        projectRetries.size > 0 || (primaryNavigationSettled && !workspacesComplete)
      const listState = () => ({
        projectLists: { ...projectLists },
        navigationPending: !primaryNavigationSettled || projectsLoading(projectLists),
        navigationIncomplete: navigationIncomplete(),
      })
      const saveNavigation = (
        workspaces: CollaborationWorkspace[],
        projects: CollaborationProject[]
      ) => {
        navigation.status =
          navigationIncomplete() || projectsLoading(projectLists) ? 'partial' : 'complete'
        navigation.cache = { workspaces, projects }
        return projects
      }
      const publish = (navigationProjects = state.navigationProjects) => {
        if (!isCurrent()) return
        setState(current => ({
          ...current,
          workspaces: primaryNavigationSettled ? workspaces : partialWorkspaces,
          workspace: null,
          workspaceNavigationContext: null,
          ...listState(),
          navigationProjects,
          // Cached links can stay visible, but only refreshed projects can authorize new work.
          projects: primaryNavigationSettled ? navigationProjects : refreshedProjects,
          projectIssues: {},
          myWork,
          members: [],
          agents: [],
          collaborationGroups,
          executionEnvironments: [],
          ...(!market && { resources: emptyResources, loading: false, error: null }),
        }))
      }
      const updateSnapshot = (index: number, update: Partial<RootNavigationSnapshot>) => {
        if (!isCurrent()) return
        snapshots[index] = {
          ...snapshots[index],
          ...update,
        }
        if (update.workspaces) {
          // Project-only loads must not invalidate the market's workspace index.
          workspaces = mergeByKey(
            snapshots.map(source => source.workspaces),
            workspace => workspace.id
          )
          partialWorkspaces = initialWorkspaces.length
            ? mergeByKey([initialWorkspaces, workspaces], workspace => workspace.id)
            : workspaces
        }
        if (update.myWork)
          myWork = mergeByKey(
            snapshots.map(source => source.myWork),
            item => item.id
          )
        if (update.collaborationGroups)
          collaborationGroups = mergeByKey(
            snapshots.map(source => source.collaborationGroups),
            group => group.id
          )
        if (update.projects) {
          refreshedProjects = mergeNavigationProjects(
            snapshots.map(source => source.projects),
            navigation.cache.projects
          )
          publish(
            projectsLoading(projectLists) && state.navigationProjects.length
              ? mergeNavigationProjects([refreshedProjects, state.navigationProjects])
              : refreshedProjects
          )
        } else if (successfulNavigationLoads > 0) publish()
      }
      const mergeCollaborationGroups = (index: number, groups: CollaborationGroup[]) => {
        updateSnapshot(index, {
          collaborationGroups: mergeByKey(
            [snapshots[index].collaborationGroups, groups],
            group => group.id
          ),
        })
      }
      for (const [index, source] of sources.entries()) {
        if (rootView === 'inbox') {
          void loadRootMyWork(source).then(myWork => {
            updateSnapshot(index, { myWork })
          })
        }
      }
      const navigationCollection = Promise.allSettled(
        sources.flatMap((source, index) => {
          const location = source.projects.location ?? 'cloud'
          if (refreshCloudProjects && location === 'local') return []
          const loadProjects = async () => {
            if (projectRetries.delete(location)) {
              projectLists[location] = 'loading'
              setState(current => ({ ...current, ...listState() }))
            }
            let projects: CollaborationProject[]
            try {
              projects = await rootReads.get(
                `projects:${index}`,
                () => source.projects.list(),
                'in-flight'
              )
            } catch {
              if (!isCurrent()) return
              projectLists[location] = 'error'
              projectRetries.set(location, loadProjects)
              if (refreshCloudProjects) navigation.status = 'cloud-stale'
              setState(current => ({ ...current, ...listState() }))
              return
            }
            if (!isCurrent()) return
            projectLists[location] = 'ready'
            if (refreshCloudProjects) {
              navigation.status = projectRetries.size ? 'partial' : 'complete'
              const updated = projectIndex.replaceCloud(state.navigationProjects, projects)
              if (updated === state.navigationProjects && state.projectLists.cloud === 'ready')
                return
              navigation.cache = { ...navigation.cache, projects: updated }
              setState(current => ({
                ...current,
                ...listState(),
                navigationProjects: updated,
                projects: updated,
              }))
              return
            }
            if (primaryNavigationSettled) {
              // A retry must not replay workspaces or projects archived since the first load.
              const local = location === 'local'
              const retained = state.navigationProjects.filter(
                project => (project.project_store === 'local') !== local
              )
              const incoming = mergeNavigationProjects(
                local ? [projects, retained] : [retained, projects],
                navigation.cache.projects
              )
              const updated = saveNavigation(state.workspaces, incoming)
              setState(current => ({
                ...current,
                ...listState(),
                navigationProjects: updated,
                projects: updated,
              }))
              return
            }
            successfulNavigationLoads += 1
            updateSnapshot(index, { projects })
            if (rootView === 'teams' && source.projects.listCollaborationGroups) {
              void Promise.all(
                projects.map(async project => {
                  try {
                    const groups = await source.projects.listCollaborationGroups!(project.id)
                    return groups.filter(
                      group => group.owner_type === 'project' && group.owner_id === project.id
                    )
                  } catch {
                    return []
                  }
                })
              ).then(groups => {
                mergeCollaborationGroups(index, groups.flat())
              })
            }
          }
          const loads: Promise<void>[] = [loadProjects()]
          if (source.workspaces && !refreshCloudProjects) {
            loads.push(
              rootReads
                .get(`workspaces:${index}`, () => source.workspaces!.list(), 'in-flight')
                .then(workspaces => {
                  if (!isCurrent()) return
                  successfulNavigationLoads += 1
                  updateSnapshot(index, { workspaces })
                  if (rootView === 'teams') {
                    void Promise.all(
                      workspaces.map(workspace =>
                        source.workspaces!.listCollaborationGroups(workspace.id).catch(() => [])
                      )
                    ).then(groups => {
                      mergeCollaborationGroups(index, groups.flat())
                    })
                  }
                })
            )
          }
          return loads
        })
      )
      const results = await collectNavigation(navigationCollection)
      if (refreshCloudProjects) return
      primaryNavigationSettled = true
      workspacesComplete = results.every(result => result.status === 'fulfilled')
      if (!isCurrent()) return
      if (successfulNavigationLoads > 0) {
        publish(saveNavigation(workspaces, refreshedProjects))
      } else {
        navigation.status = 'partial'
        setState(current => ({
          ...current,
          navigationPending: false,
          navigationIncomplete: true,
          ...(!market && { loading: false, error: loadFailedMessage }),
        }))
      }
      return
    }
    if (!api.workspaces) return
    try {
      const cachedNavigation = navigation.cache
      const projectNavigation = (collections: NavigationCollections, pending = false) => {
        if (collections.projects === cachedNavigation.projects && !requestedProjectAuthorized) {
          return collections.projects
        }
        return mergeNavigationProjects(
          [
            requestedProjectAuthorized && requestedProject ? [requestedProject] : [],
            collections.projects,
            !requestedProjectAuthorized && requestedProject && pending ? [requestedProject] : [],
          ],
          cachedNavigation.projects
        )
      }
      const publishNavigationTarget = (collections: NavigationCollections) => {
        if (!isCurrent()) return
        const projects = projectNavigation(collections, true)
        const target = location.projectId
          ? projectDirectory.byId(projects).get(location.projectId)
          : undefined
        // A partial project response can arrive before the workspace list. Keep the
        // resolved parent until the complete refresh can confirm its access scope.
        const workspace =
          collections.workspaces.find(candidate => candidate.id === workspaceId) ??
          (target && state.workspace?.id === workspaceId ? state.workspace : null)
        const parentContext = target?.workspace_context
        if (!workspace && !parentContext) return
        if (location.projectId && !target) return
        setState(current => ({
          ...current,
          workspaces: collections.workspaces,
          workspace,
          workspaceNavigationContext:
            !workspace && parentContext ? { ...parentContext, location: 'cloud' } : null,
          navigationProjects: projects,
          navigationIncomplete: !collections.complete,
          projects: location.projectId
            ? projects
            : projects.filter(project => project.workspace_id === workspaceId),
          projectIssues: {},
          myWork: [],
          members: [],
          agents: [],
          collaborationGroups: [],
          executionEnvironments: [],
          resources: emptyResources,
          loading: false,
          error: null,
        }))
      }
      publishNavigationTarget({
        ...cachedNavigation,
        complete: navigation.status === 'complete',
        successfulLoads: 0,
      })
      const cachedWorkspace = cachedNavigation.workspaces.find(
        workspace => workspace.id === workspaceId
      )
      const cachedWorkspaceProjects = cachedNavigation.projects.filter(
        project => project.workspace_id === workspaceId
      )
      const targetCoveredByCache =
        Boolean(cachedWorkspace) &&
        (location.projectId
          ? cachedWorkspaceProjects.some(project => project.id === location.projectId)
          : cachedWorkspace?.project_count === 0 || cachedWorkspaceProjects.length > 0)
      // Mutations can seed a target before navigation sources have settled.
      const canUseNavigationCache =
        !force &&
        (navigation.status === 'complete' ||
          ((navigation.status === 'partial' || staleCloud) &&
            targetCoveredByCache &&
            !navigation.pending))
      const navigationCollections = canUseNavigationCache
        ? {
            ...cachedNavigation,
            complete: navigation.status === 'complete',
            successfulLoads: 1,
          }
        : await collectNavigation(loadNavigationCollections(sources, publishNavigationTarget))
      if (!isCurrent()) return
      const { workspaces, complete } = navigationCollections
      const navigationProjects = projectNavigation(navigationCollections)
      navigation.cache = {
        workspaces,
        projects: navigationProjects,
      }
      if (!canUseNavigationCache) navigation.status = complete ? 'complete' : 'partial'
      setState(current => ({
        ...current,
        navigationPending: false,
        navigationIncomplete: !complete,
        navigationProjects,
        projects: navigationProjects.filter(project => project.workspace_id === workspaceId),
      }))
      const targetProjectLoaded =
        !location.projectId || projectDirectory.byId(navigationProjects).has(location.projectId)
      if (unavailableMessage && !targetProjectLoaded) {
        // The route may still point to an independently invited Issue. Let it
        // resolve using its own grant without seeding it with the former board.
        setState(current => ({
          ...current,
          workspaces,
          workspace: null,
          workspaceNavigationContext: null,
          loading: false,
          error: location.issueId ? null : unavailableMessage,
        }))
        return
      }
      if (
        (!location.projectId && navigationCollections.successfulLoads === 0) ||
        (!complete && !targetProjectLoaded)
      ) {
        throw new Error(loadFailedMessage)
      }
      const workspaceSummary = workspaces.find(candidate => candidate.id === workspaceId) ?? null
      const workspaceProjects = navigationProjects.filter(
        project => project.workspace_id === workspaceId
      )
      if (workspaceSummary) {
        setState(current => ({
          ...current,
          workspaces,
          workspace: workspaceSummary,
          workspaceNavigationContext: null,
          navigationProjects,
          projects: location.projectId ? navigationProjects : workspaceProjects,
          projectIssues: {},
          myWork: [],
          members: [],
          agents: [],
          collaborationGroups: [],
          executionEnvironments: [],
          resources: emptyResources,
          loading: false,
          error: null,
        }))
      }
      if (location.projectId) {
        const parentContext = workspaceProjects.find(
          project => project.id === location.projectId
        )?.workspace_context
        const workspaceNavigationContext = workspaceSummary
          ? null
          : parentContext
            ? { ...parentContext, location: 'cloud' as const }
            : api.workspaces.getNavigationContext
              ? await collectNavigation(api.workspaces.getNavigationContext(workspaceId))
              : null
        if (!isCurrent()) return
        if (!workspaceSummary && !workspaceNavigationContext) {
          throw new Error(loadFailedMessage)
        }
        setState(current => ({
          ...current,
          workspaces,
          workspace: workspaceSummary,
          workspaceNavigationContext,
          navigationProjects,
          projects: navigationProjects.filter(project => project.workspace_id === workspaceId),
          projectIssues: {},
          myWork: [],
          members: [],
          agents: [],
          collaborationGroups: [],
          executionEnvironments: [],
          resources: emptyResources,
          loading: false,
        }))
        return
      }
      const workspaceView = location.workspaceView ?? 'home'
      const workspace = await collectNavigation(api.workspaces.get(workspaceId))
      if (!isCurrent()) return
      setState(current => ({
        ...current,
        workspaces,
        workspace,
        workspaceNavigationContext: null,
        navigationProjects,
        projects: workspaceProjects,
        projectIssues:
          workspaceView === 'home'
            ? Object.fromEntries(
                workspaceProjects.map(project => [project.id, { status: 'loading' }])
              )
            : {},
        myWork: [],
        members: [],
        agents: [],
        collaborationGroups: [],
        executionEnvironments: [],
        resources: emptyResources,
        loading: false,
      }))
      if ((workspaceView === 'home' || workspaceView === 'projects') && api.resources) {
        void api.resources
          .list()
          .then(resources => {
            if (isCurrent()) setState(current => ({ ...current, resources }))
          })
          .catch(() => undefined)
      }
      if (workspaceView === 'home') {
        for (const project of workspaceProjects) {
          void api.issues
            .getBoardSnapshot(project.id)
            .then(snapshot => {
              if (!isCurrent()) return
              setState(current => ({
                ...current,
                projectIssues: {
                  ...current.projectIssues,
                  [project.id]: {
                    status: 'available',
                    issues: snapshot.items,
                  },
                },
              }))
            })
            .catch(() => {
              if (!isCurrent()) return
              setState(current => ({
                ...current,
                projectIssues: {
                  ...current.projectIssues,
                  [project.id]: { status: 'unavailable' },
                },
              }))
            })
        }
      }
    } catch {
      if (!isCurrent()) return
      setState(current => ({
        ...current,
        navigationPending: false,
        loading: false,
        error: loadFailedMessage,
      }))
    }
  }
  const refreshPendingNavigation = () => {
    if (listeners.size && (navigation.pending || projectsLoading(state.projectLists)))
      void load(true)
  }
  const registerProject = (project: CollaborationProject) => {
    if (!listeners.size) return
    const previous = navigation.cache.projects
    const cachedProject = projectDirectory.byId(previous).get(project.id)
    const projects = mergeNavigationProjects([[project], previous])
    const updated = (rows: CollaborationProject[]) =>
      rows === previous ? projects : mergeNavigationProjects([[project], rows])
    const cachedProjectExists = Boolean(cachedProject)
    navigation.cache = {
      workspaces: navigation.cache.workspaces.map(workspace =>
        workspace.id === project.workspace_id && !cachedProjectExists
          ? {
              ...workspace,
              project_count: workspace.project_count + 1,
            }
          : workspace
      ),
      projects,
    }
    setState(current => {
      const projectExists = projectDirectory.byId(current.navigationProjects).has(project.id)
      const navigationProjects = updated(current.navigationProjects)
      const updateWorkspace = (workspace: CollaborationWorkspace) =>
        workspace.id === project.workspace_id && !projectExists
          ? {
              ...workspace,
              project_count: workspace.project_count + 1,
            }
          : workspace
      return {
        ...current,
        projects: projectVisible(project, current, observation!.location)
          ? current.projects === current.navigationProjects
            ? navigationProjects
            : updated(current.projects)
          : current.projects,
        projectIssues: {
          ...current.projectIssues,
          [project.id]: current.projectIssues[project.id] ?? {
            status: 'available',
            issues: [],
          },
        },
        navigationProjects,
        workspace: current.workspace ? updateWorkspace(current.workspace) : null,
        workspaces: current.workspaces.map(updateWorkspace),
      }
    })
    if (cachedProject !== project) refreshPendingNavigation()
  }
  const location = () => {
    if (!observation || !listeners.size) throw new Error('Platform controller is inactive')
    return observation.location
  }
  const mutations = createCollaborationPlatformMutations({
    api,
    navigation,
    location,
    publish: setState,
    publishWorkspace(workspaceId, update) {
      if (observation?.location.workspaceId === workspaceId) setState(update)
    },
    registerProject,
    refreshPendingNavigation,
    reload: () => load(true),
  })
  const commands = {
    reload: () => load(true),
    projectForBoard(id: string, projects: CollaborationProject[]) {
      const seed = projectDirectory.byId(projects).get(id)
      return seed ? (edits.get(seed) ?? seed) : undefined
    },
    rememberProject(project: CollaborationProject) {
      if (!listeners.size || observation?.location.projectId !== project.id) return
      const seed = projectDirectory.byId(state.projects).get(project.id)
      if (
        seed &&
        seed.project_store === project.project_store &&
        (seed.current_user_id == null ||
          project.current_user_id == null ||
          seed.current_user_id === project.current_user_id) &&
        project.version >= (edits.get(seed) ?? seed).version
      )
        edits.set(seed, project)
    },
    projectUnavailable(projectId: string, message: string) {
      if (observation?.location.projectId !== projectId || !listeners.size) return
      void load(true, false, message)
    },
    retryMarket: () => refreshMarket(),
    async retryProjects(location: CollaborationDomain) {
      await projectRetries.get(location)?.()
    },
    selectAgentScope(scope: ResourceScope) {
      if ((scope === 'mine') !== (state.agentScope === 'mine')) refreshMarket(scope)
      else setState(state => ({ ...state, agentScope: scope }))
    },
    async refreshAfterAgentRemoval(agent: CollaborationOwnedAgent) {
      if (!marketCatalog) return
      marketCatalog.remove(agent)
      await load()
    },
    ...mutations,
    registerProject,
  }
  return {
    getSnapshot: () => state,
    commands,
    api,
    sources,
    subscribe(next: PlatformLocationObservation, listener: () => void) {
      const returnedFromDelegation = observation?.delegationOpen && !next.delegationOpen
      observation = { ...next, location: { ...next.location } }
      listeners.add(listener)
      const route = observation.location
      const keys = [
        route.projectId,
        route.rootView,
        route.agentTeamProjectId !== undefined,
        route.projectId ? null : route.workspaceId,
        route.workspaceView,
        observation.loadFailedMessage,
      ]
      const force = observedRefresh !== next.refreshKey
      observedRefresh = next.refreshKey
      // A refresh invalidates the data, not the mounted page and its local edits.
      const previous = observedKeys
      const sameRoute = !!previous && keys.every((value, index) => value === previous[index])
      if (force || !sameRoute) {
        observedKeys = keys
        void load(force, sameRoute)
      } else if (returnedFromDelegation && marketCatalog) {
        refreshMarket()
      }
      return () => {
        listeners.delete(listener)
        queueMicrotask(() => {
          if (listeners.size) return
          loadRevision++
          projectRetries.clear()
          navigation.pending = null
          rootReads.invalidate()
          observedKeys = undefined
        })
      }
    },
  }
}
