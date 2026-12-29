import { createElement, Suspense, use } from 'react'

import { workbenchDeviceSummary } from '@/lib/workbench-device'
import type {
  DshSidebarNavigationModule,
  WeworkDshSidebarNavigationModuleProps,
} from './dshSidebarNavigation'
import { getLoadedDshUiModule, importDshUiModule } from './dshUiModules'

type SidebarProps = Omit<WeworkDshSidebarNavigationModuleProps, 'deviceSummary'>

function DshSidebarNavigationModuleLoader({ module, ...props }: SidebarProps & { module: string }) {
  const cached = getLoadedDshUiModule<DshSidebarNavigationModule>(module)
  const loaded = cached ?? use(importDshUiModule<DshSidebarNavigationModule>(module))
  return createElement(loaded.default, {
    ...props,
    deviceSummary: workbenchDeviceSummary(props.devices),
  })
}

export function DshSidebarNavigationSurface(props: SidebarProps) {
  const module = props.item.module
  if (!module) return null
  return (
    <Suspense fallback={null}>
      <DshSidebarNavigationModuleLoader {...props} module={module} />
    </Suspense>
  )
}
