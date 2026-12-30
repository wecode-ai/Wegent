import { useCurrentLocation } from '@/appLocation'
import { SidebarScrollArea } from '@/components/layout/WorkbenchScrollbar'
import {
  resolveDshSettingsPath,
  type WeworkDshSettingsPage,
} from '@/features/dsh-runtime/dshSettings'
import { resolveDshSettingsIcon } from '@/features/dsh-runtime/dshSettingsIcons'
import { DshSettingsSurface } from '@/features/dsh-runtime/DshSettingsSurface'
import { WEWORK_DSH_SLOTS } from '@/features/dsh-runtime/dshUiSlots'
import { useDshSlotEntries } from '@/features/dsh-runtime/useDshSlotEntries'
import { ExperimentalBadge } from '@/features/experimental-features/ExperimentalBadge'
import { useExperimentalFeaturesEnabled } from '@/features/experimental-features/useExperimentalFeaturesEnabled'
import type { RefreshWorkLists } from '@/features/workbench/workbenchContextTypes'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import { useTranslation } from '@/hooks/useTranslation'
import { navigateTo } from '@/lib/navigation'
import { isElectronRuntime } from '@/lib/runtime-environment'
import { cn } from '@/lib/utils'
import type { DeviceInfo as RuntimeDeviceInfo, RuntimeTaskAddress } from '@/types/api'
import { ScrollAreaContent, ScrollAreaViewport } from '@wegent/collaboration/controls/ScrollArea'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { useCallback, useMemo } from 'react'
import { SettingsShell } from './SettingsShell'

interface ConnectionsSettingsPageProps {
  onBack: () => void
  autoOpenAddCloudDeviceDialog?: boolean
  services?: WorkbenchServices
  devices?: RuntimeDeviceInfo[]
  onOpenRuntimeTask?: (address: RuntimeTaskAddress) => Promise<void>
  onRefreshWorkLists?: RefreshWorkLists
}

export function ConnectionsSettingsPage({
  onBack,
  autoOpenAddCloudDeviceDialog = false,
  services,
  devices = [],
  onOpenRuntimeTask,
  onRefreshWorkLists,
}: ConnectionsSettingsPageProps) {
  const { t } = useTranslation('common')
  const experimentalFeaturesEnabled = useExperimentalFeaturesEnabled()
  const isDesktopRuntime = isElectronRuntime()
  const settingsContributions = useDshSlotEntries<WeworkDshSettingsPage>(
    WEWORK_DSH_SLOTS.settingsPage
  )
  const visibleSettingsNavItems = useMemo(() => {
    const visible = settingsContributions.filter(
      item =>
        (!item.experimental || experimentalFeaturesEnabled) &&
        (!item.desktopOnly || isDesktopRuntime)
    )
    const categoryOrder: string[] = []
    const categoryItems = new Map<string, WeworkDshSettingsPage[]>()
    for (const item of visible) {
      const category = item.category ?? ''
      if (!categoryItems.has(category)) {
        categoryOrder.push(category)
        categoryItems.set(category, [])
      }
      categoryItems.get(category)?.push(item)
    }
    return categoryOrder.flatMap(category => categoryItems.get(category) ?? [])
  }, [experimentalFeaturesEnabled, isDesktopRuntime, settingsContributions])
  const { pathname, search } = useCurrentLocation()
  const shouldAutoOpenAddCloudDeviceDialog =
    autoOpenAddCloudDeviceDialog || new URLSearchParams(search).get('addDevice') === '1'
  const activeContribution =
    resolveDshSettingsPath(pathname, visibleSettingsNavItems) ??
    visibleSettingsNavItems.find(item => item.id === 'general') ??
    visibleSettingsNavItems[0]
  const openCloudSettings = useCallback(() => navigateTo('/settings/connections'), [])
  return (
    <SettingsShell
      onBack={onBack}
      activeLabel={
        activeContribution
          ? t(
              `workbench.${activeContribution.labelKey ?? activeContribution.id}`,
              activeContribution.label
            )
          : t('workbench.settings', '设置')
      }
      navigation={closeNavigation => (
        <SidebarScrollArea testIdPrefix="settings-sidebar" className="-mx-1.5 px-1.5">
          <ScrollAreaViewport
            className="sidebar-worklists-viewport overscroll-contain"
            data-testid="settings-sidebar-scroll"
          >
            <ScrollAreaContent>
              <nav data-testid="settings-sidebar-nav" className="space-y-1 px-1.5">
                {visibleSettingsNavItems.map((item, index) => {
                  const showCategory =
                    item.category && visibleSettingsNavItems[index - 1]?.category !== item.category
                  return (
                    <div key={item.id}>
                      {showCategory && (
                        <div
                          data-testid={`settings-category-${item.category}`}
                          className={cn(
                            'mb-1 px-2.5 text-xs font-medium text-text-secondary',
                            index === 0 ? 'mt-2' : 'mt-5'
                          )}
                        >
                          {t(`workbench.${item.categoryLabelKey}`, item.categoryLabel)}
                        </div>
                      )}
                      <ControlButton
                        variant="unstyled"
                        type="button"
                        data-testid={`settings-nav-${item.id}`}
                        aria-current={activeContribution?.id === item.id ? 'page' : undefined}
                        onClick={() => {
                          closeNavigation()
                          navigateTo(item.path)
                        }}
                        className={[
                          'flex min-h-11 w-full items-center gap-2 rounded-lg px-2.5 text-left text-sm font-medium md:min-h-[31px]',
                          activeContribution?.id === item.id
                            ? 'bg-[rgb(var(--color-sidebar-active))] text-text-primary'
                            : 'text-text-primary hover:bg-[rgb(var(--color-sidebar-hover))]',
                        ].join(' ')}
                      >
                        {(() => {
                          const Icon = resolveDshSettingsIcon(item.icon)
                          return <Icon className="h-4 w-4 shrink-0" />
                        })()}
                        <span className="truncate">
                          {t(`workbench.${item.labelKey ?? item.id}`, item.label)}
                        </span>
                        {item.experimental ? (
                          <ExperimentalBadge
                            className="ml-auto"
                            testId={`settings-nav-${item.id}-experimental-badge`}
                          />
                        ) : null}
                      </ControlButton>
                    </div>
                  )
                })}
              </nav>
            </ScrollAreaContent>
          </ScrollAreaViewport>
        </SidebarScrollArea>
      )}
    >
      {activeContribution ? (
        <DshSettingsSurface
          page={activeContribution}
          services={services}
          devices={devices}
          onBack={onBack}
          onOpenCloudSettings={openCloudSettings}
          onOpenRuntimeTask={onOpenRuntimeTask}
          onRefreshWorkLists={onRefreshWorkLists}
          autoOpenAddCloudDeviceDialog={shouldAutoOpenAddCloudDeviceDialog}
        />
      ) : null}
    </SettingsShell>
  )
}
