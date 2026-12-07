import { useState } from 'react'
import type { Meta, StoryObj } from '@storybook/react-vite'
import type { ProjectChatMessage } from '@wegent/chat-core'
import {
  IssueActivityFeed,
  IssueActivityThread,
  IssueChatMessage,
  IssueMainCommentComposer,
  SharedIssueDetailEditor,
  createCollaborationTranslator,
  groupIssueTimelineThreads,
  issueActivityTimeline,
  saveBrowserIssueAttachment,
  type CollaborationAttachment,
  type CollaborationMember,
  type CollaborationTranslate,
  type SharedEditorIssue,
  type SharedEditorProject,
  type SharedIssueDetailDeliveryDetail,
  type SharedIssueDetailExtensions,
  type SharedIssueDetailTaskBinding,
  type SharedIssueDetailPort,
} from '@wegent/collaboration'
import { useTranslation } from '@/hooks/useTranslation'
import { TaskDescriptionEditor } from '@/features/todo/TaskDescriptionEditor'
import { IssueTimelineActions } from '@/features/todo/IssueTimelineActions'
import { IssueActivityTools } from '@wegent/collaboration/issue-detail/IssueActivityTools'
import {
  IssueDiscussionControls,
  IssueDiscussionHistory,
} from '@/features/todo/IssueDiscussionControls'
import { issueDiscussion, type DiscussionFilter } from '@/features/todo/issueDiscussion'
import { issueReplyCopy } from '@/features/todo/issueReplyCopy'

const date = '2026-11-12T08:00:00Z'
const title = '验收桌面客户端 Beta'
const issue: SharedEditorIssue = {
  id: 'REL-18',
  cloud_project_id: 'release',
  sequence_number: 18,
  parent_id: null,
  milestone_id: 'beta',
  created_by_user_id: 1,
  created_by_user_name: 'Lin',
  assignee_user_id: 1,
  assignee_name: 'Lin',
  assignment_history: [
    {
      by_user_id: 2,
      by_user_name: 'Alex',
      to_type: 'user',
      to_id: '1',
      to_name: 'Lin',
      action: 'assign',
      at: date,
    },
  ],
  title,
  description: `# ${title}

验证从看板打开事项的阅读和编辑体验。重点检查长描述、子事项与讨论。

## 验收范围

- 在窄窗口验证事项内容与讨论的阅读顺序。
- 切换显示主题后检查编辑入口和键盘焦点。
- 确认已保存的描述可以重新打开。

如有问题，请在动态中记录出现问题的窗口尺寸和操作步骤。`,
  status: 'in_progress',
  status_history: [
    {
      from_status: 'pending',
      to_status: 'in_progress',
      by_user_id: 1,
      trigger: 'manual',
      at: new Date(Date.now() - 6 * 60 * 1000).toISOString(),
    },
  ],
  priority: 'high',
  start_at: '2026-11-05T08:00:00Z',
  due_at: date,
  tags: ['发布验收', '桌面端', 'Beta'],
  sort_order: 0,
  version: 1,
  created_at: date,
  updated_at: date,
  completed_at: null,
}

const project: SharedEditorProject = {
  id: 'release',
  public_id: 'release',
  project_key: 'REL',
  name: '桌面客户端发布',
  description: '',
  project_store: 'local',
  task_provider: 'local',
  provider_config: {},
  created_by_user_id: 1,
  current_user_id: 1,
  access_role: 'Owner',
  status: 'active',
  tags: issue.tags,
  version: 1,
  created_at: date,
  updated_at: date,
}

const children = [
  {
    ...issue,
    id: 'REL-19',
    sequence_number: 19,
    parent_id: issue.id,
    title: '复核发布说明',
    status: 'completed',
  },
  { ...issue, id: 'REL-20', sequence_number: 20, parent_id: issue.id, title: '检查窄窗口布局' },
]

const members: CollaborationMember[] = [
  { id: 1, user_id: 1, user_name: 'Lin', email: null, role: 'Owner' },
  { id: 2, user_id: 2, user_name: 'Alex', email: null, role: 'Developer' },
]

const task: SharedIssueDetailTaskBinding = {
  id: 'acceptance-task',
  cloud_project_id: project.id,
  loop_item_id: issue.id,
  task_user_id: 1,
  device_id: 'desktop',
  task_id: 'preview-task',
  task_title: '检查窄窗口与键盘操作',
  backend_task_id: null,
  linked_at: date,
}

const delivery: SharedIssueDetailDeliveryDetail = {
  id: 'beta-notes',
  loop_item_id: issue.id,
  title: '桌面端 Beta 验收记录',
  status: 'delivered',
  markdown: '已复核发布说明与桌面端主要使用路径。',
  chat: null,
  assets: [],
  fulfillments: [],
  created_by_user_id: 2,
  created_at: date,
  delivered_at: date,
}

function createStoryPort(items: SharedEditorIssue[], populated: boolean): SharedIssueDetailPort {
  const issues = new Map(items.map(item => [item.id, item]))
  const files = new Map<string, { attachment: CollaborationAttachment; file: File }>()
  const empty = async () => []
  const unavailable = async () => {
    throw new Error('This action is unavailable in the preview')
  }
  function getIssue(id: string) {
    const item = issues.get(id)
    if (!item) throw new Error('Unknown issue')
    return item
  }
  function readFile(id: string) {
    const entry = files.get(id)
    if (!entry) throw new Error('Unknown attachment')
    return entry.file
  }
  return {
    milestones: {
      getCacheScope: () => issues,
      list: async () => [
        {
          id: 'beta',
          project_id: project.id,
          title: 'Beta 发布',
          description: '',
          state: 'open',
          due_on: date,
          version: 1,
          open_issues: 2,
          closed_issues: 1,
        },
      ],
      create: unavailable,
      update: unavailable,
      remove: unavailable,
    },
    issues: {
      get: async id => getIssue(id),
      create: async (_projectId, fields) => {
        const sequence = 18 + issues.size
        const next = {
          ...issue,
          id: `REL-${sequence}`,
          sequence_number: sequence,
          parent_id: fields.parent_id ?? null,
          title: fields.title,
          description: fields.description ?? '',
          assignee_user_id: fields.assignee_user_id ?? null,
          assignee_name: null,
          tags: fields.tags ?? [],
          status: fields.status ?? 'inbox',
          priority: fields.priority ?? 'none',
          due_at: fields.due_at ?? null,
        }
        issues.set(next.id, next)
        return next
      },
      update: async (id, fields) => {
        const current = getIssue(id)
        const next = { ...current, ...fields, version: current.version + 1 }
        issues.set(id, next)
        return next
      },
    },
    attachments: {
      list: async issueId =>
        [...files.values()]
          .map(entry => entry.attachment)
          .filter(row => row.loop_item_id === issueId),
      upload: async (issueId, file) => {
        const id = crypto.randomUUID()
        const attachment = {
          id,
          loop_item_id: issueId,
          display_name: file.name,
          content_type: file.type || null,
          size_bytes: file.size,
          created_by_user_id: 1,
          created_at: date,
          markdown_url: `wegent://attachments/${id}`,
        }
        files.set(id, { attachment, file })
        return attachment
      },
      read: async id => readFile(id),
      download: async (id, name) => saveBrowserIssueAttachment(readFile(id), name),
      remove: async id => {
        files.delete(id)
      },
    },
    collaborators: {
      list: async issueId =>
        populated && issueId === issue.id
          ? members.map(member => ({
              id: String(member.id),
              loop_item_id: issueId,
              user_id: member.user_id,
              user_name: member.user_name,
              email: member.email,
              source: 'manual',
              added_by_user_id: 1,
              created_at: date,
            }))
          : [],
      add: unavailable,
      remove: unavailable,
      canEdit: false,
    },
    taskBindings: { list: async issueId => (populated && issueId === issue.id ? [task] : []) },
    members: { list: async () => members },
    agents: { list: empty },
    collaborationGroups: { list: empty },
    deliveries: {
      list: async issueId => (populated && issueId === issue.id ? [delivery] : []),
      get: async id => {
        if (id !== delivery.id) throw new Error('Unknown delivery')
        return delivery
      },
    },
  }
}

function previewComment(
  sequenceNumber: number,
  name: string,
  content: string,
  createdAt: string,
  rootMessageId?: string,
  agent = false
): ProjectChatMessage {
  return {
    sequenceNumber,
    messageId: String(sequenceNumber),
    projectId: project.id,
    sender: { id: name, name, type: agent ? 'agent' : 'user' },
    type: 'text',
    content,
    metadata: {},
    createdAt,
    updatedAt: createdAt,
    status: 'completed',
    rootMessageId,
    replyToMessageId: rootMessageId,
  }
}

const previewDiscussion = [
  previewComment(1, 'Alex', '发布说明已复核，可以继续检查窄窗口。', '2026-11-12T08:18:00Z'),
  previewComment(2, 'Lin', '收到。我在双列和单列都测一遍。', '2026-11-12T08:22:00Z', '1'),
  {
    ...previewComment(5, 'Alex', '@Lin 这个边界也请一起验证。', '2026-11-12T08:24:00Z', '1'),
    metadata: { mentions: [{ type: 'user', id: 'Lin', label: 'Lin' }] },
  },
  previewComment(
    3,
    'Lin',
    '400 px 的窗口里，属性和讨论要都能自然换行。\n\n操作顺序可以从看板打开事项开始，先编辑描述和保存，再打开标签和日期，最后提交一条讨论。切到宽窗口后，检查未提交的内容是否还在，键盘焦点是否跟着当前输入。\n\n出现问题时，请记录窗口宽度、使用的主题和当时所在的区域，便于复现。',
    '2026-11-12T08:34:00Z'
  ),
  previewComment(
    4,
    '发布助理',
    '已整理桌面端验收记录，交付中可以查看。',
    '2026-11-12T08:47:00Z',
    undefined,
    true
  ),
]

function Discussion({
  editable,
  populated,
  pendingApproval,
  t,
}: {
  editable: boolean
  populated: boolean
  pendingApproval: boolean
  t: CollaborationTranslate
}) {
  const { t: translate } = useTranslation()
  const [draft, setDraft] = useState('')
  const [reply, setReply] = useState<{ id: string; body: string } | null>(null)
  const [messages, setMessages] = useState(() => (populated ? previewDiscussion : []))
  const [filter, setFilter] = useState<DiscussionFilter>('all')
  const [author, setAuthor] = useState('all')
  const [waiting, setWaiting] = useState(pendingApproval)
  const threads = groupIssueTimelineThreads(messages)
  const history = issueActivityTimeline({
    cards: threads,
    enabled: true,
    createdAt: date,
    statusHistory: issue.status_history ?? [],
    assignmentHistory: issue.assignment_history ?? [],
  })
  const discussion = issueDiscussion(history, 2, new Set(['Lin']), filter, author)
  return (
    <IssueActivityFeed
      testId="storybook-issue-activity"
      listTestId="storybook-issue-comments"
      translate={t}
      heading={t('activity.issue_discussion')}
      count={discussion.comments.length}
      countSummary={
        <span className="task-detail-discussion-count">
          {discussion.threadCount}
          {discussion.unreadMessageIds.size ? (
            <span>
              {' '}
              ·{' '}
              {t('activity.issue_discussion_unread_count', undefined, {
                count: discussion.unreadMessageIds.size,
              })}
            </span>
          ) : null}
        </span>
      }
      tools={
        <div className="task-detail-discussion-tools">
          <IssueDiscussionControls
            authors={discussion.authors}
            author={author}
            filter={filter}
            mentionCount={discussion.mentionedMessageIds.size}
            onAuthorChange={setAuthor}
            onFilterChange={setFilter}
            translate={t}
          />
          {waiting ? (
            <IssueActivityTools
              task={{
                id: issue.id,
                status: issue.status,
                execution_state: 'waiting_approval',
                execution_note: 'pnpm test',
              }}
              canApprove={editable}
              running={false}
              translate={t}
              copyText={value => navigator.clipboard.writeText(value)}
              onApprove={() => setWaiting(false)}
              onReject={() => setWaiting(false)}
            />
          ) : null}
        </div>
      }
      afterList={
        <IssueDiscussionHistory
          history={discussion.history}
          creator="Lin"
          memberName={id => members.find(member => member.user_id === id)?.user_name ?? null}
          translate={t}
        />
      }
      loading={false}
      emptyDescription={t('activity.task_activity_empty_without_ai')}
      composer={
        editable ? (
          <div id="issue-reply-composer" data-testid={reply ? 'issue-reply-composer' : undefined}>
            {reply ? (
              <div className="task-detail-comment-reply-context-row">
                <span>
                  {translate(issueReplyCopy.discussion.label, {
                    name: threads.find(thread => thread.root.messageId === reply.id)?.root.sender
                      .name,
                  })}
                </span>
              </div>
            ) : null}
            <IssueMainCommentComposer
              value={reply?.body ?? draft}
              onChange={body => (reply ? setReply({ ...reply, body }) : setDraft(body))}
              onSubmit={body => {
                setMessages(current => [
                  ...current,
                  previewComment(
                    Math.max(0, ...current.map(message => message.sequenceNumber)) + 1,
                    'Lin',
                    body,
                    new Date().toISOString(),
                    reply?.id
                  ),
                ])
                if (reply) setReply(null)
                else setDraft('')
              }}
              disabled={false}
              sending={false}
              uploading={false}
              translate={t}
              labels={{
                placeholder: reply
                  ? translate(issueReplyCopy.discussion.placeholder)
                  : t('todo.comment_placeholder'),
                send: t('todo.send_message'),
                attach: t('todo.attach_file'),
                settings: t('todo.execution_settings'),
              }}
            />
          </div>
        ) : null
      }
    >
      {discussion.comments.map(({ card: thread }) => (
        <IssueActivityThread
          key={thread.root.messageId}
          thread={thread}
          variant="timeline"
          replySummary={{
            translate: t,
            unreadIds: discussion.unreadMessageIds,
            revealId: reply?.id,
          }}
          renderMessage={message => (
            <IssueChatMessage
              key={message.messageId}
              message={message}
              translate={t}
              compact
              plain
              showInlineExecutionStatus
              mine={message.sender.id === 'Lin'}
              discussion={{
                unread: discussion.unreadMessageIds.has(message.messageId),
                mentioned: discussion.mentionedMessageIds.has(message.messageId),
              }}
              onOpenUrl={() => {}}
              allowBackendExecutionFallback={false}
            />
          )}
          composer={
            editable ? (
              <IssueTimelineActions
                rootId={thread.root.messageId}
                reply={{
                  label: translate('workbench.task_activity_reply_discussion'),
                  active: reply?.id === thread.root.messageId,
                  onClick: () =>
                    setReply(current =>
                      current?.id === thread.root.messageId
                        ? null
                        : { id: thread.root.messageId, body: '' }
                    ),
                }}
              />
            ) : null
          }
        />
      ))}
    </IssueActivityFeed>
  )
}

function Example({
  editable = true,
  empty = false,
  pendingApproval = false,
}: {
  editable?: boolean
  empty?: boolean
  pendingApproval?: boolean
}) {
  const { i18n } = useTranslation()
  const t = createCollaborationTranslator(i18n.language === 'en' ? 'en' : 'zh-CN')
  const [items, setItems] = useState(() => (empty ? [issue] : [issue, ...children]))
  const [port] = useState(() => createStoryPort(items, !empty))
  const [itemId, setItemId] = useState(issue.id)
  const [addingChild, setAddingChild] = useState(false)
  const item = items.find(candidate => candidate.id === itemId) ?? issue
  const renderDescriptionEditor: SharedIssueDetailExtensions['renderDescriptionEditor'] = ({
    editable: editing,
    ...context
  }) => (
    <TaskDescriptionEditor
      {...context}
      ariaLabel={t('todo.issue_description')}
      disabled={!editing}
    />
  )
  return (
    <div className="mx-auto h-[calc(100dvh-2.5rem)] max-w-[1180px]">
      <SharedIssueDetailEditor
        mode="edit"
        port={port}
        item={item}
        project={project}
        allItems={items}
        deviceNamesById={{ desktop: '桌面客户端' }}
        taskExecutionStates={{ [task.id]: { status: 'succeeded' } }}
        onOpenRelatedIssue={related => setItemId(related.id)}
        onUpdated={updated =>
          setItems(current => current.map(row => (row.id === updated.id ? updated : row)))
        }
        onAddChild={() => setAddingChild(true)}
        onClose={() => setItemId(issue.id)}
        editable={editable}
        workspacePanelFill
        readFirst
        showPanelControls={false}
        presentation="workspace-panel"
        translate={t}
        extensions={{
          renderDescriptionEditor,
          renderActivity: () => (
            <Discussion
              key={item.id}
              editable={editable}
              populated={!empty && item.id === issue.id}
              pendingApproval={pendingApproval && item.id === issue.id}
              t={t}
            />
          ),
        }}
      />
      {addingChild ? (
        <SharedIssueDetailEditor
          mode="create"
          port={port}
          project={project}
          allItems={items}
          initialParent={item}
          initialStatus="inbox"
          onClose={() => setAddingChild(false)}
          onCreated={created => {
            setItems(current => [...current, created])
            setAddingChild(false)
          }}
          translate={t}
          extensions={{ renderDescriptionEditor }}
        />
      ) : null}
    </div>
  )
}

const meta = { title: 'Business/IssueDetail', component: Example } satisfies Meta<typeof Example>
export default meta
type Story = StoryObj<typeof meta>

export const Responsive: Story = {}
export const PendingApproval: Story = { args: { pendingApproval: true } }
export const Empty: Story = { args: { empty: true } }
export const ReadOnly: Story = { args: { editable: false } }
