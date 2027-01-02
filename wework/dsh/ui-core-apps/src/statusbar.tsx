import { WorkspaceSidebarAccount } from '@/components/layout/DesktopSidebarAccount'
import { STATUS_BAR_BUTTON_CLASS } from '@/components/layout/paneHeaderStyles'
import { WorkbenchAwayMode } from '@/components/layout/WorkbenchAwayMode'
import { WorkbenchConnectionStatus } from '@/components/layout/WorkbenchConnectionStatus'
import { WorkbenchQuotaStatus } from '@/components/layout/WorkbenchQuotaStatus'
import { WorkspaceSidebarHost } from '@/components/layout/WorkspaceSidebarHost'
import { DshMenuActions } from '@/features/dsh-runtime/DshMenuActions'
import { NotificationCenter } from '@/features/notifications/NotificationCenter'

const items = {
  'core.account': () => (
    <WorkspaceSidebarHost>
      <WorkspaceSidebarAccount />
    </WorkspaceSidebarHost>
  ),
  'core.connection': WorkbenchConnectionStatus,
  'core.quota': WorkbenchQuotaStatus,
  'core.away': WorkbenchAwayMode,
  'core.notifications': () => (
    <div data-testid="titlebar-notifications" className="flex shrink-0 items-center">
      <NotificationCenter />
    </div>
  ),
  'core.actions': () => (
    <div data-testid="titlebar-feedback" className="flex shrink-0 items-center gap-1 empty:hidden">
      <DshMenuActions location="statusbar.actions" buttonClassName={STATUS_BAR_BUTTON_CLASS} />
    </div>
  ),
}

export default function StatusBarItem({ entryId }: { entryId: keyof typeof items }) {
  const Item = items[entryId]
  return <Item />
}
