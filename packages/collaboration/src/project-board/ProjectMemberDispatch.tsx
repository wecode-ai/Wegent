import { UsersRound } from 'lucide-react'
import { useMemo, useRef, useState } from 'react'
import { DialogSurface } from '../controls/DialogSurface'
import { SearchableSelect } from '../controls/SearchableSelect'
import { TextField } from '../controls/TextField'
import { Textarea } from '../controls/Textarea'
import type { CollaborationLocale } from '../i18n'
import { Button } from '../markdown/Button'
import { canAssignCollaborationIssue } from '../permissions'
import type { SharedWorkspaceProjectsApi } from '../ports/SharedWorkspaceApi'
import type { CollaborationMember } from '../types'

const copy = {
  'zh-CN': {
    title: '分派给成员',
    goal: '共同目标',
    members: '选择项目成员',
    empty: '没有匹配的可指派成员',
    hint: '创建一个父事项，每位成员各收到一个子事项。未单独填写的分工沿用共同目标。',
    confirm: '确认分派',
    cancel: '取消',
    pending: '正在分派…',
    unsupported: '服务端未接受这次分派。请检查输入和服务端版本，也可在事项中单独指派。',
    forbidden: '分派权限发生变化。请核对项目成员及权限。',
    failed: '无法确认分派结果。重试会核对原请求，请勿重复新建。',
    retry: '重试原请求',
    removeUnavailable: '移除无法指派的成员',
  },
  en: {
    title: 'Assign to members',
    goal: 'Shared goal',
    members: 'Select project members',
    empty: 'No matching eligible members',
    hint: 'Create a parent issue and one child per member. Each brief defaults to the shared goal.',
    confirm: 'Confirm assignment',
    cancel: 'Cancel',
    pending: 'Assigning…',
    unsupported:
      'The server rejected this request. Check your input and server version, or assign issues individually.',
    forbidden: 'Check project membership and assignment permissions.',
    failed:
      'Delivery is uncertain. Retry the original request to check it before creating another.',
    retry: 'Retry original request',
    removeUnavailable: 'Remove unavailable members',
  },
}

interface Props {
  projectId: string
  members: CollaborationMember[]
  locale: CollaborationLocale
  dispatch: NonNullable<SharedWorkspaceProjectsApi['createMemberDispatch']>
  onCreated(issueId: string): void
}

export function ProjectMemberDispatch(props: Props) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        aria-label={copy[props.locale].title}
        showTooltip
        data-testid="project-member-dispatch"
        onClick={() => setOpen(true)}
      >
        <UsersRound aria-hidden="true" />
      </Button>
      {open && <DispatchDialog {...props} close={() => setOpen(false)} />}
    </>
  )
}

function DispatchDialog({
  locale,
  projectId,
  members,
  dispatch,
  close,
  onCreated,
}: Props & { close(): void }) {
  const labels = copy[locale]
  const directory = useMemo(() => {
    const options = members
      .filter(
        member =>
          member.can_be_assignee !== false &&
          canAssignCollaborationIssue({
            project_store: 'backend',
            access_role: member.role,
          })
      )
      .map(member => ({
        value: String(member.user_id),
        label: member.user_name,
        description: member.email ?? undefined,
      }))
    return {
      options,
      byId: new Map(options.map(option => [option.value, option])),
    }
  }, [members])
  const [goal, setGoal] = useState('')
  const [selected, setSelected] = useState<string[]>([])
  const [briefs, setBriefs] = useState<Record<string, string>>({})
  const [error, setError] = useState<'unsupported' | 'forbidden' | 'failed'>()
  const [busy, setBusy] = useState(false)
  const [intentId] = useState(() => crypto.randomUUID())
  const dialog = useRef<HTMLDivElement>(null)
  const missing = selected.some(id => !directory.byId.has(id))
  const locked = busy || error === 'failed'
  const valid = goal.trim() && selected.length && (!missing || error === 'failed')

  async function submit() {
    if (!valid || busy) return
    setBusy(true)
    setError(undefined)
    try {
      const result = await dispatch(projectId, {
        intentId,
        goal: goal.trim(),
        confirmationState: 'confirmed',
        assignments: selected.map(id => ({
          userId: Number(id),
          brief: briefs[id]?.trim() || goal.trim(),
        })),
      })
      if (!dialog.current) return
      close()
      onCreated(result.rootIssueId)
    } catch (cause) {
      const status = (cause as { status?: number } | null)?.status
      setError(
        status === 403 ? 'forbidden' : status === 404 || status === 422 ? 'unsupported' : 'failed'
      )
    } finally {
      setBusy(false)
    }
  }

  return (
    <DialogSurface
      inline={false}
      onClose={busy ? undefined : close}
      initialFocus='[data-testid="project-dispatch-goal"]'
      render={
        <div
          className="z-modal flex w-[calc(100%-2rem)] max-w-lg flex-col rounded-2xl border border-border bg-background p-5 text-sm text-text-primary shadow-lg"
          data-testid="project-dispatch-dialog"
          aria-label={labels.title}
          aria-busy={busy}
        />
      }
    >
      <h2 className="text-heading-sm font-medium">{labels.title}</h2>
      <div ref={dialog} className="mt-3 grid min-h-0 gap-3 overflow-auto">
        <label className="grid gap-1">
          {labels.goal}
          <TextField
            data-testid="project-dispatch-goal"
            value={goal}
            disabled={locked}
            onChange={event => setGoal(event.target.value)}
          />
        </label>
        <SearchableSelect
          multiple
          testId="project-dispatch-recipients"
          value={selected}
          onChange={setSelected}
          options={directory.options}
          disabled={locked}
          accessibleLabel={labels.members}
          searchPlaceholder={labels.members}
          emptyLabel={labels.empty}
          triggerContent={labels.members}
        />
        <p className="text-text-secondary">{labels.hint}</p>
        {selected.map(id => {
          const member = directory.byId.get(id)
          if (!member) return null
          return (
            <label key={id} className="grid gap-1">
              {member.label} {member.description}
              <Textarea
                data-testid={'project-dispatch-brief-' + id}
                disabled={locked}
                value={briefs[id] ?? ''}
                placeholder={goal}
                onChange={event => setBriefs({ ...briefs, [id]: event.target.value })}
              />
            </label>
          )
        })}
        {missing && !locked && (
          <Button
            type="button"
            variant="outline"
            data-testid="project-dispatch-remove-unavailable"
            onClick={() => {
              setSelected(selected.filter(id => directory.byId.has(id)))
              setError(undefined)
            }}
          >
            {labels.removeUnavailable}
          </Button>
        )}
        {(missing || error) && (
          <p role="alert" className="text-destructive">
            {error ? labels[error] : labels.forbidden}
          </p>
        )}
      </div>
      <div className="mt-4 flex justify-end gap-2">
        <Button
          type="button"
          variant="ghost"
          data-testid="project-dispatch-cancel"
          disabled={busy}
          onClick={close}
        >
          {labels.cancel}
        </Button>
        <Button
          type="button"
          variant="primary"
          data-testid="project-dispatch-confirm"
          disabled={!valid || busy}
          onClick={submit}
        >
          {busy ? labels.pending : error === 'failed' ? labels.retry : labels.confirm}
        </Button>
      </div>
    </DialogSurface>
  )
}
