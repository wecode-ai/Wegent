import { useMemo, useState, useSyncExternalStore, type ComponentProps } from 'react'
import {
  createBrowserMentionIndex,
  createTabSearchSource,
} from '@/features/browser-tabs/browserMentions'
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
  const [index] = useState(() => createBrowserMentionIndex())
  const source = useMemo(
    () => createTabSearchSource(size => index.sync(browserStates, category, size), index.search),
    [index, browserStates, category]
  )
  const search = useSyncExternalStore(source.subscribe, source.getSnapshot)
  return <ScopedDraftChatInput {...props} externalMentionCandidates={search} />
}
