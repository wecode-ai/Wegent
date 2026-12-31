import { projectRefKey } from './standInProjects'
import { standInRoleChoices } from './standInRoleChoices'
import { DesktopSidebarActionItem } from '@/components/layout/DesktopSidebarPrimitives'
import { usePortalTarget } from '@/components/topnav/workspaceTabPortalOwnership'
import { createPortal } from 'react-dom'
import { standInRoleName, type StandInRole } from '@/api/personalStandIn'
import { Tooltip } from '@/components/ui/tooltip'
import { SidebarUnreadBadge } from '@/features/workspace-tabs/SidebarUnreadBadge'
import { OpenWorkspacePageAction } from '@/features/workspace-tabs/OpenWorkspacePageAction'
import { weworkDestinationRoute } from '@/features/notifications/scheme'
import { standInSidebarPage } from './standInSidebarPage'
import { useTranslation } from '@/hooks/useTranslation'
import { StandInIcon, type CollaborationProject } from '@wegent/collaboration'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { ArrowLeft, Check, Plus, SlidersHorizontal, UserRound } from 'lucide-react'
import { useMemo, type ComponentProps } from 'react'
import { StandInDirectoryCreate } from './StandInDirectoryHeading'

export function OpenAssistantPage({
  userId,
  deviceId,
  roleId,
  name,
}: {
  userId: number
  deviceId: string
  roleId: string
  name?: string
}) {
  const { t } = useTranslation('common')
  const target = usePortalTarget('stand-in-sidebar-action', false)
  return target
    ? createPortal(
        <OpenWorkspacePageAction
          contentRoute={() =>
            weworkDestinationRoute({ kind: 'assistant', userId, deviceId, roleId })
          }
          title={
            name?.trim() ||
            t(
              roleId === '@primary'
                ? 'standIn.personal.default_role'
                : 'standIn.personal.unnamed_assistant'
            )
          }
        />,
        target
      )
    : null
}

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
          <SidebarUnreadBadge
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
  directoryTitle,
  assigning,
  unified,
  ...roles
}: ComponentProps<typeof StandInRoleSelector> & {
  conversationName?: string
  directoryTitle?: string
  assigning: boolean
  unified: boolean
}) {
  const { t } = useTranslation('common')
  const list = usePortalTarget('stand-in-sidebar-list', false)
  const selected = roles.roles.find(
    role =>
      role.id === roles.roleId && (!roles.matchDevice || role.executionDeviceId === roles.deviceId)
  )
  const title =
    directoryTitle ??
    (assigning
      ? t('standIn.assignment.title')
      : selected?.name || t('standIn.personal.default_role'))
  const heading =
    !directoryTitle && conversationName !== undefined ? (
      <StandInConversationHeading name={conversationName} onBack={() => roles.chooseRole()} />
    ) : (
      <h2
        className="min-w-0 flex-1 truncate font-medium [[data-unified-header=tabs]_&]:hidden"
        title={title}
      >
        {title}
      </h2>
    )
  if (!list)
    return conversationName !== undefined || assigning || unified ? (
      heading
    ) : (
      <StandInRoleSelector {...roles} />
    )
  return (
    <>
      {heading}
      {createPortal(
        <StandInRoleSelector
          {...roles}
          sidebar
          inactive={!!directoryTitle || conversationName !== undefined}
        />,
        list
      )}
    </>
  )
}

// A project snapshot owns the cache. Editing a role name or prompt does not
// invalidate its project selection, and removed selections can be collected.
function createProjectScopeLookup(projects: CollaborationProject[]) {
  type Scope = { label: string; count: number }
  const cache = new WeakMap<StandInRole['collaboration'], Scope>()
  const positions = new Map(
    projects.map((project, index) => [
      projectRefKey({
        id: project.id,
        store: project.project_store === 'local' ? 'local' : 'cloud',
      }),
      index,
    ])
  )
  let all: Scope | undefined
  return (source: StandInRole['collaboration']) => {
    const cached = cache.get(source)
    if (cached) return cached
    if (source.allProjects && !source.excludedProjects.length) {
      return (all ??= {
        label: projects.map(project => project.name).join(' · '),
        count: projects.length,
      })
    }
    const excluded = new Set(source.excludedProjects.map(projectRefKey))
    const keys = source.allProjects ? positions.keys() : new Set(source.projects.map(projectRefKey))
    const indices: number[] = []
    for (const key of keys) {
      const index = positions.get(key)
      if (index !== undefined && !excluded.has(key)) indices.push(index)
    }
    if (!source.allProjects) indices.sort((a, b) => a - b)
    const scope = {
      label: indices.map(index => projects[index].name).join(' · '),
      count: indices.length,
    }
    cache.set(source, scope)
    return scope
  }
}

function StandInRoleSelector({
  sidebar,
  inactive,
  userId,
  primaryDeviceId,
  primaryHelp,
  roles,
  unreadCount,
  projects,
  roleId,
  deviceId,
  retiredRoles,
  matchDevice,
  chooseRole,
  onDetails,
  onPublish,
  onCreate,
}: {
  sidebar?: boolean
  inactive?: boolean
  userId: number
  primaryDeviceId?: string
  primaryHelp: string
  roles: StandInRole[]
  unreadCount(role?: StandInRole): number
  projects: CollaborationProject[]
  roleId?: string
  deviceId?: string
  retiredRoles: ReadonlySet<string>
  matchDevice: boolean
  chooseRole(id?: string, device?: string): void
  onPublish?(id: string, name: string, device?: string): void
  onDetails(id?: string, device?: string): void
  onCreate(trigger: HTMLElement): void
}) {
  const { t } = useTranslation('common')
  const create = usePortalTarget(sidebar ? 'stand-in-sidebar-create' : null, false)
  const primaryName = t('standIn.personal.default_role')
  const unreadStatus = (name: string, role?: StandInRole) => {
    const count = unreadCount(role)
    return { count, announcement: `${name} ${t('notifications.total_unread', { count })}` }
  }
  const unnamed = t('standIn.personal.unnamed_assistant')
  const { choices, directory, repeatedIds } = useMemo(
    () => standInRoleChoices(roles, unnamed),
    [roles, unnamed]
  )
  const roleTestId = (role: StandInRole) =>
    `stand-in-overview-role-${role.id}${repeatedIds.has(role.id) ? '-' + role.executionDeviceId : ''}`
  const projectScope = useMemo(() => createProjectScopeLookup(projects), [projects])
  const roleScope = (role: StandInRole) => {
    const { label, count } = projectScope(role.collaboration)
    const scope = [label, ...(role.connections ?? []).map(connection => connection.name)]
      .filter(Boolean)
      .join(' · ')
    const tooltip =
      scope || t(role.enabled ? 'standIn.workspace.receiving' : 'standIn.workspace.paused')
    return { scope, count, tooltip }
  }
  if (sidebar) {
    const row = (name: string, selected: boolean, role?: StandInRole) => {
      const count = unreadCount(role)
      const testId = role ? roleTestId(role) : 'stand-in-primary-open'
      return (
        <DesktopSidebarActionItem
          key={testId}
          testId={testId}
          menuItems={
            onPublish
              ? [
                  {
                    label: t('standIn.personal.publish_agent'),
                    testId: testId + '-publish',
                    onSelect: () =>
                      onPublish(role?.id ?? '@primary', name, role?.executionDeviceId),
                  },
                ]
              : undefined
          }
          action={{
            label: t('standIn.workspace.details_title'),
            icon: SlidersHorizontal,
            testId: testId + '-details',
            onSelect: () => onDetails(role?.id, role?.executionDeviceId),
          }}
          label={name}
          tooltip={role ? roleScope(role).tooltip : primaryHelp}
          selected={selected && !inactive}
          iconElement={
            role ? (
              <StandInIcon enabled={role.enabled} className="size-4 shrink-0" />
            ) : (
              <UserRound aria-hidden="true" className="size-4 shrink-0" />
            )
          }
          badge={
            count > 0 ? (
              <SidebarUnreadBadge count={count} testId="stand-in-role-unread-count" />
            ) : undefined
          }
          page={standInSidebarPage(userId, {
            title: name,
            deviceId: role?.executionDeviceId ?? primaryDeviceId,
            roleId: role?.id,
          })}
          onClick={() => chooseRole(role?.id, role?.executionDeviceId)}
        />
      )
    }
    return (
      <nav data-testid="stand-in-role-selector" aria-label={t('standIn.workspace.switch_role')}>
        {create &&
          createPortal(
            <StandInDirectoryCreate
              createLabel={t('standIn.personal.create_title')}
              createTestId="stand-in-create-role"
              onCreate={onCreate}
            />,
            create
          )}
        <div data-testid="stand-in-overview-status">
          {row(primaryName, !roleId)}
          {choices.map(({ value, label }) => {
            const role = directory.get(value)!
            return row(
              label + (retiredRoles.has(role.id) ? ' · ' + t('standIn.account.device_only') : ''),
              roleId === role.id && (!matchDevice || role.executionDeviceId === deviceId),
              role
            )
          })}
        </div>
      </nav>
    )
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
          const { scope, count, tooltip } = roleScope(value)
          const selected =
            roleId === value.id && (!matchDevice || value.executionDeviceId === deviceId)
          return (
            <StandInNavigationButton
              selected={selected}
              unread={unreadStatus(name, value)}
              key={`${value.migrationSource ?? value.executionDeviceId}:${value.id}`}
              data-testid={roleTestId(value)}
              aria-current={selected ? 'page' : undefined}
              tooltip={tooltip}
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
                {t('standIn.personal.connected_selected', { count })}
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
