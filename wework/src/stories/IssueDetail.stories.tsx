import { useState } from 'react'
import type { Meta, StoryObj } from '@storybook/react-vite'
import {
  IssueActivityFeed,
  IssueActivityMessage,
  IssueMainCommentComposer,
  SharedIssueDetailEditor,
  createCollaborationTranslator,
  saveBrowserIssueAttachment,
  type CollaborationAttachment,
  type CollaborationMember,
  type CollaborationTranslate,
  type SharedEditorIssue,
  type SharedEditorProject,
  type SharedIssueDetailExtensions,
  type SharedIssueDetailPort,
} from '@wegent/collaboration'
import { useTranslation } from '@/hooks/useTranslation'
import { TaskDescriptionEditor } from '@/features/todo/TaskDescriptionEditor'

const date = '2026-11-12T08:00:00Z'
const title = '验收桌面客户端 Beta'
const issue: SharedEditorIssue = {
  id: 'REL-18',
  cloud_project_id: 'release',
  sequence_number: 18,
  parent_id: null,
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
  priority: 'high',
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
  { ...issue, id: 'REL-19', parent_id: issue.id, title: '复核发布说明', status: 'completed' },
  { ...issue, id: 'REL-20', parent_id: issue.id, title: '检查窄窗口布局' },
]

const members: CollaborationMember[] = [
  { id: 1, user_id: 1, user_name: 'Lin', email: null, role: 'Owner' },
  { id: 2, user_id: 2, user_name: 'Alex', email: null, role: 'Developer' },
]

function createStoryPort(items: SharedEditorIssue[]): SharedIssueDetailPort {
  const issues = new Map(items.map(item => [item.id, item]))
  const files = new Map<string, { attachment: CollaborationAttachment; file: File }>()
  const empty = async () => []
  const unavailable = async () => {
    throw new Error('This preview has no directory or delivery service')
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
    collaborators: { list: empty, add: unavailable, remove: unavailable, canEdit: false },
    taskBindings: { list: empty },
    members: { list: async () => members },
    agents: { list: empty },
    collaborationGroups: { list: empty },
    deliveries: { list: empty, get: unavailable },
  }
}

function Discussion({ editable, t }: { editable: boolean; t: CollaborationTranslate }) {
  const [draft, setDraft] = useState('')
  const [comments, setComments] = useState([
    { id: 0, author: 'Alex', body: '发布说明已复核，可以继续检查窄窗口。' },
  ])
  return (
    <IssueActivityFeed
      testId="storybook-issue-activity"
      listTestId="storybook-issue-comments"
      translate={t}
      count={comments.length}
      loading={false}
      emptyDescription=""
      composer={
        editable ? (
          <IssueMainCommentComposer
            value={draft}
            onChange={setDraft}
            onSubmit={body => {
              setComments(current => [...current, { id: current.length, author: 'Lin', body }])
              setDraft('')
            }}
            disabled={false}
            sending={false}
            uploading={false}
            translate={t}
            labels={{
              placeholder: t('todo.comment_placeholder'),
              send: t('todo.send_message'),
              attach: t('todo.attach_file'),
              settings: t('todo.execution_settings'),
            }}
          />
        ) : null
      }
    >
      {comments.map(comment => (
        <IssueActivityMessage key={comment.id} author={comment.author} createdAt={date}>
          {comment.body}
        </IssueActivityMessage>
      ))}
    </IssueActivityFeed>
  )
}

function Example({ editable = true, empty = false }: { editable?: boolean; empty?: boolean }) {
  const { i18n } = useTranslation()
  const t = createCollaborationTranslator(i18n.language === 'en' ? 'en' : 'zh-CN')
  const [items, setItems] = useState(() => (empty ? [issue] : [issue, ...children]))
  const [port] = useState(() => createStoryPort(items))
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
    <div className="mx-auto h-[calc(100dvh-2.5rem)] max-w-5xl">
      <SharedIssueDetailEditor
        mode="edit"
        port={port}
        item={item}
        project={project}
        allItems={items}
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
          renderActivity: () => <Discussion key={item.id} editable={editable} t={t} />,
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
export const Empty: Story = { args: { empty: true } }
export const ReadOnly: Story = { args: { editable: false } }
