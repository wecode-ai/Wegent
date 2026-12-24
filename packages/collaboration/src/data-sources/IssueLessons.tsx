import { useMemo, useState } from 'react'
import { advice } from './advice'
import type { CollaborationIssue, CollaborationProject } from '../types'
import type { WorkspaceProjectAgent, SharedWorkspaceApi } from '../ports/SharedWorkspaceApi'
import { useIssueHost } from '../project-workbench/IssueWorkbenchLinks'
import { Button } from '../markdown/Button'
import { SelectField } from '../controls/SelectField'
import { TextField } from '../controls/TextField'
import { Textarea } from '../controls/Textarea'
import { canManageBackendSources } from './types'

export function IssueLessons({
  issue,
  project,
}: {
  issue: CollaborationIssue
  project: CollaborationProject
}) {
  const host = useIssueHost(String(project.id))
  const api = host?.scope.api
  if (
    !host ||
    !api?.dataSources ||
    !canManageBackendSources(project) ||
    issue.status !== 'completed' ||
    !issue.human_requests?.length
  )
    return null
  return (
    <Lessons
      key={host.id + ':' + issue.id}
      items={issue.human_requests}
      agents={api.agents}
      library={api.lessonLibrary}
      projectId={String(project.id)}
      zh={host.scope.locale !== 'en'}
    />
  )
}
function Lessons({
  zh,
  items,
  agents,
  library,
  projectId,
}: {
  zh: boolean
  items: NonNullable<CollaborationIssue['human_requests']>
  library: SharedWorkspaceApi['lessonLibrary']
  agents: SharedWorkspaceApi['agents']
  projectId: string
}) {
  const [suggestion, setSuggestion] = useState('')
  const [choices, setChoices] = useState<WorkspaceProjectAgent[]>()
  const [id, setId] = useState('')
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const [books, setBooks] = useState<{ id: number; name: string }[]>()
  const [more, setMore] = useState(false)
  const [target, setTarget] = useState('')
  const [title, setTitle] = useState(zh ? '协作流程改进建议' : 'Collaboration lessons')
  const book = books?.find(item => String(item.id) === target)
  function clearTargets() {
    setChoices(undefined)
    setBooks(undefined)
    setTarget('')
    setMessage('')
  }
  async function chooseLibrary(offset = 0) {
    if (!library) return
    setBusy(true)
    setMessage('')
    try {
      const page = await library.list(offset)
      setChoices(undefined)
      setBooks(prev => (offset ? [...(prev ?? []), ...page.items] : page.items))
      setMore(page.has_more)
      if (!page.items.length && !offset)
        setMessage(zh ? '没有可用知识库' : 'No knowledge bases available')
    } catch {
      setMessage(zh ? '读取知识库失败' : 'Could not load knowledge bases')
    } finally {
      setBusy(false)
    }
  }
  async function publish() {
    if (!book || !library) return
    setBusy(true)
    try {
      await library.publish(book.id, title.trim(), suggestion.trim())
      clearTargets()
      setSuggestion('')
      setMessage(zh ? '已提交知识库文档' : 'Knowledge document submitted')
    } catch {
      clearTargets()
      setMessage(
        zh
          ? '未确认写入，请核对权限和知识库文档。'
          : 'Write unconfirmed. Check permissions and documents.'
      )
    } finally {
      setBusy(false)
    }
  }
  const agent = choices?.find(a => a.id === id)
  async function review() {
    setBusy(true)
    setMessage('')
    try {
      if (!agent) {
        clearTargets()
        const list = (await agents.list(projectId, { forceRefresh: true })).filter(
          a =>
            a.canEdit !== false &&
            typeof a.version === 'number' &&
            typeof a.systemPrompt === 'string'
        )
        setChoices(list)
        setId(list[0]?.id ?? '')
        if (!list.length) setMessage(zh ? '没有可编辑的智能体' : 'No editable agents')
      } else {
        const addition = suggestion.trim()
        if (!agent.systemPrompt?.includes(addition))
          await agents.update(projectId, id, {
            version: agent.version,
            systemPrompt: [agent.systemPrompt, addition].filter(Boolean).join('\n\n'),
          })
        setChoices(undefined)
        setSuggestion('')
        setMessage(zh ? '提示词已确认' : 'Prompt confirmed')
      }
    } catch {
      setChoices(undefined)
      setMessage(
        zh ? '操作失败，请重新读取并确认版本。' : 'Check access and review the latest version.'
      )
    } finally {
      setBusy(false)
    }
  }
  const generated = useMemo(() => advice(items, zh), [items, zh])
  if (!generated) return null
  return (
    <div className="space-y-2">
      {!suggestion ? (
        <Button
          variant="outline"
          data-testid="lesson-create"
          onClick={() => setSuggestion(generated)}
        >
          {zh ? '根据人工协作记录生成脱敏建议' : 'Draft de-identified lessons'}
        </Button>
      ) : (
        <>
          <Textarea
            data-testid="lesson-text"
            rows={5}
            disabled={busy}
            value={suggestion}
            onChange={e => {
              setSuggestion(e.target.value)
              clearTargets()
            }}
          />
          {library && !books?.length && (
            <Button
              data-testid="lesson-library-list"
              variant="outline"
              disabled={busy || !suggestion.trim()}
              onClick={() => void chooseLibrary()}
            >
              {zh ? '选择知识库并预览' : 'Select knowledge base and preview'}
            </Button>
          )}
          {!!books?.length && (
            <>
              <SelectField
                testId="lesson-library"
                accessibleLabel={zh ? '目标知识库' : 'Knowledge base'}
                disabled={busy}
                value={target}
                onChange={setTarget}
                options={books.map(b => ({
                  value: String(b.id),
                  label: b.name + ' · ' + b.id,
                }))}
              />
              {more && (
                <Button
                  data-testid="lesson-library-more"
                  disabled={busy}
                  onClick={() => void chooseLibrary(books.length)}
                >
                  {zh ? '加载更多' : 'Load more'}
                </Button>
              )}
              <label>
                {zh ? '文档标题' : 'Document title'}
                <TextField
                  data-testid="lesson-title"
                  value={title}
                  disabled={busy}
                  onChange={e => setTitle(e.target.value)}
                />
              </label>
              {book && (
                <>
                  <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words">
                    {book.name} · {title.trim()}
                    {'\n\n'}
                    {suggestion.trim()}
                  </pre>
                  <Button
                    disabled={busy || !title.trim() || !suggestion.trim()}
                    data-testid="lesson-publish"
                    onClick={() => void publish()}
                  >
                    {zh ? '确认新建知识库文档' : 'Confirm new knowledge document'}
                  </Button>
                </>
              )}
            </>
          )}
          {agent && (
            <>
              <SelectField
                testId="lesson-agent"
                disabled={busy}
                accessibleLabel={zh ? '目标智能体' : 'Target agent'}
                value={id}
                options={choices!.map(a => ({ value: a.id, label: a.name }))}
                onChange={setId}
              />
              <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words">
                {agent.systemPrompt}
                {'\n\n'}
                {suggestion}
              </pre>
            </>
          )}
          <Button
            disabled={busy || !suggestion.trim()}
            data-testid={agent ? 'lesson-confirm' : 'lesson-review'}
            onClick={() => void review()}
          >
            {agent
              ? zh
                ? '确认追加到智能体提示词'
                : 'Confirm prompt update'
              : zh
                ? '选择智能体并预览'
                : 'Select agent and preview'}
          </Button>
        </>
      )}
      {message && <p role="status">{message}</p>}
    </div>
  )
}
