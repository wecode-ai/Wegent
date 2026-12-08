import { useTranslation } from '@/hooks/useTranslation'
import { Field, FieldLabel } from '@wegent/collaboration/controls/Field'
import { TextField } from '@wegent/collaboration/controls/TextField'
import { Button } from '@wegent/collaboration/markdown/Button'
import { Plus, X } from 'lucide-react'
import { useId, useState } from 'react'

import { readAITableMembers, type AITableMemberIdentity } from './aitableMemberIdentity'

export function AITableMemberEditor({
  value,
  multiple,
  onCancel,
  onSave,
}: {
  value: unknown
  multiple: boolean
  onCancel(): void
  onSave(value: AITableMemberIdentity[]): Promise<void>
}) {
  const { t } = useTranslation('common')
  const id = useId()
  const [members, setMembers] = useState(() => readAITableMembers(value))
  const [userId, setUserId] = useState('')
  const [corpId, setCorpId] = useState(() => {
    const identity = members[0]?.identity
    return identity && 'corpId' in identity ? identity.corpId : ''
  })
  const [saving, setSaving] = useState(false)
  const [saveFailed, setSaveFailed] = useState(false)
  const hasDraft = Boolean(userId.trim())
  const addition =
    userId.trim() && corpId.trim() ? { userId: userId.trim(), corpId: corpId.trim() } : null
  const canSave = !saving && !hasDraft && members.every(member => member.identity !== null)

  function add() {
    if (!addition) return
    const key = JSON.stringify([addition.corpId, addition.userId])
    const member = { key, identity: addition, label: addition.userId }
    setMembers(current => {
      if (!multiple) return [member]
      return current.some(
        ({ identity }) =>
          identity &&
          'userId' in identity &&
          identity.userId === addition.userId &&
          identity.corpId === addition.corpId
      )
        ? current
        : [...current, member]
    })
    setUserId('')
  }

  async function save() {
    if (!canSave) return
    setSaving(true)
    setSaveFailed(false)
    try {
      await onSave(members.flatMap(member => (member.identity ? [member.identity] : [])))
      onCancel()
    } catch {
      setSaveFailed(true)
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="w-full min-w-0 space-y-2 py-1" data-testid="aitable-member-editor">
      <div className="flex flex-wrap gap-1">
        {members.map(member => (
          <span
            key={member.key}
            className="inline-flex items-center gap-1 rounded-md bg-muted px-2 text-sm"
          >
            {member.label || t('todo.aitable_member_unknown')}
            <Button
              variant="unstyled"
              type="button"
              className="desktop-issue-inline-action"
              aria-label={t('todo.aitable_member_remove', {
                name: member.label || t('todo.aitable_member_unknown'),
              })}
              data-testid="aitable-member-remove"
              disabled={saving}
              onClick={() => setMembers(current => current.filter(row => row.key !== member.key))}
            >
              <X size={14} aria-hidden="true" />
            </Button>
          </span>
        ))}
      </div>
      <p id={id} className="text-xs text-text-secondary">
        {t('todo.aitable_member_identity_hint')}
      </p>
      <div className="grid min-w-0 gap-2 sm:grid-cols-2">
        <Field>
          <FieldLabel className="text-xs">{t('todo.aitable_member_user_id')}</FieldLabel>
          <TextField
            value={userId}
            onChange={event => setUserId(event.target.value)}
            disabled={saving}
            data-testid="aitable-member-user-id"
            aria-describedby={id}
            autoFocus
          />
        </Field>
        <Field>
          <FieldLabel className="text-xs">{t('todo.aitable_member_corp_id')}</FieldLabel>
          <TextField
            value={corpId}
            onChange={event => setCorpId(event.target.value)}
            disabled={saving}
            data-testid="aitable-member-corp-id"
          />
        </Field>
      </div>
      {saveFailed && (
        <p role="alert" className="text-xs text-destructive">
          {t('todo.aitable_save_failed')}
        </p>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={!addition || saving}
          data-testid="aitable-member-add"
          onClick={add}
        >
          <Plus size={14} aria-hidden="true" />
          {t(multiple ? 'todo.aitable_member_add' : 'todo.aitable_member_select')}
        </Button>
        <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={onCancel}>
          {t('common.cancel')}
        </Button>
        <Button
          type="button"
          variant="primary"
          size="sm"
          disabled={!canSave}
          data-testid="aitable-member-save"
          onClick={() => void save()}
        >
          {t('common.save')}
        </Button>
      </div>
    </div>
  )
}
