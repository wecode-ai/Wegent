import { useTranslation } from '@/hooks/useTranslation'
import type { PluginAccessTarget } from '@/types/api'
import { SearchableSelect } from '@wegent/collaboration/controls/SearchableSelect'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { useState } from 'react'
import type { SitesApi } from '@/api/sites'
import { useSiteAccessSearch } from './useSiteAccessSearch'

interface SiteAccessSearchProps {
  api: SitesApi
  departmentSharing: boolean
  onSelect(target: PluginAccessTarget): void
  disabled: boolean
  descriptionId?: string
}

export function SiteAccessSearch({
  api,
  departmentSharing,
  onSelect,
  disabled,
  descriptionId,
}: SiteAccessSearchProps) {
  const { t } = useTranslation('sites')
  const [query, setQuery] = useState('')
  const [open, setOpen] = useState(false)
  const { targets, users, groups } = useSiteAccessSearch(query, api, departmentSharing)
  const searchLabel = t(departmentSharing ? 'access_search_targets' : 'access_search_members')
  const failure =
    users.retry && groups.retry
      ? t('access_search_failed')
      : users.retry
        ? t('access_member_search_failed')
        : groups.retry
          ? t('access_department_search_failed')
          : null

  return (
    <SearchableSelect
      testId="site-access-search-trigger"
      searchTestId="site-access-search"
      menuTestId="site-access-search-results"
      accessibleLabel={searchLabel}
      searchPlaceholder={searchLabel}
      searchDescriptionId={descriptionId}
      disabled={disabled}
      emptyLabel={t('access_search_empty')}
      open={open}
      value=""
      query={query}
      onSearchChange={setQuery}
      filter={false}
      options={Array.from(targets, ([value, { target, path }]) => ({
        value,
        label: target.displayName,
        description: path ? t('access_department_badge') + ' · ' + path : t('access_member'),
        badge: path ? (
          <span className="shrink-0 text-xs text-text-secondary" title={path}>
            #{target.entityId}
          </span>
        ) : undefined,
        testId:
          target.entityType === 'user'
            ? 'site-access-member-select-' + target.displayName
            : 'site-access-search-department-' + target.entityId,
      }))}
      onChange={value => {
        const entry = targets.get(value)
        if (entry) onSelect(entry.target)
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
              data-testid="site-access-search-retry"
              onClick={() => {
                void users.retry?.()
                void groups.retry?.()
              }}
            >
              {t('retry', '重试')}
            </ControlButton>
          </div>
        ) : users.pending || groups.pending ? (
          <p role="status" className="px-3 py-2 text-sm text-text-secondary">
            {t('access_searching')}
          </p>
        ) : !query.trim() ? (
          <p className="px-3 py-2 text-sm text-text-secondary">{searchLabel}</p>
        ) : undefined
      }
    />
  )
}
