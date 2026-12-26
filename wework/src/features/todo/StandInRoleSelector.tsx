import { roleSelectsProject, standInRoleName, type StandInRole } from '@/api/personalStandIn'
import { Tooltip } from '@/components/ui/tooltip'
import { StandInUnreadBadge } from '@/features/notifications/StandInUnreadBadge'
import { useTranslation } from '@/hooks/useTranslation'
import { StandInIcon, type CollaborationProject } from '@wegent/collaboration'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { ArrowLeft, Check, Plus, UserRound } from 'lucide-react'
import type { ComponentProps } from 'react'

export function StandInNavigationButton({
  selected,
  unread,
  children,
  ...props
}: ComponentProps<typeof ControlButton> & {
  selected: boolean
  unread?: { announcement: string; count: number }
}) {
  return (
    <>
      <ControlButton
        variant="unstyled"
        type="button"
        className={`inline-flex min-h-11 shrink-0 items-center gap-2 rounded-lg px-3 text-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus md:min-h-8 ${selected ? 'bg-text-primary font-medium text-background' : 'text-text-secondary hover:bg-muted'}`}
        {...props}
      >
        {children}
        {unread && unread.count > 0 && (
          <StandInUnreadBadge
            count={unread.count}
            selected={selected}
            testId="stand-in-role-unread-count"
          />
        )}
        {selected && <Check aria-hidden="true" className="h-3.5 w-3.5" />}
      </ControlButton>
      {unread && (
        <span role="status" aria-live="polite" aria-atomic="true" className="sr-only">
          {unread.announcement}
        </span>
      )}
    </>
  )
}

function StandInConversationHeading({ name, onBack }: { name: string; onBack(): void }) {
  const { t } = useTranslation('common')
  return (
    <div className="flex min-w-0 flex-1 basis-40 items-center gap-2">
      <StandInNavigationButton
        selected={false}
        data-testid="stand-in-back-to-assistants"
        onClick={onBack}
      >
        <ArrowLeft aria-hidden="true" className="h-4 w-4" />
        {t('standIn.title')}
      </StandInNavigationButton>
      <h2 data-testid="stand-in-role-help" className="min-w-0 truncate font-medium">
        {name}
      </h2>
    </div>
  )
}

export function StandInNavigation({
  conversationName,
  ...roles
}: ComponentProps<typeof StandInRoleSelector> & {
  conversationName?: string
}) {
  return conversationName === undefined ? (
    <StandInRoleSelector {...roles} />
  ) : (
    <StandInConversationHeading name={conversationName} onBack={() => roles.chooseRole()} />
  )
}

function StandInRoleSelector({
  primaryHelp,
  roles,
  unreadCount,
  projects,
  roleId,
  deviceId,
  retiredRoles,
  matchDevice,
  chooseRole,
  onCreate,
}: {
  primaryHelp: string
  roles: StandInRole[]
  unreadCount(role?: StandInRole): number
  projects: CollaborationProject[]
  roleId?: string
  deviceId?: string
  retiredRoles: ReadonlySet<string>
  matchDevice: boolean
  chooseRole(id?: string, device?: string): void
  onCreate(trigger: HTMLElement): void
}) {
  const { t } = useTranslation('common')
  const primaryName = t('standIn.personal.default_role')
  const unreadStatus = (name: string, role?: StandInRole) => {
    const count = unreadCount(role)
    return { count, announcement: `${name} ${t('notifications.total_unread', { count })}` }
  }
  return (
    <nav
      className="min-w-0 flex-1 basis-40 overflow-x-auto"
      aria-label={t('standIn.workspace.switch_role')}
      data-testid="stand-in-role-selector"
    >
      <div className="flex w-max items-center gap-1" data-testid="stand-in-overview-status">
        <Tooltip label={primaryHelp} side="bottom" align="start" testId="stand-in-role-help">
          <StandInNavigationButton
            selected={!roleId}
            unread={unreadStatus(primaryName)}
            data-testid="stand-in-primary-open"
            aria-current={!roleId ? 'page' : undefined}
            onClick={() => chooseRole()}
          >
            <UserRound aria-hidden="true" className="h-4 w-4" />
            {primaryName}
          </StandInNavigationButton>
        </Tooltip>
        {roles.map((value, index) => {
          const name = standInRoleName(value, index, t('standIn.personal.unnamed_assistant'))
          const selectedProjects = projects.filter(project =>
            roleSelectsProject(value, {
              id: project.id,
              store: project.project_store === 'local' ? 'local' : 'cloud',
            })
          )
          const scope = [
            ...selectedProjects.map(project => project.name),
            ...(value.connections ?? []).map(source => source.name),
          ].join(' · ')
          const selected =
            roleId === value.id && (!matchDevice || value.executionDeviceId === deviceId)
          return (
            <StandInNavigationButton
              selected={selected}
              unread={unreadStatus(name, value)}
              key={`${value.migrationSource ?? value.executionDeviceId}:${value.id}`}
              data-testid={`stand-in-overview-role-${value.id}${roles.filter(role => role.id === value.id).length > 1 ? `-${value.executionDeviceId}` : ''}`}
              aria-current={selected ? 'page' : undefined}
              tooltip={
                scope ||
                t(value.enabled ? 'standIn.workspace.receiving' : 'standIn.workspace.paused')
              }
              onClick={() => chooseRole(value.id, value.executionDeviceId)}
            >
              <StandInIcon
                enabled={value.enabled}
                className={`h-4 w-4 ${selected ? '[&_g]:text-background' : ''}`}
              />
              <span className="max-w-40 truncate">
                {name}
                {retiredRoles.has(value.id) ? ` · ${t('standIn.account.device_only')}` : ''}
              </span>
              <span className="sr-only">{scope}</span>
              <span className="sr-only">
                {t(value.enabled ? 'standIn.auto_on' : 'standIn.auto_off')}
                {t('standIn.personal.connected_selected', { count: selectedProjects.length })}
              </span>
            </StandInNavigationButton>
          )
        })}
        <ControlButton
          variant="unstyled"
          type="button"
          data-testid="stand-in-create-role"
          onClick={event => onCreate(event.currentTarget)}
          className="flex h-11 shrink-0 items-center gap-1 rounded-md px-2 text-text-secondary hover:bg-muted md:h-8"
        >
          <Plus aria-hidden="true" className="h-4 w-4" />
          {t('standIn.personal.create_title')}
        </ControlButton>
      </div>
    </nav>
  )
}
