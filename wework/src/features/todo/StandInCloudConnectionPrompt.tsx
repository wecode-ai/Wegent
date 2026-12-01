import { Button } from '@/components/ui/button'
import { CloudConnectionDialog } from '@/features/cloud-connection/CloudConnectionDialog'
import { useTranslation } from '@/hooks/useTranslation'
import { useState } from 'react'

export function StandInCloudConnectionPrompt({ onConnect }: { onConnect?: () => void }) {
  const { t } = useTranslation('common')
  const [open, setOpen] = useState(false)
  return (
    <section className="flex h-full flex-col items-center justify-center gap-3 p-5">
      <p>{t('standIn.account.connection_required')}</p>
      <Button
        data-testid="personal-assistant-connect-cloud"
        onClick={onConnect ?? (() => setOpen(true))}
      >
        {t('workbench.cloud_connection_title')}
      </Button>
      {open && (
        <CloudConnectionDialog open onlineCloudDeviceCount={0} onClose={() => setOpen(false)} />
      )}
    </section>
  )
}
