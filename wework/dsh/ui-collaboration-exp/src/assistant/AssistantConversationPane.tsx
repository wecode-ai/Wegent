import type { AssistantMessageMotion } from '@/components/layout/workspace-panels/assistantMessageMotion'
import { TemporaryChatPanel } from '@/components/layout/workspace-panels/TemporaryChatPanel'
import { useOptionalCloudConnection } from '@/features/cloud-connection/useCloudConnection'
import { useWorkbench } from '@/features/workbench/useWorkbench'
import { workbenchOwnershipKey } from '@/features/workbench/workbenchOwnership'
import { useTranslation } from '@/hooks/useTranslation'
import { getStandInErrorMessage } from '@/lib/stand-in-error-message'
import type { RuntimeTaskAddress } from '@/types/api'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { useState, type ReactNode } from 'react'
import type { ExperiencePrivateConversation } from '../model'
import { useExperienceDraftInput } from '../useExperienceDraftInput'
import { acceptedAssistantConversation } from './acceptedAssistantConversations'
import { selectAssistantConversation } from './assistantConversationIdentity'
import { useAssistantSources } from './useAssistantSources'

export interface AssistantConversationPaneProps {
  active: boolean
  stoppedRoleIds?: readonly string[]
  stoppedContent?: ReactNode
  address: Pick<RuntimeTaskAddress, 'deviceId' | 'taskId'>
}

export function AssistantConversationPane(props: AssistantConversationPaneProps) {
  const { state } = useWorkbench()
  const connection = useOptionalCloudConnection()
  const accountKey = workbenchOwnershipKey(connection, state.user)
  return (
    <AssistantConversationContent
      key={JSON.stringify([accountKey, props.address.deviceId, props.address.taskId])}
      {...props}
      accountKey={accountKey}
    />
  )
}

function AssistantConversationContent({
  active,
  address,
  accountKey,
  stoppedRoleIds,
  stoppedContent,
}: AssistantConversationPaneProps & { accountKey: string }) {
  const { t } = useTranslation('collaborationExp')
  const { state, refreshWorkLists } = useWorkbench()
  const source = useAssistantSources(active, false)
  const [refreshError, setRefreshError] = useState<string | null>(null)
  const accepted = acceptedAssistantConversation(accountKey, address)
  const ownerId = source.ownerId
  const conversation =
    ownerId !== undefined
      ? selectAssistantConversation(
          {
            ownerUserId: ownerId,
            inboxDeviceId: source.deviceId,
            inbox: source.inbox.items,
            runtimeWork: state.runtimeWork,
            accepted: accepted?.conversation ?? null,
          },
          address
        )
      : null
  if (!conversation)
    return (
      <div className="flex h-full min-h-0 flex-col">
        <div
          role={source.error ? 'alert' : 'status'}
          className="p-4 text-sm text-text-secondary"
          data-testid="collaboration-exp-assistant-conversation-unavailable"
        >
          {source.loading || state.runtimeWork === null
            ? t('assistant.loading')
            : t('assistant.conversationUnavailable')}
          {source.error ? <p className="mt-2">{getStandInErrorMessage(source.error)}</p> : null}
          {refreshError && (
            <p role="alert" className="mt-2">
              {refreshError}
            </p>
          )}
          <ControlButton
            variant="unstyled"
            type="button"
            data-testid="collaboration-exp-assistant-conversation-retry"
            onClick={() => {
              setRefreshError(null)
              source.refresh()
              source.inbox.refresh()
              void refreshWorkLists().catch(cause => setRefreshError(getStandInErrorMessage(cause)))
            }}
            className="mt-2 min-h-11 underline md:min-h-8"
          >
            {t('assistant.retry')}
          </ControlButton>
        </div>
        {stoppedContent}
      </div>
    )
  return (
    <VerifiedAssistantConversation
      active={active}
      accountKey={accountKey}
      conversation={conversation}
      initialMessageMotion={accepted?.motion}
      stoppedContent={stoppedContent}
      roleStopped={Boolean(
        conversation.assistantRoleId && stoppedRoleIds?.includes(conversation.assistantRoleId)
      )}
    />
  )
}

function VerifiedAssistantConversation({
  active,
  accountKey,
  conversation,
  roleStopped,
  initialMessageMotion,
  stoppedContent,
}: {
  active: boolean
  accountKey: string
  conversation: ExperiencePrivateConversation
  roleStopped: boolean
  initialMessageMotion?: AssistantMessageMotion
  stoppedContent?: ReactNode
}) {
  const { t } = useTranslation('collaborationExp')
  const { t: common } = useTranslation('common')
  const scopeKey = JSON.stringify([
    'collaboration-exp-assistant-conversation',
    conversation.ownerUserId,
    conversation.address.deviceId,
    conversation.address.taskId,
  ])
  const draft = useExperienceDraftInput({ accountKey, scopeKey, inputKey: 'discussion' })
  return (
    <div
      className="flex h-full min-h-0 flex-col"
      data-testid="collaboration-exp-assistant-conversation-pane"
    >
      {Boolean(draft.persistenceError) && (
        <p role="alert" className="px-4 py-2 text-sm text-error">
          {t('assistant.draftPersistenceFailed')}
        </p>
      )}
      <TemporaryChatPanel
        currentProject={null}
        source={conversation.address}
        initialAddress={conversation.address}
        controlledAddress={conversation.address}
        instanceId={scopeKey}
        testId="collaboration-exp-assistant-conversation"
        draft={{
          value: draft.value,
          onChange: draft.setValue,
          beginSubmission: draft.beginSubmission,
        }}
        sendEphemeral={false}
        nativeConversation
        isAssistantView
        readOnly={roleStopped || Boolean(stoppedContent)}
        initialAssistantMessageMotion={initialMessageMotion}
        active={active}
        searchActive={active}
        emptyStateText={t('assistant.conversationEmpty')}
        placeholder={t('assistant.placeholder')}
      />
      {roleStopped && !stoppedContent && (
        <p role="status" className="px-4 py-3 text-sm text-text-secondary">
          {common('standIn.errors.stand_in_role_stopped')}
        </p>
      )}
      {stoppedContent}
    </div>
  )
}
