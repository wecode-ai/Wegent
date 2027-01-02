import { IconButton } from '../controls/IconButton'
import { DialogSurface } from '../controls/DialogSurface'
import type {
  QuickPhrase,
  QuickPhraseEntry,
  QuickPhraseMode,
} from '@wegent/chat-core/composer-quick-phrases'
import { ArrowDown, ArrowUp, GripVertical, Pencil, Plus, Trash2 } from 'lucide-react'
import { type ReactNode, useRef, useState } from 'react'
import { Tooltip } from '../controls/Tooltip'
import { useFocusRequest } from '../dom-events'
import { localizeQuickPhrase } from './quickPhraseMessages'
import styles from './QuickPhrasesEditor.module.css'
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
  scope?: 'global' | 'project'
  testIdPrefix?: string
  renderHeader?: (addButton: ReactNode) => ReactNode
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
  scope = 'global',
  testIdPrefix = '',
  renderHeader,
}: QuickPhrasesEditorProps) {
  const [editing, setEditing] = useState<{ phrase: QuickPhraseEntry; isNew: boolean } | null>(null)
  const [deleting, setDeleting] = useState<QuickPhraseEntry | null>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const movedButton = useRef<HTMLButtonElement>(null)
  const [announcement, setAnnouncement] = useState('')
  useFocusRequest(movedButton, announcement, { enabled: Boolean(announcement) })
  const dragged = useRef<{ index: number; id: string } | null>(null)
  const [validationError, setValidationError] = useState('')
  const [saving, setSaving] = useState(false)
  const disabled = externallyDisabled || saving
  const change = async (next: QuickPhraseEntry[], action: QuickPhraseChangeAction) => {
    if (disabled) return false
    setSaving(true)
    setAnnouncement('')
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
  const displayPhrase = (entry: QuickPhraseEntry) =>
    scope === 'global' ? localizeQuickPhrase(entry, t) : entry
  const testId = (value: string) => `${testIdPrefix}${value}`

  const move = async (index: number, target: number, button?: HTMLButtonElement) => {
    if (disabled || index === target || target < 0 || target >= phrases.length) return
    const next = [...phrases]
    const item = phrases[index]
    if (Math.abs(index - target) === 1) {
      next[index] = next[target]
      next[target] = item
    } else {
      next.splice(index, 1)
      next.splice(target, 0, item)
    }
    if (!(await change(next, 'move'))) return
    // Reordering a keyed row can detach the focused button. Respect an intervening Tab.
    movedButton.current =
      button && (document.activeElement === button || document.activeElement === document.body)
        ? button
        : null
    setAnnouncement(
      t(
        'workbench.quick_phrase_moved',
        '已将「{{title}}」移至第 {{position}} 位，共 {{total}} 条',
        {
          title: displayPhrase(item).title,
          position: target + 1,
          total: next.length,
        }
      )
    )
  }

  const commitEditing = async (draft: QuickPhraseEntry) => {
    if (!draft.title.trim() || (!draft.steps && !draft.content.trim())) {
      setValidationError(t('workbench.quick_phrase_required', '标题和内容不能为空'))
      return
    }
    const title = draft.title.trim()
    const normalized = draft.steps
      ? { ...draft, title }
      : { ...draft, title, content: draft.content.trim() }
    // Saving an unchanged translation must not turn a preset into a custom phrase.
    if (
      editing &&
      !editing.isNew &&
      title === editing.phrase.title &&
      normalized.content === editing.phrase.content &&
      normalized.mode === editing.phrase.mode
    ) {
      setValidationError('')
      setEditing(null)
      return
    }
    const exists = phrases.some(item => item.id === draft.id)
    const saved = await change(
      exists
        ? phrases.map(item => (item.id === draft.id ? normalized : item))
        : [...phrases, normalized],
      exists ? 'update' : 'create'
    )
    if (saved) setEditing(null)
  }

  const addButton = (
    <ControlButton
      variant="primary"
      size="sm"
      type="button"
      data-testid={testId('add-quick-phrase-button')}
      disabled={disabled}
      onClick={() => {
        setValidationError('')
        setEditing({ phrase: emptyPhrase(), isNew: true })
      }}
      className={styles.add}
    >
      <Plus aria-hidden="true" />
      {t('workbench.quick_phrase_add', '新增快捷短语')}
    </ControlButton>
  )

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
      {renderHeader ? (
        renderHeader(addButton)
      ) : (
        <div className="mb-3 flex justify-end">{addButton}</div>
      )}
      <div role="status" aria-live="polite" aria-atomic="true" className="sr-only">
        {announcement}
      </div>
      <div className={styles.list}>
        {!phrases.length && (
          <p className="py-6 text-center text-sm text-text-secondary">
            {t(
              'workbench.quick_phrase_empty_hint',
              '还没有快捷短语。点击“新增快捷短语”保存常用内容。'
            )}
          </p>
        )}
        {phrases.map((entry, index) => {
          const phrase = displayPhrase(entry)
          const badge = phrase.steps
            ? t('workbench.quick_phrase_message_count', '{{count}} 条消息', {
                count: phrase.steps.length,
              })
            : phrase.mode === 'plan'
              ? t('workbench.quick_phrase_mode_plan', '计划模式')
              : phrase.mode === 'goal'
                ? t('workbench.quick_phrase_mode_goal', '目标模式')
                : null
          const label = (action: string) =>
            t('workbench.quick_phrase_action', '{{action}}「{{title}}」', {
              action,
              title: phrase.title,
            })
          return (
            <div
              key={phrase.id}
              draggable={!disabled}
              onDragStart={() => {
                dragged.current = { index, id: phrase.id }
              }}
              onDragEnd={() => {
                dragged.current = null
              }}
              onDragOver={event => event.preventDefault()}
              onDrop={event => {
                event.preventDefault()
                const from = dragged.current
                if (from && phrases[from.index]?.id === from.id) void move(from.index, index)
              }}
              className={`${styles.row} mb-1 rounded-xl hover:bg-muted focus-within:bg-muted`}
            >
              <GripVertical aria-hidden="true" className="size-4 cursor-grab text-text-muted" />
              <div className="min-w-0">
                <div className="flex min-h-5 items-center gap-2">
                  <Tooltip label={phrase.title} onlyWhenTruncated>
                    <span className="truncate text-sm font-medium">{phrase.title}</span>
                  </Tooltip>
                  {badge && (
                    <span className="shrink-0 rounded-md bg-muted px-1.5 text-xs leading-5 text-text-secondary">
                      {badge}
                    </span>
                  )}
                </div>
                <div className="truncate text-xs text-text-muted">
                  {phrase.steps?.[0].content ?? phrase.content}
                </div>
              </div>
              <div className={styles.actions}>
                <IconButton
                  type="button"
                  data-reveal=""
                  data-testid={testId(`quick-phrase-edit-${phrase.id}`)}
                  onClick={() => {
                    setValidationError('')
                    setEditing({ phrase, isNew: false })
                  }}
                  disabled={disabled}
                  aria-label={label(t('workbench.edit', '编辑'))}
                  tooltip={t('workbench.edit', '编辑')}
                >
                  <Pencil aria-hidden="true" />
                </IconButton>
                <IconButton
                  type="button"
                  data-reveal=""
                  data-delete=""
                  data-testid={testId(`quick-phrase-delete-${phrase.id}`)}
                  onClick={() => {
                    setValidationError('')
                    setDeleting(phrase)
                  }}
                  disabled={disabled}
                  aria-label={label(t('workbench.delete', '删除'))}
                  tooltip={t('workbench.delete', '删除')}
                >
                  <Trash2 aria-hidden="true" />
                </IconButton>
                {(['up', 'down'] as const).map(direction => {
                  const up = direction === 'up'
                  const target = index + (up ? -1 : 1)
                  const Icon = up ? ArrowUp : ArrowDown
                  const action = up
                    ? t('workbench.move_up', '上移')
                    : t('workbench.move_down', '下移')
                  return (
                    <IconButton
                      key={direction}
                      type="button"
                      data-testid={testId(`quick-phrase-move-${direction}-${phrase.id}`)}
                      aria-disabled={disabled || target < 0 || target >= phrases.length}
                      onClick={event => void move(index, target, event.currentTarget)}
                      aria-label={label(action)}
                      tooltip={action}
                    >
                      <Icon aria-hidden="true" />
                    </IconButton>
                  )
                })}
              </div>
            </div>
          )
        })}
      </div>
      {deleting && (
        <DialogSurface
          kind="alertdialog"
          initialFocus={() => cancelRef.current}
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
                ref={cancelRef}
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
        <QuickPhraseDialog
          initial={editing.phrase}
          title={
            editing.isNew
              ? t('workbench.quick_phrase_add', '新增快捷短语')
              : t('workbench.quick_phrase_edit', '编辑快捷短语')
          }
          translate={t}
          testId={testId}
          disabled={disabled}
          validationError={validationError}
          onSave={commitEditing}
          onCancel={() => {
            if (disabled) return
            setValidationError('')
            setEditing(null)
          }}
        />
      )}
    </>
  )
}

function QuickPhraseDialog({
  initial,
  title,
  translate: t,
  testId,
  disabled,
  validationError,
  onSave,
  onCancel,
}: {
  initial: QuickPhraseEntry
  title: string
  translate: CollaborationTranslate
  testId: (value: string) => string
  disabled: boolean
  validationError: string
  onSave: (draft: QuickPhraseEntry) => Promise<void>
  onCancel: () => void
}) {
  const [editing, setEditing] = useState(initial)
  return (
    <DialogSurface
      render={
        <div
          className="fixed inset-0 z-modal flex items-center justify-center bg-black/15 p-4"
          aria-label={title}
        />
      }
      onClose={onCancel}
    >
      <div className="max-h-full w-full max-w-[520px] overflow-y-auto rounded-[20px] border border-border bg-background p-5 shadow-lg">
        <h2 className="heading-sm">{title}</h2>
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
              <legend className="text-sm">{t('workbench.quick_phrase_mode', '使用模式')}</legend>
              <RadioGroup
                value={editing.mode}
                name="quick-phrase-mode"
                aria-label={t('workbench.quick_phrase_mode', '使用模式')}
                onValueChange={next => {
                  if (['normal', 'plan', 'goal'].includes(next ?? ''))
                    setEditing({ ...editing, mode: next as QuickPhraseMode })
                }}
                render={<div />}
                className="mt-2 flex flex-wrap gap-x-2 gap-y-1 md:gap-x-4"
              >
                {(['normal', 'plan', 'goal'] as QuickPhraseMode[]).map(mode => (
                  <label
                    key={mode}
                    className="flex shrink-0 items-center whitespace-nowrap text-sm md:gap-1.5"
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
            onClick={onCancel}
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
            onClick={() => void onSave(editing)}
            className="h-8 max-md:min-h-11 max-md:min-w-11 rounded-lg bg-text-primary px-3 text-sm font-medium text-background hover:opacity-90"
          >
            {t('common.save', '保存')}
          </ControlButton>
        </div>
      </div>
    </DialogSurface>
  )
}
