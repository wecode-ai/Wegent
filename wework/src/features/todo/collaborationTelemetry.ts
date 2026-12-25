import type { CollaborationPlatformLocation, SharedWorkspaceApi } from '@wegent/collaboration'
import type { PersonalIssuesApi } from '@/api/personalIssues'
import type { ProjectSpaceDetailServices } from '@/features/workbench/workbenchServices'
import { trackBusinessEvent } from '@/telemetry/businessEvents'
import type { AnalyticsEventMap } from '@/telemetry/events'

type Action = AnalyticsEventMap['collaboration_action']['action']
type Store = 'local' | 'cloud'
type View = AnalyticsEventMap['collaboration_view_opened']['view']

function currentView(location: CollaborationPlatformLocation): View {
  if (location.platformView === 'resources') return 'resources'
  if (location.issueId) return 'issue'
  if (location.projectId) {
    if (location.projectView === 'manage') return 'settings'
    return location.projectView === 'board' ? 'board' : 'project'
  }
  if (location.workspaceId) {
    if (location.workspaceView === 'members') return 'members'
    if (location.workspaceView === 'collaboration-groups') return 'groups'
    return 'workspace'
  }
  if (location.rootView?.startsWith('issues-')) return 'issues'
  return location.rootView === 'projects'
    ? 'projects'
    : location.rootView && location.rootView !== 'home'
      ? 'resources'
      : 'home'
}

export function createCollaborationVisit() {
  let last: string | undefined
  return (
    location: CollaborationPlatformLocation,
    input: { workspaceActive?: boolean; issueSelection?: string | null; issueLogin?: boolean }
  ) => {
    if (input.workspaceActive === false) {
      last = undefined
      return
    }
    const independent = input.issueLogin || input.issueSelection !== undefined
    const view = input.issueLogin
      ? 'issue_login'
      : input.issueSelection === null
        ? 'issue_create'
        : independent
          ? 'issue'
          : currentView(location)
    const source = independent
      ? 'cloud'
      : location.workspaceId || location.projectId
        ? (location.collaborationDomain ?? 'unknown')
        : 'unknown'
    // A deep link resolves its workspace after the project is already visible.
    const key = JSON.stringify([
      view,
      source,
      independent ? null : (location.projectId ?? location.workspaceId),
      independent ? input.issueSelection : location.issueId,
    ])
    if (key === last) return
    last = key
    trackBusinessEvent('collaboration_view_opened', { view, source })
  }
}

// Observe only UI writes. Keep the original promise and never serialize request data.
function observe(source: Store) {
  return function action<Args extends unknown[], Result>(
    name: Action,
    run: (...args: Args) => Promise<Result>
  ) {
    return (...args: Args) => {
      const report = (stage: AnalyticsEventMap['collaboration_action']['stage']) =>
        queueMicrotask(() =>
          trackBusinessEvent('collaboration_action', { action: name, source, stage })
        )
      report('requested')
      try {
        const result = run(...args)
        void result.then(
          () => report('succeeded'),
          () => report('failed')
        )
        return result
      } catch (error) {
        report('failed')
        throw error
      }
    }
  }
}

export function observeTaskSharing(api: PersonalIssuesApi): PersonalIssuesApi {
  const observeAction = observe('cloud')
  return {
    ...api,
    createShared(...args) {
      const [, source, issue, , projectId] = args
      if (!source) return api.createShared(...args)
      const action = projectId
        ? 'task_share_project'
        : issue.participants.length || issue.resource_participants?.length
          ? 'task_share_invited'
          : 'task_share_private'
      return observeAction(action, api.createShared)(...args)
    },
  }
}

export function observePersonalIssues(api: PersonalIssuesApi): PersonalIssuesApi {
  const observeAction = observe('cloud')
  return {
    ...api,
    create: observeAction('issue_create', api.create),
    createInProject: observeAction('issue_create', api.createInProject),
    createShared: observeAction('issue_share', api.createShared),
    addCollaborator: observeAction('collaborator_add', api.addCollaborator),
    comment: observeAction('issue_comment', api.comment),
  }
}

export function observeProjectChat(
  services: ProjectSpaceDetailServices | undefined,
  source: Store
): ProjectSpaceDetailServices | undefined {
  const client = services?.projectChatClient
  if (!client || !services) return services
  const observeAction = observe(source)
  return {
    ...services,
    projectChatClient: {
      ...client,
      send(input) {
        if (input.assistantSource) return client.send(input)
        const name = !input.taskId
          ? 'project_message'
          : input.replyToMessageId
            ? 'issue_reply'
            : 'issue_comment'
        return observeAction(name, client.send.bind(client))(input)
      },
    },
  }
}

export function observeWorkspace(api: SharedWorkspaceApi, source: Store): SharedWorkspaceApi {
  const observeAction = observe(source)
  const { projects, workspaces, issues, assignments, members, collaborators, comments } = api
  return {
    ...api,
    workspaces: workspaces && {
      ...workspaces,
      create: observeAction('workspace_create', workspaces.create),
      addMember: observeAction('member_add', workspaces.addMember),
      createCollaborationGroup: observeAction('group_create', workspaces.createCollaborationGroup),
      updateCollaborationGroup: observeAction('group_update', workspaces.updateCollaborationGroup),
    },
    projects: {
      ...projects,
      create: observeAction('project_create', projects.create),
      addCollaborationGroup:
        projects.addCollaborationGroup &&
        observeAction('group_add', projects.addCollaborationGroup),
      createCollaborationGroup:
        projects.createCollaborationGroup &&
        observeAction('group_create', projects.createCollaborationGroup),
      updateCollaborationGroup:
        projects.updateCollaborationGroup &&
        observeAction('group_update', projects.updateCollaborationGroup),
    },
    issues: issues && {
      ...issues,
      create: observeAction('issue_create', issues.create),
      update(...args) {
        const input = args[1]
        const action = input.assigneeUserId
          ? 'assign_human'
          : input.assigneeGroupId
            ? 'assign_group'
            : input.assigneeAgentId
              ? 'assign_agent'
              : 'issue_update'
        return observeAction(action, issues.update)(...args)
      },
    },
    assignments: assignments && {
      ...assignments,
      create(id, input) {
        return observeAction(
          input.targetType === 'human' ? 'assign_human' : 'assign_agent',
          assignments.create
        )(id, input)
      },
    },
    members: members && { ...members, add: observeAction('member_add', members.add) },
    collaborators: collaborators && {
      ...collaborators,
      add: observeAction('collaborator_add', collaborators.add),
    },
    comments: comments && { ...comments, create: observeAction('issue_comment', comments.create) },
  }
}
