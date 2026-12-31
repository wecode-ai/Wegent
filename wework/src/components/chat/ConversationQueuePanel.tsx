import {
  ConversationQueuePanel as SharedConversationQueuePanel,
  type ConversationQueuePanelProps,
} from '@wegent/collaboration/conversation/ConversationQueuePanel'
import { useMemo } from 'react'
import { useTranslation } from '@/hooks/useTranslation'
import { createCollaborationTranslator } from '@wegent/collaboration'
export type LocalConversationQueueProps = Omit<ConversationQueuePanelProps, 'translate'>

export function ConversationQueuePanel(props: LocalConversationQueueProps) {
  const { i18n, t } = useTranslation('common')
  const { queuedMessages } = props
  // Restored before the saved language is applied, so the reason is translated only here.
  const messages = useMemo(
    () =>
      queuedMessages.map(message =>
        message.restoreIssue && !message.error
          ? { ...message, error: t(`workbench.queue_restored_${message.restoreIssue}`) }
          : message
      ),
    [queuedMessages, t]
  )
  return (
    <SharedConversationQueuePanel
      {...props}
      queuedMessages={messages}
      translate={createCollaborationTranslator(i18n.language.startsWith('zh') ? 'zh-CN' : 'en')}
    />
  )
}
