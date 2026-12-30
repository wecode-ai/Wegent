import { useMemo, useSyncExternalStore } from 'react'
import { getDesktopWindowLabel } from '@/lib/runtime-environment'
import { createHarnessAppLaunchActor, type HarnessAppLaunchRequest } from './harnessAppLaunchActor'

interface HarnessAppView {
  browserLabel: string
  launch?: HarnessAppLaunchRequest
  promoted?: boolean
}

function createGroup(installationId: string) {
  return { launcher: createHarnessAppLaunchActor(installationId), views: new Set<() => void>() }
}

/** Each window supplies one catalog to the shared runtime and a WebView per page. */
export function createHarnessAppViews() {
  const groups = new Map<string, ReturnType<typeof createGroup>>()
  return (installationId: string) => {
    let view: HarnessAppView | null = null
    return {
      getSnapshot: () => view,
      subscribe(notify: () => void) {
        const group = groups.get(installationId) ?? createGroup(installationId)
        groups.set(installationId, group)
        // Only the first main-window view gets the host's capture label. Moving the
        // catalog provider must never relabel or reload a surviving page.
        const browserLabel =
          group.views.size || getDesktopWindowLabel() !== 'main'
            ? `smart-app-view:${crypto.randomUUID()}`
            : `smart-app:${installationId}`
        const promote = () => {
          view = { browserLabel, launch: group.launcher, promoted: true }
          notify()
        }
        view = { browserLabel, launch: group.views.size ? undefined : group.launcher }
        group.views.add(promote)
        return () => {
          const ownedLaunch = Boolean(view?.launch)
          view = null
          group.views.delete(promote)
          if (!group.views.size) {
            groups.delete(installationId)
            group.launcher.dispose()
          } else if (ownedLaunch) {
            group.views.values().next().value?.()
          }
        }
      },
    }
  }
}

const inactive = { getSnapshot: () => null, subscribe: () => () => undefined }

export function useHarnessAppView(
  views: ReturnType<typeof createHarnessAppViews> | undefined,
  installationId: string | null
): HarnessAppView | null {
  const source = useMemo(
    () => (views && installationId ? views(installationId) : inactive),
    [views, installationId]
  )
  return useSyncExternalStore(source.subscribe, source.getSnapshot)
}
