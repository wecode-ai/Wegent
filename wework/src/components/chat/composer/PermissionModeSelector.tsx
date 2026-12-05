import { PermissionModeSelector as SharedPermissionModeSelector } from '@wegent/collaboration/controls'
import type { PermissionModeSelectorProps } from '@wegent/collaboration/controls'
import { useTranslation } from '@/hooks/useTranslation'

export function PermissionModeSelector(props: Omit<PermissionModeSelectorProps, 'translate'>) {
  const { t } = useTranslation('common')
  return (
    <SharedPermissionModeSelector
      {...props}
      translate={(key, fallback, options) => t(key, fallback ?? key, options)}
    />
  )
}
