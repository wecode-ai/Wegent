import { Button } from '@wegent/collaboration/markdown/Button'
import { X } from 'lucide-react'
import { useId } from 'react'
import type { SitesApi } from '@/api/sites'
import { shareTargetLabel } from '@/components/plugins/useShareTargetSearch'
import { ShareTargetSearch } from '@/components/plugins/ShareTargetSearch'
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
  const empty = !subjects.length && !Object.keys(departments).length
  const hintId = useId()
  const label = t(departmentSharing ? 'access_search_targets' : 'access_search_members')
  const tags = [
    ...subjects.map(subject => ({ type: 'user' as const, id: subject, name: subject })),
    ...Object.entries(departments).map(([id, name]) => ({
      type: 'namespace' as const,
      id,
      name: shareTargetLabel('namespace', id, name),
    })),
  ]

  return (
    <div className="mt-3">
      <ShareTargetSearch
        testId="site-access-search"
        label={label}
        descriptionId={empty ? hintId : undefined}
        initiallyOpen={false}
        disabled={disabled}
        searchUsers={api.searchUsers}
        searchGroups={departmentSharing ? api.searchAccessDepartments : undefined}
        onSelect={onSelect}
        optionTestId={target =>
          target.entityType === 'user'
            ? 'site-access-member-select-' + target.displayName
            : 'site-access-search-department-' + target.entityId
        }
      />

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
