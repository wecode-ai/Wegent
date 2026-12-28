import { MonitorCog } from 'lucide-react'
import { lazy, Suspense, useState } from 'react'
import { Button } from '@wegent/collaboration/markdown/Button'
import { useTranslation } from '@/hooks/useTranslation'
import type { DeviceInfo } from '@/types/api'
import { usePluginDeviceSelection } from './usePluginDeviceSelection'

const DeviceManagementDialog = lazy(() => import('./DeviceManagementDialog'))

export function DeviceManagementButton({ registration }: { registration?: DeviceInfo }) {
  const { directory, select } = usePluginDeviceSelection()
  const [open, setOpen] = useState(false)
  const { t } = useTranslation('common')
  return (
    <>
      <Button
        type="button"
        variant="outline"
        size="sm"
        aria-haspopup="dialog"
        data-testid={
          registration
            ? `device-management-open-${registration.device_id}`
            : 'plugin-management-devices'
        }
        onClick={() => {
          if (registration) select(directory.registrationTarget(registration))
          setOpen(true)
        }}
      >
        <MonitorCog className="size-4" aria-hidden />
        {registration
          ? t('workbench.device_management_title')
          : t('workbench.device_management_by_device')}
      </Button>
      {open && (
        <Suspense
          fallback={
            <span role="status" className="text-sm text-text-secondary">
              {t('common.loading')}
            </span>
          }
        >
          <DeviceManagementDialog onClose={() => setOpen(false)} />
        </Suspense>
      )}
    </>
  )
}
