// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { collectIssueSubtreeIds } from '../issue-archive/prepareIssueArchive'

import { traceIssueStateChange } from './issueStateDiagnostics'
import {
  indexedIssue,
  mergeIssueBatch,
  mergeIssueReadState,
  mergeIssueRelations,
  newestIssue,
  projectIssueSnapshot,
} from './issueReadState'
import { mergePersistedBoardMove } from '../project-board/useStandardCloudBoardController'

import type { CollaborationIssue } from '../types'

import type {
  CollaborationWorkspaceControllerState,
  CollaborationWorkspaceControllerAction,
} from './workspaceControllerTypes'
export const initialCollaborationWorkspaceControllerState: CollaborationWorkspaceControllerState = {
  confirmedIssueReads: {},
  projects: [],
  myWork: [],
  projectItems: {},
  projectMembers: {},
  projectAgents: {},
  projectTaskBindings: {},
  project: null,
  issues: [],
  members: [],
  agents: [],
  taskBindings: [],
  externalBoardParentId: null,
  externalPageCursors: {},
  externalPageLoading: {},
  boardLoadRevision: 0,
  selectedIssue: null,
  selectedIssueLoad: null,
  comments: [],
  assignments: [],
  executions: [],
  loading: true,
  error: null,
  errorSource: null,
}

function preserveProjectSnapshotValues<T>(
  incoming: Record<string, T>,
  current: Record<string, T>,
  projectIds: readonly string[]
): Record<string, T> {
  const values = { ...incoming }
  for (const projectId of projectIds) {
    if (Object.hasOwn(current, projectId)) values[projectId] = current[projectId]
  }
  return values
}

export function collaborationWorkspaceControllerReducer(
  state: CollaborationWorkspaceControllerState,
  action: CollaborationWorkspaceControllerAction
): CollaborationWorkspaceControllerState {
  const next =
    action.type === 'merge-issues'
      ? mergeIssueBatch(
          state,
          action.projectId,
          action.issues,
          state.project?.id === action.projectId
        )
      : mergeIssueReadState(
          state,
          reduceWorkspaceState(state, action),
          action.type === 'issue-read' ? action.issue : undefined
        )
  traceIssueStateChange(action.type, state.selectedIssue, next.selectedIssue)
  return next
}

export function resolveLoadedIssue(
  state: Pick<CollaborationWorkspaceControllerState, 'issues' | 'selectedIssue'>,
  incoming: CollaborationIssue
): CollaborationIssue {
  const listed = indexedIssue(state.issues, incoming.id)
  return newestIssue(state.selectedIssue, newestIssue(listed, incoming))
}

function selectIssueFromSnapshot(
  current: CollaborationIssue,
  listed: CollaborationIssue | undefined
): CollaborationIssue | null {
  if (
    current.detail_loaded !== false &&
    listed?.detail_loaded === false &&
    listed.can_view_detail !== false
  ) {
    return current
  }
  return listed ? mergeIssueRelations(current, listed) : null
}

function reduceWorkspaceState(
  state: CollaborationWorkspaceControllerState,
  action: Exclude<CollaborationWorkspaceControllerAction, { type: 'merge-issues' }>
): CollaborationWorkspaceControllerState {
  switch (action.type) {
    case 'loading':
      return { ...state, loading: action.value }
    case 'error':
      return {
        ...state,
        error: action.value,
        errorSource: action.value ? (action.source ?? null) : null,
      }
    case 'home-loaded':
      return {
        ...state,
        projects: action.projects,
        projectItems: preserveProjectSnapshotValues(
          action.projectItems,
          state.projectItems,
          action.preserveSnapshotProjectIds
        ),
        projectMembers: preserveProjectSnapshotValues(
          action.projectMembers,
          state.projectMembers,
          action.preserveSnapshotProjectIds
        ),
        projectAgents: preserveProjectSnapshotValues(
          action.projectAgents,
          state.projectAgents,
          action.preserveSnapshotProjectIds
        ),
        projectTaskBindings: preserveProjectSnapshotValues(
          action.projectTaskBindings,
          state.projectTaskBindings,
          action.preserveSnapshotProjectIds
        ),
        myWork: action.myWork,
        error: null,
        errorSource: null,
      }
    case 'project-catalog-loaded':
      return {
        ...state,
        projects: action.projects,
        error: null,
        errorSource: null,
      }
    case 'project-snapshot-loaded': {
      const existing = state.projectItems[action.projectId] ?? []
      const items = projectIssueSnapshot(existing, action.snapshot.items)
      return {
        ...state,
        selectedIssue:
          state.selectedIssue && state.project?.id === action.projectId
            ? selectIssueFromSnapshot(
                state.selectedIssue,
                indexedIssue(items, state.selectedIssue.id)
              )
            : state.selectedIssue,
        issues: state.project?.id === action.projectId ? items : state.issues,
        members: state.project?.id === action.projectId ? action.snapshot.members : state.members,
        agents: state.project?.id === action.projectId ? action.snapshot.agents : state.agents,
        taskBindings:
          state.project?.id === action.projectId
            ? action.snapshot.taskBindings
            : state.taskBindings,
        projectItems: {
          ...state.projectItems,
          [action.projectId]: items,
        },
        projectMembers: {
          ...state.projectMembers,
          [action.projectId]: action.snapshot.members,
        },
        projectAgents: {
          ...state.projectAgents,
          [action.projectId]: action.snapshot.agents,
        },
        projectTaskBindings: {
          ...state.projectTaskBindings,
          [action.projectId]: action.snapshot.taskBindings,
        },
        error: null,
        errorSource: null,
      }
    }
    case 'my-work-loaded':
      return {
        ...state,
        myWork: action.items,
        error: null,
        errorSource: null,
      }
    case 'project-metadata-loaded':
      return {
        ...state,
        project: action.project,
        projects: state.projects.some(item => item.id === action.project.id)
          ? state.projects.map(item => (item.id === action.project.id ? action.project : item))
          : [action.project, ...state.projects],
        issues: state.projectItems[action.project.id] ?? [],
        members: state.projectMembers[action.project.id] ?? [],
        agents: state.projectAgents[action.project.id] ?? [],
        taskBindings: state.projectTaskBindings[action.project.id] ?? [],
        selectedIssue:
          state.selectedIssue?.cloud_project_id === action.project.id ? state.selectedIssue : null,
        error: null,
        errorSource: null,
      }
    case 'project-loaded': {
      if (
        !action.externalBoard &&
        !state.error &&
        state.project === action.project &&
        state.issues === action.snapshot.items &&
        state.taskBindings === action.snapshot.taskBindings &&
        state.members === action.snapshot.members &&
        state.agents === action.snapshot.agents
      )
        return state
      const current = state.selectedIssue
      const listed = current
        ? action.snapshot.items.find(item => item.id === current.id)
        : undefined
      const externalSelection =
        action.externalBoard && current?.cloud_project_id === action.project.id
      const selectedIssue = current
        ? (selectIssueFromSnapshot(current, listed) ?? (externalSelection ? current : null))
        : null
      return {
        ...state,
        projects: state.projects.some(item => item.id === action.project.id)
          ? state.projects.map(item => (item.id === action.project.id ? action.project : item))
          : [action.project, ...state.projects],
        projectItems: {
          ...state.projectItems,
          [action.project.id]: action.snapshot.items,
        },
        projectMembers: {
          ...state.projectMembers,
          [action.project.id]: action.snapshot.members,
        },
        projectAgents: {
          ...state.projectAgents,
          [action.project.id]: action.snapshot.agents,
        },
        projectTaskBindings: {
          ...state.projectTaskBindings,
          [action.project.id]: action.snapshot.taskBindings,
        },
        project: action.project,
        issues: action.snapshot.items,
        selectedIssue,
        members: action.snapshot.members,
        agents: action.snapshot.agents,
        taskBindings: action.snapshot.taskBindings,
        externalBoardParentId: action.externalBoard?.parentId ?? null,
        externalPageCursors: action.externalBoard?.pageCursors ?? {},
        externalPageLoading: {},
        boardLoadRevision: state.boardLoadRevision + 1,
        error: null,
        errorSource: null,
      }
    }
    case 'replace-project-agents':
      return {
        ...state,
        agents: state.project?.id === action.projectId ? action.agents : state.agents,
        projectAgents: {
          ...state.projectAgents,
          [action.projectId]: action.agents,
        },
      }
    case 'external-column-loading':
      return {
        ...state,
        externalPageLoading: {
          ...state.externalPageLoading,
          [action.status]: action.value,
        },
      }
    case 'external-column-appended': {
      if (state.project?.id !== action.projectId) return state
      const issues = [
        ...new Map([...state.issues, ...action.items].map(item => [item.id, item])).values(),
      ]
      const taskBindings = [
        ...new Map(
          [...state.taskBindings, ...action.taskBindings].map(binding => [binding.id, binding])
        ).values(),
      ]
      return {
        ...state,
        issues,
        taskBindings,
        projectItems: {
          ...state.projectItems,
          [action.projectId]: issues,
        },
        projectTaskBindings: {
          ...state.projectTaskBindings,
          [action.projectId]: taskBindings,
        },
        externalPageCursors: {
          ...state.externalPageCursors,
          [action.status]: action.nextCursor,
        },
      }
    }
    case 'issue-load-started': {
      const loading = { issueId: action.issueId, status: 'loading' as const }
      if (state.selectedIssue?.id === action.issueId) {
        return { ...state, selectedIssueLoad: loading }
      }
      return {
        ...state,
        selectedIssue: action.summary,
        selectedIssueLoad: loading,
        comments: [],
        assignments: [],
        executions: [],
      }
    }
    case 'issue-detail-loaded':
      return { ...state, selectedIssue: action.issue, selectedIssueLoad: null }
    case 'issue-load-failed':
      if (action.unavailable) {
        return {
          ...state,
          selectedIssue: null,
          selectedIssueLoad: { issueId: action.issueId, status: 'unavailable' },
          comments: [],
          assignments: [],
          executions: [],
          loading: false,
        }
      }
      return {
        ...state,
        selectedIssueLoad: { issueId: action.issueId, status: 'failed' },
      }
    case 'issue-collections-loaded':
      if (state.selectedIssue?.id !== action.issueId) return state
      return {
        ...state,
        comments: action.preserveComments ? state.comments : action.comments,
        assignments: action.preserveAssignments ? state.assignments : action.assignments,
        executions: action.executions,
      }
    case 'clear-project':
      return {
        ...state,
        project: null,
        issues: [],
        members: [],
        agents: [],
        taskBindings: [],
        externalBoardParentId: null,
        externalPageCursors: {},
        externalPageLoading: {},
        selectedIssue: null,
        selectedIssueLoad: null,
        comments: [],
        assignments: [],
        executions: [],
      }
    case 'clear-selected-issue':
      return {
        ...state,
        selectedIssue: null,
        selectedIssueLoad: null,
        comments: [],
        assignments: [],
        executions: [],
      }
    case 'replace-project': {
      const current =
        state.projects.find(project => project.id === action.project.id) ?? state.project
      if (current?.id === action.project.id && current.version > action.project.version)
        return state
      return {
        ...state,
        project: state.project?.id === action.project.id ? action.project : state.project,
        projects: state.projects.some(item => item.id === action.project.id)
          ? state.projects.map(item => (item.id === action.project.id ? action.project : item))
          : [action.project, ...state.projects],
      }
    }
    case 'remove-project': {
      const current = state.project?.id === action.projectId
      return {
        ...state,
        projects: state.projects.filter(item => item.id !== action.projectId),
        project: current ? null : state.project,
        issues: current ? [] : state.issues,
      }
    }
    case 'replace-issues':
      return {
        ...state,
        issues: action.issues,
        projectItems: state.project
          ? { ...state.projectItems, [state.project.id]: action.issues }
          : state.projectItems,
      }
    case 'append-issue':
      return {
        ...state,
        issues:
          !state.project || state.project.id === action.issue.cloud_project_id
            ? [...state.issues, action.issue]
            : state.issues,
        projectItems: {
          ...state.projectItems,
          [action.issue.cloud_project_id]: [
            ...(state.projectItems[action.issue.cloud_project_id] ?? []),
            action.issue,
          ],
        },
      }
    case 'replace-issue':
    case 'issue-read': {
      const position = action.type === 'replace-issue' ? action.position : undefined
      const replace = (items: CollaborationIssue[]) =>
        position
          ? mergePersistedBoardMove(items, action.issue, position)
          : items.map(item =>
              item.id === action.issue.id ? newestIssue(item, action.issue) : item
            )
      return {
        ...state,
        selectedIssue:
          state.selectedIssue?.id === action.issue.id
            ? mergeIssueRelations(
                state.selectedIssue,
                newestIssue(state.selectedIssue, action.issue)
              )
            : state.selectedIssue,
        issues: replace(state.issues),
        projectItems: {
          ...state.projectItems,
          [action.issue.cloud_project_id]: replace(
            state.projectItems[action.issue.cloud_project_id] ?? []
          ),
        },
      }
    }
    case 'remove-issue': {
      // Archive cascades only within the project that owns the root.
      const { projectId, issueId } = action
      const current = projectId === state.project?.id
      const items = current ? state.issues : projectId ? (state.projectItems[projectId] ?? []) : []
      const removedIds = collectIssueSubtreeIds(items, issueId)
      const remaining = items.filter(issue => !removedIds.has(issue.id))
      return {
        ...state,
        selectedIssue:
          state.selectedIssue && removedIds.has(state.selectedIssue.id)
            ? null
            : state.selectedIssue,
        issues: current ? remaining : state.issues,
        myWork: state.myWork.filter(item => !removedIds.has(item.id)),
        projectItems: projectId
          ? { ...state.projectItems, [projectId]: remaining }
          : state.projectItems,
      }
    }
    case 'replace-comments':
      return { ...state, comments: action.comments }
    case 'replace-assignments':
      return { ...state, assignments: action.assignments }
  }
}
