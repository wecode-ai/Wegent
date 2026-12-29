import type {
  CollaborationIssue,
  CollaborationPlatformLocation,
  SharedWorkspaceApi,
} from '@wegent/collaboration'
import type {
  IndependentIssue,
  IndependentIssueInput,
  PersonalIssuesApi,
} from '@/api/personalIssues'
import type { ProjectSpaceDetailServices } from '@/features/workbench/workbenchServices'
import { trackBusinessEvent } from '@/telemetry/businessEvents'
import type { AnalyticsEventMap } from '@/telemetry/events'
import { isPeerAccount } from './peerIssueActivity'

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

type Step = AnalyticsEventMap['collaboration_funnel']['step']
type Handoff<T> = false | 'unconfirmed' | ((result: T) => boolean)

// The draft keeps direct users (excluding its owner) separate from agent/group grants.
function invitation(actor: number | undefined, input: IndependentIssueInput) {
  const peer =
    isPeerAccount(actor, input.assignee_id) || isPeerAccount(actor, input.participants[0])
  // Share and project-creation responses identify the issue, not its recipients.
  return peer && ('unconfirmed' as const)
}

function personalInvitation(
  actor: number | undefined,
  input: IndependentIssueInput
): Handoff<IndependentIssue> {
  const target = input.assignee_id
  if (isPeerAccount(actor, target)) return result => result.assignee_id === target
  const participant = input.participants[0]
  if (!isPeerAccount(actor, participant)) return false
  return result => {
    const direct = result.metadata?.direct_participants
    if (!direct?.length || result.creator_id === participant) return false
    if (direct.length === 1) return direct[0] === participant
    // The response has no participant ordering guarantee. The people index
    // proves a direct invitation only when there are no indirect recipients.
    return (
      direct.length === result.metadata.participants?.length &&
      result.people != null &&
      Object.hasOwn(result.people, participant)
    )
  }
}

function assignment(
  actor: number | undefined,
  target?: number | null
): Handoff<CollaborationIssue> {
  return isPeerAccount(actor, target) && (issue => issue.assignee_user_id === target)
}

function reportStatus(
  actor: number | undefined,
  status: string,
  issue: Pick<CollaborationIssue, 'status' | 'created_by_user_id' | 'status_history'>
) {
  const last = issue?.status_history?.at(-1)
  if (
    !issue ||
    !isPeerAccount(actor, issue.created_by_user_id) ||
    issue.status !== status ||
    !last ||
    last.automation ||
    last.by_user_id !== actor ||
    last.trigger !== 'user_update' ||
    last.to_status !== status ||
    last.from_status === status
  )
    return
  trackBusinessEvent('collaboration_funnel', {
    source: 'cloud',
    step: status === 'completed' ? 'peer_completed' : 'peer_status_succeeded',
  })
}

// Observe only UI writes. Keep the original promise and never serialize request data.
function observe(source: Store) {
  return function action<Args extends unknown[], Result>(
    name: Action,
    run: (...args: Args) => Promise<Result>,
    handoff?: Handoff<Result>,
    onSuccess?: (result: Result) => void
  ) {
    return (...args: Args) => {
      const report = (stage: AnalyticsEventMap['collaboration_action']['stage'], value?: Result) =>
        queueMicrotask(() => {
          trackBusinessEvent('collaboration_action', { action: name, source, stage })
          if (source !== 'cloud') return
          if (handoff) {
            const unconfirmed =
              stage === 'succeeded' &&
              (value == null || handoff === 'unconfirmed' || !handoff(value))
            const step: Step = unconfirmed ? 'handoff_unconfirmed' : `handoff_${stage}`
            trackBusinessEvent('collaboration_funnel', { step, source })
          }
          if (stage === 'succeeded' && value != null) onSuccess?.(value)
        })
      report('requested')
      try {
        const result = run(...args)
        void result.then(
          value => report('succeeded', value),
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

export function observeTaskSharing(api: PersonalIssuesApi, actor?: number): PersonalIssuesApi {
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
      return observeAction(action, api.createShared, invitation(actor, issue))(...args)
    },
  }
}

// Use only the exact revision the dialog edited. A 409 re-read can already
// contain the requested status, and participant saves include unchanged fields.
function personalRevision() {
  type Revision = Pick<CollaborationIssue, 'id' | 'version' | 'status' | 'assignee_user_id'>
  let current: Revision | undefined
  return {
    record<T>(request: Promise<T>, detail: (result: T) => Revision) {
      void request.then(
        result => {
          const row = result && detail(result)
          if (!row) return
          const { id, version, status, assignee_user_id } = row
          if (current?.id === id && current.version > version) return
          current = { id, version, status, assignee_user_id }
        },
        () => {}
      )
      return request
    },
    get(id: string, version?: number) {
      return current?.id === id && current.version === version ? current : undefined
    },
  }
}

export function observePersonalIssues(api: PersonalIssuesApi, actor?: number): PersonalIssuesApi {
  const observeAction = observe('cloud')
  return {
    ...api,
    ...observePersonalEdits(api, actor),
    create(input) {
      return observeAction('issue_create', api.create, personalInvitation(actor, input))(input)
    },
    createInProject(...args) {
      return observeAction('issue_create', api.createInProject, invitation(actor, args[0]))(...args)
    },
    createShared(...args) {
      return observeAction('issue_share', api.createShared, invitation(actor, args[2]))(...args)
    },
    addCollaborator(id, userId) {
      return observeAction(
        'collaborator_add',
        api.addCollaborator,
        isPeerAccount(actor, userId) && (result => result.user_id === userId)
      )(id, userId)
    },
    comment: observeAction('issue_comment', api.comment),
  }
}

function observePersonalEdits(
  api: PersonalIssuesApi,
  actor?: number
): Pick<PersonalIssuesApi, 'issueDetail' | 'updateWithParticipants' | 'updateDetail'> {
  const revision = personalRevision()
  const observeAction = observe('cloud')
  return {
    issueDetail(id) {
      return revision.record(api.issueDetail(id), issue => issue)
    },
    updateWithParticipants(id, input) {
      const previous = revision.get(id, input.version)
      if (!previous) return api.updateWithParticipants(id, input)
      const target = input.assignee_id !== previous.assignee_user_id ? input.assignee_id : null
      const status = input.status !== previous.status ? input.status : undefined
      if (!target && !status) return api.updateWithParticipants(id, input)
      return observeAction(
        target ? 'assign_human' : 'issue_update',
        api.updateWithParticipants,
        isPeerAccount(actor, target) && (result => result.assignee_id === target),
        status
          ? result =>
              reportStatus(actor, status, {
                created_by_user_id: result.creator_id,
                status: result.status,
                status_history: result.metadata?.status_history,
              })
          : undefined
      )(id, input)
    },
    updateDetail(id, fields) {
      const previous = revision.get(id, fields.version)
      const target = fields.assignee_user_id
      const status = fields.status
      const write =
        target || status
          ? observeAction(
              target ? 'assign_human' : 'issue_update',
              api.updateDetail,
              isPeerAccount(actor, target) &&
                previous?.assignee_user_id !== target &&
                (result => result.assignee_id === target),
              status && previous?.status !== status
                ? result => reportStatus(actor, status, result.detail)
                : undefined
            )
          : api.updateDetail
      return revision.record(write(id, fields), result => result.detail)
    },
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

export function observeWorkspace(
  api: SharedWorkspaceApi,
  source: Store,
  actor?: number
): SharedWorkspaceApi {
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
      create(...args) {
        const input = args[1]
        const handoff =
          !input.personalTask && !input.assignmentPending && assignment(actor, input.assigneeUserId)
        return observeAction('issue_create', issues.create, handoff)(...args)
      },
      assign(...args) {
        const input = args[2]
        const human = input.assigneeType === 'user'
        const action = human
          ? 'assign_human'
          : input.assigneeType === 'group'
            ? 'assign_group'
            : 'assign_agent'
        return observeAction(
          action,
          issues.assign,
          human && assignment(actor, Number(input.assigneeId))
        )(...args)
      },
      update(...args) {
        const input = args[1]
        const action = input.assigneeUserId
          ? 'assign_human'
          : input.assigneeGroupId
            ? 'assign_group'
            : input.assigneeAgentId
              ? 'assign_agent'
              : 'issue_update'
        const status = input.status
        return observeAction(
          action,
          issues.update,
          !input.redeliver && assignment(actor, input.assigneeUserId),
          status ? issue => reportStatus(actor, status, issue) : undefined
        )(...args)
      },
    },
    assignments: assignments && {
      ...assignments,
      create(id, input) {
        return observeAction(
          input.targetType === 'human' ? 'assign_human' : 'assign_agent',
          assignments.create,
          input.targetType === 'human' &&
            isPeerAccount(actor, Number(input.targetId)) &&
            (result => result.issue?.assignee_user_id === Number(input.targetId))
        )(id, input)
      },
    },
    members: members && { ...members, add: observeAction('member_add', members.add) },
    collaborators: collaborators && {
      ...collaborators,
      add(id, userId) {
        return observeAction(
          'collaborator_add',
          collaborators.add,
          isPeerAccount(actor, userId) && (result => result.userId === userId)
        )(id, userId)
      },
    },
    comments: comments && { ...comments, create: observeAction('issue_comment', comments.create) },
  }
}
