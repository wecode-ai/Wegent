import { createAsyncResource, getIdleResourceSnapshot } from '@wegent/chat-core/async-resource'
import { createElement, Fragment, useMemo, useSyncExternalStore, type ComponentType } from 'react'

import { DshSlotSurface } from './DshSlotSurface'
import {
  matchesConversationSummaryContext,
  type ConversationSummaryContext,
} from './conversationSummarySurface'
import { getLoadedDshUiModule, importDshUiModule } from './dshUiModules'
import { WEWORK_DSH_SLOTS, type WeworkDshSlotEntry, type WeworkDshSlotName } from './dshUiSlots'
import { useDshSlotEntries } from './useDshSlotEntries'

interface WeworkDshContributionEntry extends WeworkDshSlotEntry {
  module?: string
}

interface DshContributionSlotSurfaceProps {
  attachedClassName?: string
  entryId?: string
  props?: object
  slot: WeworkDshSlotName
}

interface DshContributionModule {
  default: ComponentType<object>
}

function DshContributionModuleLoader({ module, props }: { module: string; props: object }) {
  const resource = useMemo(
    () =>
      createAsyncResource(module, () => importDshUiModule<DshContributionModule>(module), {
        initialData: getLoadedDshUiModule<DshContributionModule>(module) ?? undefined,
      }),
    [module]
  )
  const snapshot = useSyncExternalStore(
    resource.subscribe,
    resource.getSnapshot,
    getIdleResourceSnapshot
  )
  const loaded = snapshot.data
  const error = snapshot.error

  if (error) throw error
  if (!loaded) return null
  return createElement(loaded.default, props)
}

export function DshContributionSlotSurface({
  attachedClassName,
  entryId,
  props = {},
  slot,
}: DshContributionSlotSurfaceProps) {
  const entries = useDshSlotEntries<WeworkDshContributionEntry>(slot)
  const isConversationSummary = slot === WEWORK_DSH_SLOTS.conversationSummary
  const context =
    'context' in props && typeof props.context === 'object' && props.context !== null
      ? (props.context as ConversationSummaryContext)
      : {}
  const matchingEntries = isConversationSummary
    ? entries.filter(entry => matchesConversationSummaryContext(context, entry.when))
    : entries
  const visibleEntries = entryId
    ? matchingEntries.filter(entry => entry.id === entryId)
    : matchingEntries
  const singleOwner = isConversationSummary || slot === WEWORK_DSH_SLOTS.composerPrediction
  const renderedEntries = singleOwner ? visibleEntries.slice(0, 1) : visibleEntries

  if (renderedEntries.length === 0) return null

  return (
    <Fragment>
      {renderedEntries.map(entry =>
        entry.module ? (
          <DshContributionModuleLoader
            key={`${entry.id}:${entry.module}`}
            module={entry.module}
            props={props}
          />
        ) : (
          <DshSlotSurface
            key={entry.id}
            className={attachedClassName}
            entryId={entry.id}
            props={props}
            slot={slot}
          />
        )
      )}
    </Fragment>
  )
}
