import { useMemo, useState, useSyncExternalStore, type ComponentProps } from 'react'
import { createMentionSearchClient } from '@/features/browser-tabs/browserTabSearchClient'
import TabSearchWorker from '@/features/browser-tabs/browserTabSearch.worker?worker'
import { useTranslation } from '@/hooks/useTranslation'
import { ScopedDraftChatInput } from './BufferedChatInput'
import type { RightWorkspacePanelProps } from './workspace-panels/RightWorkspacePanel.types'

export function BrowserMentionChatInput({
  browserStates,
  ...props
}: Omit<ComponentProps<typeof ScopedDraftChatInput>, 'externalMentionCandidates'> &
  Pick<RightWorkspacePanelProps, 'browserStates'>) {
  const { t } = useTranslation('common')
  const category = t('workbench.browser_mention')
  const [client] = useState(() => createMentionSearchClient(() => new TabSearchWorker()))
  const source = useMemo(() => client(browserStates, category), [client, browserStates, category])
  const search = useSyncExternalStore(source.subscribe, source.getSnapshot)
  return <ScopedDraftChatInput {...props} externalMentionCandidates={search} />
}
