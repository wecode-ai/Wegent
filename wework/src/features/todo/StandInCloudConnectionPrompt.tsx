import { DesktopSidebarNavItem } from '@/components/layout/DesktopSidebarPrimitives'
import { usePortalTarget } from '@/components/topnav/workspaceTabPortalOwnership'
import { Cloud } from 'lucide-react'
import { createPortal } from 'react-dom'
import { Button } from '@/components/ui/button'
import { CloudConnectionDialog } from '@/features/cloud-connection/CloudConnectionDialog'
import { useTranslation } from '@/hooks/useTranslation'
import { useState } from 'react'

export function StandInCloudConnectionPrompt({
  onConnect,
  workspace = false,
}: {
  onConnect?: () => void
  workspace?: boolean
}) {
  const { t } = useTranslation('common')
  const [open, setOpen] = useState(false)
  const action = usePortalTarget(workspace ? 'stand-in-sidebar-action' : null, false)
  const connect = onConnect ?? (() => setOpen(true))
  return (
    <section className="flex h-full flex-col items-center justify-center gap-3 p-5">
      {action &&
        createPortal(
          <DesktopSidebarNavItem
            testId="stand-in-sidebar-connect-cloud"
            label={t('workbench.cloud_connection_title')}
            icon={Cloud}
            onClick={connect}
          />,
          action
        )}
      <p>{t('standIn.account.connection_required')}</p>
      <Button data-testid="personal-assistant-connect-cloud" onClick={connect}>
        {t('workbench.cloud_connection_title')}
      </Button>
      {open && (
        <CloudConnectionDialog open onlineCloudDeviceCount={0} onClose={() => setOpen(false)} />
      )}
    </section>
  )
}
