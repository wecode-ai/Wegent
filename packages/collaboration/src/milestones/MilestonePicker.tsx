import { SearchableSelect } from '../controls/SearchableSelect'
import { Button as ControlButton } from '../markdown/Button'
import { Milestone, ChevronDown } from 'lucide-react'
import { useCallback, useState, useSyncExternalStore } from 'react'
import { getIdleResourceSnapshot } from '@wegent/chat-core/async-resource'
import type { MilestonesApi } from './types'
import { useMilestones } from './useMilestones'

export function MilestonePicker({
  api,
  query: providedQuery,
  placeholder,
  onMissingValue,
  projectId,
  value,
  onChange,
  disabled,
  compact = false,
  appearance = 'field',
  triggerClassName,
  label,
  noneLabel,
  errorLabel,
  retryLabel,
  allLabel,
  searchLabel = label,
  emptyLabel = noneLabel,
  noMilestonesLabel,
  setMilestoneLabel,
  testId = 'issue-milestone',
}: {
  api?: MilestonesApi
  query?: ReturnType<typeof useMilestones>
  placeholder?: string
  onMissingValue?(): void
  projectId: string
  value: string | null | undefined
  onChange(value: string | null): Promise<void> | void
  disabled?: boolean
  compact?: boolean
  appearance?: 'field' | 'property' | 'chip'
  triggerClassName?: string
  label: string
  noneLabel: string
  errorLabel: string
  retryLabel: string
  allLabel?: string
  searchLabel?: string
  emptyLabel?: string
  noMilestonesLabel?: string
  setMilestoneLabel?: string
  testId?: string
}) {
  const propertyChip = appearance === 'chip'
  const property = appearance !== 'field'
  const ownedQuery = useMilestones(api, projectId, providedQuery === undefined)
  const source = providedQuery ?? ownedQuery
  const { observeSelection } = source
  const subscribe = useCallback(
    (listener: () => void) => observeSelection(listener, value, onMissingValue),
    [observeSelection, value, onMissingValue]
  )
  const snapshot = useSyncExternalStore(subscribe, source.getSnapshot, getIdleResourceSnapshot)
  const query = {
    items: snapshot.data ?? [],
    loading: source.enabled && (snapshot.status === 'idle' || snapshot.status === 'loading'),
    error: snapshot.status === 'error',
    reload: source.reload,
  }
  const selectedTitle =
    query.items.find(item => item.id === value)?.title ??
    (value === 'all' ? allLabel : value === undefined ? placeholder : value ? label : noneLabel) ??
    label
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  if (!api) return null
  const visibleMilestones = query.items.filter(
    item => allLabel || item.state === 'open' || item.id === value
  )
  const hasNoSelectableMilestones = !allLabel && value === null && visibleMilestones.length === 0
  return (
    <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2 text-sm leading-normal">
      {!compact && !property && !allLabel ? (
        <span className="shrink-0 text-text-secondary">{label}</span>
      ) : null}
      <SearchableSelect
        testId={testId}
        accessibleLabel={label}
        tooltip={propertyChip && !value ? (setMilestoneLabel ?? selectedTitle) : selectedTitle}
        appearance={propertyChip ? 'chip' : property && compact ? 'property' : 'outline'}
        density={allLabel ? 'compact' : compact || property ? 'dense' : 'default'}
        value={value === undefined ? null : (value ?? '')}
        disabled={disabled || busy || query.loading || query.error}
        searchPlaceholder={searchLabel}
        emptyLabel={
          hasNoSelectableMilestones ? (noMilestonesLabel ?? emptyLabel) : emptyLabel
        }
        className={
          propertyChip
            ? undefined
            : (triggerClassName ??
              (property
                ? 'task-detail-state-assignee'
                : (allLabel ? 'milestone-picker-filter project-board-compact-action ' : '') +
                  'inline-flex min-h-8 min-w-0 max-w-full items-center gap-2 rounded-lg border border-border bg-background px-3 text-xs text-text-secondary hover:bg-muted max-md:min-h-11'))
        }
        triggerContent={
          <>
            {property ? <Milestone aria-hidden="true" size={16} /> : null}
            {allLabel && !property ? (
              <Milestone className="project-board-action-icon h-4 w-4" aria-hidden="true" />
            ) : null}
            <span
              className={
                propertyChip
                  ? 'desktop-issue-property-label'
                  : `${allLabel && !property ? 'project-board-action-label ' : ''}max-w-40 truncate`
              }
            >
              {selectedTitle}
            </span>
            {!propertyChip && (
              <ChevronDown
                className={`${allLabel && !property ? 'project-board-action-chevron ' : ''}h-3 w-3 shrink-0`}
                aria-hidden="true"
              />
            )}
          </>
        }
        options={
          hasNoSelectableMilestones
            ? []
            : [
                ...(allLabel ? [{ value: 'all', label: allLabel }] : []),
                { value: '', label: noneLabel },
                ...(value && value !== 'all' && !query.items.some(item => item.id === value)
                  ? [{ value, label }]
                  : []),
                ...visibleMilestones.map(item => ({ value: item.id, label: item.title })),
              ]
        }
        onChange={next => {
          setBusy(true)
          setFailed(false)
          void Promise.resolve()
            .then(() => onChange(next || null))
            .catch(() => setFailed(true))
            .finally(() => setBusy(false))
        }}
      />
      {query.error || failed ? (
        <span role="alert" className="text-destructive">
          {errorLabel}
          {query.error ? (
            <ControlButton
              variant="unstyled"
              type="button"
              data-testid={`${testId}-retry`}
              onClick={query.reload}
              className="ml-2 underline"
            >
              {retryLabel}
            </ControlButton>
          ) : null}
        </span>
      ) : null}
    </div>
  )
}
