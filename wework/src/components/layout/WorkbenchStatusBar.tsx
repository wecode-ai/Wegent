import { memo, useMemo, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import {
  usePortalTarget,
  usePortalTargetRef,
} from '@/components/topnav/workspaceTabPortalOwnership'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { ExperienceErrorBoundary } from '@/components/common/ExperienceErrorBoundary'
import { useTranslation } from '@/hooks/useTranslation'
import { retryUnloadedDshUiModule } from '@/features/dsh-runtime/dshUiModules'
import { useDshSlotEntries } from '@/features/dsh-runtime/useDshSlotEntries'
import {
  DshContribution,
  type WeworkDshContributionEntry,
} from '@/features/dsh-runtime/DshContributionSlotSurface'
import { WEWORK_DSH_SLOTS } from '@/features/dsh-runtime/dshUiSlots'
import { useWorkspaceTabs } from '@/features/workspace-tabs/workspaceTabsContextValue'
import { StatusBarVisibleContext } from './sidebarToolContext'
import { ActivateQuotaContext, QuotaContext, useQuotaResources } from './workbenchQuotas'

const STATUS_TOOLS = 'workbench-status-tools'

interface LayoutProps {
  className: string
  ready: boolean
  children: ReactNode
}

export function WorkbenchStatusLayout({ enabled, ...props }: LayoutProps & { enabled: boolean }) {
  const { focusedWindow } = useWorkspaceTabs()
  return <WorkbenchFrame {...props} visible={enabled && !focusedWindow} />
}

// Tab metadata changes independently of the window's quota subscriptions.
const WorkbenchFrame = memo(function WorkbenchFrame({
  visible,
  ready,
  className,
  children,
}: LayoutProps & { visible: boolean }) {
  const resources = useQuotaResources(ready && visible)
  return (
    <ActivateQuotaContext value={resources.activate}>
      <QuotaContext value={resources}>
        <StatusBarVisibleContext value={visible}>
          <div data-testid="app-shell" data-status-bar={visible || undefined} className={className}>
            {children}
            {visible && <WorkbenchStatusBar />}
          </div>
        </StatusBarVisibleContext>
      </QuotaContext>
    </ActivateQuotaContext>
  )
})

// Only the active workbench supplies tools. Its device list stays available with the sidebar closed.
export function WorkbenchStatusTools() {
  const target = usePortalTarget(STATUS_TOOLS, true)
  return target
    ? createPortal(<StatusBarSlot slot={WEWORK_DSH_SLOTS.statusBarTools} />, target)
    : null
}

const WorkbenchStatusBar = memo(function WorkbenchStatusBar() {
  const toolsRef = usePortalTargetRef(STATUS_TOOLS)
  return (
    <footer
      data-testid="workbench-status-bar"
      className="workbench-status-bar flex min-w-0 shrink-0 items-center gap-1 overflow-x-auto scrollbar-none bg-surface px-2 max-md:gap-0 max-md:px-1 text-xs leading-4 text-text-secondary select-none"
    >
      <div
        ref={toolsRef}
        data-testid="workbench-status-tools"
        className="flex shrink-0 items-center gap-1 empty:hidden max-md:gap-0"
      />
      <StatusBarSlot slot={WEWORK_DSH_SLOTS.statusBarItem} />
    </footer>
  )
})

type StatusSlot = typeof WEWORK_DSH_SLOTS.statusBarTools | typeof WEWORK_DSH_SLOTS.statusBarItem

const StatusBarSlot = memo(function StatusBarSlot({ slot }: { slot: StatusSlot }) {
  const entries = useDshSlotEntries<WeworkDshContributionEntry>(slot)
  return entries.map(entry => (
    <StatusBarEntry key={`${entry.id}:${entry.module ?? ''}`} entry={entry} slot={slot} />
  ))
})

function StatusBarEntry({ entry, slot }: { entry: WeworkDshContributionEntry; slot: StatusSlot }) {
  const props = useMemo(() => ({ entryId: entry.id }), [entry.id])
  const [revision, setRevision] = useState(0)
  const { t } = useTranslation('common')
  return (
    <ExperienceErrorBoundary
      key={revision}
      fallback={
        <ControlButton
          variant="ghost"
          size="sm"
          type="button"
          data-testid={`statusbar-retry-${entry.id}`}
          title={t('workbench.load_failed')}
          onClick={() => {
            if (entry.module) retryUnloadedDshUiModule(entry.module)
            setRevision(value => value + 1)
          }}
        >
          {t('workbench.retry')}
        </ControlButton>
      }
    >
      <DshContribution
        entry={entry}
        slot={slot}
        props={props}
        attachedClassName="flex shrink-0 items-center empty:hidden"
      />
    </ExperienceErrorBoundary>
  )
}
