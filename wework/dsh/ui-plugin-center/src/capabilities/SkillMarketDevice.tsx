import { useMemo, useState, useSyncExternalStore } from 'react'
import { FolderOpen } from 'lucide-react'
import { Button } from '@wegent/collaboration/markdown/Button'
import { useTranslation } from '@/hooks/useTranslation'
import { PluginDevicePicker } from '@/features/device-management/PluginDevicePicker'
import { DevicePickerFooter } from '@/features/device-management/PluginDeviceView'
import {
  INSTALLED_STRIP_OVERFLOW_PREVIEW_COUNT,
  INSTALLED_STRIP_VISIBLE_COUNT,
} from '@/components/plugins/workspace/marketplaceWorkspaceHelpers'
import { InstalledStrip } from '../workspace/MarketplaceLayout'
import { SkillIcon } from './SkillCards'
import type { MarketRow } from './skillMarket'
import type { useSkillDevice } from './useSkillDevice'

type SkillDevice = ReturnType<typeof useSkillDevice>

export function SkillMarketDevice({
  device,
  projectPath,
  busy,
  chooseProject,
}: {
  device: SkillDevice
  projectPath: string
  busy: boolean
  chooseProject(): void
}) {
  const { t } = useTranslation('capabilities')
  const { t: common } = useTranslation('common')
  const [open, setOpen] = useState(false)
  const close = () => setOpen(false)
  return (
    <div className="electron-titlebar-interactive-region relative flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-sm">
      <PluginDevicePicker
        testId="skills-device-select"
        refreshing={device.refreshing}
        menu={{
          open,
          onOpenChange: setOpen,
          tooltip: common('workbench.device_management_target'),
          footer: (
            <>
              <Button
                variant="ghost"
                className="w-full justify-start font-normal"
                data-testid="skills-project"
                disabled={busy}
                title={projectPath || t('selectProject')}
                onClick={() => {
                  close()
                  chooseProject()
                }}
              >
                <FolderOpen aria-hidden />
                {t('selectProject')}
              </Button>
              <DevicePickerFooter
                close={close}
                onRefresh={device.refreshing ? undefined : device.refreshDevice}
              />
            </>
          ),
        }}
      />
      {projectPath && (
        <span className="max-w-36 truncate text-xs text-text-secondary" title={projectPath}>
          {projectPath.split(/[\\/]/).at(-1)}
        </span>
      )}
    </div>
  )
}

type StripProps = {
  sidebarCollapsed: boolean
  query: string
  manage(): void
}

export function RemoteSkillStrip({
  resource,
  ...props
}: StripProps & {
  resource: NonNullable<SkillDevice['resource']>
}) {
  const { t } = useTranslation('capabilities')
  const snapshot = useSyncExternalStore(
    resource.subscribe,
    resource.getSnapshot,
    resource.getSnapshot
  )
  const rows = snapshot.data?.rows
  const matches = useMemo(() => {
    const term = props.query.trim().toLowerCase()
    if (!rows) return
    if (!term) return { rows, count: rows.length }
    const preview: MarketRow[] = []
    let count = 0
    for (const row of rows) {
      if (!row.text.includes(term)) continue
      count++
      if (preview.length < INSTALLED_STRIP_VISIBLE_COUNT + INSTALLED_STRIP_OVERFLOW_PREVIEW_COUNT)
        preview.push(row)
    }
    return { rows: preview, count }
  }, [rows, props.query])
  if (snapshot.status === 'error') return <p role="alert">{t('loadFailed')}</p>
  if (!matches) return <p role="status">{t('loading')}</p>
  return (
    <>
      {!!snapshot.data?.errors.length && (
        <p role="alert">{t('skillDiscoveryErrors', { count: snapshot.data.errors.length })}</p>
      )}
      <InstalledSkillStrip {...props} {...matches} open={props.manage} />
    </>
  )
}

export function InstalledSkillStrip({
  sidebarCollapsed,
  rows,
  count = rows.length,
  query,
  manage,
  open,
}: StripProps & {
  rows: MarketRow[]
  count?: number
  open(row: MarketRow): void
}) {
  const { t } = useTranslation('capabilities')
  const { t: common } = useTranslation('common')
  const hidden = count - INSTALLED_STRIP_VISIBLE_COUNT
  if (!rows.length && query.trim()) return null
  return (
    <InstalledStrip kind="skills" sidebarCollapsed={sidebarCollapsed}>
      {rows.slice(0, INSTALLED_STRIP_VISIBLE_COUNT).map((row, i) => (
        <Button
          key={row.key}
          type="button"
          variant="unstyled"
          className="plugin-installed-strip-item"
          data-testid={'skill-shortcut-' + i}
          tooltip={row.title}
          aria-label={row.title}
          onClick={() => open(row)}
        >
          <SkillIcon row={row} />
        </Button>
      ))}
      {hidden > 0 && (
        <Button
          variant="unstyled"
          type="button"
          className="plugin-installed-overflow-button"
          data-testid="skills-more-installed"
          onClick={manage}
        >
          <span className="plugin-installed-overflow-preview" aria-hidden>
            {rows
              .slice(
                INSTALLED_STRIP_VISIBLE_COUNT,
                INSTALLED_STRIP_VISIBLE_COUNT + INSTALLED_STRIP_OVERFLOW_PREVIEW_COUNT
              )
              .map(row => (
                <span key={row.key} className="plugin-installed-overflow-preview-logo">
                  <SkillIcon row={row} small />
                </span>
              ))}
          </span>
          <span className="plugin-installed-overflow-label">
            {common('workbench.plugins_more_installed_count', { count: hidden })}
          </span>
        </Button>
      )}
      {!rows.length && <span className="text-sm text-text-muted">{t('noInstalled')}</span>}
    </InstalledStrip>
  )
}
