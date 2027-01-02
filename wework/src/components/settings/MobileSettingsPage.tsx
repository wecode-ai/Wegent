import { DshSettingsSurface } from '@/features/dsh-runtime/DshSettingsSurface'
import type { WeworkDshSettingsPage } from '@/features/dsh-runtime/dshSettings'
import { resolveDshSettingsIcon } from '@/features/dsh-runtime/dshSettingsIcons'
import { WEWORK_DSH_SLOTS } from '@/features/dsh-runtime/dshUiSlots'
import { useDshSlotEntries } from '@/features/dsh-runtime/useDshSlotEntries'
import { ExperimentalBadge } from '@/features/experimental-features/ExperimentalBadge'
import { useExperimentalFeaturesEnabled } from '@/features/experimental-features/useExperimentalFeaturesEnabled'
import { SHOW_PLUGINS_NAVIGATION } from '@/features/plugins/visibility'
import type { RefreshWorkLists } from '@/features/workbench/workbenchContextTypes'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import { useTranslation } from '@/hooks/useTranslation'
import type { DeviceInfo, RuntimeTaskAddress } from '@/types/api'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { ArrowLeft, ChevronRight, Puzzle, UserRound } from 'lucide-react'
import { useState } from 'react'

interface MobileSettingsPageProps {
  onBack: () => void
  onOpenPlugins?: () => void
  services?: WorkbenchServices
  devices?: DeviceInfo[]
  onOpenRuntimeTask?: (address: RuntimeTaskAddress) => Promise<void>
  onRefreshWorkLists?: RefreshWorkLists
}

const personalPages = [
  'general',
  'appearance',
  'context',
  'model-settings',
  'runtimes',
  'about',
  'quick-phrases',
]
const builtInPages = new Set([
  ...personalPages,
  'connections',
  'harnesses',
  'archived-conversations',
  'plugins',
])
const mobilePageIds: Record<string, string> = {
  runtimes: 'runtime',
  harnesses: 'harness',
  'model-settings': 'model',
}
const shortBackIds = new Set([
  'archived-conversations',
  'general',
  'appearance',
  'context',
  'about',
  'quick-phrases',
  'plugins',
])

export function MobileSettingsPage({
  onBack,
  onOpenPlugins,
  services,
  devices = [],
  onOpenRuntimeTask,
  onRefreshWorkLists,
}: MobileSettingsPageProps) {
  const { t } = useTranslation('common')
  const settingsContributions = useDshSlotEntries<WeworkDshSettingsPage>(
    WEWORK_DSH_SLOTS.settingsPage
  )
  const experimentalFeaturesEnabled = useExperimentalFeaturesEnabled()
  const pages = settingsContributions.filter(
    page => !page.desktopOnly && (!page.experimental || experimentalFeaturesEnabled)
  )
  const [activePage, setActivePage] = useState('menu')
  const pagesById = new Map(pages.map(page => [page.id, page]))
  const activeExtensionPage = pagesById.get(activePage)
  const row = (id: string) => {
    const page = pagesById.get(id)
    if (!page) return null
    const Icon = resolveDshSettingsIcon(page.icon)
    return (
      <ControlButton
        key={id}
        variant="unstyled"
        type="button"
        data-testid={`mobile-settings-${id === 'plugins' ? 'plugins-config' : id}-button`}
        onClick={() => setActivePage(id)}
        className="flex min-h-[56px] w-full items-center gap-3 rounded-2xl bg-surface px-4 text-left text-base font-medium text-text-primary hover:bg-muted"
      >
        <Icon className="h-5 w-5 shrink-0 text-text-secondary" />
        <span className="min-w-0 flex-1 truncate">
          {t(`workbench.${page.labelKey ?? id}`, page.label)}
        </span>
        {page.experimental && (
          <ExperimentalBadge testId={`mobile-settings-${id}-experimental-badge`} />
        )}
        <ChevronRight className="h-5 w-5 shrink-0 text-text-muted" />
      </ControlButton>
    )
  }
  if (activeExtensionPage) {
    const parentPage = personalPages.includes(activePage) ? 'personal' : 'menu'
    const testId = mobilePageIds[activePage] ?? activePage
    const backId = shortBackIds.has(activePage) ? testId : testId + '-settings'
    return (
      <main
        data-testid={`mobile-${testId}-settings-page`}
        className="flex h-dvh flex-col overflow-hidden bg-background px-5 pb-[max(18px,env(safe-area-inset-bottom))] pt-[max(18px,env(safe-area-inset-top))] text-text-primary"
      >
        <header className="flex shrink-0 items-center justify-between">
          <ControlButton
            variant="unstyled"
            type="button"
            data-testid={`mobile-${backId}-back-button`}
            onClick={() => setActivePage(parentPage)}
            className="flex h-11 min-w-[44px] items-center justify-center rounded-full bg-surface text-text-primary hover:bg-muted"
            aria-label={t('workbench.settings_back_to_app')}
          >
            <ArrowLeft className="h-6 w-6" />
          </ControlButton>
          <h1 className="text-lg font-semibold">
            {t(
              `workbench.${activeExtensionPage.labelKey ?? activeExtensionPage.id}`,
              activeExtensionPage.label
            )}
          </h1>
          <div className="h-11 min-w-[44px]" />
        </header>
        <div className="mt-6 min-h-0 flex-1 overflow-auto">
          <DshSettingsSurface
            page={activeExtensionPage}
            services={services}
            devices={devices}
            showHeader={false}
            onBack={
              activePage === 'archived-conversations' ? onBack : () => setActivePage(parentPage)
            }
            onOpenCloudSettings={() => setActivePage('connections')}
            onOpenRuntimeTask={onOpenRuntimeTask}
            onRefreshWorkLists={onRefreshWorkLists}
          />
        </div>
      </main>
    )
  }

  if (activePage === 'personal') {
    return (
      <main
        data-testid="mobile-personal-settings-page"
        className="flex h-dvh flex-col overflow-hidden bg-background px-5 pb-[max(18px,env(safe-area-inset-bottom))] pt-[max(18px,env(safe-area-inset-top))] text-text-primary"
      >
        <header className="flex shrink-0 items-center justify-between">
          <ControlButton
            variant="unstyled"
            type="button"
            data-testid="mobile-personal-back-button"
            onClick={() => setActivePage('menu')}
            className="flex h-11 min-w-[44px] items-center justify-center rounded-full bg-surface text-text-primary hover:bg-muted"
            aria-label={t('workbench.settings_back_to_app', '返回')}
          >
            <ArrowLeft className="h-6 w-6" />
          </ControlButton>
          <h1 className="text-lg font-semibold">{t('workbench.settings_nav_personal', '个人')}</h1>
          <div className="h-11 min-w-[44px]" />
        </header>
        <section className="mt-8 space-y-3">{personalPages.map(row)}</section>
      </main>
    )
  }

  return (
    <main
      data-testid="mobile-settings-page"
      className="flex h-dvh flex-col overflow-hidden bg-[rgb(var(--color-sidebar))] px-5 pb-[max(18px,env(safe-area-inset-bottom))] pt-[max(18px,env(safe-area-inset-top))] text-text-primary"
    >
      <header className="flex shrink-0 items-center justify-between">
        <ControlButton
          variant="unstyled"
          type="button"
          data-testid="mobile-settings-back-button"
          onClick={onBack}
          className="flex h-11 min-w-[44px] items-center justify-center rounded-full bg-surface text-text-primary hover:bg-muted"
          aria-label={t('workbench.settings_back_to_app', '返回')}
        >
          <ArrowLeft className="h-6 w-6" />
        </ControlButton>
        <h1 className="text-lg font-semibold">{t('workbench.settings', '设置')}</h1>
        <div className="h-11 min-w-[44px]" />
      </header>

      <section className="mt-8 space-y-3">
        {SHOW_PLUGINS_NAVIGATION && (
          <ControlButton
            variant="unstyled"
            type="button"
            data-testid="mobile-settings-plugins-button"
            onClick={onOpenPlugins}
            className="flex min-h-[56px] w-full items-center gap-3 rounded-2xl bg-surface px-4 text-left text-base font-medium text-text-primary hover:bg-muted"
          >
            <Puzzle className="h-5 w-5 shrink-0 text-text-secondary" aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate">
              {t('workbench.settings_nav_plugins', '插件')}
            </span>
            <ChevronRight className="h-5 w-5 shrink-0 text-text-muted" />
          </ControlButton>
        )}
        {row('connections')}
        <ControlButton
          variant="unstyled"
          type="button"
          data-testid="mobile-settings-personal-button"
          onClick={() => setActivePage('personal')}
          className="flex min-h-[56px] w-full items-center gap-3 rounded-2xl bg-surface px-4 text-left text-base font-medium text-text-primary hover:bg-muted"
        >
          <UserRound className="h-5 w-5 shrink-0 text-text-secondary" />
          <span className="min-w-0 flex-1 truncate">
            {t('workbench.settings_nav_personal', '个人')}
          </span>
          <ChevronRight className="h-5 w-5 shrink-0 text-text-muted" />
        </ControlButton>
        {row('harnesses')}
        {pages.filter(page => !builtInPages.has(page.id)).map(page => row(page.id))}
        {row('archived-conversations')}
        {row('plugins')}
      </section>
    </main>
  )
}
