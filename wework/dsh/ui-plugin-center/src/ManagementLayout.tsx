import type { ReactNode } from 'react'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { DesktopTopBar } from '@/components/layout/DesktopTopBar'

export function ManagementLayout({
  kind,
  sidebarCollapsed,
  topBarLeftActions,
  backLabel,
  title,
  description,
  onBack,
  children,
  overlays,
}: {
  kind: 'plugin' | 'skills'
  sidebarCollapsed?: boolean
  topBarLeftActions?: ReactNode
  backLabel: string
  title: string
  description: string
  onBack(): void
  children: ReactNode
  overlays?: ReactNode
}) {
  return (
    <main className="min-h-0 min-w-0 flex-1 overflow-y-auto bg-background text-text-primary">
      <DesktopTopBar
        testId={kind + '-management-topbar'}
        className={[
          'sticky top-0 z-30 shrink-0 border-b border-border/75 bg-background/95 backdrop-blur-xl',
          sidebarCollapsed ? 'md:pl-6' : 'md:pl-7',
        ].join(' ')}
        left={
          <>
            {topBarLeftActions}
            <ControlButton
              variant="unstyled"
              type="button"
              data-testid={kind + '-management-back-button'}
              className="plugin-route-back-button"
              onClick={onBack}
            >
              ‹ {backLabel}
            </ControlButton>
          </>
        }
      />

      <div
        data-testid={kind + '-management-page-content'}
        className={[
          'mx-auto flex w-full max-w-[1060px] flex-col px-5 pb-[68px] md:px-[26px]',
          sidebarCollapsed ? 'md:pl-6' : 'md:pl-7',
          'pt-[27px]',
        ].join(' ')}
      >
        <header className="mb-5 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="heading-base tracking-tight text-text-primary">{title}</h1>
            <p className="mt-1 text-sm leading-5 text-text-secondary">{description}</p>
          </div>
        </header>
        {children}
      </div>
      {overlays}
    </main>
  )
}
