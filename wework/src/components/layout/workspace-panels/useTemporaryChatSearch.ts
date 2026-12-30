import { useCallback, useMemo } from 'react'
import type { RuntimeTaskAddress } from '@/types/api'
import type { RuntimeTranscriptLoader } from '@/types/workbench'
import type { WorkbenchPaneContextValue } from '@/features/workbench/workbenchContextTypes'
import { runtimeConversationKey } from '@/features/workbench/runtimeConversationCache'
import { abortableRuntimeRead } from '@/features/workbench/runtimeConversationReadCancellation'
import { useRuntimeConversationSearch } from '../useRuntimeConversationSearch'
import { conversationOutcomePresentation } from './conversationOutcomePresentation'

interface UseTemporaryChatSearchOptions {
  active: boolean
  address: RuntimeTaskAddress | null
  hideProcessing: boolean
  hasHistorySource: boolean
  searchRuntimeTranscript?: WorkbenchPaneContextValue['searchRuntimeTranscriptForPane']
  loadRuntimeTranscript: RuntimeTranscriptLoader
}

export function useTemporaryChatSearch({
  active,
  address,
  hideProcessing,
  hasHistorySource,
  searchRuntimeTranscript,
  loadRuntimeTranscript,
}: UseTemporaryChatSearchOptions) {
  const canSearchPersisted = Boolean(
    active && address && !hasHistorySource && searchRuntimeTranscript
  )
  const target = useMemo(
    () =>
      canSearchPersisted && address ? { key: runtimeConversationKey(address), address } : null,
    [address, canSearchPersisted]
  )
  const searchTranscript = useCallback(
    (targetAddress: RuntimeTaskAddress, query: string) =>
      searchRuntimeTranscript!(
        targetAddress,
        query,
        hideProcessing ? { outcomeOnly: true } : undefined
      ),
    [hideProcessing, searchRuntimeTranscript]
  )
  const loadTranscript = useCallback<RuntimeTranscriptLoader>(
    (targetAddress, options = {}) => {
      const read = loadRuntimeTranscript(targetAddress, options)
      return options.signal ? abortableRuntimeRead(read, options.signal) : read
    },
    [loadRuntimeTranscript]
  )
  const searchOptions = useMemo(
    () => ({
      target,
      getTarget: () => target,
      searchTranscript,
      loadTranscript,
    }),
    [loadTranscript, searchTranscript, target]
  )
  const conversationSearch = useRuntimeConversationSearch(searchOptions)
  const searchPage = useMemo(() => {
    if (!conversationSearch.page) return null
    if (!hideProcessing) return conversationSearch.page
    const outcome = conversationOutcomePresentation(
      conversationSearch.page.messages,
      conversationSearch.page.turns
    )
    return {
      ...conversationSearch.page,
      messages: outcome.messages,
      turns: outcome.turns,
    }
  }, [conversationSearch.page, hideProcessing])

  return {
    onSearchTranscript: canSearchPersisted ? conversationSearch.search : undefined,
    onEnsureSearchMatch: canSearchPersisted ? conversationSearch.ensureMatch : undefined,
    searchPage,
    onLoadSearchContext: canSearchPersisted ? conversationSearch.loadMoreContext : undefined,
    onReleaseSearchPage: conversationSearch.releasePage,
  }
}
