import { createAsyncResource } from '@wegent/chat-core/async-resource'
import type { SidebarView } from '@/features/dsh-runtime/dshSidebarNavigation'
import { getDshApps } from '@/features/dsh-runtime/dshApps'
import {
  getLoadedDshUiModule,
  importDshUiModule,
  retryUnloadedDshUiModule,
} from '@/features/dsh-runtime/dshUiModules'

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
export async function preloadNativeWorkbench() {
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

// Warm only the intended destination. Navigation joins the same load and owns retry.
export function preloadWorkspaceView(view: SidebarView) {
  if (view === 'task') return
  const resource = workspaceViewModules[view]
  if (resource.getSnapshot().status !== 'idle') return
  const release = resource.subscribe(() => {
    const { status } = resource.getSnapshot()
    if (status === 'ready' || status === 'error') release()
  })
}
