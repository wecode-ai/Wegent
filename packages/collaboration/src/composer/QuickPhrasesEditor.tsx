import { DeleteIconButton } from '../controls/DeleteIconButton'
import { DialogSurface } from '../controls/DialogSurface'
import type {
  QuickPhrase,
  QuickPhraseEntry,
  QuickPhraseMode,
} from '@wegent/chat-core/composer-quick-phrases'
import { ArrowDown, ArrowUp, GripVertical, Pencil, Plus } from 'lucide-react'
import { useState } from 'react'
import { Radio, RadioGroup } from '../controls/RadioGroup'
import { TextField as ControlInput } from '../controls/TextField'
import { Textarea as ControlTextarea } from '../controls/Textarea'
import type { CollaborationTranslate } from '../i18n'
import { Button as ControlButton } from '../markdown/Button'

export type QuickPhraseChangeAction = 'create' | 'update' | 'delete' | 'move'

export interface QuickPhrasesEditorProps {
  translate: CollaborationTranslate
  phrases: QuickPhraseEntry[]
  onChange: (phrases: QuickPhraseEntry[], action: QuickPhraseChangeAction) => void | Promise<void>
  disabled?: boolean
  testIdPrefix?: string
}

const emptyPhrase = (): QuickPhrase => ({
  id: crypto.randomUUID(),
  title: '',
  content: '',
  mode: 'normal',
})

export function QuickPhrasesEditor({
  translate: t,
  phrases,
  onChange,
  disabled: externallyDisabled = false,
  testIdPrefix = '',
}: QuickPhrasesEditorProps) {
  const [editing, setEditing] = useState<QuickPhraseEntry | null>(null)
  const [deleting, setDeleting] = useState<QuickPhraseEntry | null>(null)
  const [draggedId, setDraggedId] = useState<string | null>(null)
  const [validationError, setValidationError] = useState('')
  const [saving, setSaving] = useState(false)
  const disabled = externallyDisabled || saving
  const change = async (next: QuickPhraseEntry[], action: QuickPhraseChangeAction) => {
    if (disabled) return false
    setSaving(true)
    setValidationError('')
    try {
      await onChange(next, action)
      return true
    } catch (cause) {
      setValidationError(cause instanceof Error ? cause.message : String(cause))
      return false
    } finally {
      setSaving(false)
    }
  }
  const testId = (value: string) => `${testIdPrefix}${value}`

  const move = (index: number, delta: number) => {
    const target = index + delta
    if (target < 0 || target >= phrases.length) return
    const next = [...phrases]
    ;[next[index], next[target]] = [next[target], next[index]]
    void change(next, 'move')
  }

  const commitEditing = async () => {
    if (!editing?.title.trim() || (!editing.steps && !editing.content.trim())) {
      setValidationError(t('workbench.quick_phrase_required', '标题和内容不能为空'))
      return
    }
    const title = editing.title.trim()
    const normalized = editing.steps
      ? { ...editing, title }
      : { ...editing, title, content: editing.content.trim() }
    const exists = phrases.some(item => item.id === editing.id)
    const saved = await change(
      exists
        ? phrases.map(item => (item.id === editing.id ? normalized : item))
        : [...phrases, normalized],
      exists ? 'update' : 'create'
    )
    if (saved) setEditing(null)
  }

  return (
    <>
      {validationError && !editing && !deleting && (
        <div
          role="alert"
          className="mb-3 rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive"
        >
          {validationError}
        </div>
      )}
      <ControlButton
        variant="outline"
        size="sm"
        type="button"
        data-testid={testId('add-quick-phrase-button')}
        disabled={disabled}
        onClick={() => {
          setValidationError('')
          setEditing(emptyPhrase())
        }}
        className="mb-4 flex w-full items-center justify-center gap-2 rounded-xl border border-dashed border-border px-4 py-3 text-sm font-medium text-text-primary hover:border-blue-500 hover:bg-blue-500/5 disabled:opacity-50"
      >
        <Plus className="h-4 w-4" />
        {t('workbench.quick_phrase_add', '新增快捷短语')}
      </ControlButton>
      <div className="space-y-1">
        {phrases.map((phrase, index) => (
          <div
            key={phrase.id}
            draggable={!disabled}
            onDragStart={() => setDraggedId(phrase.id)}
            onDragOver={event => event.preventDefault()}
            onDrop={() => {
              if (disabled) return
              const from = phrases.findIndex(item => item.id === draggedId)
              if (from < 0 || from === index) return
              const next = [...phrases]
              const [item] = next.splice(from, 1)
              next.splice(index, 0, item)
              setDraggedId(null)
              void change(next, 'move')
            }}
            className="flex min-h-14 items-center gap-2 rounded-xl px-2 py-2 hover:bg-muted"
          >
            <GripVertical className="h-4 w-4 cursor-grab text-text-muted" />
            <div className="min-w-0 flex-1">
              <div className="truncate text-sm font-medium">{phrase.title}</div>
              <div className="truncate text-xs text-text-muted">
                {phrase.steps?.[0].content ?? phrase.content}
              </div>
            </div>
            <span className="text-xs text-text-muted">
              {phrase.steps
                ? t('workbench.quick_phrase_message_count', '{{count}} 条消息', {
                    count: phrase.steps.length,
                  })
                : phrase.mode === 'normal'
                  ? t('workbench.quick_phrase_mode_normal', '普通')
                  : phrase.mode === 'plan'
                    ? t('workbench.quick_phrase_mode_plan', '计划')
                    : t('workbench.quick_phrase_mode_goal', '目标模式')}
            </span>
            <ControlButton
              variant="unstyled"
              type="button"
              data-testid={testId(`quick-phrase-move-up-${phrase.id}`)}
              onClick={() => move(index, -1)}
              disabled={disabled || index === 0}
              className="h-8 w-8 max-md:h-11 max-md:w-11 rounded-lg p-2 hover:bg-background disabled:opacity-30"
              aria-label={t('workbench.move_up', '上移')}
            >
              <ArrowUp className="h-4 w-4" />
            </ControlButton>
            <ControlButton
              variant="unstyled"
              type="button"
              data-testid={testId(`quick-phrase-move-down-${phrase.id}`)}
              onClick={() => move(index, 1)}
              disabled={disabled || index === phrases.length - 1}
              className="h-8 w-8 max-md:h-11 max-md:w-11 rounded-lg p-2 hover:bg-background disabled:opacity-30"
              aria-label={t('workbench.move_down', '下移')}
            >
              <ArrowDown className="h-4 w-4" />
            </ControlButton>
            <ControlButton
              variant="unstyled"
              type="button"
              data-testid={testId(`quick-phrase-edit-${phrase.id}`)}
              onClick={() => {
                setValidationError('')
                setEditing(phrase)
              }}
              disabled={disabled}
              className="h-8 w-8 max-md:h-11 max-md:w-11 rounded-lg p-2 hover:bg-background disabled:opacity-30"
              aria-label={t('workbench.edit', '编辑')}
            >
              <Pencil className="h-4 w-4" />
            </ControlButton>
            <DeleteIconButton
              type="button"
              data-testid={testId(`quick-phrase-delete-${phrase.id}`)}
              onClick={() => {
                setValidationError('')
                setDeleting(phrase)
              }}
              disabled={disabled}
              aria-label={t('workbench.delete', '删除')}
            />
          </div>
        ))}
      </div>
      {deleting && (
        <DialogSurface
          kind="alertdialog"
          onClose={() => {
            if (!disabled) {
              setValidationError('')
              setDeleting(null)
            }
          }}
          render={
            <div
              className="fixed inset-0 z-modal flex items-center justify-center bg-black/15 p-4"
              aria-label={t('workbench.quick_phrase_delete_confirm', '删除这条快捷短语？')}
            />
          }
        >
          <div className="w-full max-w-md rounded-2xl border border-border bg-background p-5 text-text-primary shadow-lg">
            <h2 className="heading-sm">
              {t('workbench.quick_phrase_delete_confirm', '删除这条快捷短语？')}
            </h2>
            <p className="mt-3 break-words text-sm">{deleting.title}</p>
            {validationError && (
              <p role="alert" className="mt-3 text-sm text-destructive">
                {validationError}
              </p>
            )}
            <div className="mt-5 flex justify-end gap-2">
              <ControlButton
                variant="ghost"
                size="sm"
                type="button"
                data-testid={testId('quick-phrase-delete-cancel')}
                disabled={disabled}
                onClick={() => {
                  setValidationError('')
                  setDeleting(null)
                }}
              >
                {t('common.cancel', '取消')}
              </ControlButton>
              <ControlButton
                variant="destructive"
                size="sm"
                type="button"
                data-testid={testId('quick-phrase-delete-confirm')}
                disabled={disabled}
                onClick={async () => {
                  const deleted = await change(
                    phrases.filter(item => item.id !== deleting.id),
                    'delete'
                  )
                  if (deleted) setDeleting(null)
                }}
              >
                {t('workbench.delete', '删除')}
              </ControlButton>
            </div>
          </div>
        </DialogSurface>
      )}
      {editing && (
        <DialogSurface
          render={
            <div
              className="fixed inset-0 z-modal flex items-center justify-center bg-black/15 p-4"
              aria-label={t('workbench.quick_phrase_edit', '编辑快捷短语')}
            />
          }
          onClose={() => {
            if (!disabled) {
              setValidationError('')
              setEditing(null)
            }
          }}
        >
          <div className="w-full max-w-[520px] rounded-[20px] border border-border bg-background p-5 shadow-lg">
            <h2 className="heading-sm">{t('workbench.quick_phrase_edit', '编辑快捷短语')}</h2>
            {validationError && (
              <div role="alert" className="mt-3 text-sm text-destructive">
                {validationError}
              </div>
            )}
            <label className="mt-4 block text-sm">
              {t('workbench.quick_phrase_title', '标题')}
              <ControlInput
                autoFocus
                disabled={disabled}
                data-testid={testId('quick-phrase-title-input')}
                value={editing.title}
                onChange={event => setEditing({ ...editing, title: event.target.value })}
                className="mt-1 h-10 max-md:min-h-11 w-full keyboard:focus:border-blue-500"
              />
            </label>
            {!editing.steps && (
              <>
                <label className="mt-3 block text-sm">
                  {t('workbench.quick_phrase_content', '内容')}
                  <ControlTextarea
                    disabled={disabled}
                    data-testid={testId('quick-phrase-content-input')}
                    value={editing.content}
                    onChange={event => setEditing({ ...editing, content: event.target.value })}
                    rows={5}
                    className="mt-1 w-full resize-y rounded-lg border border-border bg-background p-3 outline-none keyboard:focus:border-blue-500"
                  />
                </label>
                <fieldset className="mt-3">
                  <legend className="text-sm">
                    {t('workbench.quick_phrase_mode', '使用模式')}
                  </legend>
                  <RadioGroup
                    value={editing.mode}
                    name="quick-phrase-mode"
                    aria-label={t('workbench.quick_phrase_mode', '使用模式')}
                    onValueChange={next => {
                      if (editing && ['normal', 'plan', 'goal'].includes(next ?? ''))
                        setEditing({ ...editing, mode: next as QuickPhraseMode })
                    }}
                    render={<div />}
                    className="mt-2 flex gap-4"
                  >
                    {(['normal', 'plan', 'goal'] as QuickPhraseMode[]).map(mode => (
                      <label
                        key={mode}
                        className="flex items-center gap-1.5 text-sm max-md:min-h-11 max-md:min-w-11"
                      >
                        <Radio
                          value={mode}
                          disabled={disabled}
                          data-testid={testId(`quick-phrase-mode-${mode}`)}
                        />
                        {mode === 'normal'
                          ? t('workbench.quick_phrase_mode_normal', '普通')
                          : mode === 'plan'
                            ? t('workbench.quick_phrase_mode_plan', '计划模式')
                            : t('workbench.quick_phrase_mode_goal', '目标模式')}
                      </label>
                    ))}
                  </RadioGroup>
                </fieldset>
              </>
            )}
            <div className="mt-5 flex justify-end gap-2">
              <ControlButton
                variant="unstyled"
                type="button"
                data-testid={testId('quick-phrase-cancel-button')}
                disabled={disabled}
                onClick={() => {
                  setValidationError('')
                  setEditing(null)
                }}
                className="h-8 max-md:min-h-11 max-md:min-w-11 rounded-lg px-3 text-sm hover:bg-muted"
              >
                {t('common.cancel', '取消')}
              </ControlButton>
              <ControlButton
                variant="primary"
                size="sm"
                type="button"
                data-testid={testId('quick-phrase-save-button')}
                disabled={disabled}
                onClick={() => void commitEditing()}
                className="h-8 max-md:min-h-11 max-md:min-w-11 rounded-lg bg-text-primary px-3 text-sm font-medium text-background hover:opacity-90"
              >
                {t('common.save', '保存')}
              </ControlButton>
            </div>
          </div>
        </DialogSurface>
      )}
    </>
  )
}
