import type { ReactNode } from 'react'
import { MacOSTitleBarDragRegion } from '@/components/layout/MacOSTitleBarDragRegion'
import { useTranslation } from '@/hooks/useTranslation'

type MarketplaceProps = {
  kind: 'plugins' | 'skills'
  children: ReactNode
}

export function MarketplacePage({
  kind,
  sidebarCollapsed,
  topBarLeftActions,
  children,
}: MarketplaceProps & { sidebarCollapsed: boolean; topBarLeftActions?: ReactNode }) {
  return (
    <div
      data-testid={kind === 'plugins' ? 'plugins-page-content' : 'skills-panel'}
      className={[
        'mx-auto flex h-full min-h-0 w-full max-w-[1120px] flex-col px-5 md:px-10',
        sidebarCollapsed ? 'md:pl-6' : 'md:pl-7',
        topBarLeftActions ? 'pt-3 md:pt-4' : 'pt-6 md:pt-7',
      ].join(' ')}
    >
      {topBarLeftActions ? (
        <div className="mb-3 flex min-h-8 items-center gap-2 md:mb-4">
          <div data-testid="plugins-topbar-left-actions" className="shrink-0">
            {topBarLeftActions}
          </div>
          <div
            data-testid="plugins-topbar-drag-region"
            className="min-h-8 min-w-0 flex-1 self-stretch"
          >
            <MacOSTitleBarDragRegion className="h-full w-full" />
          </div>
        </div>
      ) : null}

      {children}
    </div>
  )
}

export function MarketplaceHeader({
  kind,
  title,
  tabLabel,
  device,
  children,
  status,
  draggable = true,
}: MarketplaceProps & {
  title: string
  tabLabel?: string
  device: ReactNode
  status?: ReactNode
  draggable?: boolean
}) {
  return (
    <header
      data-testid={kind + '-topbar'}
      className="mb-5 flex flex-wrap items-center justify-between gap-x-3 gap-y-1"
    >
      <div className="relative flex min-w-0 flex-1 basis-auto items-center gap-2">
        {draggable ? (
          <div
            data-testid={kind + '-topbar-drag-region'}
            className="pointer-events-none absolute inset-0 hidden md:block"
            aria-hidden="true"
          >
            <MacOSTitleBarDragRegion className="h-full w-full" />
          </div>
        ) : null}
        {tabLabel && <h2 className="sr-only">{tabLabel}</h2>}
        <h1 className="heading-base shrink-0 text-text-primary">{title}</h1>
        {device}
      </div>
      <div
        data-testid={kind + '-topbar-right-actions'}
        className="ml-auto flex min-w-0 max-w-full flex-col items-end gap-2"
      >
        <div className="flex items-center gap-2 md:gap-[9px]">{children}</div>
        {status}
      </div>
    </header>
  )
}

export function MarketplaceToolbar({
  kind,
  children,
  extra,
  search,
}: MarketplaceProps & {
  extra?: ReactNode
  search: ReactNode
}) {
  return (
    <div className="plugin-market-body">
      <div
        className="plugin-market-toolbar flex flex-col gap-3"
        data-testid={kind + '-market-toolbar'}
      >
        <div className="min-w-0 flex-1 overflow-x-auto">{children}</div>
        {extra}
        <div className="plugin-market-toolbar-search flex w-full shrink-0 items-center gap-2">
          {search}
        </div>
      </div>
    </div>
  )
}

export function InstalledStrip({
  kind,
  sidebarCollapsed,
  children,
}: MarketplaceProps & { sidebarCollapsed: boolean }) {
  const { t } = useTranslation('common')
  return (
    <section className="plugin-installed-strip" data-testid={kind + '-installed-strip'}>
      <div className="plugin-installed-strip-head">
        <h2>{t('workbench.plugins_installed', '已安装')}</h2>
      </div>
      <div className={['-mx-5 md:-mr-10', sidebarCollapsed ? 'md:-ml-6' : 'md:-ml-7'].join(' ')}>
        <div
          className={[
            'plugin-installed-icons-scroller',
            'px-5 md:pr-10',
            sidebarCollapsed ? 'md:pl-6' : 'md:pl-7',
          ].join(' ')}
          data-testid={kind + '-installed-scroll-region'}
          role="region"
          aria-label={t('workbench.plugins_installed', '已安装')}
        >
          <div className="plugin-installed-icons-track">{children}</div>
        </div>
      </div>
    </section>
  )
}
