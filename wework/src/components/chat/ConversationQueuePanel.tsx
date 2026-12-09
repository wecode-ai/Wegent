import {
  ConversationQueuePanel as SharedConversationQueuePanel,
  type ConversationQueuePanelProps,
} from '@wegent/collaboration/conversation/ConversationQueuePanel'
import { useTranslation } from '@/hooks/useTranslation'
import { createCollaborationTranslator } from '@wegent/collaboration'
export type LocalConversationQueueProps = Omit<ConversationQueuePanelProps, 'translate'>

export function ConversationQueuePanel(props: LocalConversationQueueProps) {
  const { i18n } = useTranslation('common')
  return (
    <SharedConversationQueuePanel
      {...props}
      translate={createCollaborationTranslator(i18n.language.startsWith('zh') ? 'zh-CN' : 'en')}
    />
  )
}
