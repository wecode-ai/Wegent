import { IssueMainCommentComposer } from '@wegent/collaboration'
import type { ComposerExternalMentionCandidate } from '@wegent/collaboration/composer/composerAutocompleteInputTypes'
import { useContext } from 'react'
import type { ProjectChatControls, ProjectWorkControls } from '@/components/chat/ChatInput'
import type { ProjectChatMention } from '@/api/backend/projectChatSocket'
import { AttachmentBadges } from '@/components/chat/composer/AttachmentBadges'
import { ModelSelector } from '@/components/chat/composer/ModelSelector'
import { ProjectWorkBar } from '@/components/chat/composer/ProjectWorkBar'
import { PermissionModeSelector } from '@/components/chat/composer/PermissionModeSelector'
import {
  RUNTIME_COMMAND_APPROVAL_OPTION,
  RUNTIME_PERMISSION_MODE_OPTION,
  runtimeCommandApprovalMode,
  runtimePermissionMode,
} from '@/features/workbench/runtimePermissionMode'
import type { CollaborationTranslate } from '@wegent/collaboration'
import { useTranslation } from '@/hooks/useTranslation'
import { WorkbenchContext } from '@/features/workbench/workbenchContexts'
import { ReplyPredictionProvider } from '@/features/reply-predictions/ReplyPredictionProvider'

export function TaskCommentComposer({
  issueActions,
  assignment,
  value,
  onChange,
  onSubmit,
  disabled,
  sending,
  error,
  mentionCandidates = [],
  translate,
  controls,
  projectWork,
  serverExecution = false,
  placeholder,
  predictionAddress,
}: {
  issueActions?: import('@wegent/collaboration').CommentIssueActions
  assignment?: import('@wegent/collaboration').CommentAssignment
  value: string
  onChange: (value: string) => void
  onSubmit: (
    body: string,
    mentions: ProjectChatMention[],
    options?: import('@wegent/collaboration').CommentSubmissionOptions
  ) => void | boolean | Promise<void | boolean>
  disabled: boolean
  sending: boolean
  error: string | null
  mentionCandidates?: ComposerExternalMentionCandidate[]
  translate: CollaborationTranslate
  controls: ProjectChatControls
  projectWork: ProjectWorkControls
  serverExecution?: boolean
  placeholder?: string
  predictionAddress?: import('@/types/api').RuntimeTaskAddress | null
}) {
  const { t } = useTranslation('common')
  const workbench = useContext(WorkbenchContext)
  const sendKey = workbench?.state?.user?.preferences?.send_key ?? 'enter'
  const canMentionAgent = mentionCandidates.some(candidate => candidate.type === 'agent')
  const prompt =
    t('workbench.task_activity_placeholder') +
    (canMentionAgent ? t('workbench.task_discussion_mention_hint') : '') +
    (sendKey === 'enter' ? t('workbench.task_discussion_enter_hint') : '')
  return (
    <ReplyPredictionProvider
      address={predictionAddress}
      blocked={
        disabled || sending || controls.attachments.length > 0 || controls.uploadingFiles.size > 0
      }
    >
      <IssueMainCommentComposer
        issueActions={issueActions}
        labelCurrentAssignee={false}
        assignment={assignment}
        value={value}
        onChange={onChange}
        onSubmit={onSubmit}
        disabled={disabled}
        sending={sending}
        uploading={controls.uploadingFiles.size > 0}
        error={error}
        sendKey={sendKey}
        mentionCandidates={mentionCandidates}
        translate={translate}
        labels={{
          placeholder: placeholder ?? prompt,
          send: t('workbench.send_message'),
          attach: t('workbench.task_activity_attachment_attach'),
          settings: t('workbench.task_activity_execution_settings'),
        }}
        onSelectFiles={controls.handleFileSelect}
        attachments={
          <AttachmentBadges
            attachments={controls.attachments}
            uploadingFiles={controls.uploadingFiles}
            errors={controls.errors}
            onDismissAttachmentError={controls.dismissAttachmentError}
            onRemoveAttachment={controls.removeAttachment}
          />
        }
        settings={
          serverExecution ? undefined : (
            <>
              {projectWork.projects.length > 0 ? (
                <ProjectWorkBar
                  {...projectWork}
                  showClearButton={projectWork.showProjectClearButton}
                />
              ) : null}
              <ModelSelector
                models={controls.models}
                selectedModel={controls.selectedModel}
                selectedModelOptions={controls.selectedModelOptions}
                disabled={disabled || sending}
                onSelectModel={controls.setSelectedModel}
                onSelectModelOption={controls.setSelectedModelOption}
              />
              <PermissionModeSelector
                value={runtimePermissionMode(controls.selectedModelOptions)}
                commandApproval={runtimeCommandApprovalMode(controls.selectedModelOptions)}
                onCommandApprovalChange={mode =>
                  controls.setSelectedModelOption(RUNTIME_COMMAND_APPROVAL_OPTION, mode)
                }
                disabled={disabled || sending}
                onChange={(mode, approval) => {
                  if (approval)
                    controls.setSelectedModelOption(RUNTIME_COMMAND_APPROVAL_OPTION, approval)
                  controls.setSelectedModelOption(RUNTIME_PERMISSION_MODE_OPTION, mode)
                }}
              />
            </>
          )
        }
      />
    </ReplyPredictionProvider>
  )
}
