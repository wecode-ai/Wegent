import { useRef } from 'react'
import { ArrowDown, ArrowUp, Paperclip, Trash2 } from 'lucide-react'
import { SelectField } from '@wegent/collaboration/controls/SelectField'
import { Textarea } from '@wegent/collaboration/controls/Textarea'
import { Button } from '@wegent/collaboration/markdown/Button'
import type { QuickPhraseStep } from '@wegent/chat-core/composer-quick-phrases'
import type { Attachment } from '@/types/api'
import { useTranslation } from '@/hooks/useTranslation'

export type ComposerMessageStep = QuickPhraseStep & {
  id: string
  attachments?: Attachment[]
  files?: File[]
}

export function ComposerMessageSequenceEditor({
  steps,
  onChange,
  disabled = false,
  allowFiles = false,
  normalOnly = false,
}: {
  steps: ComposerMessageStep[]
  disabled?: boolean
  allowFiles?: boolean
  normalOnly?: boolean
  onChange: (steps: ComposerMessageStep[]) => void
}) {
  const { t } = useTranslation('common')
  const fileInputs = useRef(new Map<string, HTMLInputElement>())
  const stepModes = [
    { value: 'normal', label: t('workbench.quick_phrase_mode_normal', '普通') },
    {
      value: 'plan',
      label: t('workbench.quick_phrase_mode_plan', '计划模式'),
      disabled: normalOnly,
    },
    { value: 'goal', label: 'Goal', disabled: normalOnly },
  ] as const

  return (
    <ol className="max-h-64 divide-y divide-border overflow-y-auto">
      {steps.map((step, index) => {
        const number = index + 1
        const update = (patch: Partial<ComposerMessageStep>) =>
          onChange(steps.map(item => (item.id === step.id ? { ...item, ...patch } : item)))
        const move = (to: number) => {
          const next = [...steps]
          next.splice(index, 1)
          next.splice(to, 0, step)
          onChange(next)
        }
        return (
          <li
            key={step.id}
            className="grid grid-cols-[1.25rem_auto_minmax(0,1fr)] items-start gap-2 py-2 md:grid-cols-[1.25rem_6.5rem_minmax(0,1fr)_auto]"
          >
            <span className="pt-2 text-center text-xs tabular-nums text-text-muted">{number}</span>
            <SelectField
              value={step.mode}
              options={stepModes}
              onChange={mode => update({ mode })}
              density="dense"
              disabled={disabled}
              invalid={normalOnly && step.mode !== 'normal'}
              accessibleLabel={t('workbench.message_sequence_step_mode', { number })}
              testId={`sequence-mode-${number}`}
            />
            <div className="min-w-0">
              <Textarea
                value={step.content}
                onChange={event => update({ content: event.target.value })}
                rows={2}
                disabled={disabled}
                aria-label={t('workbench.message_sequence_step', { number })}
                placeholder={t('workbench.message_sequence_input')}
                className="min-h-11 resize-y px-2 py-1.5 md:min-h-10"
                data-testid={`sequence-content-${number}`}
              />
              {step.attachments?.length || step.attachmentPaths?.length || step.files?.length ? (
                <span className="mt-1 block truncate text-xs text-text-secondary">
                  {[
                    ...(step.files?.map(file => file.name) ?? []),
                    ...(step.attachments?.map(attachment => attachment.filename) ?? []),
                    ...(step.attachmentPaths?.map(path => path.split(/[\\/]/).at(-1)) ?? []),
                  ].join(' · ')}
                </span>
              ) : null}
            </div>
            <div className="col-start-3 flex justify-end gap-1 md:col-start-4">
              {allowFiles && (
                <>
                  <input
                    type="file"
                    multiple
                    hidden
                    data-testid={`sequence-files-${number}`}
                    ref={element => {
                      if (element) fileInputs.current.set(step.id, element)
                      else fileInputs.current.delete(step.id)
                    }}
                    onChange={event => {
                      const files = Array.from(event.currentTarget.files ?? [])
                      event.currentTarget.value = ''
                      if (files.length) update({ files: [...(step.files ?? []), ...files] })
                    }}
                  />
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    aria-label={t('workbench.message_sequence_attach', { number })}
                    data-testid={`sequence-attach-${number}`}
                    disabled={disabled}
                    onClick={() => fileInputs.current.get(step.id)?.click()}
                  >
                    <Paperclip />
                  </Button>
                </>
              )}
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={t('workbench.message_sequence_move_up', { number })}
                data-testid={`sequence-up-${number}`}
                disabled={disabled || index === 0}
                onClick={() => move(index - 1)}
              >
                <ArrowUp />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={t('workbench.message_sequence_move_down', { number })}
                data-testid={`sequence-down-${number}`}
                disabled={disabled || number === steps.length}
                onClick={() => move(index + 1)}
              >
                <ArrowDown />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={t('workbench.message_sequence_remove', { number })}
                data-testid={`sequence-remove-${number}`}
                disabled={disabled}
                onClick={() => onChange(steps.filter(item => item.id !== step.id))}
              >
                <Trash2 />
              </Button>
            </div>
          </li>
        )
      })}
    </ol>
  )
}
