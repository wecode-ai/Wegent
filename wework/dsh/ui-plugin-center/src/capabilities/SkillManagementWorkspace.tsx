import { useMemo, useState, useSyncExternalStore, type ReactNode } from 'react'
import { Switch, TextField } from '@wegent/collaboration/controls'
import { IconButton } from '@wegent/collaboration/controls/IconButton'
import { RefreshCw } from 'lucide-react'
import { useTranslation } from '@/hooks/useTranslation'
import { useWorkbench } from '@/features/workbench/useWorkbench'
import {
  PluginManagementList,
  PluginManagementRow,
} from '@/components/plugins/PluginManagementRows'
import { PluginDevicePicker } from '@/features/device-management/PluginDevicePicker'
import { DevicePickerFooter } from '@/features/device-management/PluginDeviceView'
import { isDeviceReachable } from '@/features/device-management/useDeviceSections'
import {
  usePluginDeviceSelection,
  useDeviceDirectoryRefresh,
} from '@/features/device-management/usePluginDeviceSelection'
import { ManagementLayout } from '../ManagementLayout'
import { ManagementStateFilter, type Filter } from '../ManagementStateFilter'
import { SkillIcon } from './SkillCards'
import { PAGE_SIZE, SkillPager } from './SkillPager'
import { useSkillMarketNavigation } from './skillMarketNavigation'
import { createDeviceSkills, type DeviceSkillList } from './deviceSkills'

export default function SkillManagementWorkspace(props: {
  sidebarCollapsed: boolean
  topBarLeftActions?: ReactNode
  onBack(): void
}) {
  const { t } = useTranslation('capabilities')
  const { t: common } = useTranslation('common')
  const { target, device, access } = usePluginDeviceSelection()
  const { refreshing, refresh, failed } = useDeviceDirectoryRefresh(target)
  const [open, setOpen] = useState(false)
  const { services } = useWorkbench()
  const { previous } = useSkillMarketNavigation()
  const projectPath = access === 'local' ? (previous?.projectPath ?? '') : ''
  const deviceId = device?.device_id
  const resourceKey = JSON.stringify([
    deviceId,
    device?.id,
    device?.runtime_instance_id,
    access,
    projectPath,
  ])
  const resource = useMemo(
    () =>
      deviceId && isDeviceReachable(access)
        ? createDeviceSkills(services, deviceId, access, projectPath, resourceKey)
        : undefined,
    [services, deviceId, access, projectPath, resourceKey]
  )
  const refreshDevice = async () => {
    const before = resource?.getSnapshot()
    await refresh()
    if (
      resource?.hasSubscribers() &&
      before === resource.getSnapshot() &&
      before?.status !== 'loading' &&
      !before?.data?.writing
    )
      await resource.reload()
  }
  return (
    <ManagementLayout
      {...props}
      kind="skills"
      title={t('manage')}
      description={t('manageDescription')}
      backLabel={t('backToMarket')}
    >
      <div className="space-y-3">
        <div
          className="flex flex-wrap items-center gap-2 text-sm"
          data-testid="skills-device-header"
          data-device-id={device?.device_id}
        >
          <PluginDevicePicker
            refreshing={refreshing}
            menu={{
              open,
              onOpenChange: setOpen,
              tooltip: common('workbench.device_management_target'),
              footer: (
                <DevicePickerFooter
                  close={() => setOpen(false)}
                  onRefresh={refreshing ? undefined : refreshDevice}
                />
              ),
            }}
          />
          {projectPath && (
            <span className="max-w-60 truncate text-xs text-text-secondary" title={projectPath}>
              {projectPath}
            </span>
          )}
          <IconButton
            aria-label={t('refresh')}
            tooltip={t('refresh')}
            data-testid="skills-management-refresh"
            disabled={refreshing}
            onClick={refreshDevice}
          >
            <RefreshCw aria-hidden className={refreshing ? 'animate-spin' : ''} />
          </IconButton>
        </div>
        {failed && (
          <p role="alert" className="text-sm text-destructive">
            {common('workbench.cloud_work_computers_load_failed')}
          </p>
        )}
        {resource ? (
          <DeviceSkills key={resourceKey} resource={resource} />
        ) : (
          <p role="status" className="text-sm text-text-secondary">
            {common('workbench.device_management_' + access)}
          </p>
        )}
      </div>
    </ManagementLayout>
  )
}

function DeviceSkills({ resource }: { resource: ReturnType<typeof createDeviceSkills> }) {
  const { t } = useTranslation('capabilities')
  const snapshot = useSyncExternalStore(
    resource.subscribe,
    resource.getSnapshot,
    resource.getSnapshot
  )
  const [error, setError] = useState(false)
  const ready = snapshot.status === 'ready'
  const data = snapshot.data
  async function toggle(row: DeviceSkillList['rows'][number]) {
    if (!data?.setEnabled || !ready || data.writing || resource.getSnapshot() !== snapshot) return
    resource.update(current => current && { ...current, writing: true })
    setError(false)
    const enabled = !row.enabled
    try {
      await data.setEnabled(row.skill, enabled)
      // The executor confirmed effectiveEnabled. Keep the original skill object for device membership.
      resource.update(
        current =>
          current && {
            ...current,
            writing: false,
            rows: current.rows.with(row.index, { ...row, enabled }),
          }
      )
    } catch {
      setError(true)
      if (resource.hasSubscribers()) await resource.reload()
    }
  }
  if (snapshot.status === 'error')
    return (
      <p role="alert" className="text-sm text-destructive">
        {t('loadFailed')}
      </p>
    )
  if (!data)
    return (
      <p role="status" className="text-sm text-text-secondary">
        {t('loading')}
      </p>
    )
  return (
    <>
      {!data.setEnabled && <p className="text-sm text-text-secondary">{t('peerSkills')}</p>}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {t('updateFailed')}
        </p>
      )}
      {data.errors.length > 0 && (
        <p className="text-sm text-text-secondary" role="alert">
          {t('skillDiscoveryErrors', { count: data.errors.length })}
        </p>
      )}
      <SkillManagementList
        rows={data.rows}
        busy={data.writing || !ready}
        toggle={data.setEnabled ? toggle : undefined}
      />
    </>
  )
}

export function SkillManagementList({
  rows,
  busy,
  toggle,
}: {
  rows: DeviceSkillList['rows']
  busy: boolean
  toggle?: (row: DeviceSkillList['rows'][number]) => void
}) {
  const { t } = useTranslation('capabilities')
  const [query, setQuery] = useState('')
  const [page, setPage] = useState(0)
  const [filter, setFilter] = useState<Filter>('all')
  const term = query.trim().toLowerCase()
  const groups = useMemo(() => {
    const all = term ? rows.filter(row => row.text.includes(term)) : rows
    const enabled: typeof rows = []
    const disabled: typeof rows = []
    for (const row of all) {
      const bucket = row.enabled ? enabled : disabled
      bucket.push(row)
    }
    return { all, enabled, disabled }
  }, [term, rows])
  const filtered = filter === 'enabled' || filter === 'disabled' ? groups[filter] : groups.all
  const current = Math.min(page, Math.max(0, Math.ceil(filtered.length / PAGE_SIZE) - 1))
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <ManagementStateFilter
          label={t('stateFilter')}
          testId="skills-management-state-filter"
          value={filter}
          onChange={value => {
            setPage(0)
            setFilter(value)
          }}
        />
        <TextField
          className="w-full md:max-w-72"
          type="search"
          data-testid="skills-manage-search"
          placeholder={t('searchSkills')}
          aria-label={t('searchSkills')}
          value={query}
          onChange={e => {
            setPage(0)
            setQuery(e.target.value)
          }}
        />
      </div>
      {!filtered.length ? (
        <p role="status" className="py-10 text-center text-sm text-text-secondary">
          {t(rows.length ? 'noSearchResults' : 'deviceEmpty')}
        </p>
      ) : (
        <PluginManagementList testId="skills-management-installed-list">
          {filtered.slice(current * PAGE_SIZE, (current + 1) * PAGE_SIZE).map((row, index) => {
            const { skill, title, origin } = row
            return (
              <PluginManagementRow
                key={skill.path}
                testId={'skills-management-row-' + index}
                content={
                  <>
                    <SkillIcon row={row} />
                    <div className="min-w-0">
                      <strong className="block truncate text-base font-medium text-text-primary">
                        {title}
                      </strong>
                      <p className="truncate text-sm text-text-secondary" title={skill.description}>
                        {skill.description}
                      </p>
                      <p
                        className="select-text truncate text-xs text-text-muted"
                        title={skill.path}
                      >
                        {origin ? t(origin.kind) : t('remoteSkill')} · {skill.path}
                      </p>
                    </div>
                  </>
                }
              >
                <div className="flex items-center gap-3 text-sm text-text-secondary">
                  {t(row.enabled ? 'enabled' : 'disabled')}
                  {toggle && (
                    <Switch
                      checked={row.enabled}
                      aria-label={t(row.enabled ? 'disableSkill' : 'enableSkill', {
                        name: title,
                      })}
                      data-testid={'skill-toggle-' + index}
                      disabled={busy}
                      onCheckedChange={() => toggle(row)}
                    />
                  )}
                </div>
              </PluginManagementRow>
            )
          })}
        </PluginManagementList>
      )}
      <SkillPager id="skills-manage" count={filtered.length} page={current} setPage={setPage} />
    </>
  )
}
