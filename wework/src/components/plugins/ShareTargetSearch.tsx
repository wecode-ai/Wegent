import { useTranslation } from '@/hooks/useTranslation'
import type { PluginAccessTarget } from '@/types/api'
import { SearchableSelect } from '@wegent/collaboration/controls/SearchableSelect'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { useState } from 'react'
import { type ShareSearchProps, useShareTargetSearch } from './useShareTargetSearch'

interface ShareTargetSearchProps extends ShareSearchProps {
  onSelect(target: PluginAccessTarget): void
  disabled?: boolean
  label?: string
  descriptionId?: string
  initiallyOpen?: boolean
  testId?: string
  optionTestId?(target: PluginAccessTarget): string
}

export function ShareTargetSearch(props: ShareTargetSearchProps) {
  const { t } = useTranslation('common')
  const [query, setQuery] = useState('')
  const [open, setOpen] = useState(props.initiallyOpen ?? true)
  const { targets, users, groups } = useShareTargetSearch(query, props)
  const searchLabel = props.label ?? t('workbench.plugins_share_search')
  const testId = props.testId ?? 'plugin-share-search'
  const failure =
    users.retry && groups.retry
      ? t('workbench.mention_search_error')
      : users.retry
        ? t('workbench.share_member_search_failed')
        : groups.retry
          ? t('workbench.share_department_search_failed')
          : null

  return (
    <SearchableSelect
      testId={testId + '-trigger'}
      searchTestId={testId}
      menuTestId={testId + '-results'}
      accessibleLabel={searchLabel}
      searchPlaceholder={searchLabel}
      searchDescriptionId={props.descriptionId}
      disabled={props.disabled}
      emptyLabel={t('workbench.mention_no_results')}
      open={open}
      value=""
      query={query}
      onSearchChange={setQuery}
      filter={false}
      options={Array.from(targets, ([value, { target, path }]) => ({
        value,
        label: target.displayName,
        description: path
          ? t('workbench.plugins_share_department') + ' · ' + path
          : t('workbench.plugins_share_member'),
        badge: path ? (
          <span className="shrink-0 text-xs text-text-secondary" title={path}>
            #{target.entityId}
          </span>
        ) : undefined,
        testId:
          props.optionTestId?.(target) ??
          'plugin-share-' + target.entityType + '-' + target.entityId,
      }))}
      onChange={value => {
        const entry = targets.get(value)
        if (entry) props.onSelect(entry.target)
        setQuery('')
      }}
      onOpenChange={next => {
        setOpen(next)
        if (!next) setQuery('')
      }}
      searchStatus={
        failure ? (
          <div role="alert" className="flex items-center gap-2 p-2 text-sm text-destructive">
            <span>{failure}</span>
            <ControlButton
              variant="ghost"
              data-testid={testId + '-retry'}
              onClick={() => {
                void users.retry?.()
                void groups.retry?.()
              }}
            >
              {t('workbench.retry', '重试')}
            </ControlButton>
          </div>
        ) : users.pending || groups.pending ? (
          <p role="status" className="px-3 py-2 text-sm text-text-secondary">
            {t('workbench.plugins_share_searching')}
          </p>
        ) : !query.trim() ? (
          <p className="px-3 py-2 text-sm text-text-secondary">{searchLabel}</p>
        ) : undefined
      }
    />
  )
}
