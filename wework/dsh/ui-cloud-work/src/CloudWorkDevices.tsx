import { useCallback, useDeferredValue, useMemo, useRef, useState, type ReactNode } from 'react'
import { useScrollRequest } from '@wegent/collaboration/dom-events'
import { Cloud, Layers, Monitor, Search, Server, Wifi, WifiOff, X } from 'lucide-react'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { SelectField } from '@wegent/collaboration/controls/SelectField'
import { IconButton } from '@wegent/collaboration/controls/IconButton'
import { SegmentedControl } from '@wegent/collaboration/controls/SegmentedControl'
import { TextField } from '@wegent/collaboration/controls/TextField'
import { useProjectDeviceVisibility } from '@/features/cloud-devices/useProjectDeviceVisibility'
import {
  cloudDeviceRestartKey,
  useWorkbenchCloudDeviceRestarts,
} from '@/features/cloud-devices/useWorkbenchCloudDeviceRestarts'
import { useStableEvent } from '@/features/workbench/useStableEvent'
import { useTranslation } from '@/hooks/useTranslation'
import type { DeviceInfo } from '@/types/devices'
import { DeviceCard, StatusPill } from './DeviceSection'
import { DeviceTerminalPanel, type DeviceTerminal } from './DeviceTerminalPanel'
import { createDeviceSessionStarts } from './deviceSessionStarts'
import {
  deviceDisplayName,
  deviceGroups,
  noMatches,
  pageSize,
  type DeviceKind,
  pageFor,
  registeredComputers,
  type DeviceFilter,
} from './cloudWorkInventory'
import { finishCloudDeviceRequest, useCloudDeviceRequest } from './cloudDeviceNavigation'
import { CloudWorkPagination } from './CloudWorkPagination'

const deviceFilters = [
  { value: 'online', icon: Wifi },
  { value: 'offline', icon: WifiOff },
  { value: 'all', icon: Layers },
] as const

function computer(device: DeviceInfo) {
  return device.device_type === 'local' || device.device_type === 'app'
}

function DeviceRow({
  device,
  current,
  selected,
  onSelect,
}: {
  device: DeviceInfo
  current: boolean
  selected: boolean
  onSelect: () => void
}) {
  const { t } = useTranslation('common')
  const name = deviceDisplayName(device)
  const isCloud = device.device_type === 'cloud'
  const Icon = computer(device) ? Monitor : isCloud ? Cloud : Server
  const label = current
    ? t('workbench.cloud_work_this_computer')
    : computer(device)
      ? t('workbench.cloud_work_computer')
      : isCloud
        ? t('workbench.environment_cloud_device')
        : t('workbench.cloud_work_remote')
  const restarting = useWorkbenchCloudDeviceRestarts()?.isRestarting(device)
  return (
    <div
      data-selected-device={selected || undefined}
      data-testid={'connection-device-' + device.device_id}
      className={cn(
        'relative flex min-h-12 items-center gap-3 rounded-xl px-3 py-2 focus-within:ring-2 focus-within:ring-focus',
        selected ? 'bg-focus/10 text-focus' : 'hover:bg-muted'
      )}
    >
      <Icon className={cn('size-5 shrink-0', !selected && 'text-text-secondary')} aria-hidden />
      <div className="min-w-0 flex-1">
        <h3>
          <Button
            variant="unstyled"
            type="button"
            data-testid={'cloud-work-select-' + device.device_id}
            aria-pressed={selected}
            aria-describedby={'device-meta-' + device.device_id}
            title={name}
            onClick={onSelect}
            className="block w-full truncate text-left text-sm font-medium after:absolute after:inset-0 max-md:!min-h-0"
          >
            {name}
          </Button>
        </h3>
        <div
          id={'device-meta-' + device.device_id}
          className={cn('truncate text-xs', !selected && 'text-text-secondary')}
        >
          {label}
        </div>
      </div>
      <StatusPill
        compact
        dotOnly
        status={device.status}
        pendingLabel={restarting ? t('workbench.connection_status_restarting') : null}
      />
    </div>
  )
}

type CatalogStatus = 'loading' | 'error' | 'ready'

export function CloudWorkDevices({
  cloud,
  registrations,
  currentInstance,
  navigationScope,
  onComputerChanged,
  onDeviceChanged,
  deviceStatus,
  computerStatus,
  renderAssistant,
}: {
  cloud: DeviceInfo[]
  registrations?: DeviceInfo[]
  currentInstance?: string | null
  navigationScope?: string
  onComputerChanged: (deletedId?: number) => Promise<void>
  onDeviceChanged: () => Promise<void>
  deviceStatus: CatalogStatus
  computerStatus: CatalogStatus
  renderAssistant?: (locate: (deviceId: string) => (() => void) | undefined) => ReactNode
}) {
  const { t } = useTranslation('common')
  const [filter, setFilter] = useState<DeviceFilter>('online')
  const searchInput = useRef<HTMLInputElement>(null)
  const [search, setSearch] = useState('')
  const [requested, setPage] = useState(0)
  const [starts] = useState(createDeviceSessionStarts)
  const [terminals, setTerminals] = useState<DeviceTerminal[]>([])
  const visibility = useProjectDeviceVisibility()
  const progress = useWorkbenchCloudDeviceRestarts()?.progress
  const computers = useMemo(() => {
    const { current, others, byInstance } = registeredComputers(registrations, currentInstance)
    return { local: deviceGroups(current), others: deviceGroups(others), byInstance }
  }, [registrations, currentInstance])

  const [kind, setKind] = useState<DeviceKind>('any')
  const [selection, select] = useState<{ id: string; anchored?: boolean }>()
  const byType = useMemo(() => {
    const hosts: DeviceInfo[] = []
    const remote: DeviceInfo[] = []
    for (const device of cloud) {
      if (device.device_type === 'remote') remote.push(device)
      else hosts.push(device)
    }
    return {
      hosts,
      cloudDevices: deviceGroups(hosts),
      remote: deviceGroups(remote),
      offlineKeys: new Set(hosts.filter(d => d.status === 'offline').map(cloudDeviceRestartKey)),
    }
  }, [cloud])
  const hosts = useMemo(() => {
    if (!progress || !byType.offlineKeys.size) return byType.cloudDevices
    const restarting = new Set(
      Object.keys(progress).filter(key => {
        const phase = progress[key]?.phase
        return byType.offlineKeys.has(key) && phase && phase !== 'idle' && phase !== 'recovered'
      })
    )
    return restarting.size
      ? deviceGroups(byType.hosts, d => restarting.has(cloudDeviceRestartKey(d)))
      : byType.cloudDevices
  }, [byType, progress])
  const deferredQuery = useDeferredValue(search.trim().toLowerCase())
  const query = search ? deferredQuery : ''
  // Rendering and navigation must agree on the order of the four groups.
  const inventory = useMemo(
    () => [
      { group: hosts, kind: 'cloud' },
      { group: computers.local, kind: 'computer' },
      { group: byType.remote, kind: 'remote' },
      { group: computers.others, kind: 'computer' },
    ],
    [hosts, computers, byType.remote]
  )
  const groups = inventory.map(entry =>
    kind === 'any' || kind === entry.kind ? entry.group.matches(query) : noMatches
  )
  const count = (status: DeviceFilter) => groups.reduce((n, g) => n + g[status].length, 0)
  const pageOf = useCallback(
    (id: string) => {
      let offset = 0
      for (const { group } of inventory) {
        const index = group.positions.get(id)
        if (index !== undefined) return Math.floor((index + offset) / pageSize)
        offset += group.results.all.length
      }
    },
    [inventory]
  )
  // An external jump follows the device across catalog refreshes until the
  // user navigates manually. If it vanishes, stay on the last visible page.
  const anchoredPage =
    selection?.anchored && !search && kind === 'any' && filter === 'all'
      ? pageOf(selection.id)
      : undefined
  const { rows, page, pages } = pageFor(anchoredPage ?? requested, ...groups.map(g => g[filter]))
  if (selection?.anchored && anchoredPage === undefined) select(undefined)
  if (page !== requested) setPage(page)
  const selected = rows.find(d => d.device_id === selection?.id) ?? rows[0]
  const locate = useCallback(
    (id: string) => {
      const targetPage = pageOf(id)
      if (targetPage === undefined) return
      return () => {
        setKind('any')
        setFilter('all')
        setSearch('')
        setPage(targetPage)
        select({ id, anchored: true })
      }
    },
    [pageOf]
  )
  const kindLabels = {
    any: t('workbench.cloud_work_any_type'),
    cloud: t('workbench.environment_cloud_device'),
    remote: t('workbench.cloud_work_remote'),
    computer: t('workbench.cloud_work_computer'),
  }
  const totals = {
    cloud: hosts.results.all.length,
    remote: byType.remote.results.all.length,
    computer: computers.local.results.all.length + computers.others.results.all.length,
  }
  // Reserve one page from the unfiltered inventory, including a possible pager.
  const deviceCount = totals.cloud + totals.remote + totals.computer
  const pageRows = Math.min(deviceCount, pageSize)

  const request = useCloudDeviceRequest(navigationScope, selected)
  const [applied, setApplied] = useState<typeof request>()
  const [missing, setMissing] = useState(false)
  const list = useRef<HTMLDivElement>(null)
  if (request && request !== applied) {
    const computerId = request.instance && computers.byInstance.get(request.instance)
    const target = locate(request.deviceId) ?? (computerId ? locate(computerId) : undefined)
    const status = request.catalog === 'computers' ? computerStatus : deviceStatus
    // A failed read is not proof of absence. Keep the handoff for a retry.
    if (target || status === 'ready') {
      setApplied(request)
      setMissing(!target)
      target?.()
    } else if (missing) setMissing(false)
  }
  useScrollRequest(list, missing ? '[role="alert"]' : '[data-selected-device]', request, {
    enabled: !!request && request === applied,
    onScroll(phase) {
      if (phase === 'after' && request) finishCloudDeviceRequest(request)
    },
  })

  const cancelNavigation = useStableEvent(() => {
    if (request) finishCloudDeviceRequest(request)
    setMissing(false)
  }, navigationScope)
  const locateFromAssistant = useCallback(
    (id: string) => {
      const target = locate(id)
      if (!target) return
      return () => {
        cancelNavigation()
        target()
      }
    },
    [locate, cancelNavigation]
  )
  const openPage = (value: number) => {
    cancelNavigation()
    if (selection?.anchored) select(undefined)
    setPage(value)
  }
  const changeSearch = (value: string) => {
    setSearch(value)
    openPage(0)
  }
  const openTerminal = (terminal: DeviceTerminal) => {
    setTerminals(current => [
      ...current.filter(item => item.device.device_id !== terminal.device.device_id),
      terminal,
    ])
  }

  return (
    <>
      {renderAssistant?.(locateFromAssistant)}
      <div ref={list} className="[container-type:inline-size]">
        {missing && (
          <div
            role="alert"
            className="mb-2 flex items-center justify-between gap-2 text-sm text-destructive"
          >
            {t('workbench.device_management_unavailable')}
            <IconButton
              type="button"
              data-testid="cloud-work-clear-device-error"
              aria-label={t('workbench.cloud_work_clear')}
              onClick={() => setMissing(false)}
            >
              <X aria-hidden />
            </IconButton>
          </div>
        )}
        <div className="grid min-w-0 grid-cols-1 grid-rows-[auto_23rem] rounded-2xl border border-border [@container_(min-width:675px)]:grid-cols-[minmax(280px,34%)_minmax(0,1fr)] [@container_(min-width:675px)]:grid-rows-[minmax(23rem,auto)]">
          <div className="flex min-w-0 flex-col rounded-t-2xl border-b border-border bg-surface/70 p-3 [@container_(min-width:675px)]:rounded-l-2xl [@container_(min-width:675px)]:rounded-tr-none [@container_(min-width:675px)]:border-b-0 [@container_(min-width:675px)]:border-r">
            <h2 className="sr-only">{t('workbench.cloud_work_devices')}</h2>
            <SegmentedControl<DeviceFilter>
              className="[container-type:inline-size] md:!w-full"
              label={t('workbench.cloud_work_filter')}
              value={filter}
              options={deviceFilters.map(({ value, icon: Icon }) => ({
                value,
                testId: 'cloud-work-filter-' + value,
                label: (
                  <span className="flex items-center justify-center gap-1.5 [@container_(max-width:275px)]:gap-1">
                    <Icon
                      aria-hidden
                      className="size-3.5 shrink-0 [@container_(max-width:255px)]:hidden"
                      strokeWidth={1.75}
                    />
                    <span className="truncate">{t('workbench.cloud_work_filter_' + value)}</span>{' '}
                    <span className="text-xs tabular-nums text-text-secondary">{count(value)}</span>
                  </span>
                ),
              }))}
              onChange={value => {
                setFilter(value)
                openPage(0)
              }}
            />
            <div className="mb-2 mt-3 flex items-center gap-2">
              <div className="relative min-w-0 flex-1">
                <Search
                  aria-hidden
                  className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-text-muted"
                />
                <TextField
                  ref={searchInput}
                  data-testid="cloud-work-device-search"
                  aria-label={t('workbench.cloud_work_search')}
                  placeholder={t('workbench.cloud_work_search_short')}
                  title={t('workbench.cloud_work_search')}
                  density="compact"
                  className={cn('w-full pl-9', search && 'pr-11 md:pr-8')}
                  value={search}
                  onChange={event => changeSearch(event.target.value)}
                />
                {search && (
                  <div className="absolute inset-y-0 right-0 flex items-center">
                    <IconButton
                      type="button"
                      data-testid="cloud-work-search-clear"
                      aria-label={t('workbench.cloud_work_clear')}
                      onClick={() => {
                        changeSearch('')
                        searchInput.current?.focus()
                      }}
                    >
                      <X aria-hidden />
                    </IconButton>
                  </div>
                )}
              </div>

              <SelectField<DeviceKind>
                testId="cloud-work-device-type"
                accessibleLabel={t('workbench.cloud_work_type')}
                density="compact"
                appearance="outline"
                className={cn(
                  'w-auto shrink-0 gap-1',
                  kind !== 'any' && 'border-focus/20 bg-focus/10 text-focus'
                )}
                triggerContent={
                  kind === 'any'
                    ? t('workbench.cloud_work_type')
                    : kind === 'computer'
                      ? t('workbench.cloud_work_computer_short')
                      : kindLabels[kind]
                }
                value={kind}
                options={(['any', 'cloud', 'remote', 'computer'] as const).map(value => ({
                  value,
                  label: kindLabels[value] + (value === 'any' ? '' : ' (' + totals[value] + ')'),
                }))}
                onChange={value => {
                  setKind(value)
                  openPage(0)
                }}
              />
            </div>
            <div
              className="grid grid-cols-1 gap-0.5"
              style={{
                gridTemplateRows: pageRows
                  ? `repeat(${pageRows}, minmax(3.25rem, 1fr))`
                  : undefined,
              }}
            >
              {rows.map(device => (
                <DeviceRow
                  device={device}
                  key={device.device_id}
                  current={computers.local.positions.has(device.device_id)}
                  selected={device === selected}
                  onSelect={() => {
                    cancelNavigation()
                    select({ id: device.device_id })
                  }}
                />
              ))}
            </div>
            {deviceCount > pageSize && (
              <div className="mt-auto min-h-14 md:min-h-11">
                <CloudWorkPagination
                  page={page}
                  pages={pages}
                  testId="cloud-work-devices"
                  openPage={openPage}
                />
              </div>
            )}
          </div>
          {selected ? (
            <DeviceCard
              starts={starts}
              key={selected.device_id}
              device={selected}
              isCurrentComputer={computers.local.positions.has(selected.device_id)}
              visibility={visibility}
              onChanged={computer(selected) ? onComputerChanged : onDeviceChanged}
              onOpenTerminal={openTerminal}
            />
          ) : (
            deviceStatus === 'ready' &&
            computerStatus === 'ready' && (
              <div
                role="status"
                data-testid="cloud-work-devices-empty"
                className="flex flex-col items-center justify-center gap-3 overflow-y-auto p-6 text-center text-sm text-text-secondary"
              >
                {t(
                  query || kind !== 'any'
                    ? 'workbench.cloud_work_no_matches'
                    : !count('all')
                      ? 'workbench.cloud_work_no_devices'
                      : filter === 'offline'
                        ? 'workbench.cloud_work_no_offline'
                        : 'workbench.cloud_work_no_online'
                )}
                {(query || kind !== 'any' || count('all') > 0) && (
                  <Button
                    data-testid="cloud-work-clear-filters"
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      setKind('any')
                      setFilter('all')
                      changeSearch('')
                    }}
                  >
                    {t('workbench.cloud_work_reset')}
                  </Button>
                )}
              </div>
            )
          )}
        </div>
      </div>
      {terminals.map(terminal => (
        <DeviceTerminalPanel
          key={terminal.device.device_id}
          terminal={terminal}
          onClose={() => setTerminals(current => current.filter(item => item !== terminal))}
        />
      ))}
    </>
  )
}
