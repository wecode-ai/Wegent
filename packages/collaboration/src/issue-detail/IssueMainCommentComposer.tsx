import {
  ArrowRightLeft,
  ArrowUp,
  AtSign,
  Bot,
  Check,
  ChevronDown,
  CircleCheck,
  GitBranch,
  ListTodo,
  Paperclip,
  Plus,
  SlidersHorizontal,
  UserRound,
  X,
} from 'lucide-react'
import {
  useCallback,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from 'react'
import { ComposerAutocompleteInput } from '../composer/ComposerAutocompleteInput'
import { composerSendMenuClassName } from '../composer/ComposerSendButton'
import type { ComposerExternalMentionCandidate } from '../composer/composerAutocompleteInputTypes'
import type { ComposerInputHandle } from '../composer/composerInputTypes'
import { ActionMenu } from '../controls/ActionMenu'
import { SearchableSelect } from '../controls/SearchableSelect'
import { SelectContent, SelectItem, SelectRoot, SelectTrigger } from '../controls/SelectParts'
import { normalizeSelectValue } from '../controls/selectValue'
import { TextField as ControlInput } from '../controls/TextField'
import type { CollaborationTranslate } from '../i18n'
import { Button as ControlButton } from '../markdown/Button'
import { IssueCommentComposer } from './IssueActivityPresentation'
import { IssueCommentActionPicker } from './IssueCommentActionPicker'
import { isAgentAssignee, issueAssignmentOptions } from './issueAssignmentShortcuts'
import type { CommentIssueActions } from './issueCommentActions'
import type { IssueMentionOption } from './issueCommentMentions'
import { useCommentAssignment, type CommentAssignment } from './useCommentAssignment'
export type { CommentAssignment } from './useCommentAssignment'

export interface IssueMainCommentTestIds {
  form: string
  input: string
  send: string
  settings: string
  file: string
  attach: string
}

const desktopTestIds: IssueMainCommentTestIds = {
  form: 'task-comment-form',
  input: 'cloud-task-activity-composer',
  send: 'send-message-button',
  settings: 'task-comment-settings-toggle',
  file: 'task-comment-file-input',
  attach: 'task-comment-attach',
}

/** One desktop composer; hosts provide draft persistence and execution services. */
export function IssueMainCommentComposer({
  value,
  onChange,
  onSubmit,
  disabled,
  sending,
  uploading,
  error,
  sendKey = 'enter',
  labels,
  attachments,
  onSelectFiles,
  settings,
  mentionCandidates = [],
  translate,
  inputRef,
  assignment,
  issueActions,
  testIds = desktopTestIds,
}: {
  value: string
  onChange(value: string): void
  /** The comment body, plus the structured targets it still names. */
  onSubmit(
    body: string,
    mentions: IssueMentionOption[],
    options?: import('./useCommentAssignment').CommentSubmissionOptions
  ): void | boolean | Promise<void | boolean>
  assignment?: CommentAssignment
  issueActions?: CommentIssueActions
  disabled: boolean
  sending: boolean
  uploading: boolean
  error?: string | null
  sendKey?: 'enter' | 'cmd_enter'
  labels: {
    placeholder: string
    send: string
    attach: string
    settings: string
  }
  attachments?: ReactNode
  onSelectFiles?(files: File[]): void | Promise<void>
  settings?: ReactNode
  mentionCandidates?: ComposerExternalMentionCandidate[]
  translate: CollaborationTranslate
  /** Lets a host (or a test) drive the editor the draft is written in. */
  inputRef?: Ref<ComposerInputHandle>
  testIds?: IssueMainCommentTestIds
}) {
  const settingsId = useId()
  const fileInput = useRef<HTMLInputElement>(null)
  const editorRef = useRef<HTMLElement>(null)
  const composerRef = useRef<ComposerInputHandle>(null)
  const setInputRef = useCallback(
    (handle: ComposerInputHandle | null) => {
      composerRef.current = handle
      if (typeof inputRef === 'function') inputRef(handle)
      else if (inputRef) inputRef.current = handle
    },
    [inputRef]
  )
  const [settingsOpen, setSettingsOpen] = useState(false)
  const transfer = useCommentAssignment(value, assignment, onSubmit, issueActions)
  const shortcuts = transfer.mode === 'current' ? (assignment?.shortcuts ?? []) : []
  const selectedShortcut = shortcuts.find(shortcut => shortcut.value === transfer.target)
  const assigneeOptions = issueAssignmentOptions(
    shortcuts,
    [{ value: '', label: translate('todo.keep_assignee') }, ...transfer.options],
    `${testIds.form}-assignee`,
    translate
  )
  const blocked = disabled || sending || transfer.busy
  const inlineError =
    transfer.error && transfer.commentCommitted
      ? translate('todo.comment_update_failed', undefined, {
          error: transfer.error,
        })
      : transfer.error || error
  const errorRef = useRef<HTMLParagraphElement>(null)
  useLayoutEffect(() => {
    if (inlineError) errorRef.current?.scrollIntoView?.({ block: 'nearest' })
  }, [inlineError])
  const canSend =
    !blocked &&
    !uploading &&
    !transfer.assignmentBlocked &&
    (transfer.closeWithComment
      ? Boolean(value.trim() || transfer.commentCommitted)
      : transfer.mode === 'child'
        ? Boolean(value.trim() || transfer.pendingChild)
        : Boolean(value.trim() || transfer.target || transfer.moveTarget))
  const sendLabel = transfer.closeWithComment
    ? translate('todo.comment_and_close_issue')
    : transfer.mode === 'child'
      ? translate('todo.send_and_create_child')
      : selectedShortcut?.kind === 'redeliver' && !transfer.moveTarget
        ? translate(
            value.trim() && !transfer.commentCommitted
              ? 'todo.send_and_redeliver'
              : 'todo.redeliver'
          )
        : issueActions && (transfer.target || transfer.moveTarget)
          ? translate(
              value.trim() && !transfer.commentCommitted
                ? 'todo.send_and_update_issue'
                : 'todo.update_issue'
            )
          : transfer.target
            ? translate(value.trim() ? 'todo.send_and_assign' : 'todo.assign_only')
            : issueActions
              ? translate('todo.comment_send')
              : labels.send
  const submit = (draft: string) => {
    if (canSend) void transfer.submit(draft)
  }
  const reselectLabel = translate('todo.assignment_reselect_short')

  const modeLabel = translate(
    transfer.mode === 'child' ? 'todo.create_child_issue' : 'todo.assign_current_issue'
  )
  const modeShortLabel = translate(
    transfer.mode === 'child' ? 'todo.comment_mode_child_short' : 'todo.comment_mode_current_short'
  )
  const ModeIcon = transfer.mode === 'child' ? GitBranch : ListTodo
  const hasSendOptions = Boolean(issueActions?.canToggle && !issueActions.closed)
  const modeControl = assignment?.createChild ? (
    <span
      className={
        hasSendOptions
          ? 'issue-composer-overflow-control inline-flex min-w-0'
          : 'inline-flex min-w-0'
      }
      title={modeLabel}
    >
      <SelectRoot
        value={normalizeSelectValue(transfer.mode)}
        onValueChange={selectedValue => {
          if (selectedValue !== null) return transfer.setMode(selectedValue as 'current' | 'child')
        }}
        disabled={blocked || Boolean(transfer.pendingChild)}
      >
        <SelectTrigger
          data-testid={`${testIds.form}-assignment-mode`}
          aria-label={`${translate('todo.comment_assignment_mode')}: ${modeLabel}`}
          data-assignment-mode={transfer.mode}
          appearance="composer"
          className="task-detail-comment-mode max-w-full"
        >
          <ModeIcon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span className="task-detail-comment-mode-label truncate text-xs">{modeShortLabel}</span>
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="current" disabled={assignment.canAssignCurrent === false}>
            {translate('todo.assign_current_issue')}
          </SelectItem>
          <SelectItem value="child" data-testid={`${testIds.form}-create-child`}>
            {translate('todo.create_child_issue')}
          </SelectItem>
        </SelectContent>
      </SelectRoot>
    </span>
  ) : null
  const assigneeTarget =
    selectedShortcut?.target ||
    transfer.target ||
    (transfer.mode === 'current' ? assignment?.currentTarget : undefined)
  const pendingControls = (
    <>
      {assignment ? (
        <>
          {!issueActions ? modeControl : null}
          {issueActions ? (
            <IssueCommentActionPicker
              testId={`${testIds.form}-assignee`}
              icon={isAgentAssignee(assigneeTarget) ? Bot : UserRound}
              label={translate('todo.comment_assign_action')}
              valuePrefix={
                transfer.mode === 'child' && !transfer.target
                  ? undefined
                  : translate('todo.comment_assign_prefix')
              }
              placeholder={translate('todo.comment_assign_placeholder')}
              currentLabel={
                transfer.mode === 'current'
                  ? assignment.currentAssignee
                  : translate('todo.unassigned')
              }
              unavailableLabel={transfer.invalidTarget ? reselectLabel : undefined}
              value={transfer.target}
              options={assigneeOptions}
              onChange={transfer.setTarget}
              disabled={
                blocked ||
                transfer.childTargetLocked ||
                (transfer.mode === 'current' && assignment.canAssignCurrent === false)
              }
              searchLabel={translate('todo.search_assignee')}
              emptyLabel={translate('todo.no_matching_assignee')}
              clearLabel={translate('todo.cancel_comment_assignment')}
            />
          ) : (
            <SearchableSelect
              testId={`${testIds.form}-assignee`}
              accessibleLabel={
                transfer.invalidTarget ? reselectLabel : translate('todo.comment_assign_to')
              }
              triggerTitle={transfer.invalidTarget ? reselectLabel : undefined}
              value={transfer.target}
              activateSelected={transfer.invalidTarget}
              onChange={transfer.setTarget}
              disabled={
                blocked ||
                transfer.childTargetLocked ||
                (transfer.mode === 'current' && assignment.canAssignCurrent === false)
              }
              searchPlaceholder={translate('todo.search_assignee')}
              emptyLabel={translate('todo.no_matching_assignee')}
              className="task-detail-comment-assignee"
              triggerContent={
                <>
                  {transfer.target ? (
                    <span className="truncate">
                      {transfer.invalidTarget
                        ? reselectLabel
                        : assigneeOptions.find(option => option.value === transfer.target)?.label}
                    </span>
                  ) : (
                    <span>
                      {translate(
                        transfer.mode === 'child' ? 'todo.unassigned' : 'todo.keep_assignee'
                      )}
                    </span>
                  )}
                  <ChevronDown className="h-4 w-4 shrink-0" />
                </>
              }
              options={assigneeOptions}
            />
          )}
        </>
      ) : null}
      {issueActions && transfer.mode === 'current' && issueActions.moves.length > 0 ? (
        <IssueCommentActionPicker
          testId={`${testIds.form}-move`}
          icon={ArrowRightLeft}
          label={translate('todo.comment_move_to')}
          valuePrefix={translate('todo.comment_move_prefix')}
          placeholder={translate('todo.comment_move_placeholder')}
          value={transfer.moveTarget}
          options={[
            { value: '', label: translate('todo.cancel_comment_move') },
            ...issueActions.moves,
          ]}
          onChange={transfer.setMove}
          disabled={blocked}
          searchLabel={translate('todo.search_comment_lane')}
          emptyLabel={translate('todo.no_comment_lane')}
          clearLabel={translate('todo.cancel_comment_move')}
        />
      ) : null}
    </>
  )

  return (
    <IssueCommentComposer
      data-testid={testIds.form}
      canSend={canSend}
      onSubmit={() => submit(value)}
      sendLabel={sendLabel}
      sendIcon={transfer.closeWithComment ? CircleCheck : ArrowUp}
      sendModeSelected={transfer.closeWithComment}
      workflow={Boolean(issueActions)}
      pendingActions={
        issueActions ? (
          <div className="task-detail-comment-pending-actions">{pendingControls}</div>
        ) : undefined
      }
      sendActions={
        hasSendOptions ? (
          <ActionMenu
            density="dense"
            testId={`${testIds.form}-send-actions`}
            ariaLabel={translate('todo.comment_send_actions')}
            icon={ChevronDown}
            triggerClassName={composerSendMenuClassName}
            placement="bottom-end"
            showTriggerTooltip={false}
            disabled={blocked}
            items={[
              ...(settings
                ? [
                    {
                      testId: `${testIds.form}-mobile-settings`,
                      label: labels.settings,
                      icon: SlidersHorizontal,
                      checked: settingsOpen,
                      className: 'md:hidden',
                      onSelect: () => setSettingsOpen(open => !open),
                    },
                  ]
                : []),
              ...(assignment?.createChild
                ? [
                    {
                      testId: `${testIds.form}-mobile-assign-current`,
                      label: translate('todo.assign_current_issue'),
                      icon: ListTodo,
                      checked: transfer.mode === 'current',
                      disabled:
                        assignment.canAssignCurrent === false || Boolean(transfer.pendingChild),
                      className: 'md:hidden',
                      onSelect: () => transfer.setMode('current'),
                    },
                    {
                      testId: `${testIds.form}-mobile-create-child`,
                      label: translate('todo.create_child_issue'),
                      icon: GitBranch,
                      checked: transfer.mode === 'child',
                      disabled: Boolean(transfer.pendingChild),
                      className: 'md:hidden',
                      onSelect: () => transfer.setMode('child'),
                    },
                  ]
                : []),
              {
                testId: `${testIds.form}-send-option`,
                label: translate('todo.comment_send_mode'),
                icon: ArrowUp,
                checked: !transfer.closeWithComment,
                disabled: uploading || Boolean(transfer.pendingChild),
                onSelect: () => transfer.selectCloseWithComment(false),
              },
              {
                testId: `${testIds.form}-close`,
                label: translate('todo.comment_and_close_issue'),
                icon: CircleCheck,
                checked: transfer.closeWithComment,
                disabled: uploading || Boolean(transfer.pendingChild),
                onSelect: () => transfer.selectCloseWithComment(true),
              },
            ]}
          />
        ) : undefined
      }
      sendTestId={testIds.send}
      before={attachments}
      input={
        <>
          <ComposerAutocompleteInput
            ref={setInputRef}
            value={value}
            onChange={onChange}
            onSubmit={nextValue => submit(nextValue ?? value)}
            canSend={canSend}
            disabled={blocked}
            placeholder={
              transfer.mode === 'child'
                ? translate('todo.child_issue_title_placeholder')
                : labels.placeholder
            }
            testId={testIds.input}
            translate={translate}
            className="task-detail-comment-editor"
            rows={2}
            textareaRef={editorRef}
            mentionScope="external"
            externalMentionCandidates={mentionCandidates}
            onActivateMention={assignment && !blocked ? transfer.suggestReference : undefined}
            sendKey={sendKey}
            onPasteFiles={onSelectFiles ? files => void onSelectFiles(files) : undefined}
          />
        </>
      }
      actions={
        <>
          {settings && (
            <ControlButton
              variant="unstyled"
              type="button"
              data-testid={testIds.settings}
              className={hasSendOptions ? 'issue-composer-overflow-control' : undefined}
              aria-label={labels.settings}
              title={labels.settings}
              disabled={blocked}
              aria-expanded={settingsOpen}
              aria-controls={settingsId}
              onClick={() => setSettingsOpen(open => !open)}
            >
              <SlidersHorizontal className="h-4 w-4" />
            </ControlButton>
          )}
          <ControlInput
            ref={fileInput}
            data-testid={testIds.file}
            type="file"
            multiple
            hidden
            disabled={!onSelectFiles || blocked}
            onChange={event => {
              const files = Array.from(event.target.files ?? [])
              if (files.length) void onSelectFiles?.(files)
              event.target.value = ''
            }}
          />
          {onSelectFiles ? (
            <ControlButton
              variant="unstyled"
              type="button"
              data-testid={testIds.attach}
              aria-label={labels.attach}
              title={labels.attach}
              disabled={blocked}
              onClick={() => fileInput.current?.click()}
            >
              {issueActions ? <Plus className="h-4 w-4" /> : <Paperclip className="h-4 w-4" />}
            </ControlButton>
          ) : null}
          {issueActions ? (
            <ControlButton
              variant="unstyled"
              type="button"
              data-testid={`${testIds.form}-mention`}
              aria-label={translate('todo.comment_mention')}
              title={translate('todo.comment_mention')}
              disabled={blocked}
              onClick={() => {
                const insertion = composerRef.current?.captureInsertion?.()
                if (!insertion?.insertText('@'))
                  composerRef.current?.setValue(
                    `${value}${value && !/\s$/.test(value) ? ' ' : ''}@`
                  )
                composerRef.current?.focus()
              }}
            >
              <AtSign className="h-4 w-4" />
            </ControlButton>
          ) : null}
          {issueActions ? modeControl : null}
          {transfer.suggestion ? (
            <div
              role="group"
              data-testid={`${testIds.form}-assignee-suggestion`}
              aria-label={translate('todo.assignment_suggestion', undefined, {
                name: transfer.suggestion.label,
              })}
              className="inline-flex min-w-0 shrink items-center gap-1 rounded-lg bg-muted px-1 text-sm text-text-secondary"
            >
              <span className="shrink-0 pl-1 text-text-muted">
                {translate('todo.comment_assign_to')}
              </span>
              <span className="min-w-0 truncate px-1">{transfer.suggestion.label}</span>
              <ControlButton
                variant="unstyled"
                type="button"
                data-testid={`${testIds.form}-assignee-confirm`}
                aria-label={translate('todo.confirm_assignment')}
                title={translate('todo.confirm_assignment')}
                disabled={blocked || uploading}
                onClick={transfer.acceptSuggestion}
                className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded text-text-primary hover:bg-background disabled:opacity-50"
              >
                <Check className="h-3.5 w-3.5" />
              </ControlButton>
              <ControlButton
                variant="unstyled"
                type="button"
                data-testid={`${testIds.form}-assignee-dismiss`}
                aria-label={translate('todo.dismiss_assignment_suggestion')}
                title={translate('todo.dismiss_assignment_suggestion')}
                disabled={blocked}
                onClick={transfer.dismissSuggestion}
                className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded text-text-muted hover:bg-background disabled:opacity-50"
              >
                <X className="h-3.5 w-3.5" />
              </ControlButton>
            </div>
          ) : null}
          {!issueActions ? <span className="flex-1" /> : null}
          {!issueActions ? pendingControls : null}
        </>
      }
      after={
        <>
          {settingsOpen && settings ? (
            <div id={settingsId} className="task-detail-comment-settings">
              {settings}
            </div>
          ) : null}
          {inlineError ? (
            <p ref={errorRef} role="alert" className="task-detail-comment-inline-error">
              {inlineError}
            </p>
          ) : null}
        </>
      }
    />
  )
}
