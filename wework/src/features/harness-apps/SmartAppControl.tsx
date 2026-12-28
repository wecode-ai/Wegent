import { useCallback, useState, useSyncExternalStore } from 'react'
import { createWorkbenchControlOwner } from '@/desktop/workbenchControlOwner'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import type { WeworkSchemeInput } from '@/features/notifications/weworkSchemeService'
import { ConfirmDialog } from '@/components/common/ConfirmDialog'

export type AppControlInput = Pick<WeworkSchemeInput, 'tabs' | 't' | 'connection'> & {
  services: WorkbenchServices
}
function createControl() {
  return createWorkbenchControlOwner<
    AppControlInput,
    { id: string; linked: boolean },
    'app_lifecycle' | 'app_market'
  >(
    ['app_lifecycle', 'app_market'],
    async (scope, args, current, verify, confirm) => {
      const { controlApp } = await import('./controlApp')
      return controlApp(scope, args, current, verify, (id, linked) => confirm({ id, linked }))
    },
    (a, b) => a.services === b.services && a.connection?.token === b.connection?.token
  )
}

// Retain the service across tab changes, but never across account owners.
export function SmartAppControl({ tabs, t, connection, services }: AppControlInput) {
  const [control] = useState(createControl)
  const subscribe = useCallback(
    (listener: () => void) => control.subscribe({ tabs, t, connection, services }, listener),
    [control, tabs, t, connection, services]
  )
  const removal = useSyncExternalStore(subscribe, control.snapshot)
  if (!removal) return null
  return (
    <ConfirmDialog
      open
      title={t('workbench.smart_apps_remove_local_title', '从本机移除工作台？')}
      description={
        <>
          <bdi>{removal.id}</bdi>
          <br />
          {removal.linked
            ? t(
                'workbench.smart_apps_unlink_local_description',
                '将停止运行并从列表中移除，但不会删除工作台文件夹。'
              )
            : t(
                'workbench.smart_apps_remove_local_description',
                '将停止运行并删除本机文件。已发布版本和分享范围不会受到影响。'
              )}
        </>
      }
      cancelLabel={t('common.cancel', '取消')}
      confirmLabel={t('workbench.smart_apps_remove_local_confirm', '移除')}
      confirmTestId="smart-app-control-remove-confirm"
      destructive
      onClose={() => removal.settle(false)}
      onConfirm={() => removal.settle(true)}
    />
  )
}
