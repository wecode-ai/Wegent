import { createElement, Suspense, use, type ComponentType } from 'react'

import type { WeworkDshSettingsContext, WeworkDshSettingsPage } from './dshSettings'
import { getLoadedDshUiModule, importDshUiModule } from './dshUiModules'
import { DshSlotSurface } from './DshSlotSurface'
import { WEWORK_DSH_SLOTS } from './dshUiSlots'
import { DshSurfaceLoading } from './DshSurfaceLoading'

export interface WeworkDshSettingsModuleProps extends WeworkDshSettingsContext {
  showHeader?: boolean
  autoOpenAddCloudDeviceDialog?: boolean
  page: WeworkDshSettingsPage
}

interface DshSettingsModule {
  default: ComponentType<WeworkDshSettingsModuleProps>
}

function DshSettingsModuleLoader({
  module,
  ...props
}: WeworkDshSettingsModuleProps & { module: string }) {
  const cached = getLoadedDshUiModule<DshSettingsModule>(module)
  const loaded = cached ?? use(importDshUiModule<DshSettingsModule>(module))
  return createElement(loaded.default, props)
}

export function DshSettingsSurface(props: WeworkDshSettingsModuleProps) {
  const module = props.page.module
  if (!module) {
    const { page, ...context } = props
    return (
      <DshSlotSurface
        className="contents"
        entryId={page.id}
        props={context}
        slot={WEWORK_DSH_SLOTS.settingsPage}
        testId={`dsh-settings-surface-${page.id}`}
      />
    )
  }
  return (
    <Suspense fallback={<DshSurfaceLoading testId="dsh-settings-loading" />}>
      <DshSettingsModuleLoader {...props} module={module} />
    </Suspense>
  )
}
