import { createAsyncResource } from '@wegent/chat-core/async-resource'
import { getDshApps } from '@/features/dsh-runtime/dshApps'
import {
  getLoadedDshUiModule,
  importDshUiModule,
  retryUnloadedDshUiModule,
} from '@/features/dsh-runtime/dshUiModules'
import { scheduleDeferredLoad } from '@/lib/scheduleDeferredLoad'

// Cache only code. Each mounted view still owns its data, user scope and subscriptions.
export const workspaceViewModules = {
  assistant: createAsyncResource(
    'assistant',
    async () => (await import('@/features/todo/PersonalStandInWorkspace')).PersonalStandInWorkspace
  ),
  board: createAsyncResource(
    'board',
    async () =>
      (await import('@/features/todo/WeworkCollaborationPlatform')).WeworkCollaborationPlatform
  ),
  pending: createAsyncResource(
    'pending',
    async () =>
      (await import('@/features/notifications/RuntimeInteractionsPage')).RuntimeInteractionsPage
  ),
  appSidebar: createAsyncResource(
    'app-sidebar',
    async () =>
      (await import('@/components/layout/WorkbenchRouteLayout')).WorkspaceAppSidebarContent
  ),
  search: createAsyncResource(
    'workspace-search',
    async () => (await import('@/components/layout/WorkbenchSearchDialog')).WorkbenchSearchDialog
  ),
}

// Task, assistant and board share the native app entry. A window restored to
// Pending or another tool may not have loaded that entry yet.
async function preloadNativeWorkbench() {
  const module = getDshApps().find(
    app => app.mode === 'native' && app.workspaceKinds?.includes('task')
  )?.module
  if (!module || getLoadedDshUiModule(module)) return
  try {
    await importDshUiModule(module)
  } catch (error) {
    retryUnloadedDshUiModule(module)
    console.warn('[Wework] Could not preload the native workbench', error)
  }
}

/** One code load per idle slice. A foreground navigation can join any in-flight load. */
export function preloadWorkspaceViews() {
  const queue = Object.values(workspaceViewModules).filter(
    view => view.getSnapshot().status === 'idle'
  )
  let cancel: () => void
  let stopped = false
  const next = () => {
    if (stopped) return
    const resource = queue.shift()
    if (!resource) return
    cancel = scheduleDeferredLoad(() => {
      if (resource.getSnapshot().status !== 'idle') return next()
      const release = resource.subscribe(() => {
        const { settled, error } = resource.getSnapshot()
        if (!settled) return
        if (error) console.warn('[Wework] Could not preload', resource.key, error)
        release()
        next()
      })
      cancel = release
    }, {})
  }
  cancel = scheduleDeferredLoad(() => void preloadNativeWorkbench().then(next), {})
  return () => {
    stopped = true
    cancel()
  }
}
