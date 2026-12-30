import { WorkbenchRouteLayout } from '@/components/layout/WorkbenchRouteLayout'
import { createPluginRouteRuntimeTaskOpener } from './plugin-route-navigation'
import { getRuntimeConfig } from '@/config/runtime'
import { useOptionalCloudConnection } from '@/features/cloud-connection/useCloudConnection'
import { parsePluginDetailRoute } from '@/features/plugins/pluginNavigation'
import { useWorkbench } from '@/features/workbench/useWorkbench'
import { useTranslation } from '@/hooks/useTranslation'
import { lazy } from 'react'
import { Suspense } from 'react'
import type { ReactNode } from 'react'

const PluginsWorkspace = lazy(() =>
  import('./PluginsWorkspace').then(module => ({
    default: module.PluginsWorkspace,
  }))
)
function PluginsWorkspaceRouteFallback({
  sidebarCollapsed,
  topBarLeftActions,
  pluginDetail,
}: {
  sidebarCollapsed: boolean
  topBarLeftActions?: ReactNode
  pluginDetail?: boolean
}) {
  const { t } = useTranslation('common')
  return (
    <main
      data-testid="plugins-route-loading"
      className="min-w-0 flex-1 overflow-y-auto bg-background text-text-primary"
    >
      <div
        className={[
          'mx-auto flex w-full max-w-[1120px] flex-col gap-7 px-5 pb-14 pt-6 md:px-10 md:pt-7',
          sidebarCollapsed ? 'md:pl-6' : 'md:pl-7',
        ].join(' ')}
      >
        {topBarLeftActions ? (
          <div className="flex min-h-8 items-center gap-2">{topBarLeftActions}</div>
        ) : null}
        {pluginDetail ? (
          <>
            <div className="h-4 w-28 animate-pulse rounded-md bg-surface" />
            <div className="flex items-center gap-3">
              <div className="h-11 w-11 animate-pulse rounded-xl bg-surface" />
              <div className="space-y-2">
                <div className="h-5 w-40 animate-pulse rounded-md bg-surface" />
                <div className="h-4 w-56 max-w-full animate-pulse rounded-md bg-surface" />
              </div>
            </div>
          </>
        ) : (
          <>
            <section className="flex items-center gap-4">
              <h1 className="heading-base text-text-primary">
                {t('workbench.plugins_marketplace_title')}
              </h1>
              <div
                aria-hidden
                className="h-4 w-24 animate-pulse rounded-md bg-muted motion-reduce:animate-none"
              />
            </section>
            <div className="h-11 w-full animate-pulse rounded-full bg-surface" />
            <div className="space-y-8 border-t border-border pt-8">
              {['Featured', 'Productivity'].map(section => (
                <section key={section} className="space-y-4">
                  <div className="border-b border-border pb-3">
                    <div className="h-5 w-28 animate-pulse rounded-md bg-surface" />
                  </div>
                  <div className="grid grid-cols-1 gap-x-10 gap-y-3 sm:grid-cols-2">
                    {Array.from({ length: 4 }).map((_, index) => (
                      <div
                        key={index}
                        className="grid min-h-[66px] grid-cols-[44px_minmax(0,1fr)_72px] items-center gap-3 rounded-lg px-2 py-2"
                      >
                        <div className="h-10 w-10 animate-pulse rounded-lg bg-surface" />
                        <div className="space-y-2">
                          <div className="h-4 w-32 animate-pulse rounded-md bg-surface" />
                          <div className="h-3 w-44 max-w-full animate-pulse rounded-md bg-surface" />
                        </div>
                        <div className="h-8 animate-pulse rounded-xl bg-surface" />
                      </div>
                    ))}
                  </div>
                </section>
              ))}
            </div>
          </>
        )}
      </div>
    </main>
  )
}

export function PluginsPage({ routeSearch = '' }: { routeSearch?: string }) {
  const cloudConnection = useOptionalCloudConnection()
  const runtime = getRuntimeConfig()
  // A configured backend can serve a public catalog before sign-in.
  const cloudMarketplaceAvailable = Boolean(
    cloudConnection.backendUrl ||
    runtime.wegentBackendUrl ||
    runtime.runtimeMode === 'backend' ||
    cloudConnection.token
  )
  const { openRuntimeTask } = useWorkbench()
  const pluginReference = parsePluginDetailRoute(routeSearch)
  const handleOpenRuntimeTask = createPluginRouteRuntimeTaskOpener(openRuntimeTask)

  return (
    <div className="relative flex h-full overflow-hidden bg-background text-text-primary">
      <WorkbenchRouteLayout activeItem="plugins" onOpenRuntimeTask={handleOpenRuntimeTask}>
        {({ sidebarCollapsed, topBarLeftActions }) => (
          <Suspense
            fallback={
              <PluginsWorkspaceRouteFallback
                sidebarCollapsed={sidebarCollapsed}
                pluginDetail={Boolean(pluginReference)}
                topBarLeftActions={topBarLeftActions}
              />
            }
          >
            <PluginsWorkspace
              initialSkills={new URLSearchParams(routeSearch).get('tab') === 'skills'}
              pluginReference={pluginReference}
              cloudMarketplaceAvailable={cloudMarketplaceAvailable}
              cloudApiBaseUrl={cloudConnection.apiBaseUrl || runtime.apiBaseUrl}
              cloudToken={cloudConnection.token}
              cloudUserId={cloudConnection.user?.id}
              sidebarCollapsed={sidebarCollapsed}
              topBarLeftActions={topBarLeftActions}
            />
          </Suspense>
        )}
      </WorkbenchRouteLayout>
    </div>
  )
}
