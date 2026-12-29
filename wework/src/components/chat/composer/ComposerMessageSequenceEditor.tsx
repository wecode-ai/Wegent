import { memo, useCallback, useRef, useState } from 'react'
import { ArrowDown, ArrowLeft, ArrowUp, Paperclip, Plus } from 'lucide-react'
import { DeleteIconButton } from '@wegent/collaboration/controls/DeleteIconButton'
import { IconButton } from '@wegent/collaboration/controls/IconButton'
import { composerActionDensity } from '@wegent/collaboration/controls/recipes'
import { SelectField } from '@wegent/collaboration/controls/SelectField'
import {
  ComposerErrorBanner,
  ComposerPredictionContext,
  ComposerPredictionPendingContext,
  PROJECT_CHAT_EDITOR_CLASS,
  PROJECT_CHAT_SCROLL_CONTAINER_CLASS,
  type ComposerPathTransfer,
  type ComposerPosition,
} from '@wegent/collaboration/composer'
import { useEditorFocusRequest } from '@wegent/collaboration/dom-events'
import { applyQuickPhrase } from '@wegent/collaboration/composer/applyQuickPhrase'
import { Button } from '@wegent/collaboration/markdown/Button'
import type { QuickPhrase } from '@wegent/chat-core/composer-quick-phrases'
import { useTranslation } from '@/hooks/useTranslation'
import { ComposerTextarea, type ComposerTextareaHandle } from './ComposerTextarea'
import type { ComposerTextareaProps } from './composerTextareaTypes'
import { QuickPhraseMenu } from './QuickPhraseMenu'
import {
  applyStepTransfer,
  updateStepContent,
  type ComposerMessageStep,
} from './composerMessageSequenceStep'

export type SequenceEditorContext = Pick<
  ComposerTextareaProps,
  | 'nativeEmptyCaret'
  | 'onOpenSkillFile'
  | 'workspaceTarget'
  | 'workspaceFileApi'
  | 'cloudMentionCandidates'
  | 'externalMentionCandidates'
  | 'mentionScope'
  | 'getConversationMentionCandidates'
  | 'cloudProjectCandidates'
  | 'cloudSpaceEnabled'
  | 'onSelectExternalMention'
  | 'onSelectCloudProject'
  | 'onListLocalSkills'
  | 'onListLocalApps'
>

export type { ComposerMessageStep } from './composerMessageSequenceStep'
export type SequenceStepEditors = Map<string, ComposerTextareaHandle>
export type ReadSequenceStep = (
  id: string
) => { step: ComposerMessageStep; index: number } | undefined

export function ComposerMessageSequenceEditor({
  id,
  steps,
  readStep,
  getStepEditors,
  onChange,
  onReturn,
  onAdd,
  onSave,
  onSubmit,
  valid,
  submitDisabledReason,
  disabled = false,
  busy = false,
  editorContext,
  projectPhrases,
  allowFiles = false,
  normalOnly = false,
}: {
  id: string
  steps: ComposerMessageStep[]
  readStep: ReadSequenceStep
  getStepEditors: () => SequenceStepEditors | undefined
  valid: boolean
  submitDisabledReason?: 'pendingHandoff' | 'normalOnly'
  editorContext?: SequenceEditorContext
  projectPhrases?: QuickPhrase[]
  busy?: boolean
  disabled?: boolean
  allowFiles?: boolean
  normalOnly?: boolean
  onChange: (update: (steps: ComposerMessageStep[]) => ComposerMessageStep[]) => void
  onReturn: () => void
  onAdd: () => string
  onSave: () => void
  onSubmit: () => void
}) {
  const { t } = useTranslation('common')
  const [focusStep, setFocusStep] = useState<string | undefined>(() => steps[0]?.id)
  const clearFocusRequest = useCallback(() => setFocusStep(undefined), [])

  return (
    <section
      id={id}
      className="flex w-full min-w-0 flex-col gap-2"
      aria-label={t('workbench.message_sequence_action')}
      aria-busy={busy}
    >
      <div className="flex flex-wrap items-center justify-between gap-x-2">
        <h2 className="flex flex-wrap items-baseline gap-x-2 px-1 text-sm font-medium">
          {t('workbench.message_sequence_group')}
          <span className="text-xs font-normal tabular-nums text-text-secondary">
            {t('workbench.quick_phrase_message_count', { count: steps.length })}
          </span>
        </h2>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className={composerActionDensity}
          data-testid="sequence-return"
          disabled={busy}
          onClick={onReturn}
        >
          <ArrowLeft aria-hidden="true" />
          {t('workbench.message_sequence_return')}
        </Button>
      </div>
      <ComposerPredictionContext.Provider value={null}>
        <ComposerPredictionPendingContext.Provider value={null}>
          <ol className="max-h-64 divide-y divide-border overflow-y-auto">
            {steps.map((step, index) => (
              <SequenceStep
                key={step.id}
                step={step}
                number={index + 1}
                last={index === steps.length - 1}
                disabled={disabled || busy}
                allowFiles={allowFiles}
                normalOnly={normalOnly}
                editorContext={editorContext}
                projectPhrases={projectPhrases}
                onChange={onChange}
                readStep={readStep}
                getStepEditors={getStepEditors}
                focusRequested={focusStep === step.id}
                onFocused={clearFocusRequest}
              />
            ))}
          </ol>
        </ComposerPredictionPendingContext.Provider>
      </ComposerPredictionContext.Provider>
      {submitDisabledReason && (
        <p role="status" className="px-1 text-sm text-text-secondary">
          {submitDisabledReason === 'pendingHandoff'
            ? t('workbench.message_sequence_pending_handoff')
            : t('workbench.message_sequence_normal_only')}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-1">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className={composerActionDensity}
          data-testid="sequence-add"
          disabled={disabled || busy}
          onClick={() => setFocusStep(onAdd())}
        >
          <Plus aria-hidden="true" />
          {t('workbench.message_sequence_add')}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className={composerActionDensity}
          data-testid="sequence-save"
          disabled={!valid || busy}
          onClick={onSave}
        >
          {t('workbench.message_sequence_save')}
        </Button>
        <Button
          type="button"
          size="sm"
          className={composerActionDensity + ' ml-auto'}
          data-testid="sequence-submit"
          disabled={!valid || disabled || busy || Boolean(submitDisabledReason)}
          onClick={onSubmit}
        >
          {t('workbench.message_sequence_submit')}
        </Button>
      </div>
    </section>
  )
}

const SequenceStep = memo(function SequenceStep({
  step,
  number,
  last,
  disabled,
  allowFiles,
  normalOnly,
  editorContext,
  projectPhrases,
  focusRequested,
  onFocused,
  onChange,
  readStep,
  getStepEditors,
}: {
  step: ComposerMessageStep
  number: number
  last: boolean
  disabled: boolean
  allowFiles: boolean
  normalOnly: boolean
  editorContext?: SequenceEditorContext
  projectPhrases?: QuickPhrase[]
  onChange: (update: (steps: ComposerMessageStep[]) => ComposerMessageStep[]) => void
  readStep: ReadSequenceStep
  getStepEditors: () => SequenceStepEditors | undefined
  focusRequested: boolean
  onFocused: () => void
}) {
  const { t } = useTranslation('common')
  const fileInput = useRef<HTMLInputElement>(null)
  const textarea = useRef<HTMLElement>(null)
  const editor = useRef<ComposerTextareaHandle>(null)
  const registerEditor = useCallback(
    (handle: ComposerTextareaHandle | null) => {
      if (!handle) return
      const editors = getStepEditors()
      editor.current = handle
      editors?.set(step.id, handle)
      return () => {
        editor.current = null
        if (editors?.get(step.id) === handle) editors.delete(step.id)
      }
    },
    [getStepEditors, step.id]
  )
  useEditorFocusRequest(editor, focusRequested, {
    enabled: focusRequested && !disabled,
    animationFrame: true,
    onFocused,
  })
  const stepModes = [
    { value: 'normal', label: t('workbench.quick_phrase_mode_normal', '普通') },
    {
      value: 'plan',
      label: t('workbench.quick_phrase_mode_plan', '计划模式'),
      disabled: normalOnly,
    },
    { value: 'goal', label: 'Goal', disabled: normalOnly },
  ] as const
  const update = (patch: (current: ComposerMessageStep) => Partial<ComposerMessageStep>) =>
    onChange(steps => {
      const index = steps.findIndex(current => current.id === step.id)
      if (index < 0) return steps
      const current = steps[index]
      return steps.with(index, { ...current, ...patch(current) })
    })
  const move = (offset: -1 | 1) =>
    onChange(steps => {
      const from = steps.findIndex(item => item.id === step.id)
      const to = from + offset
      if (from < 0 || to < 0 || to >= steps.length) return steps
      const next = [...steps]
      const [moved] = next.splice(from, 1)
      next.splice(to, 0, moved)
      return next
    })
  const addFiles = (files: File[]) =>
    update(current => ({ files: [...(current.files ?? []), ...files], pathTransferFailed: false }))

  const trackPathTransfer = (result: Promise<ComposerPathTransfer>, position: ComposerPosition) => {
    const transfer = { result, position }
    update(current => ({
      pendingTransfers: [...(current.pendingTransfers ?? []), transfer],
      pathTransferFailed: false,
    }))
    void result.then(
      resolved => {
        const current = readStep(step.id)
        const pending = current?.step.pendingTransfers?.find(item => item.result === result)
        if (!current || !pending) return
        const active = getStepEditors()?.get(step.id)
        const next = applyStepTransfer(
          current.step,
          pending,
          resolved,
          active?.applyExternalInsertion
        )
        onChange(steps =>
          steps[current.index] === current.step ? steps.with(current.index, next) : steps
        )
      },
      // An admitted snapshot still owns the rejected promise.
      () =>
        update(current => ({
          pathTransferFailed: true,
          pendingTransfers: current.pendingTransfers?.filter(pending => pending.result !== result),
        }))
    )
  }

  return (
    <li className="min-w-0 px-1 py-1">
      <div className="flex flex-wrap items-center gap-x-1 gap-y-0.5">
        <span className="w-5 shrink-0 text-center text-xs tabular-nums text-text-secondary">
          {number}
        </span>
        <SelectField
          value={step.mode}
          options={stepModes}
          onChange={mode => update(() => ({ mode }))}
          density="dense"
          appearance="composer"
          disabled={disabled}
          invalid={normalOnly && step.mode !== 'normal'}
          accessibleLabel={t('workbench.message_sequence_step_mode', { number })}
          testId={`sequence-mode-${number}`}
        />
        <div className="ml-auto flex items-center gap-0.5">
          <QuickPhraseMenu
            testId={`sequence-phrase-${number}`}
            disabled={disabled}
            projectPhrases={projectPhrases}
            onSelect={phrase => {
              if (!editor.current) return
              applyQuickPhrase(phrase, editor.current, {})
              update(current => ({
                mode: normalOnly ? current.mode : phrase.mode,
                attachmentPaths: [
                  ...(current.attachmentPaths ?? []),
                  ...(phrase.attachmentPaths ?? []),
                ],
              }))
            }}
          />
          {allowFiles && (
            <>
              <input
                type="file"
                multiple
                hidden
                data-testid={`sequence-files-${number}`}
                ref={fileInput}
                onChange={event => {
                  const files = Array.from(event.currentTarget.files ?? [])
                  event.currentTarget.value = ''
                  if (files.length) addFiles(files)
                }}
              />
              <IconButton
                type="button"
                density="compact"
                aria-label={t('workbench.message_sequence_attach', { number })}
                data-testid={`sequence-attach-${number}`}
                disabled={disabled}
                onClick={() => fileInput.current?.click()}
              >
                <Paperclip aria-hidden="true" />
              </IconButton>
            </>
          )}
          <IconButton
            type="button"
            density="compact"
            aria-label={t('workbench.message_sequence_move_up', { number })}
            data-testid={`sequence-up-${number}`}
            disabled={disabled || number === 1}
            onClick={() => move(-1)}
          >
            <ArrowUp aria-hidden="true" />
          </IconButton>
          <IconButton
            type="button"
            density="compact"
            aria-label={t('workbench.message_sequence_move_down', { number })}
            data-testid={`sequence-down-${number}`}
            disabled={disabled || last}
            onClick={() => move(1)}
          >
            <ArrowDown aria-hidden="true" />
          </IconButton>
          <DeleteIconButton
            type="button"
            density="compact"
            aria-label={t('workbench.message_sequence_remove', { number })}
            data-testid={`sequence-remove-${number}`}
            disabled={disabled}
            onClick={() => onChange(steps => steps.filter(item => item.id !== step.id))}
          />
        </div>
      </div>
      <div className="min-w-0">
        <ComposerTextarea
          {...editorContext}
          ref={registerEditor}
          textareaRef={textarea}
          bindDesktopComposer={false}
          value={step.content}
          trackPositions={Boolean(step.pendingTransfers?.length)}
          onChange={(content, mapPosition) =>
            update(current => updateStepContent(current, content, mapPosition))
          }
          onPasteFiles={allowFiles ? addFiles : undefined}
          onPendingPathTransfer={allowFiles ? trackPathTransfer : undefined}
          onSetPlanMode={normalOnly ? undefined : () => update(() => ({ mode: 'plan' }))}
          onSetGoal={normalOnly ? undefined : () => update(() => ({ mode: 'goal' }))}
          planModeActive={!normalOnly && step.mode === 'plan'}
          sendKey="cmd_enter"
          canSend={false}
          onSubmit={() => {}}
          rows={2}
          disabled={disabled}
          ariaLabel={t('workbench.message_sequence_step', { number })}
          placeholder={t('workbench.message_sequence_input')}
          className={
            PROJECT_CHAT_EDITOR_CLASS + ' rounded-md data-[composer-focus-visible]:bg-muted/40'
          }
          scrollContainerClassName={PROJECT_CHAT_SCROLL_CONTAINER_CLASS}
          testId={`sequence-content-${number}`}
        />
        {step.pathTransferFailed && (
          <ComposerErrorBanner
            error={t('workbench.message_sequence_attachment_reselect')}
            action={
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={disabled}
                data-testid={`sequence-dismiss-transfer-error-${number}`}
                onClick={() => update(() => ({ pathTransferFailed: false }))}
              >
                {t('workbench.message_sequence_remove_failed_attachment')}
              </Button>
            }
          />
        )}
        {step.attachments?.length || step.attachmentPaths?.length || step.files?.length ? (
          <span className="block truncate px-2 pb-1 text-xs text-text-secondary">
            {[
              ...(step.files?.map(file => file.name) ?? []),
              ...(step.attachments?.map(attachment => attachment.filename) ?? []),
              ...(step.attachmentPaths?.map(path => path.split(/[\\/]/).at(-1)) ?? []),
            ].join(' · ')}
          </span>
        ) : null}
      </div>
    </li>
  )
})
