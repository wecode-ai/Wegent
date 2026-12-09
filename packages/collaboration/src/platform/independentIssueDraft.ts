import {
  independentIssueInput,
  type IndependentIssue,
  type IndependentIssueInput,
  type TaskIssueShareDraft,
} from './personalIssuesApi'
import { participantKey, resourceInvitations, type IssueParticipant } from './issueParticipants'

interface IssueDraftState {
  draft: IndependentIssueInput
  people: IssueParticipant[]
  projectId: string
  projectStatus: string
}

export function issueAssigneeKey(draft: IndependentIssueInput) {
  if (draft.assignee_resource) return participantKey(draft.assignee_resource)
  return draft.assignee_id === null ? '' : `human:${draft.assignee_id}`
}

function assigneeFields(person?: IssueParticipant | null) {
  return {
    assignee_id: person?.kind === 'human' ? person.id : null,
    assignee_resource:
      person && person.kind !== 'human' ? { kind: person.kind, id: person.id } : null,
  }
}

/** The editor and its leave guard observe the same Issue draft and project selection. */
export function createIndependentIssueDraft(
  issue: IndependentIssue | null,
  userId: number,
  share?: Pick<TaskIssueShareDraft, 'title' | 'projectPreference'>
) {
  const initialProjectId = share?.projectPreference?.read() ?? ''
  let autoAssign = Boolean(share && !issue)
  const owner = issue?.creator_id ?? userId
  const draft: IndependentIssueInput = issue
    ? independentIssueInput(issue)
    : {
        title: share?.title ?? '',
        description: '',
        status: 'pending',
        priority: 'medium',
        assignee_id: userId,
        participants: [],
        resource_participants: [],
        archived: false,
        due_at: null,
      }
  const baseline = JSON.stringify(draft)
  let state: IssueDraftState = {
    draft,
    projectId: initialProjectId,
    projectStatus: '',
    people: [
      {
        key: `human:${owner}`,
        kind: 'human',
        id: owner,
        name: issue?.people[owner] ?? `#${owner}`,
      },
      ...(issue?.metadata.direct_participants ?? issue?.metadata.participants ?? [])
        .filter(id => id !== owner)
        .map(id => ({
          key: `human:${id}`,
          kind: 'human' as const,
          id,
          name: issue?.people[id] ?? `#${id}`,
        })),
      ...(issue?.metadata.resource_participants ?? []).map(resource => ({
        key: participantKey(resource),
        kind: resource.kind,
        id: resource.id,
        name: resource.name,
      })),
    ],
  }
  const observers = new Map<
    () => void,
    { onDirtyChange?: (dirty: boolean) => void; last: boolean }
  >()
  const dirty = () =>
    JSON.stringify(state.draft) !== baseline ||
    state.projectId !== initialProjectId ||
    Boolean(state.projectStatus)
  const update = (changes: Partial<IssueDraftState>) => {
    state = { ...state, ...changes }
    const changed = dirty()
    for (const [listener, observation] of observers) {
      listener()
      if (observation.last === changed) continue
      observation.last = changed
      observation.onDirtyChange?.(changed)
    }
  }
  return {
    getSnapshot: () => state,
    subscribe(listener: () => void, onDirtyChange?: (dirty: boolean) => void) {
      const current = dirty()
      observers.set(listener, { onDirtyChange, last: current })
      onDirtyChange?.(current)
      return () => {
        observers.delete(listener)
      }
    },
    setField<K extends keyof IndependentIssueInput>(key: K, value: IndependentIssueInput[K]) {
      update({ draft: { ...state.draft, [key]: value } })
    },
    setPeople(people: IssueParticipant[]) {
      const participants = people
        .filter(person => person.kind === 'human' && person.id !== owner)
        .map(person => person.id)
      const key = autoAssign ? `human:${participants[0] ?? owner}` : issueAssigneeKey(state.draft)
      const assignee = people.find(person => person.key === key)
      update({
        people,
        draft: {
          ...state.draft,
          participants,
          resource_participants: resourceInvitations(people),
          ...assigneeFields(assignee),
        },
      })
    },
    setAssignee(person: IssueParticipant | null) {
      autoAssign = false
      update({ draft: { ...state.draft, ...assigneeFields(person) } })
    },
    setProjectId: (projectId: string) => update({ projectId }),
    setProjectStatus: (projectStatus: string) => update({ projectStatus }),
  }
}
