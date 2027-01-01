import { describe, expect, it } from 'vitest'
import { coordinationQuestion } from './issue-detail/coordinationQuestion'
import {
  issueAwaitsUser,
  issueCreatorFollowUp,
  issueWaitingSince,
  issueHumanAssignees,
  issueNeedsUser,
  issueParticipation,
  pendingIssueHumanRequests,
  pendingIssueReplyRecipients,
  standInProcessingActor,
  type IssueHumanRequest
} from './issueParticipation'

const request: IssueHumanRequest = {
  id: 'question',
  project_id: 'project',
  issue_id: 'issue',
  root_comment_id: 'root',
  runtime_device_id: 'device',
  runtime_task_id: 'task',
  item_id: 'native-question',
  question: 'Choose a scope',
  recipient_user_id: 7,
  recipient_name: 'Member',
  blocks_progress: false,
  status: 'pending',
  version: 1,
  created_at: '2026-11-07T00:00:00Z',
  updated_at: '2026-11-07T00:00:00Z'
}

describe('Issue participation', () => {
  it('waits for the named thread recipients until the manager resumes or the Issue closes', () => {
    const pendingReply = {
      threadId: 'thread',
      questionId: 'comment',
      recipients: [
        { id: 8, name: 'Lee' },
        { id: 9, name: 'Sam' }
      ],
      waitingSince: '2026-11-09T03:00:00Z'
    }
    const item = {
      coordination: { pendingReply },
      processing_actor: { kind: 'agent' as const, name: 'Manager' },
      created_by_user_id: 7,
      human_requests: [{ ...request, status: 'resolved' as const }]
    }
    expect(pendingIssueHumanRequests(item)).toEqual([])
    expect(issueParticipation(item)).toBe('human')
    expect(issueHumanAssignees(item)).toEqual(pendingReply.recipients)
    expect(issueAwaitsUser(item, 7)).toBe(false)
    expect(issueWaitingSince(item, 7)).toBeNull()
    expect(issueAwaitsUser(item, [0, '9'])).toBe(true)
    expect(issueWaitingSince(item, 8)).toBe(pendingReply.waitingSince)
    expect(issueParticipation({ ...item, coordination: {} })).toBe('ai')
    for (const status of ['completed', 'cancelled', 'archived']) {
      expect(issueAwaitsUser({ ...item, status }, 8)).toBe(false)
      expect(issueWaitingSince({ ...item, status }, 8)).toBeNull()
    }
  })
  it('tracks the earliest open question for each recipient alongside human requests', () => {
    const lee = { id: 8, name: 'Lee' }
    const sam = { id: 9, name: 'Sam' }
    const shared = {
      threadId: 'qa',
      questionId: 'scope',
      recipients: [lee, sam],
      waitingSince: '2026-11-09T03:00:00Z'
    }
    const earlier = {
      threadId: 'development',
      questionId: 'default',
      recipients: [sam],
      waitingSince: '2026-11-09T01:00:00Z'
    }
    const item = {
      coordination: { pendingMemberReplies: [shared, earlier] },
      execution_state: 'running',
      created_by_user_id: 1,
      human_requests: [{ ...request, waiting_since: '2026-11-08T01:00:00Z' }]
    }
    expect(pendingIssueReplyRecipients(item)).toEqual([lee, sam])
    expect(issueHumanAssignees(item)).toEqual([lee, sam, { id: 7, name: 'Member' }])
    expect(pendingIssueHumanRequests(item, 8)).toEqual([])
    expect(pendingIssueHumanRequests(item, [0, '7'])).toEqual(item.human_requests)
    expect(issueWaitingSince(item, 7)).toBe(item.human_requests[0].waiting_since)
    expect(issueWaitingSince(item, 8)).toBe(shared.waitingSince)
    expect(issueWaitingSince(item, [0, '9'])).toBe(earlier.waitingSince)
    expect(issueAwaitsUser(item, 1)).toBe(false)
    const remaining = {
      execution_state: 'running',
      coordination: { pendingMemberReplies: [shared] }
    }
    expect(issueAwaitsUser(remaining, 9)).toBe(true)
    expect(issueWaitingSince(remaining, 9)).toBe(shared.waitingSince)
    const onlySam = { ...remaining, coordination: { pendingMemberReplies: [earlier] } }
    expect(issueAwaitsUser(onlySam, 8)).toBe(false)
    expect(pendingIssueReplyRecipients(onlySam)).toEqual([sam])
    const closed = { ...remaining, status: 'completed' }
    expect(pendingIssueReplyRecipients(closed)).toEqual([])
    expect(issueWaitingSince(closed, 8)).toBeNull()
  })
  it('uses the exact current handoff, not unrelated update or creation times', () => {
    const current = {
      ...request,
      waiting_since: '2026-11-08T02:00:00Z',
      updated_at: '2026-11-08T04:00:00Z'
    }
    expect(issueWaitingSince({ human_requests: [current] }, 7)).toBe(current.waiting_since)
    expect(
      issueWaitingSince({ human_requests: [{ ...current, waiting_since: undefined }] }, 7)
    ).toBeNull()
    expect(issueWaitingSince({ human_requests: [current] }, 8)).toBeNull()
    const owned = { created_by_user_id: 7, created_at: '2026-11-01T00:00:00Z' }
    expect(issueWaitingSince(owned, 7)).toBe(owned.created_at)
    expect(issueWaitingSince({ ...owned, execution_state: 'succeeded' }, 7)).toBeNull()
    expect(
      issueWaitingSince(
        {
          ...owned,
          execution_state: 'succeeded',
          ai_state: { completed_at: '2026-11-08T03:00:00Z' }
        },
        7
      )
    ).toBe('2026-11-08T03:00:00Z')
  })
  it('routes unassigned questions to the recorded responsible person, not an unrelated creator', () => {
    const current = {
      ...request,
      recipient_user_id: null,
      recipient_name: null,
      responsible_user_id: 8,
      responsible_user_name: 'Leader',
      waiting_since: '2026-11-08T02:00:00Z'
    }
    const item = {
      created_by_user_id: 7,
      created_by_user_name: 'Creator',
      human_requests: [current]
    }
    expect(issueHumanAssignees(item)).toEqual([{ id: 8, name: 'Leader' }])
    expect(pendingIssueHumanRequests(item, 8)).toEqual([current])
    expect(pendingIssueHumanRequests(item, 7)).toEqual([])
    expect(issueNeedsUser(item, 7)).toBe(false)
    expect(issueNeedsUser(item, 8)).toBe(true)
    expect(issueWaitingSince(item, 8)).toBe(current.waiting_since)
  })
  it('does not count AI work since an older assignment as human waiting', () => {
    expect(
      issueWaitingSince(
        {
          created_by_user_id: 7,
          execution_state: 'succeeded',
          assignment_history: [{ to_type: 'user', to_id: '7', at: '2026-11-01T00:00:00Z' }]
        },
        7
      )
    ).toBeNull()
  })
  it('interprets legacy execution completion as UTC instead of viewer local time', () => {
    expect(
      issueWaitingSince(
        {
          created_by_user_id: 7,
          execution_state: 'succeeded',
          ai_state: { completed_at: '2026-11-08T03:00:00' }
        },
        7
      )
    ).toBe('2026-11-08T03:00:00Z')
  })
  it('distinguishes idle AI follow-up from personal review and explicit requests', () => {
    const item = {
      status: 'in_review',
      created_by_user_id: 7,
      assignee_agent_id: 'agent',
      execution_state: 'succeeded',
      human_waiting_since: '2026-11-08T03:00:00Z'
    }
    expect(issueCreatorFollowUp(item)).toEqual({ kind: 'idle', since: item.human_waiting_since })
    expect(issueCreatorFollowUp({ ...item, human_waiting_since: null })).toEqual({ kind: 'idle', since: null })
    expect(issueCreatorFollowUp({ ...item, execution_state: 'queued' })).toEqual({ kind: 'progress', since: null })
    expect(issueCreatorFollowUp({ ...item, execution_state: 'running' })).toBeNull()
    expect(issueCreatorFollowUp({ ...item, assignee_user_id: 7 })).toBeNull()
    expect(issueCreatorFollowUp({ ...item, human_requests: [request] })).toBeNull()
  })
  it('does not infer AI activity from the Issue business status or absence of questions', () => {
    for (const status of ['pending', 'in_progress', 'in_review']) {
      expect(issueParticipation({ status })).toBe('human')
    }
    for (const execution_state of [
      'queued',
      'starting',
      'waiting_runtime',
      'succeeded',
      'failed',
      'cancelled'
    ]) {
      expect(issueParticipation({ status: 'in_progress', execution_state })).toBe('human')
    }
  })
  it('uses execution truth for AI activity, independent of who owns the Issue', () => {
    expect(issueParticipation({ execution_state: 'running' })).toBe('ai')
    expect(issueParticipation({ ai_state: { status: 'running' } })).toBe('ai')
    expect(
      issueParticipation({
        execution_state: 'succeeded',
        ai_state: { status: 'running' }
      })
    ).toBe('human')
  })
  it('prioritizes unresolved input even while independent work can continue', () => {
    expect(issueParticipation({ human_requests: [request] })).toBe('human')
    expect(issueNeedsUser({ human_requests: [request] }, '7')).toBe(true)
    expect(issueNeedsUser({ human_requests: [request] }, 8)).toBe(false)
  })
  it('matches only explicitly scoped viewer principals without merging their identities', () => {
    const viewer = [0, 7] as const
    expect(issueNeedsUser({ created_by_user_id: 0 }, viewer)).toBe(true)
    expect(issueNeedsUser({ assignee_user_id: 7 }, viewer)).toBe(true)
    expect(issueNeedsUser({ assignee_user_id: 8 }, viewer)).toBe(false)
    expect(issueNeedsUser({ assignee_user_id: 0 }, 7)).toBe(false)
    expect(
      issueWaitingSince(
        {
          human_requests: [
            {
              ...request,
              recipient_user_id: 7,
              waiting_since: '2026-11-08T00:00:00Z'
            }
          ]
        },
        viewer
      )
    ).toBe('2026-11-08T00:00:00Z')
  })
  it('times the current person handoff for a multi-principal viewer, never a different principal history', () => {
    const viewer = [0, 9001] as const
    const created = '2026-11-01T00:00:00Z'
    const assigned = '2026-11-08T00:00:00Z'
    const returned = '2026-11-08T02:00:00Z'
    const item = { created_by_user_id: 0, created_at: created }
    expect(issueWaitingSince(item, viewer)).toBe(created)
    expect(issueWaitingSince({ ...item, assignee_user_id: 9001 }, viewer)).toBeNull()
    const history = [{ to_type: 'user', to_id: '9001', at: assigned }]
    expect(
      issueWaitingSince({ ...item, assignee_user_id: 9001, assignment_history: history }, viewer)
    ).toBe(assigned)
    expect(
      issueWaitingSince(
        { ...item, assignment_history: [...history, { to_type: null, to_id: null, at: returned }] },
        viewer
      )
    ).toBe(returned)
    expect(
      issueWaitingSince(
        {
          ...item,
          assignee_user_id: 9001,
          assignment_history: [...history, { to_type: 'user', to_id: '0', at: returned }]
        },
        viewer
      )
    ).toBeNull()
  })
  it('keeps accepted but not delivered answers pending and closes only the exact request', () => {
    expect(
      issueParticipation({
        human_requests: [{ ...request, status: 'answering' }]
      })
    ).toBe('human')
    expect(
      issueParticipation({
        human_requests: [{ ...request, status: 'resolved' }, request]
      })
    ).toBe('human')
    expect(
      issueParticipation({
        human_requests: [{ ...request, status: 'resolved' }]
      })
    ).toBe('human')
  })
  it('assigns idle work to its human owner or creator, including local user zero', () => {
    const item = { created_by_user_id: 0, created_by_user_name: '李四' }
    expect(issueHumanAssignees(item)).toEqual([{ id: 0, name: '李四' }])
    expect(issueNeedsUser(item, 0)).toBe(true)
    expect(
      issueHumanAssignees({
        ...item,
        assignee_user_id: 7,
        assignee_name: '张三'
      })
    ).toEqual([{ id: 7, name: '张三' }])
    expect(
      issueHumanAssignees({
        ...item,
        human_requests: [{ ...request, recipient_user_id: null, recipient_name: null }]
      })
    ).toEqual([{ id: 0, name: '李四' }])
    expect(issueNeedsUser({ ...item, execution_state: 'running' }, 0)).toBe(false)
  })
  it('identifies a running stand-in from its runtime origin, not human ownership', () => {
    const handle = {
      origin: { initiatedBy: 'stand_in', roleName: '研发助理' }
    }
    expect(standInProcessingActor(handle, true)).toEqual({
      kind: 'stand_in',
      name: ''
    })
    expect(standInProcessingActor(handle, false)).toBeUndefined()
    expect(standInProcessingActor({ origin: { roleName: 'Not a stand-in' } }, true)).toBeUndefined()
  })
  it('never substitutes a database identifier for a missing person name', () => {
    expect(issueHumanAssignees({ created_by_user_id: 0 })).toEqual([{ id: 0, name: '' }])
  })
  it('resolves a local assignee zero from the same creator identity instead of hiding its name', () => {
    expect(
      issueHumanAssignees({
        assignee_user_id: 0,
        assignee_name: null,
        created_by_user_id: 0,
        created_by_user_name: 'local'
      })
    ).toEqual([{ id: 0, name: 'local' }])
    expect(
      issueHumanAssignees({
        assignee_user_id: 7,
        assignee_name: null,
        created_by_user_id: 0,
        created_by_user_name: 'local'
      })
    ).toEqual([{ id: 7, name: '' }])
  })
  it('does not turn terminal Issues into running AI work', () => {
    for (const status of ['completed', 'cancelled', 'archived']) {
      expect(issueParticipation({ status, human_requests: [request] })).toBeNull()
      expect(issueNeedsUser({ status, human_requests: [request] }, 7)).toBe(false)
    }
  })
})

describe('coordinationQuestion', () => {
  const pending = { threadId: 'root', questionId: 'q', recipients: [], waitingSince: '' }

  it.each([
    ['单选', false],
    ['Multiple choice', true],
  ] as const)('keeps context and free input for %s', (marker, multiple) => {
    expect(coordinationQuestion(pending, `Context\n[${marker}] Select\n- A\n- B`)).toEqual({
      id: 'q',
      question: 'Select',
      question_context: 'Context',
      is_other: true,
      multi_select: multiple,
      options: [{ label: 'A' }, { label: 'B' }],
    })
  })

  it('shows the authorization section of a long legacy comment without inventing choices', () => {
    const plan = '技术方案'.repeat(550)
    const result = coordinationQuestion(pending, plan + '\n### 待确认授权\n- 是否允许开发？')
    expect(result.question).toBe('待确认授权\n- 是否允许开发？')
    expect(result.question_context).toBe(plan)
    expect(result.options).toBeUndefined()
  })

  it.each(['Plan\n- A\n- B', '[单选] 选择\n- A\n- B\nAdditional restriction'])(
    'retains the complete comment for historical or ambiguous choices',
    content => {
      expect(coordinationQuestion(pending, content)).toEqual({
        id: 'q',
        question: content,
        is_other: true,
      })
    }
  )
})
