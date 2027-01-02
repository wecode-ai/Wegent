import { createAsyncResource, getIdleResourceSnapshot } from '@wegent/chat-core/async-resource'
import {
  createElement,
  Fragment,
  useMemo,
  useState,
  useSyncExternalStore,
  type ComponentType,
  type ReactNode,
} from 'react'
import { ExperienceErrorBoundary } from '@/components/common/ExperienceErrorBoundary'
import { useTranslation } from '@/hooks/useTranslation'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'

import { DshSlotSurface } from './DshSlotSurface'
import {
  matchesConversationSummaryContext,
  type ConversationSummaryContext,
} from './conversationSummarySurface'
import { getLoadedDshUiModule, importDshUiModule, retryUnloadedDshUiModule } from './dshUiModules'
import { WEWORK_DSH_SLOTS, type WeworkDshSlotEntry, type WeworkDshSlotName } from './dshUiSlots'
import { useDshSlotEntries } from './useDshSlotEntries'

export interface WeworkDshContributionEntry extends WeworkDshSlotEntry {
  module?: string
  component?: ComponentType<object>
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

function selectSummaryContributions(entries: readonly WeworkDshContributionEntry[]) {
  const owner = entries.find(entry => entry.presentation !== 'section')
  const sections = entries.filter(entry => entry.presentation === 'section')
  return owner ? [owner, ...sections] : sections
}

function SummarySection({
  entry,
  children,
}: {
  entry: WeworkDshContributionEntry
  children: ReactNode
}) {
  const { t } = useTranslation('common')
  const [revision, setRevision] = useState(0)
  return (
    <ExperienceErrorBoundary
      key={revision}
      fallback={
        <section
          role="alert"
          className="mt-3 flex items-center justify-between border-t border-border pt-3 text-sm text-text-secondary"
          data-testid={`conversation-summary-section-error-${entry.id}`}
        >
          <span>{t('workbench.load_failed')}</span>
          <ControlButton
            type="button"
            variant="ghost"
            size="sm"
            data-testid={`conversation-summary-section-retry-${entry.id}`}
            onClick={() => {
              if (entry.module) retryUnloadedDshUiModule(entry.module)
              setRevision(current => current + 1)
            }}
          >
            {t('workbench.retry')}
          </ControlButton>
        </section>
      }
    >
      {children}
    </ExperienceErrorBoundary>
  )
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
  const renderedEntries = isConversationSummary
    ? selectSummaryContributions(visibleEntries)
    : slot === WEWORK_DSH_SLOTS.composerPrediction
      ? visibleEntries.slice(0, 1)
      : visibleEntries

  if (renderedEntries.length === 0) return null

  return (
    <Fragment>
      {renderedEntries.map(entry => {
        const contribution = (
          <DshContribution
            entry={entry}
            slot={slot}
            props={props}
            attachedClassName={attachedClassName}
          />
        )
        const key = `${entry.id}:${entry.module ?? ''}`
        return isConversationSummary && entry.presentation === 'section' ? (
          <SummarySection key={key} entry={entry}>
            {contribution}
          </SummarySection>
        ) : (
          <Fragment key={key}>{contribution}</Fragment>
        )
      })}
    </Fragment>
  )
}

export function DshContribution({
  entry,
  slot,
  props = {},
  attachedClassName,
}: Omit<DshContributionSlotSurfaceProps, 'entryId'> & { entry: WeworkDshContributionEntry }) {
  return typeof entry.component === 'function' ? (
    createElement(entry.component, props)
  ) : entry.module ? (
    <DshContributionModuleLoader module={entry.module} props={props} />
  ) : (
    <DshSlotSurface className={attachedClassName} entryId={entry.id} props={props} slot={slot} />
  )
}
