import { IssueActivityMarkdown } from './IssueActivityMarkdown'
import { Checkbox } from '../controls/Checkbox'
import { Radio, RadioGroup } from '../controls/RadioGroup'
import { Textarea } from '../controls/Textarea'
import { CollapsibleRoot, CollapsibleTrigger, CollapsiblePanel } from '../controls/Collapsible'
import { ChevronDown, ChevronUp } from 'lucide-react'
import { memo, useId, useMemo, useRef, useState, type ReactNode, type Ref } from 'react'
import { normalizeQuestions } from '../conversation/requestUserInputQuestions'
import type { IssueHumanRequest } from '../issueParticipation'
import { Button } from '../markdown/Button'

/** Keep each answer next to its question when posting a single Issue comment. */
export function issueAnswerBody(questions: readonly { question: string }[], answers: string[]) {
  return answers
    .map((answer, i) => (answers.length > 1 ? questions[i].question + '\n' + answer : answer))
    .join('\n\n')
}

export type IssueQuestion =
  | IssueHumanRequest
  | (Pick<
      IssueHumanRequest,
      | 'id'
      | 'question'
      | 'questions'
      | 'root_comment_id'
      | 'source_message_id'
      | 'recipient_user_id'
      | 'can_reply'
      | 'blocks_progress'
      | 'waiting_since'
      | 'created_at'
      | 'status'
      | 'version'
      | 'delivery_error'
    > & { coordination: true })

type Draft = Record<string, string>

type Choices = Record<string, number[]>

interface Props {
  compact?: boolean
  requests: readonly IssueQuestion[]
  viewerId?: string | number
  locale: string
  onAnswer(request: IssueQuestion, body: string): Promise<void>
  onLocate(request: IssueQuestion): void
  renderAssignment?(request: IssueQuestion): ReactNode
  getDraft?(request: IssueQuestion): Draft | undefined
  onDraftChange?(request: IssueQuestion, answers: Draft): void
  getChoices?(request: IssueQuestion): Choices | undefined
  onChoicesChange?(request: IssueQuestion, choices: Choices): void
  focusedId?: string
  focusedRef?: Ref<HTMLDivElement>
  disabled?: boolean
}

const messages = {
  zh: {
    replyTo: '回复',
    sendReply: '发送回复',
    reply: '回复讨论…',
    mine: '待我处理',
    others: '其他人处理中',
    unassigned: '待分派',
    blocked: '等待回答',
    later: '可稍后处理',
    multiple: '可多选',
    clear: '清除选择',
    custom: '直接输入回答，或补充所选方案的要求…',
    locate: '查看原评论',
    send: '提交回答',
    sending: '正在提交…',
    waiting: '已提交，等待接收',
    uncertain: '正在确认投递结果，请勿重复提交',
    rejected: '未能送达，请重新提交',
    context: '技术方案与背景',
    failed: '回答提交失败',
  },
  en: {
    replyTo: 'Reply to',
    sendReply: 'Send reply',
    reply: 'Reply to discussion…',
    mine: 'Needs my input',
    others: 'Assigned to others',
    unassigned: 'Needs assignment',
    blocked: 'Waiting for answer',
    later: 'Can wait',
    multiple: 'Select all that apply',
    clear: 'Clear selection',
    custom: 'Write an answer or add details…',
    locate: 'View comment',
    send: 'Submit answer',
    sending: 'Submitting…',
    waiting: 'Submitted, awaiting receipt',
    uncertain: 'Confirming delivery. Do not resubmit.',
    rejected: 'Delivery failed. Submit again.',
    context: 'Technical plan and context',
    failed: 'Could not submit your answer',
  },
}

function group(request: IssueQuestion, viewerId?: string | number) {
  if (request.recipient_user_id == null) return 'unassigned'
  return request.can_reply || String(request.recipient_user_id) === String(viewerId)
    ? 'mine'
    : 'others'
}

export function IssueQuestions(props: Props) {
  const { requests, locale, focusedId, focusedRef, viewerId } = props
  const t = locale.startsWith('zh') ? messages.zh : messages.en
  const groups = useMemo(() => {
    const lists: Record<ReturnType<typeof group>, IssueQuestion[]> = {
      mine: [],
      unassigned: [],
      others: [],
    }
    for (const request of requests) {
      if (request.status !== 'pending' && request.status !== 'answering') continue
      lists[group(request, viewerId)].push(request)
    }
    for (const list of Object.values(lists)) {
      list.sort(
        (a, b) =>
          Number(b.blocks_progress) - Number(a.blocks_progress) ||
          Date.parse(a.waiting_since ?? a.created_at) - Date.parse(b.waiting_since ?? b.created_at)
      )
    }
    return lists
  }, [requests, viewerId])
  const [selection, setSelection] = useState<{
    focus?: string
    id: string | null
  }>()
  const chosen = selection && selection.focus === focusedId ? selection.id : focusedId
  const active =
    chosen === null || Object.values(groups).some(list => list.some(r => r.id === chosen))
      ? chosen
      : (groups.mine[0] ?? groups.unassigned[0] ?? groups.others[0])?.id
  if (props.compact && requests.length === 1 && groups.mine.length === 1) {
    const request = groups.mine[0]!
    return <QuestionBody key={request.id} {...props} open request={request} t={t} />
  }
  return (
    <>
      {(['mine', 'unassigned', 'others'] as const).flatMap(key =>
        groups[key].length === 0
          ? []
          : [
              <h3 key={'heading-' + key} className="text-base font-semibold text-text-primary">
                {t[key]}{' '}
                <span className="rounded-md bg-muted px-2 text-sm">{groups[key].length}</span>
              </h3>,
              ...groups[key].map(request => {
                const open = active === request.id
                return (
                  <div
                    key={'question-' + request.id}
                    ref={request.id === focusedId ? focusedRef : undefined}
                    className="task-detail-human-request flex min-w-0 flex-col overflow-y-auto rounded-xl border border-border text-sm text-text-primary"
                    data-testid={`issue-human-request-${request.id}`}
                  >
                    <Button
                      type="button"
                      variant="unstyled"
                      aria-expanded={open}
                      data-testid={`issue-question-toggle-${request.id}`}
                      onClick={() =>
                        setSelection({
                          focus: focusedId,
                          id: open ? null : request.id,
                        })
                      }
                      className="flex w-full shrink-0 items-center gap-2 bg-muted/50 px-4 py-3 text-left hover:bg-muted"
                    >
                      <span className="min-w-0 flex-1 truncate font-medium">
                        {request.questions?.[0]?.header ||
                          request.question ||
                          request.questions?.[0]?.question}
                      </span>
                      <span className="text-xs text-text-secondary">
                        {request.blocks_progress ? t.blocked : t.later}
                      </span>
                      {open ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
                    </Button>
                    {open && props.renderAssignment && !('coordination' in request) && (
                      <div className="shrink-0 px-4 pt-4">{props.renderAssignment(request)}</div>
                    )}
                    <QuestionBody
                      key={String(request.recipient_user_id)}
                      {...props}
                      open={open}
                      request={request}
                      t={t}
                    />
                  </div>
                )
              }),
            ]
      )}
    </>
  )
}

const rowClass =
  'flex cursor-pointer items-start gap-3 rounded-lg border border-border px-3 py-2 hover:bg-muted has-[[data-checked]]:border-focus has-[[data-checked]]:bg-muted'
function optionText(label: string, description: string) {
  return (
    <span>
      {label}
      {description && <span className="block text-xs text-text-secondary">{description}</span>}
    </span>
  )
}

const QuestionMessage = memo(function QuestionMessage({
  context,
  question,
}: {
  context?: string | null
  question: string
}) {
  return <IssueActivityMarkdown content={context ? context + '\n\n' + question : question} />
})

function QuestionBody({
  compact,
  open,
  request,
  t,
  getDraft,
  onDraftChange,
  getChoices,
  onChoicesChange,
  onAnswer,
  onLocate,
  disabled,
}: Props & { open: boolean; request: IssueQuestion; t: typeof messages.en }) {
  const inputGroup = useId()
  const questions = useMemo(
    () =>
      normalizeQuestions(
        request.questions?.length
          ? request.questions
          : [{ id: request.id, question: request.question }]
      ),
    [request]
  )
  const [notes, setNotes] = useState<Draft>({})
  const [choices, saveChoices] = useState<Choices>(() => getChoices?.(request) ?? {})
  function setChoices(next: Choices) {
    saveChoices(next)
    onChoicesChange?.(request, next)
  }
  const [sending, setSending] = useState(false)
  const [sentVersion, setSentVersion] = useState<number>()
  const [error, setError] = useState('')
  const submitting = useRef(false)
  const waiting = request.status === 'answering' || sentVersion === request.version
  const locked =
    disabled ||
    !request.can_reply ||
    request.recipient_user_id == null ||
    waiting ||
    sending ||
    request.delivery_error === 'uncertain'
  if (!open) return null
  const draft: Draft = request.can_reply ? (getDraft?.(request) ?? notes) : {}
  const answers = questions.map(({ id, options }) =>
    [...(choices[id] ?? []).map(index => options[index]?.value), draft[id]?.trim()]
      .filter(Boolean)
      .join('\n')
  )

  async function submit() {
    if (locked || submitting.current || answers.some(answer => !answer)) return
    submitting.current = true
    setSending(true)
    setError('')
    try {
      await onAnswer(request, issueAnswerBody(questions, answers))
      setSentVersion(request.version)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t.failed)
    } finally {
      submitting.current = false
      setSending(false)
    }
  }

  const inline = compact && questions.length === 1
  const fields = (
    <div className={compact ? 'min-h-16 space-y-3' : 'min-h-16 space-y-3 overflow-y-auto p-4'}>
      {questions.map(({ id, question, options }, i) => {
        const selected = new Set(choices[id])
        const raw = request.questions?.[i]
        const multiple = raw?.multi_select === true
        return (
          <fieldset
            key={id}
            disabled={locked}
            className="min-w-0 space-y-2"
            data-testid={`request-user-input-question-${id}`}
          >
            <legend className={compact ? 'sr-only' : 'mb-2 w-full whitespace-pre-wrap font-medium'}>
              {question}{' '}
              {multiple && <span className="text-xs text-text-secondary">{t.multiple}</span>}
            </legend>
            {inline && raw?.header && (
              <p className="truncate text-xs font-normal text-text-secondary">
                {t.replyTo} {raw.header}
              </p>
            )}
            <div
              className={
                compact
                  ? 'max-h-[var(--pending-body,8rem)] space-y-2 overflow-y-auto overscroll-contain pr-2'
                  : 'space-y-2'
              }
            >
              {compact && (
                <div className="pending-message font-normal leading-relaxed">
                  <QuestionMessage context={raw?.question_context} question={question} />
                  {multiple && <span className="text-xs text-text-secondary">{t.multiple}</span>}
                </div>
              )}
              {multiple
                ? options.map(({ label, description }, index) => (
                    <label key={index} className={rowClass}>
                      <Checkbox
                        checked={selected.has(index)}
                        disabled={locked}
                        aria-label={label}
                        data-testid={`request-user-input-option-${id}-${index}`}
                        onCheckedChange={checked =>
                          setChoices({
                            ...choices,
                            [id]:
                              checked === true
                                ? [...selected, index]
                                : [...selected].filter(x => x !== index),
                          })
                        }
                      />
                      {optionText(label, description)}
                    </label>
                  ))
                : options.length > 0 && (
                    <RadioGroup
                      name={inputGroup + '-' + id}
                      aria-label={question}
                      className="space-y-2"
                      value={String(choices[id]?.[0] ?? '')}
                      onValueChange={value => {
                        if (!locked && value != null && value !== '')
                          setChoices({ ...choices, [id]: [Number(value)] })
                      }}
                    >
                      {options.map(({ label, description }, index) => (
                        <label key={index} className={rowClass}>
                          <Radio
                            value={String(index)}
                            disabled={locked}
                            aria-label={label}
                            data-testid={`request-user-input-option-${id}-${index}`}
                          />
                          {optionText(label, description)}
                        </label>
                      ))}
                    </RadioGroup>
                  )}
              {selected.size > 0 && (
                <Button
                  type="button"
                  variant="link"
                  size="sm"
                  data-testid={`issue-question-clear-${id}`}
                  onClick={() => setChoices({ ...choices, [id]: [] })}
                >
                  {t.clear}
                </Button>
              )}
              {!compact && raw?.question_context && (
                <CollapsibleRoot className="text-sm text-text-secondary">
                  <CollapsibleTrigger
                    className="cursor-pointer py-1"
                    data-testid={`issue-question-context-${id}`}
                  >
                    {t.context}
                  </CollapsibleTrigger>
                  <CollapsiblePanel className="whitespace-pre-wrap py-2">
                    {raw.question_context}
                  </CollapsiblePanel>
                </CollapsibleRoot>
              )}
            </div>
            <div
              className={
                inline
                  ? 'flex items-end gap-2 rounded-xl border border-border bg-muted/40 p-1.5 focus-within:border-focus'
                  : 'contents'
              }
            >
              <Textarea
                disabled={locked}
                rows={2}
                aria-label={question}
                value={draft[id] ?? ''}
                placeholder={inline && !options.length ? t.reply : t.custom}
                className={
                  inline
                    ? 'min-h-0 min-w-0 flex-1 resize-none border-0 bg-transparent p-1.5 font-normal shadow-none focus-visible:ring-0 md:min-h-0'
                    : 'block min-h-0 md:min-h-0 w-full resize-y rounded-lg border border-border bg-background px-3 py-2 text-sm focus:border-focus'
                }
                data-testid={`request-user-input-custom-${id}`}
                onChange={event => {
                  const next = { ...draft, [id]: event.target.value }
                  setNotes(next)
                  onDraftChange?.(request, next)
                }}
              />
              {inline && (
                <Button
                  type="button"
                  size="sm"
                  className="shrink-0 px-2.5 text-xs"
                  aria-label={sending ? t.sending : t.sendReply}
                  disabled={locked || !answers[0]}
                  data-testid="request-user-input-submit-button"
                  onClick={() => void submit()}
                >
                  {sending ? t.sending : t.sendReply}
                </Button>
              )}
            </div>
          </fieldset>
        )
      })}
    </div>
  )
  return (
    <div
      data-testid="request-user-input-card"
      className="flex min-h-0 flex-col [overflow-wrap:anywhere]"
    >
      {fields}
      {error && (
        <p role="alert" className="shrink-0 px-4 pb-3 text-error">
          {error}
        </p>
      )}
      <p role="status" className="shrink-0 px-4 pb-3 text-xs text-text-secondary empty:pb-0">
        {request.delivery_error ? t[request.delivery_error] : waiting ? t.waiting : null}
      </p>
      {!inline && (
        <div
          className={
            compact
              ? 'flex shrink-0 justify-end'
              : 'flex shrink-0 flex-wrap items-center justify-between gap-2 px-4 pb-4'
          }
        >
          {!compact && (
            <Button
              type="button"
              size="sm"
              variant="link"
              onClick={() => onLocate(request)}
              data-testid={`issue-question-locate-${request.id}`}
            >
              {t.locate}
            </Button>
          )}
          <Button
            type="button"
            size="sm"
            disabled={locked || answers.some(answer => !answer)}
            data-testid="request-user-input-submit-button"
            onClick={() => void submit()}
          >
            {sending ? t.sending : t.send}
          </Button>
        </div>
      )}
    </div>
  )
}
