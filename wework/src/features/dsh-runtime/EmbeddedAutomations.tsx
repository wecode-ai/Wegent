import { Suspense, use, type ComponentType } from 'react'
import type { AutomationPageProps } from '../../../dsh/ui-automations/src/contract'
import { useTranslation } from '@/hooks/useTranslation'
import { DshSurfaceLoading } from './DshSurfaceLoading'
import type { WeworkDshRoute } from './dshRoutes'
import { getLoadedDshUiModule, importDshUiModule } from './dshUiModules'
import { WEWORK_DSH_SLOTS } from './dshUiSlots'
import { useDshSlotEntries } from './useDshSlotEntries'

export type { AutomationNavigationHandle } from '../../../dsh/ui-automations/src/contract'

function AutomationModule({ module, ...props }: AutomationPageProps & { module: string }) {
  type Module = { AutomationsPage: ComponentType<AutomationPageProps> }
  const loaded = getLoadedDshUiModule<Module>(module) ?? use(importDshUiModule<Module>(module))
  return <loaded.AutomationsPage {...props} embedded />
}

export function EmbeddedAutomations(props: AutomationPageProps) {
  const { t } = useTranslation('common')
  const routes = useDshSlotEntries<WeworkDshRoute>(WEWORK_DSH_SLOTS.route)
  const module = routes.find(route => route.id === 'automations.root')?.module
  if (!module)
    return <p role="status">{t('standIn.workspace.connection_status_plugin_unavailable')}</p>
  return (
    <Suspense fallback={<DshSurfaceLoading testId="automation-embed-loading" />}>
      <AutomationModule module={module} {...props} />
    </Suspense>
  )
}
