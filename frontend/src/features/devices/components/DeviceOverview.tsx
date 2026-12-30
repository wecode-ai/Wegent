// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

'use client'

import { getStatusColor, isOpenClawDevice } from '../utils/device-status'
import Link from 'next/link'
import { Monitor } from 'lucide-react'
import { WEWORK_DOWNLOAD_URL } from '@wegent/collaboration/weworkLinks'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { paths } from '@/config/paths'
import { useDevices, type DeviceOverviewRow } from '@/contexts/DeviceContext'
import { useTranslation } from '@/hooks/useTranslation'
import { useAdvancedDeviceMode } from '../hooks/useAdvancedDeviceMode'
import { memo } from 'react'

const DeviceList = memo(function DeviceList({
  devices,
  showAdvancedDevices,
  pending,
  error,
  refreshDevices,
}: {
  devices: DeviceOverviewRow[]
  showAdvancedDevices: boolean
  pending: boolean
  error: string | null
  refreshDevices: () => Promise<void>
}) {
  const { t } = useTranslation('devices')
  const visible = showAdvancedDevices
    ? devices
    : devices.filter(device => !isOpenClawDevice(device))
  return (
    <>
      <strong>{t('menu_title')}</strong>
      {pending && <p role="status">{t('common:loading')}</p>}
      {error && (
        <div role="alert">
          {t('overview_failed')}{' '}
          <button
            type="button"
            data-testid="device-overview-retry"
            disabled={pending}
            className="text-primary"
            onClick={() => void refreshDevices()}
          >
            {t('overview_retry')}
          </button>
        </div>
      )}
      {!pending && !error && !visible.length && (
        <div>
          <p>{t('no_devices')}</p>
          <a
            data-testid="device-overview-download"
            className="text-primary hover:underline"
            href={WEWORK_DOWNLOAD_URL}
            target="_blank"
            rel="noreferrer"
          >
            {t('wework-open:download_wework')}
          </a>
        </div>
      )}
      <ul className="max-h-64 overflow-auto">
        {visible.map(device => (
          <li key={device.id} className="flex items-center gap-2 py-1">
            <span
              aria-hidden
              className={'size-2 shrink-0 rounded-full ' + getStatusColor(device.status)}
            />
            <span className="truncate">{device.name || device.device_id}</span>
            <span className="ml-auto shrink-0 text-text-secondary">
              {t('status_' + device.status)}
            </span>
          </li>
        ))}
      </ul>
      <Link
        className="block text-primary hover:underline"
        href={paths.devices.getHref()}
        data-testid="device-overview-manage"
      >
        {t('manage_devices')}
      </Link>
    </>
  )
})

export function DeviceOverview() {
  const { t } = useTranslation('devices')
  const { onlineCount, ordinaryOnlineCount, isLoading, error, overviewDevices, refreshDevices } =
    useDevices()
  const { showAdvancedDevices, isAdvancedDeviceModeReady } = useAdvancedDeviceMode()
  const online = showAdvancedDevices ? onlineCount : ordinaryOnlineCount
  const pending = !isAdvancedDeviceModeReady || isLoading
  const label = pending || error ? t('menu_title') : t('overview_online', { count: online })
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-testid="device-overview"
          aria-label={label}
          title={label}
          className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md px-2 text-sm text-text-secondary hover:bg-muted"
        >
          <Monitor aria-hidden className="size-4" />
          <span className="hidden xl:inline">{label}</span>
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" aria-label={t('menu_title')} className="space-y-2 text-sm">
        <DeviceList
          devices={overviewDevices}
          showAdvancedDevices={showAdvancedDevices}
          pending={pending}
          error={error}
          refreshDevices={refreshDevices}
        />
      </PopoverContent>
    </Popover>
  )
}
