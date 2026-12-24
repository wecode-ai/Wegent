import { appIcon, viewIcon } from './icons'
import type { ReactNode } from 'react'
import {
  Archive,
  ArchiveRestore,
  ArrowDown,
  ArrowUp,
  ArrowUpRight,
  History,
  Power,
  Settings2,
  Star,
  Trash2,
  Layers,
} from 'lucide-react'
import { ActionMenu, type ActionMenuItem } from '../controls/ActionMenu'
import { Button } from '../markdown/Button'
import { Tooltip } from '../controls/Tooltip'
import type { Editor } from './InstallationForm'
import type { Installation, WorkbenchParams, WorkbenchState } from './client'
import type { Labels } from './messages'
import type { useRegistry } from './registry'

interface Props {
  locale: string
  labels: Labels
  state: WorkbenchState
  registry: ReturnType<typeof useRegistry>
  archived: boolean
  nativeViews?: { id: string; label: string }[]
  onNativeView?(id: string): void
  onVersions(installation: Installation): void
  onOpen?(id: string): void
  edit(editor: Editor): void
  save(input: WorkbenchParams): Promise<boolean>
}

function actions(props: Props, index: number): ActionMenuItem[] {
  const { registry, labels, state, edit, save, onOpen } = props
  const installation = state.installations[index]
  const { id, release, enabled, revision } = installation
  const run = (action: string, direction?: 'up' | 'down') => () =>
    void save({ action, installationId: id, revision, direction })
  if (props.archived) {
    return [
      {
        testId: 'workbench-restore-' + id,
        icon: ArchiveRestore,
        label: labels.restore,
        onSelect: run('restore'),
      },
      {
        testId: 'workbench-purge-' + id,
        icon: Trash2,
        label: labels.purge,
        danger: true,
        onSelect: run('purge'),
      },
    ]
  }

  const items: ActionMenuItem[] = []
  if (onOpen && enabled && release.granted) {
    items.push({
      testId: 'workbench-open-' + id,
      icon: ArrowUpRight,
      label: labels.open,
      onSelect: () => onOpen(id),
    })
  }
  if (enabled && state.defaultInstallationId !== id) {
    items.push({
      testId: 'workbench-default-' + id,
      icon: Star,
      label: labels.setDefault,
      disabled: !release.granted,
      onSelect: run('default'),
    })
  }
  items.push({
    testId: 'workbench-configure-' + id,
    icon: Settings2,
    label: labels.configure,
    onSelect: () => edit({ installation, release }),
  })
  items.push({
    testId: 'workbench-upgrade-' + id,
    icon: Layers,
    label: labels.upgrade,
    disabled: !release.granted,
    onSelect: () => props.onVersions(installation),
  })
  if (installation.canRollback) {
    items.push({
      testId: 'workbench-rollback-' + id,
      icon: History,
      label: labels.rollback,
      onSelect: run('rollback'),
    })
  }
  const first = !index && !registry.pages.installations.previous
  const last = index === state.installations.length - 1 && !state.nextCursor
  if (!first || !last) {
    items.push(
      { id: 'order', separator: true, label: '' },
      {
        testId: 'workbench-up-' + id,
        icon: ArrowUp,
        label: labels.up,
        disabled: first,
        onSelect: run('reorder', 'up'),
      },
      {
        testId: 'workbench-down-' + id,
        icon: ArrowDown,
        label: labels.down,
        disabled: last,
        onSelect: run('reorder', 'down'),
      }
    )
  }
  const toggle = enabled ? 'disable' : 'enable'
  items.push(
    { id: 'availability', separator: true, label: '' },
    {
      testId: 'workbench-' + toggle + '-' + id,
      icon: Power,
      label: labels[toggle],
      disabled: !enabled && !release.granted,
      onSelect: run(toggle),
    },
    {
      testId: 'workbench-archive-' + id,
      icon: Archive,
      label: labels.archive,
      danger: true,
      onSelect: run('archive'),
    }
  )
  return items
}

function Row({
  name,
  icon,
  badge,
  version,
  onLaunch,
  status,
  menu,
  id,
  props,
}: {
  name: string
  icon: ReactNode
  badge?: string
  version?: string
  onLaunch?: () => void
  status?: ReactNode
  menu: ActionMenuItem[]
  id: string
  props: Props
}) {
  return (
    <li className="group flex min-w-0 items-center gap-2 py-2 text-sm md:gap-3">
      <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted text-text-secondary">
        {icon}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2">
          <Tooltip label={name} onlyWhenTruncated>
            <span className="truncate font-medium text-text-primary">{name}</span>
          </Tooltip>
          {badge && (
            <span className="inline-flex shrink-0 items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-xs text-text-secondary">
              <Star className="size-3" aria-hidden />
              {badge}
            </span>
          )}
        </div>
        {version && (
          <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-text-secondary">
            {status}
            {status && <span aria-hidden>·</span>}
            <span className="break-all">{version}</span>
          </div>
        )}
      </div>
      {onLaunch && (
        <Button
          variant={version ? 'outline' : 'ghost'}
          size="sm"
          data-testid={'workbench-launch-' + id}
          aria-label={props.labels.open + ' · ' + name}
          disabled={props.registry.pending}
          onClick={onLaunch}
          className={
            version
              ? 'max-md:min-h-11'
              : 'max-md:min-h-11 md:opacity-0 md:group-hover:opacity-100 md:group-focus-within:opacity-100'
          }
        >
          {props.labels.open}
          <ArrowUpRight aria-hidden />
        </Button>
      )}
      {menu.length > 0 && (
        <ActionMenu
          ariaLabel={(props.locale.startsWith('zh') ? '更多操作 · ' : 'More actions · ') + name}
          testId={'workbench-more-' + id}
          disabled={props.registry.pending}
          items={menu}
          triggerClassName="max-md:!size-11"
          itemClassName="max-md:min-h-11"
          placement="bottom-end"
        />
      )}
    </li>
  )
}

function NativeRows(props: Props) {
  const { labels, locale, state, onNativeView, save } = props
  const views = props.nativeViews?.length
    ? props.nativeViews
    : [{ id: 'board', label: labels.native }]
  return (
    <section>
      <h3 className="mb-2 text-sm font-medium text-text-primary">
        {locale.startsWith('zh') ? '内置视图' : 'Built-in views'}
      </h3>
      <ul className="divide-y divide-border/70 border-y border-border">
        {views.map(view => {
          const Icon = viewIcon(view.id)
          const board = view.id === 'board'
          const menu: ActionMenuItem[] = []
          if (onNativeView)
            menu.push({
              testId: 'workbench-open-native-' + view.id,
              icon: ArrowUpRight,
              label: labels.open,
              onSelect: () => onNativeView(view.id),
            })
          if (board && state.defaultInstallationId) {
            menu.push({
              testId: 'workbench-default-native',
              icon: Star,
              label: labels.setDefault,
              onSelect: () => void save({ action: 'default' }),
            })
          }
          return (
            <Row
              key={view.id}
              id={board ? 'native' : 'native-' + view.id}
              props={props}
              name={view.label}
              onLaunch={onNativeView && (() => onNativeView(view.id))}
              icon={<Icon className="size-4" />}
              badge={board && !state.defaultInstallationId ? labels.default : undefined}
              menu={menu}
            />
          )
        })}
      </ul>
    </section>
  )
}

export function Installed(props: Props) {
  const { state, archived, locale, labels } = props
  const zh = locale.startsWith('zh')
  return (
    <>
      <section>
        {!archived && (
          <h3 className="mb-2 text-sm font-medium text-text-primary">
            {zh ? '项目工作台' : 'Project workbenches'}
          </h3>
        )}
        {!state.installations.length ? (
          <p className="border-y border-border py-6 text-center text-sm text-text-secondary">
            {archived ? (zh ? '暂无已归档的工作台' : 'No archived workbenches.') : labels.empty}
          </p>
        ) : (
          <ul className="divide-y divide-border/70 border-y border-border">
            {state.installations.map(({ id, name, release, enabled }, index) => {
              const Icon = appIcon(release.manifest.icon)
              const active = enabled && release.granted
              const status = !enabled
                ? labels.disabled
                : !release.granted
                  ? zh
                    ? '未授权'
                    : 'Access required'
                  : zh
                    ? '已启用'
                    : 'Enabled'
              return (
                <Row
                  key={id}
                  id={id}
                  props={props}
                  name={name}
                  version={release.version}
                  onLaunch={
                    !archived && active && props.onOpen ? () => props.onOpen?.(id) : undefined
                  }
                  icon={<Icon className="size-4" />}
                  badge={
                    !archived && state.defaultInstallationId === id ? labels.default : undefined
                  }
                  status={
                    !archived && (
                      <>
                        <span
                          className={
                            active
                              ? 'size-1.5 rounded-full bg-emerald-500'
                              : 'size-1.5 rounded-full bg-text-muted'
                          }
                        />
                        {status}
                      </>
                    )
                  }
                  menu={actions(props, index)}
                />
              )
            })}
          </ul>
        )}
      </section>
      {!archived && <NativeRows {...props} />}
    </>
  )
}
