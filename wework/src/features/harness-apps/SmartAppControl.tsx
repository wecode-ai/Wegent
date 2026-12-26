import { useCallback, useState, useSyncExternalStore } from 'react'
import { subscribeWorkbenchService } from '@/desktop/workbenchService'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import type { WeworkSchemeInput } from '@/features/notifications/weworkSchemeService'
import { ConfirmDialog } from '@/components/common/ConfirmDialog'

export type AppControlInput = Pick<WeworkSchemeInput, 'tabs' | 't' | 'connection'> & {
  services: WorkbenchServices
}
interface Removal {
  id: string
  linked: boolean
  settle(approved: boolean): void
}

function createControl() {
  let input: AppControlInput | undefined
  let pending: Removal | null = null
  let release: (() => void) | undefined
  let notify: (() => void) | undefined
  function confirm(id: string, linked: boolean) {
    if (pending || !notify) throw new Error('Confirmation unavailable')
    return new Promise<boolean>(resolve => {
      const settle = (approved: boolean) => {
        if (pending?.settle !== settle) return
        clearTimeout(timer)
        pending = null
        notify?.()
        resolve(approved)
      }
      const timer = setTimeout(() => settle(false), 45000)
      pending = { id, linked, settle }
      notify?.()
    })
  }
  return {
    snapshot: () => pending,
    subscribe(next: AppControlInput, listener: () => void) {
      input = next
      notify = listener
      if (!release) {
        const stops = (['app_lifecycle', 'app_market'] as const).map(scope =>
          subscribeWorkbenchService(scope, async (args, verify) => {
            const owner = input
            const { controlApp } = await import('./controlApp')
            function current() {
              if (
                !owner ||
                !input ||
                owner.services !== input.services ||
                owner.connection?.token !== input.connection?.token
              )
                throw new Error('Account changed')
              return input
            }
            const result = await controlApp(
              scope,
              args,
              current,
              async () => {
                await verify()
                current()
              },
              confirm
            )
            current()
            return result
          })
        )
        release = () => stops.forEach(stop => stop?.())
      }
      return () => {
        notify = undefined
        input = undefined
        queueMicrotask(() => {
          if (input) return
          pending?.settle(false)
          release?.()
          release = undefined
        })
      }
    },
  }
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
