import type { StandInExecutorApi } from '@/api/standIn'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import { navigateTo } from '@/lib/navigation'
import {
  createAsyncResource,
  getIdleResourceSnapshot,
  subscribeIdleResource,
} from '@wegent/chat-core/async-resource'
import { runtimeMessageToWorkbenchMessage } from '@wegent/chat-core/runtime-transcript'
import { ScrollableMessageArea } from '@wegent/collaboration/conversation'
import { useMemo, useSyncExternalStore } from 'react'
import type { AssistantMessageEntry } from './standInEntry'
import { StandInRouteFailure, StandInRouteLoading } from './StandInRouteState'

/** A receipt owns this focused view; never merge an old notification into live history. */
export function AssistantMessageFocus({
  entry,
  userId,
  api,
  active,
}: {
  entry: AssistantMessageEntry
  userId: number
  api: StandInExecutorApi | undefined
  active: boolean
}) {
  const { t } = useTranslation('common')
  const resource = useMemo(
    () =>
      createAsyncResource(JSON.stringify(entry), async () => {
        if (String(userId) !== entry.userId || !api)
          throw new Error('Assistant message access unavailable')
        const receipt = await api.readAssistantMessage(entry.deviceId, {
          userId,
          roleId: entry.profileId,
          clientMessageId: entry.clientMessageId,
          conversationScope: entry.scope === 'collaboration' ? 'collaboration' : null,
        })
        return { ...receipt, messages: [runtimeMessageToWorkbenchMessage(receipt.message)] }
      }),
    [api, entry, userId]
  )
  const snapshot = useSyncExternalStore(
    active ? resource.subscribe : subscribeIdleResource,
    resource.getSnapshot,
    getIdleResourceSnapshot
  )
  const onReturn = () =>
    navigateTo(
      '/stand-in?' +
        new URLSearchParams({
          userId: String(userId),
          deviceId: entry.deviceId,
          profileId: entry.profileId,
        })
    )
  if (snapshot.error)
    return (
      <StandInRouteFailure
        title={t('standIn.messageLink.title')}
        description={t('standIn.messageLink.unavailable')}
        onRetry={() => void resource.reload()}
        onReturn={onReturn}
      />
    )
  if (!snapshot.data) return <StandInRouteLoading />
  const receipt = snapshot.data
  return (
    <section className="flex min-h-0 flex-1 flex-col" data-testid="assistant-message-focus">
      <header className="flex items-center justify-between border-b border-border px-5 py-3">
        <h2 className="heading-sm">{receipt.assistantTitle || t('standIn.messageLink.title')}</h2>
        <Button variant="ghost" data-testid="assistant-message-return" onClick={onReturn}>
          {t('standIn.messageLink.back')}
        </Button>
      </header>
      <ScrollableMessageArea
        messages={receipt.messages}
        showProcessingStatus={false}
        conversationKey={JSON.stringify([entry.deviceId, receipt.taskId, receipt.threadId])}
        messageTarget={{ messageId: receipt.messages[0].id, requestKey: entry.focusRequest }}
        className="min-h-0 flex-1"
        messageListClassName="assistant-chat-transcript pt-5 pb-4"
      />
    </section>
  )
}
