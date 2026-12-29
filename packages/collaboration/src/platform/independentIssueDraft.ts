import type { InitialIssueAssignee } from './types'
import {
  independentIssueInput,
  type IndependentIssue,
  type IndependentIssueInput,
  type TaskIssueShareDraft,
} from './personalIssuesApi'
import { participantKey, resourceInvitations, type IssueParticipant } from './issueParticipants'

export interface IssueDraftState {
  draft: IndependentIssueInput
  people: IssueParticipant[]
  projectId: string
  projectStatus: string
  implicitAssignee?: string
}

export type IndependentIssueDraft = ReturnType<typeof createIndependentIssueDraft>

export interface IssueCreationStash {
  model: IndependentIssueDraft
  files: File[]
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
  share?: Pick<TaskIssueShareDraft, 'title' | 'projectPreference'>,
  delegation?: {
    initialAssignee?: InitialIssueAssignee
    initialProjectId?: string
  }
) {
  const initialProjectId = share?.projectPreference?.read() ?? delegation?.initialProjectId ?? ''
  const initial = issue ? undefined : delegation?.initialAssignee
  const human = initial?.kind === 'human' && initial.id !== userId ? initial : undefined
  const target =
    initial && initial.kind !== 'human' ? { kind: initial.kind, id: initial.id } : undefined
  let autoAssign = Boolean(share && !issue)
  const owner = issue?.creator_id ?? userId
  const draft: IndependentIssueInput = issue
    ? independentIssueInput(issue)
    : {
        title: share?.title ?? '',
        description: '',
        status: 'pending',
        priority: 'medium',
        assignee_id: target ? null : (human?.id ?? userId),
        assignee_resource: target ?? null,
        participants: human ? [human.id] : [],
        resource_participants: target ? [target] : [],
        archived: false,
        due_at: null,
      }
  let state: IssueDraftState = {
    draft,
    projectId: initialProjectId,
    projectStatus: '',
    implicitAssignee: human ? participantKey(human) : target && participantKey(target),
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
      ...(human ? [{ ...human, key: participantKey(human) }] : []),
      ...(target ? [{ ...target, key: participantKey(target), name: '' }] : []),
    ],
  }
  const baselinePeople = state.people
  let peopleChanged = false
  const observers = new Map<
    () => void,
    { onDirtyChange?: (dirty: boolean) => void; last: boolean }
  >()
  const dirty = () =>
    peopleChanged ||
    issueAssigneeKey(state.draft) !== issueAssigneeKey(draft) ||
    state.draft.title !== draft.title ||
    state.draft.description !== draft.description ||
    state.draft.due_at !== draft.due_at ||
    state.draft.priority !== draft.priority ||
    state.draft.status !== draft.status ||
    state.draft.archived !== draft.archived ||
    state.projectId !== initialProjectId ||
    Boolean(state.projectStatus)
  const update = (changes: Partial<IssueDraftState>) => {
    if (changes.people) {
      peopleChanged =
        changes.people.length !== baselinePeople.length ||
        changes.people.some((person, index) => person.key !== baselinePeople[index].key)
    }
    state = { ...state, ...changes }
    const changed = dirty()
    for (const [listener, observation] of observers) {
      listener()
      if (observation.last === changed) continue
      observation.last = changed
      observation.onDirtyChange?.(changed)
    }
  }
  const setPeople = (
    people: IssueParticipant[],
    assigned?: IssueParticipant | null,
    implicitAssignee?: string
  ) => {
    const participants = people
      .filter(person => person.kind === 'human' && person.id !== owner)
      .map(person => person.id)
    const key = autoAssign ? `human:${participants[0] ?? owner}` : issueAssigneeKey(state.draft)
    const assignee = assigned === undefined ? people.find(person => person.key === key) : assigned
    update({
      people,
      implicitAssignee: assigned === undefined ? state.implicitAssignee : implicitAssignee,
      draft: {
        ...state.draft,
        participants,
        resource_participants: resourceInvitations(people),
        ...assigneeFields(assignee),
      },
    })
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
    setPeople: (people: IssueParticipant[]) => setPeople(people),
    delegateTo(person: IssueParticipant | null) {
      if (person?.key === issueAssigneeKey(state.draft)) return
      autoAssign = false
      // Replacing a delegate must not grant the former delegate access to the new issue.
      const people = state.people.filter(item => item.key !== state.implicitAssignee)
      const invite = person && !people.some(item => item.key === person.key)
      if (invite) people.push(person)
      setPeople(people, person, invite ? person.key : undefined)
    },
    setAssignee(person: IssueParticipant | null) {
      autoAssign = false
      update({ draft: { ...state.draft, ...assigneeFields(person) } })
    },
    setProjectId: (projectId: string) => update({ projectId, projectStatus: '' }),
    setProjectStatus: (projectStatus: string) => update({ projectStatus }),
  }
}
