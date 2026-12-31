import { useWorkbenchHeaderVisible } from '@/components/topnav/workspaceTabPortalOwnership'
import { WorkbenchMainHeaderPortal } from '@/components/topnav/TitlebarActionsPortal'
import { useTranslation } from '@/hooks/useTranslation'
import { CalendarDays, MessageSquare } from 'lucide-react'
import type { ReactNode } from 'react'
import { StandInToolbarAction } from './StandInToolbarAction'

interface StandInHeaderProps {
  unified: boolean
  active: boolean
  children: ReactNode
}

export function StandInCalendarAction({ active, onToggle }: { active: boolean; onToggle(): void }) {
  const { t } = useTranslation('common')
  return (
    <StandInToolbarAction
      icon={active ? MessageSquare : CalendarDays}
      label={t(active ? 'workbench.chats' : 'standIn.workspace.time_connection')}
      showLabel="responsive"
      data-testid="stand-in-calendar-open"
      aria-pressed={active}
      onClick={onToggle}
    />
  )
}

export function StandInHeader({ unified, active, children }: StandInHeaderProps) {
  const visible = useWorkbenchHeaderVisible('assistant', active)
  if (unified && !visible) return null
  const header = (
    <header
      className={
        unified
          ? 'flex h-full w-full min-w-0 items-center justify-end gap-2 pl-3 [[data-unified-header=title]_&]:[container-type:inline-size]'
          : 'flex flex-wrap items-center justify-end gap-2 border-b border-border px-5 py-2'
      }
    >
      {children}
    </header>
  )
  return unified ? <WorkbenchMainHeaderPortal>{header}</WorkbenchMainHeaderPortal> : header
}
