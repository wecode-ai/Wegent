import { SelectField } from '@wegent/collaboration/controls/SelectField'
import { useTranslation } from '@/hooks/useTranslation'

export type Filter = 'all' | 'enabled' | 'disabled' | 'pending' | 'failed'
export function ManagementStateFilter({
  value,
  onChange,
  testId,
  label,
  showSync = false,
}: {
  value: Filter
  onChange(value: Filter): void
  testId: string
  label: string
  showSync?: boolean
}) {
  const { t } = useTranslation('common')
  const options: { value: Filter; label: string }[] = [
    { value: 'all', label: t('workbench.plugin_device_all_states') },
    { value: 'enabled', label: t('workbench.device_management_enabled') },
    { value: 'disabled', label: t('workbench.device_management_disabled') },
  ]
  if (showSync)
    options.push(
      { value: 'pending', label: t('workbench.plugin_device_sync_needed') },
      { value: 'failed', label: t('workbench.device_management_receipt_failed') }
    )
  return (
    <SelectField<Filter>
      density="dense"
      value={value}
      options={options}
      onChange={onChange}
      testId={testId}
      accessibleLabel={label}
    />
  )
}
