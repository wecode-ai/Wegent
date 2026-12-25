// @vitest-environment jsdom

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { createIndependentIssueDraft } from './independentIssueDraft'
import { IssueAgentConversation } from './IssueAgentConversation'
import { IndependentIssueDialog } from './IndependentIssueDialog'
import { IssueParticipantPicker } from './IssueParticipantPicker'
import {
  createPersonalIssuesApi,
  unlinkedIssueFromDetail,
  type IndependentIssue,
  type IssueDetailResponse,
  type PersonalIssuesApi,
} from './personalIssuesApi'
import { IssueDetailDraftProvider } from '../issue-detail/IssueDetailDraft'

it.each([false, true])(
  'uses the shared editor for attachments and atomic Issue edits (native download: %s)',
  async nativeDownload => {
    const issue: IndependentIssue = {
      id: 'standalone-issue',
      title: 'Review rollout',
      description: 'Check the rollout notes.',
      status: 'pending',
      priority: 'high',
      creator_id: 1,
      assignee_id: null,
      version: 1,
      created_at: '2026-11-24T00:00:00Z',
      updated_at: '2026-11-24T00:00:00Z',
      people: { 1: 'Owner', 2: 'Reviewer' },
      metadata: {
        participants: [2],
        archived: false,
        status_history: [
          {
            from_status: '',
            to_status: 'pending',
            to_status_name: '待开始',
            trigger: 'create',
            by_user_id: 1,
            at: '2026-11-24T00:00:00Z',
          },
        ],
        due_at: null,
        assignee_resource: { kind: 'group', id: 3 },
        resource_participants: [
          {
            kind: 'group',
            id: 3,
            name: 'Release group',
            human_ids: [2],
            team_id: null,
          },
        ],
      },
    }
    const file = new Blob(['Rollout notes'])
    const downloadAttachment = vi.fn().mockResolvedValue(undefined)
    const attachments = {
      list: vi.fn().mockResolvedValue([
        {
          id: 'attachment-1',
          loop_item_id: issue.id,
          display_name: 'notes.txt',
          content_type: null,
          size_bytes: 10,
          created_by_user_id: 1,
          created_at: issue.created_at,
          markdown_url: '',
        },
      ]),
      read: vi.fn().mockResolvedValue(file),
      ...(nativeDownload ? { download: downloadAttachment } : {}),
      upload: vi.fn(),
      remove: vi.fn(),
    }
    const saveAttachment = vi.fn(async () => {})
    let savedIssue = issue
    let savedChild: IndependentIssue | undefined
    const detailPath = `/v1/loop-items/${issue.id}`
    const collaboratorsPath = `${detailPath}/collaborators`
    function detail(row: IndependentIssue): IssueDetailResponse {
      const { metadata, people } = row
      const resource = metadata.assignee_resource
      return {
        id: row.id,
        cloud_project_id: '',
        sequence_number: 0,
        parent_id: row.parent_id ?? null,
        title: row.title,
        description: row.description,
        status: row.status,
        status_history: metadata.status_history,
        priority: row.priority,
        due_at: metadata.due_at,
        created_by_user_id: row.creator_id,
        created_by_user_name: people[row.creator_id],
        assignee_user_id: row.assignee_id,
        assignee_name: row.assignee_id == null ? null : people[row.assignee_id],
        assignee_group_id: resource?.kind === 'group' ? String(resource.id) : null,
        assignee_group_name: resource?.kind === 'group' ? 'Release group' : null,
        assignee_agent_id: null,
        resource_participants: metadata.resource_participants,
        version: row.version,
        created_at: row.created_at,
        updated_at: row.updated_at,
        tags: [],
        sort_order: 0,
        completed_at: null,
        assignment_history: [
          {
            action: 'assign',
            by_user_id: 1,
            to_type: 'group',
            to_id: '3',
            to_name: 'Release group',
            at: issue.created_at,
          },
        ],
        edit_context: {
          participants: metadata.participants.map(user_id => ({
            user_id,
            user_name: people[user_id],
            direct: (metadata.direct_participants ?? metadata.participants).includes(user_id),
          })),
          resources: metadata.resource_participants ?? [],
          archived: metadata.archived,
          has_shared_source: false,
        },
      }
    }
    const get = vi.fn().mockImplementation(async (path: string) => {
      if (path.startsWith('/users/search?')) return { users: [] }
      if (path === detailPath) return detail(savedIssue)
      if (path === '/v1/loop-items/child' && savedChild) return detail(savedChild)
      if (path !== collaboratorsPath) throw new Error(`Unexpected GET ${path}`)
      return [
        {
          id: '2',
          loop_item_id: issue.id,
          user_id: 2,
          user_name: 'Reviewer',
          email: null,
          source: 'invitation',
          added_by_user_id: 1,
          created_at: issue.created_at,
        },
      ]
    })
    const api = {
      ...createPersonalIssuesApi({
        get,
        post: vi.fn(),
        patch: vi.fn(),
        delete: vi.fn(),
      }),
      comment: vi.fn().mockResolvedValue({ id: 'new-comment' }),
      create: vi.fn<PersonalIssuesApi['create']>().mockImplementation(
        async input =>
          (savedChild = {
            ...issue,
            id: 'child',
            parent_id: input.parent_id,
            title: input.title,
            description: input.description,
            assignee_id: input.assignee_id,
            metadata: {
              ...issue.metadata,
              participants: input.participants,
              assignee_resource: input.assignee_resource,
            },
          })
      ),
      updateWithParticipants: vi.fn<PersonalIssuesApi['updateWithParticipants']>(),
      updateDetail: vi
        .fn<PersonalIssuesApi['updateDetail']>()
        .mockImplementation(async (_, input) => {
          savedIssue = {
            ...savedIssue,
            version: input.version + 1,
            assignee_id: input.assignee_user_id ?? null,
            metadata: {
              ...savedIssue.metadata,
              assignee_resource: input.assignee_group_id
                ? { kind: 'group', id: Number(input.assignee_group_id) }
                : null,
            },
          }
          return unlinkedIssueFromDetail(detail(savedIssue))
        }),
      comments: vi.fn().mockResolvedValue([
        {
          messageId: 'comment-1',
          sequenceNumber: 1,
          projectId: '',
          taskId: issue.id,
          sender: { type: 'user', id: '2', name: issue.people[2] },
          type: 'text',
          content: 'Ready for review.',
          metadata: {},
          status: 'completed',
          createdAt: issue.created_at,
          updatedAt: issue.created_at,
        },
        {
          messageId: 'assistant-reply',
          sequenceNumber: 2,
          projectId: '',
          taskId: issue.id,
          sender: { type: 'agent', id: '2', name: 'Release assistant' },
          type: 'text',
          content: 'The checklist is complete.',
          metadata: { execution_dispatch: 'comment_only' },
          status: 'completed',
          createdAt: '2026-11-24T00:01:00.000000+00:00',
          updatedAt: '2026-11-24T00:01:00.000000+00:00',
        },
        {
          messageId: 'private-assistant-reply',
          sequenceNumber: 3,
          projectId: '',
          taskId: issue.id,
          sender: { type: 'agent', id: 'stand-in:1', name: 'Review helper' },
          actorUserId: '1',
          type: 'text',
          content: 'I verified the delivery.',
          metadata: { execution_dispatch: 'comment_only' },
          status: 'completed',
          createdAt: '2026-11-24T00:01:30.000000+00:00',
          updatedAt: '2026-11-24T00:01:30.000000+00:00',
        },
        {
          messageId: 'thread-reply',
          sequenceNumber: 4,
          projectId: '',
          taskId: issue.id,
          rootMessageId: 'comment-1',
          replyToMessageId: 'comment-1',
          sender: { type: 'user', id: '2', name: issue.people[2] },
          type: 'text',
          content: 'I added the review notes.',
          metadata: {},
          status: 'completed',
          createdAt: '2026-11-24T00:02:00.000000+00:00',
          updatedAt: '2026-11-24T00:02:00.000000+00:00',
        },
      ]),
    }
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      }
    )
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    const find = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`)
    try {
      await act(async () => {
        root.render(
          <IssueDetailDraftProvider scope="home">
            <IndependentIssueDialog
              api={api}
              attachments={attachments}
              userId={1}
              issueId={issue.id}
              presentation="embedded"
              onClose={() => {}}
              onSaved={() => {}}
              saveAttachment={saveAttachment}
            />
          </IssueDetailDraftProvider>
        )
      })
      expect(find('cloud-todo-detail-title')).toHaveProperty('value', issue.title)
      expect(find('cloud-todo-state-summary')?.textContent).toContain('Release group')
      expect(find('cloud-todo-detail-content')?.textContent).toContain(issue.description)
      const activityText = () => find('independent-issue-activity-list')?.textContent
      expect(activityText()).toMatch(/The checklist is complete\.[\s\S]*Ready for review\./)
      act(() => find('issue-activity-sort')?.click())
      expect(activityText()).toMatch(/Ready for review\.[\s\S]*The checklist is complete\./)
      act(() => find('issue-activity-sort')?.click())
      expect(activityText()).toMatch(/The checklist is complete\.[\s\S]*Ready for review\./)
      expect(find('cloud-task-activity-card-comment-1')?.textContent).toContain('Ready for review.')
      expect(find('cloud-task-activity-replies-comment-1')?.textContent).toContain(
        'I added the review notes.'
      )
      const reply = find('cloud-task-activity-message-assistant-reply')
      expect(
        reply?.closest('[data-testid="cloud-task-activity-card-assistant-reply"]')
      ).not.toBeNull()
      expect(reply?.querySelector('[role="img"]')?.getAttribute('aria-label')).toBe(
        'Release assistant'
      )
      expect(reply?.textContent).toContain('The checklist is complete.')
      expect(find('cloud-task-activity-message-private-assistant-reply')?.textContent).toContain(
        'Owner (Review helper)'
      )
      expect(find('cloud-task-activity-execution-badge-assistant-reply')).toBeNull()
      expect(find('cloud-task-status-event-0')?.textContent).toContain('Initial')
      expect(find('cloud-task-assignment-event-0')?.textContent).toContain('Release group')
      expect(find('task-comment-form-move')).toBeNull()
      expect(find('task-comment-form-assignment-mode')).not.toBeNull()
      expect(find('task-comment-form-send-actions')).not.toBeNull()
      expect(find('cloud-task-status-created')).toBeNull()
      expect(find('independent-issue-actions')).not.toBeNull()
      expect(get).toHaveBeenCalledWith(collaboratorsPath)
      const download = find('independent-issue-attachment-attachment-1')
      expect(download).not.toBeNull()
      await act(async () => download?.click())
      if (nativeDownload) {
        expect(downloadAttachment).toHaveBeenCalledWith('attachment-1', 'notes.txt')
        expect(saveAttachment).not.toHaveBeenCalled()
      } else {
        expect(attachments.read).toHaveBeenCalledWith('attachment-1')
        expect(saveAttachment).toHaveBeenCalledWith(file, 'notes.txt')
      }
      await act(async () => find('cloud-todo-collaborators')?.click())
      const addParticipant = find('cloud-todo-add-collaborator')
      expect(addParticipant).not.toBeNull()
      await act(async () => addParticipant?.click())
      expect(find('cloud-todo-collaborator-select')).not.toBeNull()
      await act(async () => find('independent-issue-actions')?.click())
      await act(async () => find('independent-issue-edit')?.click())
      const title = find('independent-issue-title')
      expect(title).not.toBeNull()
      expect(title?.closest('[data-testid="independent-issue-editor-scroll"]')).not.toBeNull()
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
          title,
          'Discard this draft'
        )
        title?.dispatchEvent(new Event('input', { bubbles: true }))
      })
      await act(async () => find('independent-issue-editor-cancel')?.click())
      expect(find('independent-issue-discard-dialog')).not.toBeNull()
      await act(async () => find('independent-issue-discard-confirm')?.click())
      expect(find('cloud-todo-detail-title')).toHaveProperty('value', issue.title)
      expect(api.updateDetail).not.toHaveBeenCalled()

      await act(async () => find('independent-issue-actions')?.click())
      await act(async () => find('independent-issue-edit')?.click())
      await act(async () => find('issue-participant-assignee-human:2')?.click())
      await act(async () => find('independent-issue-save')?.click())
      expect(api.updateDetail).toHaveBeenCalledExactlyOnceWith(issue.id, {
        assignee_user_id: 2,
        version: issue.version,
      })
      api.updateDetail.mockClear()
      const assign = find('task-comment-form-assignee')
      expect(assign).toBeInstanceOf(HTMLButtonElement)
      expect(assign?.querySelector('.task-detail-comment-action-value')?.textContent).toBe(
        'Reviewer'
      )
      await act(async () => assign?.click())
      const groupOption = find('task-comment-form-assignee-option-group:3')
      expect(groupOption).not.toBeNull()
      await act(async () => groupOption?.click())
      expect(assign?.querySelector('.task-detail-comment-action-value')?.textContent).toBe(
        'Release group'
      )
      expect(api.updateWithParticipants).not.toHaveBeenCalled()
      expect(api.updateDetail).not.toHaveBeenCalled()
      await act(async () => find('independent-issue-comment-send')?.click())
      expect(get).toHaveBeenCalledWith(detailPath)
      expect(api.updateDetail).toHaveBeenCalledExactlyOnceWith(
        issue.id,
        expect.objectContaining({
          version: issue.version + 1,
          assignee_group_id: '3',
        })
      )
      expect(find('task-comment-form-assignee')?.textContent).toContain('Release group')
      expect(find('cloud-todo-state-assignee')?.textContent).toContain('Release group')
      const mode = find('task-comment-form-assignment-mode')
      expect(mode?.dataset.assignmentMode).toBe('current')
      expect(mode?.getAttribute('aria-label')).toContain('Assign current Issue')
      expect(mode?.textContent).toBe('This issue')
      await act(async () => mode?.click())
      expect(find('task-comment-form-create-child')).not.toBeNull()
      await act(async () => find('task-comment-form-create-child')?.click())
      expect(mode?.dataset.assignmentMode).toBe('child')
      expect(mode?.getAttribute('aria-label')).toContain('Create child Issue')
      expect(mode?.textContent).toBe('Sub-issue')
      expect(find('task-comment-form-assignee')?.textContent).not.toContain('Release group')
      const comment = find('independent-issue-comment') as HTMLTextAreaElement
      const body = 'Follow up on the rollout'
      await act(async () => {
        comment.value = body
        comment.dispatchEvent(new KeyboardEvent('keyup', { key: 't', bubbles: true }))
      })
      await act(async () => find('independent-issue-comment-send')?.click())
      expect(api.create).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          parent_id: issue.id,
          request_id: expect.any(String),
          title: body,
          participants: [],
        })
      )
      expect(get).toHaveBeenCalledWith('/v1/loop-items/child')
    } finally {
      await act(async () => root.unmount())
      host.remove()
      vi.unstubAllGlobals()
    }
  }
)

it('follows invitation order until the sharer explicitly chooses an assignee', () => {
  const model = createIndependentIssueDraft(null, 1, { title: 'Share' })
  const [owner] = model.getSnapshot().people
  const group = {
    kind: 'group' as const,
    key: 'group:2',
    id: 2,
    name: 'Group',
  }
  const li = { kind: 'human' as const, key: 'human:2', id: 2, name: 'Li' }
  const wang = { kind: 'human' as const, key: 'human:3', id: 3, name: 'Wang' }
  const assignee = () => model.getSnapshot().draft.assignee_id
  model.setPeople([owner, group])
  expect(assignee()).toBe(owner.id)
  model.setPeople([owner, group, li, wang])
  expect(assignee()).toBe(li.id)
  model.setPeople([owner, group, wang])
  model.setPeople([owner, group, wang, li])
  expect(assignee()).toBe(wang.id)
  model.setPeople([owner, group])
  expect(assignee()).toBe(owner.id)
  model.setAssignee(group)
  model.setPeople([owner, group, li])
  expect(model.getSnapshot().draft.assignee_resource).toEqual({
    kind: 'group',
    id: 2,
  })
  model.setPeople([owner, li])
  expect(model.getSnapshot().draft).toMatchObject({
    assignee_resource: null,
    assignee_id: null,
  })
  model.setPeople([owner, li, wang])
  expect(assignee()).toBeNull()
})

it('warns before discarding a status edit on a restored project', () => {
  const draft = createIndependentIssueDraft(null, 1, {
    title: 'Share',
    projectPreference: { read: () => '41', save: () => {} },
  })
  const reportDirty = vi.fn()
  const unsubscribe = draft.subscribe(() => {}, reportDirty)
  expect(reportDirty).toHaveBeenLastCalledWith(false)
  draft.setProjectStatus('done')
  expect(reportDirty).toHaveBeenLastCalledWith(true)
  draft.setProjectStatus('')
  expect(reportDirty).toHaveBeenLastCalledWith(false)
  unsubscribe()
})

it.each(['plain', 'share', 'remembered', 'attachment'] as const)(
  'submits the same draft fields with a selected project (%s)',
  async mode => {
    const share = mode === 'share' || mode === 'remembered'
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      }
    )
    const title = 'New project Issue'
    const description = 'Follow up on the rollout'
    const source = {
      device_id: 'device',
      task_id: 'task',
      title: 'Conversation',
    }
    const excerpt = {
      id: 'message',
      role: 'assistant' as const,
      content: 'keep this excerpt only',
    }
    const file = new File(['notes'], 'notes.txt')
    const loadFile = vi.fn().mockResolvedValue(file)
    const onAttachmentReadFailure = vi.fn()
    const saved: IndependentIssue = {
      id: 'new',
      title,
      description,
      status: 'pending',
      priority: 'medium',
      creator_id: 1,
      assignee_id: 1,
      version: 1,
      created_at: '2026-11-24T00:00:00Z',
      updated_at: '2026-11-24T00:00:00Z',
      people: { 1: 'Owner' },
      metadata: { participants: [], archived: false, due_at: null },
    }
    const create = vi.fn().mockResolvedValue(saved)
    const updatedDescription = `${description} Review the latest notes.`
    const updateDetail = vi.fn().mockResolvedValue({
      ...saved,
      description: updatedDescription,
      version: 2,
    })
    const associate = vi.fn().mockResolvedValue({ project_id: '41', issue_id: 'new' })
    const createInProject = vi
      .fn()
      .mockRejectedValueOnce(new Error('Project temporarily unavailable'))
      .mockResolvedValue({ project_id: '41', issue_id: 'new' })
    const createShared = vi.fn().mockResolvedValue({ id: 'new', project_id: '41' })
    const onOpenProjectIssue = vi.fn()
    const api = {
      ...createPersonalIssuesApi({
        get: vi.fn(),
        post: vi.fn(),
        patch: vi.fn(),
        delete: vi.fn(),
      }),
      create,
      createInProject,
      searchUsers: vi.fn().mockResolvedValue({
        users: [
          { id: 2, user_name: 'Li' },
          { id: 3, user_name: 'Lin' },
        ],
      }),
      updateDetail,
      associate,
      createShared,
      projects: vi.fn().mockResolvedValue({
        items: [
          {
            id: '41',
            name: 'Release project',
            project_store: 'backend',
            task_provider: 'backend',
            access_role: 'Developer',
            board_config: { statuses: [{ id: 'ready', name: 'Ready' }] },
          },
        ],
      }),
    }
    let failProjectLoad: (error: Error) => void
    if (mode === 'remembered') {
      api.projects.mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            failProjectLoad = reject
          })
      )
    }
    const savePreference = vi.fn()
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    const find = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`)
    const editField = (id: string, value: string) => {
      const element = find(id)
      if (!(element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement))
        throw new Error(`Missing ${id}`)
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), 'value')!.set!.call(
        element,
        value
      )
      element.dispatchEvent(new Event('input', { bubbles: true }))
    }
    try {
      await act(async () => {
        root.render(
          <IndependentIssueDialog
            api={api}
            userId={1}
            issueId={null}
            presentation="embedded"
            shareDraft={
              share
                ? {
                    title,
                    source,
                    requestId: 'share',
                    onAttachmentReadFailure,
                    projectPreference: {
                      read: () => (mode === 'remembered' ? '41' : 'missing'),
                      save: savePreference,
                    },
                    conversationFiles: [{ id: 'file', name: 'notes.txt', load: loadFile }],
                    excerpts: [excerpt],
                    selectedExcerpt: {
                      excerpt,
                      start: 0,
                      end: 17,
                      followingMessageIds: [],
                    },
                  }
                : undefined
            }
            ShareFiles={({ children, onChange, onSelectConversationFiles }) => (
              <>
                {children}
                <button
                  type="button"
                  data-testid="select-source-file"
                  onClick={() => (share ? onSelectConversationFiles(['file']) : onChange([file]))}
                >
                  Select source file
                </button>
              </>
            )}
            onClose={() => {}}
            onSaved={() => {}}
            onOpenProjectIssue={onOpenProjectIssue}
            saveAttachment={async () => {}}
          />
        )
      })
      if (mode === 'remembered') {
        expect(find('independent-issue-save')).toHaveProperty('disabled', true)
        expect(find('independent-issue-project')).toHaveProperty('disabled', false)
        await act(async () => failProjectLoad(new Error('Projects unavailable')))
        expect(find('independent-issue-save')).toHaveProperty('disabled', true)
        await act(async () => find('issue-project-retry')?.click())
      }
      if (mode === 'share') {
        await act(async () => find('independent-issue-project')?.click())
        await act(async () => find('independent-issue-project-option-empty')?.click())
        expect(savePreference).toHaveBeenCalledWith('')
      }
      await act(async () => {
        editField('independent-issue-title', title)
        editField('independent-issue-description', description)
      })
      expect(find('independent-issue-project')?.dataset.value).toBe(
        mode === 'remembered' ? '41' : ''
      )
      if (share) {
        await act(async () => editField('independent-issue-search-people', 'Li'))
        await act(async () => {
          await vi.waitFor(() => expect(api.searchUsers).toHaveBeenCalledWith('Li'))
        })
        for (const id of [2, 3]) {
          const invite = find(`independent-issue-invite-${id}`)
          expect(invite).not.toBeNull()
          await act(async () => invite!.click())
        }
        const assignee = find('issue-participant-assignee-human:2')!
        expect(assignee.getAttribute('aria-pressed')).toBe('true')
        if (mode === 'remembered') await act(async () => assignee.click())
      }
      if (mode !== 'remembered') {
        await act(async () => find('independent-issue-project')?.click())
        expect(find('independent-issue-project-option-41')).not.toBeNull()
        await act(async () => find('independent-issue-project-option-41')?.click())
      }
      if (mode !== 'plain') await act(async () => find('select-source-file')?.click())
      expect(find('independent-issue-title')).toHaveProperty('value', title)
      expect(find('independent-issue-description')).toHaveProperty('value', description)
      if (mode === 'share') {
        loadFile.mockRejectedValueOnce(new Error('unavailable'))
        await act(async () => find('independent-issue-save')?.click())
        expect(onAttachmentReadFailure).toHaveBeenCalledTimes(1)
        expect(createShared).not.toHaveBeenCalled()
        expect(find('independent-issue-description')).toHaveProperty('value', description)
      }
      await act(async () => find('independent-issue-save')?.click())
      if (share) {
        expect(createShared).toHaveBeenCalledExactlyOnceWith(
          'share',
          source,
          expect.objectContaining({
            title,
            description: expect.stringContaining('keep this excerpt'),
            participants: [2, 3],
            assignee_id: mode === 'remembered' ? null : 2,
          }),
          [file],
          '41',
          'ready'
        )
        expect(createShared.mock.calls[0][2].description).toContain(description)
        expect(createShared.mock.calls[0][2].description).not.toContain('only')
        expect(create).not.toHaveBeenCalled()
      } else if (mode === 'attachment') {
        expect(createShared).toHaveBeenCalledExactlyOnceWith(
          expect.any(String),
          undefined,
          expect.objectContaining({ title, description }),
          [file],
          '41',
          'ready'
        )
        expect(create).not.toHaveBeenCalled()
        expect(createInProject).not.toHaveBeenCalled()
      } else {
        expect(host.querySelector('[role="alert"]')?.textContent).toContain(
          'Project temporarily unavailable'
        )
        expect(find('independent-issue-title')).toHaveProperty('value', title)
        expect(find('independent-issue-description')).toHaveProperty('value', description)
        await act(async () => editField('independent-issue-description', updatedDescription))
        await act(async () => find('independent-issue-save')?.click())
        expect(create).not.toHaveBeenCalled()
        expect(updateDetail).not.toHaveBeenCalled()
        expect(associate).not.toHaveBeenCalled()
        const requestId = createInProject.mock.calls[0][3]
        expect(requestId).toEqual(expect.any(String))
        expect(createInProject.mock.calls).toEqual([
          [expect.objectContaining({ title, description }), '41', 'ready', requestId],
          [
            expect.objectContaining({ title, description: updatedDescription }),
            '41',
            'ready',
            requestId,
          ],
        ])
        expect(createShared).not.toHaveBeenCalled()
      }
      expect(onOpenProjectIssue).toHaveBeenCalledOnce()
    } finally {
      await act(async () => root.unmount())
      host.remove()
      vi.unstubAllGlobals()
    }
  }
)

it('does not grant an old delegate access when switching assignees, retaining explicit invitations', () => {
  const model = createIndependentIssueDraft(null, 7, undefined, {
    initialAssignee: { kind: 'agent', id: 52 },
  })
  const human = { key: 'human:9', kind: 'human' as const, id: 9, name: 'Li' }
  const group = {
    key: 'group:41',
    kind: 'group' as const,
    id: 41,
    name: 'Editors',
  }
  const fromProject = createIndependentIssueDraft(null, 7, undefined, {
    initialAssignee: { kind: 'human', id: 9, name: 'Li' },
    initialProjectId: 'project-1',
  })
  expect(fromProject.getSnapshot().draft.participants).toEqual([9])
  fromProject.delegateTo(group)
  expect(fromProject.getSnapshot().draft.participants).toEqual([])
  expect(fromProject.getSnapshot().people.map(person => person.key)).toEqual([
    'human:7',
    'group:41',
  ])
  model.setPeople([...model.getSnapshot().people, human])
  model.delegateTo(human)
  expect(model.getSnapshot().draft).toMatchObject({
    assignee_id: 9,
    participants: [9],
    assignee_resource: null,
    resource_participants: [],
  })
  model.delegateTo(group)
  expect(model.getSnapshot().draft).toMatchObject({
    assignee_id: null,
    participants: [9],
    assignee_resource: { kind: 'group', id: 41 },
    resource_participants: [{ kind: 'group', id: 41 }],
  })
  model.delegateTo(null)
  expect(model.getSnapshot().draft).toMatchObject({
    assignee_id: null,
    participants: [9],
    assignee_resource: null,
    resource_participants: [],
  })
})

it('ignores a late project grant after switching to a project without that agent', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    }
  )
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const find = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`)
  const project = (id: string) => ({
    id,
    name: `Project ${id}`,
    task_provider: 'backend',
    project_store: 'backend',
    access_role: 'Developer',
  })
  const createInProject = vi.fn().mockResolvedValue({ project_id: '41', issue_id: 'new' })
  const api = {
    ...createPersonalIssuesApi({
      get: vi.fn(),
      post: vi.fn(),
      patch: vi.fn(),
      delete: vi.fn(),
    }),
    projects: vi.fn().mockResolvedValue({ items: [project('41'), project('42')] }),
    createInProject,
  }
  let allowFirstProject!: (value: unknown) => void
  const first = new Promise(resolve => {
    allowFirstProject = resolve
  })
  const collaborationApi = {
    taskBindings: { list: async () => [] },
    resources: {
      list: ({ projectId }: { projectId?: string }) => {
        if (projectId === '41') return first
        return Promise.resolve({
          agents: [
            {
              id: 'catalog',
              team_id: projectId === '42' ? 3 : 52,
              name: 'Editor',
              owner_type: 'user',
              owner_id: '7',
              status: 'unchecked',
              location: 'cloud',
            },
          ],
        })
      },
    },
  } as unknown as NonNullable<Parameters<typeof IndependentIssueDialog>[0]['collaborationApi']>
  try {
    await act(async () => {
      root.render(
        <IndependentIssueDialog
          api={api}
          collaborationApi={collaborationApi}
          issueId={null}
          userId={7}
          initialAssignee={{ kind: 'agent', id: 52 }}
          initialProjectId="41"
          presentation="embedded"
          onClose={() => {}}
          onSaved={() => {}}
          saveAttachment={async () => {}}
        />
      )
    })
    await act(async () => {
      const title = find('independent-issue-title')!
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(title), 'value')!.set!.call(
        title,
        'Copyedit'
      )
      title.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(find('independent-issue-save')).toHaveProperty('disabled', true)
    await act(async () => find('independent-issue-project')!.click())
    await act(async () => find('independent-issue-project-option-42')!.click())
    await act(async () =>
      allowFirstProject({
        agents: [
          {
            name: 'Editor',
            team_id: 52,
            owner_type: 'user',
            owner_id: '7',
            status: 'available',
          },
        ],
      })
    )
    expect(find('independent-issue-save')).toHaveProperty('disabled', true)
    expect(find('independent-issue-delegation-warning')).not.toBeNull()
    expect(find('independent-issue-title')).toHaveProperty('value', 'Copyedit')
    await act(async () => find('independent-issue-assignee')!.click())
    expect(find('independent-issue-assign-human:7')).not.toBeNull()
    expect(find('independent-issue-assign-agent:52')).toBeNull()
    await act(async () => find('independent-issue-assignee')!.click())
    await act(async () => find('independent-issue-project')!.click())
    await act(async () => find('independent-issue-project-option-41')!.click())
    expect(find('independent-issue-assignee')?.textContent).toContain('Editor')
    await act(async () => find('independent-issue-save')!.click())
    expect(createInProject).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        title: 'Copyedit',
        assignee_id: null,
        assignee_resource: { kind: 'agent', id: 52 },
        resource_participants: [{ kind: 'agent', id: 52 }],
      }),
      '41',
      '',
      expect.any(String)
    )
  } finally {
    await act(async () => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})

it('pages matching teams once in directory order and selects every hit, including off-page leads', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const find = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`)
  const teams = Array.from({ length: 67 }, (_, i) => ({
    id: String(i + 1),
    workspace_id: '7',
    name: i < 2 ? 'Review' : i === 2 ? 'Dev' : `Team ${i}`,
    leader: {
      kind: 'agent',
      name: i === 3 ? 'Other' : 'Dev Lead',
      id: String(i + 10),
    },
    members: [],
  }))
  const collaborationApi = {
    resources: {
      list: async () => ({ agents: [] }),
      listIssueGroups: async () => teams,
    },
  } as unknown as NonNullable<Parameters<typeof IndependentIssueDialog>[0]['collaborationApi']>
  const selected = [6, 1, 3].map(id => ({
    key: `group:${id}`,
    kind: 'group' as const,
    id,
    name: teams[id - 1].name,
  }))
  const api = createPersonalIssuesApi({
    get: vi.fn(),
    post: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
  })
  const onChange = vi.fn()
  try {
    await act(async () => {
      root.render(
        <IssueParticipantPicker
          api={api}
          collaborationApi={collaborationApi}
          initialTab="agent"
          userId={7}
          ownerId={7}
          disabled={false}
          selected={selected}
          onChange={onChange}
          assigneeKey=""
          onAssign={vi.fn()}
        />
      )
    })
    const input = find('independent-issue-search-people')!
    const search = (term: string) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, term)
        input.dispatchEvent(new Event('input', { bubbles: true }))
      })
    await search('  EV  ')
    await vi.waitFor(() =>
      expect(find('issue-participant-results-status')?.textContent).toBe('66 matching results')
    )
    expect(find('issue-participants-select-results')?.textContent).toContain('63')
    expect(find('issue-participant-invite-group:54')).not.toBeNull()
    expect(find('issue-participant-invite-group:55')).toBeNull()
    await act(async () => find('issue-participants-select-results')!.click())
    expect(onChange.mock.calls[0][0].map(({ id }: { id: number }) => id)).toEqual([
      6,
      1,
      3,
      2,
      5,
      ...teams.slice(6).map(team => Number(team.id)),
    ])
    await act(async () => find('issue-participants-more')!.click())
    expect(find('issue-participant-invite-group:67')).not.toBeNull()
    await search('#67')
    await vi.waitFor(() =>
      expect(find('issue-participant-results-status')?.textContent).toBe('1 matching result')
    )
    expect(find('issue-participant-invite-group:67')).not.toBeNull()
    expect(find('issue-participant-invite-group:3')).toBeNull()
    expect(find('issue-participants-select-results')).toBeNull()
  } finally {
    await act(async () => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})

it('waits for project scope and ignores a late team roster after unlinking the draft', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    }
  )
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const find = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`)
  const click = (id: string) => act(async () => find(id)!.click())
  const projects = Promise.withResolvers<unknown>()
  const roster = Promise.withResolvers<unknown>()
  const team = (id: string, name: string) => {
    const leader = { kind: 'agent', id, name, responsibility: 'Edit' }
    return {
      id: '52',
      workspace_id: '7',
      name: 'Editors',
      leader,
      members: [leader],
    }
  }
  const previous = team('15', 'Previous lead')
  const current = team('16', 'Current lead')
  const list = vi.fn().mockResolvedValue({
    agents: [
      {
        id: 'catalog',
        team_id: 15,
        name: previous.leader.name,
        owner_type: 'user',
        owner_id: '7',
        status: 'unchecked',
        location: 'cloud',
      },
    ],
  })
  const listIssueGroups = vi.fn(async (projectId?: string, groupId?: number) => {
    if (!groupId) return [{ ...previous, members: [] }]
    return projectId ? roster.promise : [current]
  })
  const collaborationApi = {
    taskBindings: { list: async () => [] },
    resources: { list, listIssueGroups },
  } as unknown as NonNullable<Parameters<typeof IndependentIssueDialog>[0]['collaborationApi']>
  const api = {
    ...createPersonalIssuesApi({
      get: vi.fn(),
      post: vi.fn(),
      patch: vi.fn(),
      delete: vi.fn(),
    }),
    projects: vi.fn().mockReturnValue(projects.promise),
  }
  try {
    await act(async () => {
      root.render(
        <IndependentIssueDialog
          api={api}
          collaborationApi={collaborationApi}
          issueId={null}
          userId={7}
          initialProjectId="41"
          presentation="embedded"
          renderExecutionSettings={(_, __, resource) => resource && <span>{resource.team_id}</span>}
          onClose={() => {}}
          onSaved={() => {}}
          saveAttachment={async () => {}}
        />
      )
    })
    expect(find('independent-issue-search-people')).toBeNull()
    await click('independent-issue-add-collaborator')
    await click('issue-participant-tab-agent')
    expect(find('issue-participant-tab-group')).toBeNull()
    expect(list).not.toHaveBeenCalled()
    expect(listIssueGroups).not.toHaveBeenCalled()
    await act(async () =>
      projects.resolve({
        items: [
          {
            id: '41',
            name: 'Release',
            task_provider: 'backend',
            access_role: 'Developer',
          },
        ],
      })
    )
    expect(listIssueGroups).toHaveBeenCalledExactlyOnceWith('41', undefined)
    expect(find('issue-participant-invite-group:52')?.textContent).toContain(previous.leader.name)
    expect(find('issue-participant-invite-agent:15')).toBeNull()
    await click('issue-participant-invite-group:52')
    await click('independent-issue-add-collaborator')
    expect(find('independent-issue-remove-collaborator-group:52')).not.toBeNull()
    await click('independent-issue-add-collaborator')
    await click('issue-participant-assignee-group:52')
    expect(find('independent-issue-delegation-runtime')).toBeNull()
    await click('independent-issue-project')
    await click('independent-issue-project-option-empty')
    await act(async () => roster.resolve([previous]))
    expect(listIssueGroups).toHaveBeenCalledTimes(3)
    expect(listIssueGroups).toHaveBeenLastCalledWith(undefined, 52)
    expect(find('independent-issue-delegation-crew')?.textContent).toContain(current.leader.name)
    expect(find('independent-issue-delegation-runtime')?.textContent).toContain(current.leader.id)
    expect(host.textContent).not.toContain(previous.leader.name)
  } finally {
    await act(async () => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})

it('preserves results across a server upgrade, confirms a new recipient and retries a lost reply safely', async () => {
  const issue = {
    id: 'shared-review',
    status: 'pending',
    metadata: {
      resource_participants: [{ kind: 'agent', id: 21, team_id: 21, name: 'Review' }],
    },
  } as IndependentIssue
  const post = vi.fn().mockRejectedValueOnce(new Error('Response lost')).mockResolvedValue({
    status: 'completed',
    instance_id: 'new',
    run_id: 'work',
    previous_receipt_id: 'old',
    output: 'Done',
  })
  let upgraded = false
  let bindingError: number | undefined
  const api = createPersonalIssuesApi({
    get: vi.fn(async path => {
      if (path.endsWith('/runs/old?history=true'))
        return {
          status: 'completed',
          instance_id: 'retired',
          run_id: 'old',
          output: 'Prior answer',
        }
      if (path.endsWith('/runs?history=true'))
        return upgraded
          ? { status: 'completed', instance_id: 'retired', run_id: 'old', output: 'Prior answer' }
          : { status: 'completed', run_id: 'once', output: 'One-time answer' }
      if (!path.endsWith('/binding')) throw new Error('Unknown request')
      if (bindingError) throw Object.assign(new Error('Private details'), { status: bindingError })
      if (!upgraded) return { binding: null }
      return {
        instance: { namespace: 'reviewers', owner_id: '7', instance_id: 'new' },
        offered_device: { name: 'Shared computer', grant_id: '17' },
        offered_model: { name: 'Shared model', grant_id: '22' },
      }
    }),
    post,
    patch: vi.fn(),
    delete: vi.fn(),
  })
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const find = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`)
  const click = (id: string) => act(async () => find(id)!.click())
  try {
    await act(async () => {
      root.render(
        <IssueAgentConversation
          issue={issue}
          locale="en"
          api={api}
          host={{ models: { renderDialog: () => null }, devices: async () => [] }}
        />
      )
    })
    await click('issue-contact-agent-21')
    expect(container.textContent).toContain('One-time answer')
    expect(container.textContent).toContain('This server does not support ongoing collaboration')
    expect(container.textContent).not.toContain('This agent is not accepting')
    expect(find('issue-agent-message')).toBeNull()
    for (const [status, feedback] of [
      [403, 'You do not have permission'],
      [404, 'Check your access and server version'],
      [503, 'Check your connection'],
    ] as const) {
      bindingError = status
      await click('issue-agent-reload')
      expect(container.textContent).toContain(feedback)
      expect(container.textContent).not.toContain('Private details')
      expect(container.textContent).toContain('One-time answer')
      expect(find('issue-agent-message')).toBeNull()
    }
    bindingError = undefined
    upgraded = true
    await click('issue-agent-reload')
    expect(post).not.toHaveBeenCalled()
    expect(container.textContent).toContain('Prior answer')
    expect(find('issue-agent-message')).toBeNull()
    await click('issue-agent-confirm-recipient')
    const input = find('issue-agent-message') as HTMLTextAreaElement
    expect(input.value).toBe('')
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
        input,
        'New request'
      )
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await click('issue-agent-send')
    expect(input.value).toBe('New request')
    await click('issue-agent-send')
    expect(container.textContent).toContain('Done')
    expect(input.value).toBe('')
    const body = post.mock.calls[0][1]
    expect(body).toEqual({
      instance_id: 'new',
      message: 'New request',
      request_id: expect.any(String),
      device_grant_id: '17',
      model_grant_id: '22',
    })
    expect(post.mock.calls[1][1]).toEqual(body)
    await click('issue-agent-previous')
    expect(find('issue-agent-result')?.textContent).toContain('Prior answer')
    expect(find('issue-agent-result')?.textContent).not.toContain('Done')
    await click('issue-agent-latest')
    expect(find('issue-agent-result')?.textContent).toContain('Done')
    expect(post).toHaveBeenCalledTimes(2)
  } finally {
    await act(async () => root.unmount())
    container.remove()
  }
})
