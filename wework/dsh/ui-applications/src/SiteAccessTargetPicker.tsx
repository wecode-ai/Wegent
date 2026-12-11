import { Combobox, ComboboxInput, ComboboxItem, ComboboxList } from '@ui-sdk/react/combobox'
import { Button } from '@wegent/collaboration/markdown/Button'
import { Search, X } from 'lucide-react'
import { useId, useState } from 'react'
import type { SitesApi } from '@/api/sites'
import { useShareTargetSearch } from '@/components/plugins/useShareTargetSearch'
import { useTranslation } from '@/hooks/useTranslation'
import type { PluginAccessTarget } from '@/types/api'

interface SiteAccessTargetPickerProps {
  api: SitesApi
  subjects: string[]
  departments: Record<string, string>
  departmentSharing: boolean
  disabled: boolean
  onSelect(target: PluginAccessTarget): void
  onRemove(type: PluginAccessTarget['entityType'], id: string): void
}

export function SiteAccessTargetPicker({
  api,
  subjects,
  departments,
  departmentSharing,
  disabled,
  onSelect,
  onRemove,
}: SiteAccessTargetPickerProps) {
  const { t } = useTranslation('sites')
  const [query, setQuery] = useState('')
  const [open, setOpen] = useState(false)
  const showResults = Boolean(open && query.trim() && !disabled)
  const { result, retry } = useShareTargetSearch(
    showResults ? query : '',
    api.searchUsers,
    departmentSharing ? api.searchAccessDepartments : undefined
  )
  const empty = !subjects.length && !Object.keys(departments).length
  const hintId = useId()
  const label = t(departmentSharing ? 'access_search_targets' : 'access_search_members')
  const tags = [
    ...subjects.map(subject => ({ type: 'user' as const, id: subject, name: subject })),
    ...Object.entries(departments).map(([id, name]) => ({ type: 'namespace' as const, id, name })),
  ]

  return (
    <div className="mt-3">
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
          const target = key === null ? undefined : result.data?.get(key)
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
            aria-describedby={empty ? hintId : undefined}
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
            {result.status === 'error' ? (
              <div role="alert" className="flex items-center gap-2 px-2 text-sm text-danger">
                <span>{t('access_search_failed')}</span>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  data-testid="site-access-search-retry"
                  onClick={() => void retry()}
                >
                  {t('retry')}
                </Button>
              </div>
            ) : result.status !== 'ready' ? (
              <p role="status" className="px-2 py-2 text-sm text-text-secondary">
                {t('access_searching')}
              </p>
            ) : !result.data?.size ? (
              <p className="px-2 py-2 text-sm text-text-secondary">{t('access_search_empty')}</p>
            ) : (
              <ComboboxList
                aria-label={label}
                className="max-h-[min(12rem,30dvh)] overflow-y-auto overscroll-contain"
              >
                {Array.from(result.data, ([key, target]) => (
                  <ComboboxItem
                    key={key}
                    value={key}
                    label={target.displayName}
                    data-testid={
                      target.entityType === 'user'
                        ? 'site-access-member-select-' + target.displayName
                        : 'site-access-search-department-' + target.entityId
                    }
                    className="flex min-h-11 min-w-0 items-center justify-between gap-3 rounded-md px-3 py-2 text-sm text-text-primary outline-none hover:bg-muted data-[highlighted]:bg-muted md:min-h-9"
                  >
                    <span className="truncate">{target.displayName}</span>
                    <span className="shrink-0 text-xs text-text-muted">
                      {t(
                        target.entityType === 'user' ? 'access_member' : 'access_department_badge'
                      )}
                    </span>
                  </ComboboxItem>
                ))}
              </ComboboxList>
            )}
          </div>
        )}
      </Combobox>

      {empty ? (
        <p id={hintId} className="mt-2 text-xs text-text-secondary" data-testid="site-access-empty">
          {t(departmentSharing ? 'access_targets_required' : 'access_members_required')}
        </p>
      ) : (
        <div className="mt-3 flex flex-wrap gap-2" data-testid="site-access-selected-targets">
          {tags.map(({ type, id, name }) => (
            <span
              key={type + ':' + id}
              className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-lg bg-surface pl-2.5 pr-1 text-sm"
            >
              <span className="min-w-0 truncate" title={name}>
                {name}
              </span>
              <Button
                type="button"
                variant="unstyled"
                data-testid={`site-access-${type === 'user' ? 'member' : 'department'}-remove-${id}`}
                aria-label={t(
                  type === 'user' ? 'access_remove_member' : 'access_remove_department',
                  {
                    name,
                  }
                )}
                disabled={disabled}
                onClick={() => onRemove(type, id)}
                className="flex h-11 w-11 shrink-0 items-center justify-center rounded-md hover:bg-muted md:h-7 md:w-7"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </Button>
            </span>
          ))}
        </div>
      )}
    </div>
  )
}
