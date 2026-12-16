import { useTranslation } from '@/hooks/useTranslation'
import { SearchableSelect, type RunnerEnvironment } from '@wegent/collaboration'
import { Checkbox } from '@wegent/collaboration/controls/Checkbox'
import { ChevronDown } from 'lucide-react'
import { useState } from 'react'

export function AgentEnvironmentPicker({
  value,
  environments,
  onChange,
  testId,
  disabled,
  loading,
  selectionOnly = false,
  fixedOnly = false,
  projectScoped = false,
  open,
  onOpenChange,
}: {
  value: string
  environments: RunnerEnvironment[]
  onChange(value: string): void
  testId: string
  disabled: boolean
  loading: boolean
  selectionOnly?: boolean
  fixedOnly?: boolean
  projectScoped?: boolean
  open?: boolean
  onOpenChange?(open: boolean): void
}) {
  const { t } = useTranslation('common')
  const [showOffline, setShowOffline] = useState(false)
  const environment = environments.find(item => item.id === value)
  const environmentLabel = (item: RunnerEnvironment) =>
    `${item.name} · ${t(`workbench.runner_status_${item.status}`)}`
  const policies = fixedOnly
    ? []
    : [
        { value: 'policy:project_pool', label: t('workbench.runner_project_pool') },
        ...(!selectionOnly
          ? [{ value: 'policy:user_select', label: t('workbench.runner_user_select') }]
          : []),
      ]
  const selectedLabel = environment
    ? environmentLabel(environment)
    : (policies.find(option => option.value === value)?.label ??
      (value
        ? `${value}${loading ? '' : ` · ${t('workbench.runner_environment_unavailable')}`}`
        : t('workbench.runner_choose_environment')))
  const isShared = (item: RunnerEnvironment) =>
    item.project_authorized || (!projectScoped && item.owner_type === 'workspace')
  const deviceOptions = (['shared', 'personal'] as const).flatMap(group =>
    environments
      .filter(
        item =>
          (group === 'shared' ? isShared(item) : !isShared(item) && item.owner_type === 'user') &&
          (showOffline || item.status === 'online' || (selectionOnly && item.status === 'unknown'))
      )
      .sort((left, right) => Number(right.status === 'online') - Number(left.status === 'online'))
      .map(item => ({
        value: item.id,
        label: environmentLabel(item),
        section: t('workbench.runner_specify_device'),
        group: t(
          group === 'personal'
            ? 'workbench.runner_personal_devices'
            : projectScoped
              ? 'workbench.runner_project_devices'
              : 'workbench.runner_shared_devices'
        ),
        searchText: `${item.device_key} ${item.id}`,
      }))
  )

  return (
    <SearchableSelect
      open={open}
      onOpenChange={onOpenChange}
      value={value}
      options={[...policies, ...deviceOptions]}
      testId={testId}
      accessibleLabel={t('workbench.runner_environment')}
      disabled={disabled}
      className="flex h-11 w-full items-center justify-between gap-2 rounded-lg border border-border bg-background px-3 text-left text-sm text-text-primary outline-none keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-focus/20 disabled:opacity-50 md:h-9"
      contentClassName="w-[var(--anchor-width)]"
      triggerContent={
        <>
          <span className="min-w-0 flex-1 truncate">{selectedLabel}</span>
          <ChevronDown aria-hidden="true" className="h-4 w-4 shrink-0 text-text-muted" />
        </>
      }
      searchPlaceholder={t('workbench.runner_search_environments')}
      emptyLabel={t('workbench.runner_no_matching_environments')}
      footer={
        <label className="flex min-h-11 cursor-pointer items-center justify-end gap-2 rounded-lg px-2.5 text-xs text-text-secondary md:min-h-9">
          <Checkbox
            data-testid={`${testId}-show-offline`}
            checked={showOffline}
            onCheckedChange={checked => setShowOffline(checked === true)}
            className="h-4 w-4 accent-current"
          />
          <span>{t('workbench.runner_show_offline')}</span>
        </label>
      }
      onChange={onChange}
    />
  )
}
