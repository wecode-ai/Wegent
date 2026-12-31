import { Popover, PopoverContent, PopoverTrigger } from '../controls/Popover'
import { ChevronDown, CornerDownRight, UserRound } from 'lucide-react'
import { useContext, useRef, useState } from 'react'
import { Tooltip } from '../controls/Tooltip'
import { IssueDiscussionRowContext } from './IssueDiscussionRow'
import { SearchableSelect } from '../controls/SearchableSelect'
import { TextField } from '../controls/TextField'
import type { CollaborationTranslate } from '../i18n'
import { Button as ControlButton } from '../markdown/Button'
import type { CollaborationIssue } from '../types'
import type { CommentAssignment } from './useCommentAssignment'
import {
  ChildIssueTitleConflictError,
  ChildIssueTitleTooLongError,
  commentChildDefaultTitle,
} from './useCommentChildIssue'

/** Any visible comment can seed a child; mentions never confer authority. */
export function IssueCommentChildAction({
  body,
  messageId,
  assignment,
  onComment,
  translate: t,
}: {
  body: string
  messageId: string
  assignment: CommentAssignment
  onComment(text: string, requestId: string): Promise<void>
  translate: CollaborationTranslate
}) {
  const discussion = useContext(IssueDiscussionRowContext)
  const [open, setOpen] = useState(false)
  const [title, setTitle] = useState(() => commentChildDefaultTitle(body))
  const [target, setTarget] = useState('')
  const [form, setForm] = useState<HTMLDivElement | null>(null)
  const [busy, setBusy] = useState(false)
  const [created, setCreated] = useState(false)
  const [error, setError] = useState('')
  const progress = useRef<{
    requestId: string
    child?: CollaborationIssue
  } | null>(null)
  const trimmedTitle = title.trim()
  const submit = async () => {
    if (busy || !trimmedTitle || !assignment.createChild) return
    if (Array.from(trimmedTitle).length > 255) {
      setError(t('todo.child_issue_title_too_long'))
      return
    }
    setBusy(true)
    setError('')
    const operation = progress.current ?? { requestId: crypto.randomUUID() }
    progress.current = operation
    try {
      if (!operation.child) {
        const child = await assignment.createChild({
          body,
          title: trimmedTitle,
          target,
          sourceMessageId: messageId,
          requestId: operation.requestId,
        })
        if (child === false) return
        operation.child = child
      }
      setCreated(true)
      const child = operation.child
      const reference = `[$#${child.sequence_number} ${child.title.replaceAll('[', '').replaceAll(']', '')}](wework-issue://${encodeURIComponent(child.cloud_project_id)}/${encodeURIComponent(child.id)})`
      await onComment(
        t('todo.child_created_from_comment', undefined, { title: reference }),
        operation.requestId
      )
      progress.current = null
      setCreated(false)
      setOpen(false)
      setTarget('')
    } catch (cause) {
      if (cause instanceof ChildIssueTitleConflictError) {
        setTitle(cause.currentTitle)
        setError(t('todo.child_issue_title_conflict'))
      } else if (cause instanceof ChildIssueTitleTooLongError) {
        setError(t('todo.child_issue_title_too_long'))
      } else {
        setError(cause instanceof Error ? cause.message : String(cause))
      }
    } finally {
      setBusy(false)
    }
  }
  if (!assignment.createChild || !body.trim()) return null
  const assigneeLabel =
    assignment.options.find(option => option.value === target)?.label ?? t('todo.unassigned')
  return (
    <Popover
      open={open}
      onOpenChange={next => {
        if (busy) return
        if (next) {
          if (!progress.current) setTitle(commentChildDefaultTitle(body))
          else if (progress.current.child) setTitle(progress.current.child.title)
          setError('')
        }
        setOpen(next)
      }}
    >
      <Tooltip label={t('todo.create_child_issue')} disabled={!discussion}>
        <PopoverTrigger
          render={
            <button
              type="button"
              data-testid={`issue-comment-create-child-${messageId}`}
              aria-label={t('todo.create_child_issue')}
              className="inline-flex min-h-11 items-center gap-1 rounded-md px-2 text-xs text-text-muted hover:bg-muted hover:text-text-primary md:min-h-7"
            />
          }
        >
          <CornerDownRight aria-hidden="true" className="size-4" />
          {!discussion && t('todo.create_child_issue')}
        </PopoverTrigger>
      </Tooltip>
      <>
        <PopoverContent
          ref={setForm}
          side="bottom"
          align="end"
          collisionPadding={12}
          className="z-modal w-[22rem] max-w-[calc(100vw-2rem)] rounded-xl border border-border bg-popover p-3.5 text-text-primary shadow-lg"
          data-testid={`issue-comment-child-form-${messageId}`}
        >
          <p className="mb-2 text-xs font-medium text-text-secondary">
            {t('todo.create_child_from_comment')}
          </p>
          <TextField
            type="text"
            density="compact"
            value={title}
            disabled={busy || created}
            data-testid={`issue-comment-child-title-${messageId}`}
            aria-label={t('todo.child_issue_title_placeholder')}
            placeholder={t('todo.child_issue_title_placeholder')}
            onChange={event => setTitle(event.target.value)}
            onKeyDown={event => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                event.preventDefault()
                void submit()
              }
            }}
            className="w-full"
          />
          <blockquote className="mt-2 line-clamp-3 whitespace-pre-wrap rounded-lg border-l-2 border-border bg-muted/60 px-2.5 py-1.5 text-xs leading-relaxed text-text-secondary">
            {body}
          </blockquote>
          {error && (
            <p role="alert" className="mt-2 text-xs text-error">
              {error}
            </p>
          )}
          <div className="mt-3 flex items-center justify-between gap-2">
            <SearchableSelect
              portalContainer={form}
              testId={`issue-comment-child-assignee-${messageId}`}
              accessibleLabel={t('todo.comment_assign_to')}
              value={target}
              onChange={setTarget}
              disabled={busy || created}
              searchPlaceholder={t('todo.search_assignee')}
              emptyLabel={t('todo.no_matching_assignee')}
              appearance="composer"
              className="min-w-0 max-w-[10.5rem] rounded-lg bg-muted/60 px-2 text-xs text-text-secondary hover:bg-muted hover:text-text-primary"
              triggerContent={
                <span className="inline-flex min-w-0 items-center gap-1.5">
                  <UserRound aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-text-muted" />
                  <span className="min-w-0 truncate">{assigneeLabel}</span>
                  <ChevronDown aria-hidden="true" className="h-3 w-3 shrink-0 text-text-muted" />
                </span>
              }
              options={[{ value: '', label: t('todo.unassigned') }, ...assignment.options]}
            />
            <div className="flex shrink-0 items-center gap-1.5">
              <ControlButton
                variant="unstyled"
                type="button"
                disabled={busy}
                data-testid={`issue-comment-child-cancel-${messageId}`}
                onClick={() => setOpen(false)}
                className="min-h-11 rounded-lg px-2.5 text-xs font-medium text-text-secondary transition-colors hover:bg-muted hover:text-text-primary disabled:opacity-50 md:min-h-7"
              >
                {t('todo.cancel_action')}
              </ControlButton>
              <ControlButton
                variant="primary"
                size="sm"
                type="button"
                disabled={busy || !trimmedTitle}
                data-testid={`issue-comment-child-confirm-${messageId}`}
                onClick={() => void submit()}
                className="min-h-11 rounded-lg bg-text-primary px-3 text-xs font-medium text-background disabled:opacity-50 md:min-h-7"
              >
                {t(busy ? 'todo.saving' : 'todo.create_action')}
              </ControlButton>
            </div>
          </div>
        </PopoverContent>
      </>
    </Popover>
  )
}
