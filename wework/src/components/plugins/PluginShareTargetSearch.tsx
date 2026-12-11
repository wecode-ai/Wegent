import type { PluginShareGroupSearchItem, PluginShareUserSearchItem } from '@/api/plugins'
import { useTranslation } from '@/hooks/useTranslation'
import type { PluginAccessTarget } from '@/types/api'
import { SearchableSelect } from '@wegent/collaboration/controls/SearchableSelect'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { useCallback, useState } from 'react'
import { shareTargetKey, useShareTargetSearch } from './useShareTargetSearch'

interface PluginShareTargetSearchProps {
  searchUsers: (query: string) => Promise<PluginShareUserSearchItem[]>
  searchGroups: (query: string) => Promise<PluginShareGroupSearchItem[]>
  onSelect: (target: PluginAccessTarget) => void
}

export function PluginShareTargetSearch({
  searchUsers,
  searchGroups,
  onSelect,
}: PluginShareTargetSearchProps) {
  const { t } = useTranslation('common')
  const [query, setQuery] = useState('')
  const [open, setOpen] = useState(true)
  const lookupUsers = useCallback((value: string) => searchUsers(value), [searchUsers])
  const lookupGroups = useCallback((value: string) => searchGroups(value), [searchGroups])
  const { result, retry } = useShareTargetSearch(query, lookupUsers, lookupGroups)
  const searching = Boolean(
    query.trim() && (result.status === 'idle' || result.status === 'loading')
  )
  const error = result.status === 'error'

  const selectTarget = (target: PluginAccessTarget) => {
    onSelect(target)
    setQuery('')
  }

  const searchLabel = t('workbench.plugins_share_search', '搜索成员或部门')
  return (
    <SearchableSelect
      testId="plugin-share-search-trigger"
      searchTestId="plugin-share-search"
      menuTestId="plugin-share-search-results"
      accessibleLabel={searchLabel}
      searchPlaceholder={searchLabel}
      emptyLabel={t('todo.no_search_members', '没有匹配的成员')}
      open={open}
      value=""
      query={query}
      onSearchChange={setQuery}
      filter={false}
      options={Array.from(result.data?.values() ?? [], target => ({
        value: shareTargetKey(target),
        label: target.displayName,
        description:
          target.entityType === 'user'
            ? t('workbench.plugins_share_member', '成员')
            : t('workbench.plugins_share_department', '部门'),
        testId: 'plugin-share-' + target.entityType + '-' + target.entityId,
      }))}
      onChange={value => {
        const target = result.data?.get(value)
        if (target) selectTarget(target)
      }}
      onOpenChange={next => {
        setOpen(next)
        if (!next) setQuery('')
      }}
      searchStatus={
        searching ? (
          <p role="status" className="px-3 py-2 text-sm text-text-secondary">
            {t('workbench.plugins_share_searching', '正在搜索…')}
          </p>
        ) : error ? (
          <div role="alert" className="flex items-center gap-2 p-2 text-sm text-destructive">
            <span>{t('workbench.mention_search_error', '搜索失败')}</span>
            <ControlButton
              variant="ghost"
              data-testid="plugin-share-search-retry"
              onClick={() => void retry()}
            >
              {t('workbench.retry', '重试')}
            </ControlButton>
          </div>
        ) : !query.trim() ? (
          <p className="px-3 py-2 text-sm text-text-secondary">{searchLabel}</p>
        ) : undefined
      }
    />
  )
}
