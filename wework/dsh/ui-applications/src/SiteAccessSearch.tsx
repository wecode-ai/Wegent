import { useTranslation } from '@/hooks/useTranslation'
import type { PluginAccessTarget } from '@/types/api'
import { Combobox, ComboboxInput, ComboboxItem, ComboboxList } from '@ui-sdk/react/combobox'
import { Search } from 'lucide-react'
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
  const showResults = Boolean(open && query.trim() && !disabled)
  const { targets, users, groups } = useSiteAccessSearch(
    showResults ? query : '',
    api,
    departmentSharing
  )
  const label = t(departmentSharing ? 'access_search_targets' : 'access_search_members')
  const failure =
    users.retry && groups.retry
      ? t('access_search_failed')
      : users.retry
        ? t('access_member_search_failed')
        : groups.retry
          ? t('access_department_search_failed')
          : null

  return (
    <Combobox<string>
      open={showResults}
      query={query}
      value={null}
      filter={false}
      autoHighlight="always"
      disabled={disabled}
      onQueryChange={(next, details) => {
        if (details.reason === 'input-change' || details.reason === 'clear-press') {
          setQuery(next)
          setOpen(true)
        }
      }}
      onOpenChange={setOpen}
      onValueChange={key => {
        const target = key === null ? undefined : targets.get(key)?.target
        if (target) {
          onSelect(target)
          setQuery('')
          setOpen(false)
        }
      }}
    >
      <div className="relative">
        <Search
          className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-text-muted"
          aria-hidden="true"
        />
        <ComboboxInput
          data-testid="site-access-search"
          aria-label={label}
          aria-describedby={descriptionId}
          placeholder={label}
          className="min-h-11 w-full rounded-lg border border-border bg-background py-2 pl-9 pr-3 text-sm text-text-primary outline-none placeholder:text-text-secondary keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-focus/40 disabled:opacity-50 md:min-h-9"
          onKeyDown={event => {
            if (event.key === 'Escape' && query) {
              event.preventDefault()
              event.stopPropagation()
              setQuery('')
              setOpen(false)
            }
          }}
        />
      </div>
      {showResults && (
        <div
          data-testid="site-access-search-results"
          className="mt-2 rounded-lg border border-border bg-popover p-1 shadow-sm"
        >
          {failure ? (
            <div role="alert" className="flex items-center gap-2 p-2 text-sm text-destructive">
              <span>{failure}</span>
              <ControlButton
                type="button"
                variant="ghost"
                data-testid="site-access-search-retry"
                onClick={() => {
                  void users.retry?.()
                  void groups.retry?.()
                }}
              >
                {t('retry')}
              </ControlButton>
            </div>
          ) : users.pending || groups.pending ? (
            <p role="status" className="px-3 py-2 text-sm text-text-secondary">
              {t('access_searching')}
            </p>
          ) : !targets.size ? (
            <p role="status" className="px-3 py-2 text-sm text-text-secondary">
              {t('access_search_empty')}
            </p>
          ) : null}
          {targets.size > 0 && (
            <ComboboxList
              aria-label={label}
              className="max-h-[min(12rem,30dvh)] overflow-y-auto overscroll-contain"
            >
              {Array.from(targets, ([key, { target, path }]) => (
                <ComboboxItem
                  key={key}
                  value={key}
                  label={target.displayName}
                  data-testid={
                    target.entityType === 'user'
                      ? 'site-access-member-select-' + target.displayName
                      : target.entityType === 'namespace'
                        ? 'site-access-search-department-' + target.entityId
                        : 'site-access-search-' + target.entityType + '-' + target.entityId
                  }
                  className="flex min-h-11 min-w-0 items-center justify-between gap-3 rounded-md px-3 py-2 text-sm text-text-primary outline-none hover:bg-muted data-[highlighted]:bg-muted md:min-h-9"
                >
                  <span className="min-w-0">
                    <span className="block truncate">{target.displayName}</span>
                    {path && (
                      <span className="block truncate text-xs text-text-secondary" title={path}>
                        {path}
                      </span>
                    )}
                  </span>
                  <span
                    className="max-w-48 shrink-0 truncate text-xs text-text-muted"
                    title={
                      t(
                        target.entityType === 'user' ? 'access_member' : 'access_department_badge'
                      ) + (target.entityType === 'user' ? '' : ' · #' + target.entityId)
                    }
                  >
                    {t(target.entityType === 'user' ? 'access_member' : 'access_department_badge')}
                    {target.entityType !== 'user' && ' · #' + target.entityId}
                  </span>
                </ComboboxItem>
              ))}
            </ComboboxList>
          )}
        </div>
      )}
    </Combobox>
  )
}
