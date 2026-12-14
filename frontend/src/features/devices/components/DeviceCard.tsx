// SPDX-FileCopyrightText: 2025 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

/**
 * Device card component.
 * Displays device information, status, actions, and running tasks.
 */

'use client'

import { Monitor, Play, Star, MoreVertical, Trash2, Loader2, Pencil, RotateCcw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown'
import { Tooltip, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import { DeviceInfo } from '@/apis/devices'
import { DeviceUpgradeState } from '@/contexts/DeviceContext'
import { SlotIndicator } from './SlotIndicator'
import { RunningTasksList } from './RunningTasksList'
import { VersionBadge } from './VersionBadge'
import { DeviceIdeMenuItem } from './DeviceIdeMenuItem'
import { useDeviceIde } from '../hooks/useDeviceIde'
import { getStatusColor, isOpenClawDevice } from '../utils/device-status'
import { useTranslation } from '@/hooks/useTranslation'
import { useRef, useState } from 'react'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'

export interface DeviceCardProps {
  device: DeviceInfo
  onStartTask: (deviceId: string) => void
  onSetDefault: (device: DeviceInfo) => void
  onDelete: (device: DeviceInfo) => void
  onCancelTask: (taskId: number) => Promise<void>
  onRestart?: (device: DeviceInfo) => Promise<void>
  onUpgrade?: (device: DeviceInfo) => void
  onEditAlias?: (device: DeviceInfo) => void
  isUpgrading?: boolean
  upgradeStatus?: DeviceUpgradeState
  highlighted?: boolean
}

/**
 * Device card displaying device info, status, and actions.
 *
 * Features:
 * - Device name, ID, status indicator
 * - Version badge (when online)
 * - Slot indicator (when online)
 * - Start Task button (enabled only when online)
 * - Dropdown menu: Set as Default, Delete Device
 * - Running tasks list (expandable)
 */
export function DeviceCard({
  device,
  onStartTask,
  onSetDefault,
  onDelete,
  onCancelTask,
  onRestart,
  onUpgrade,
  onEditAlias,
  isUpgrading,
  upgradeStatus,
  highlighted = false,
}: DeviceCardProps) {
  const { t } = useTranslation('devices')
  const menuPress = useRef<{ pointerId: number; x: number; y: number } | null>(null)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [confirmRestart, setConfirmRestart] = useState(false)
  const [restarting, setRestarting] = useState(false)
  const [restartError, setRestartError] = useState<string | null>(null)
  const openRestart = () => {
    setRestartError(null)
    setConfirmRestart(true)
  }
  const restart = async () => {
    if (!onRestart || restarting) return
    setRestarting(true)
    setRestartError(null)
    try {
      await onRestart(device)
      setConfirmRestart(false)
    } catch (error) {
      setRestartError(error instanceof Error ? error.message : t('restart.failed'))
    } finally {
      setRestarting(false)
    }
  }
  const ide = useDeviceIde(device, isUpgrading || restarting)
  const updateAvailable =
    device.update_available && device.device_type !== 'app' && device.device_type !== 'remote'
  const deleteDisabled =
    device.device_type !== 'cloud' &&
    (device.status !== 'offline' || device.running_tasks.length > 0 || device.slot_used > 0)

  /**
   * Get localized status text.
   * Helper function that uses i18n, kept local to component.
   */
  const getStatusText = (status: string) => {
    switch (status) {
      case 'online':
        return t('status_online')
      case 'busy':
        return t('status_busy')
      default:
        return t('status_offline')
    }
  }

  return (
    <div
      data-testid={`device-record-${device.id}`}
      data-highlighted={highlighted ? 'true' : undefined}
      className={cn(
        'bg-surface border rounded-lg p-4 transition-shadow',
        highlighted && 'ring-2 ring-primary/20 shadow-sm',
        device.is_default ? 'border-primary' : 'border-border'
      )}
    >
      {/* Device info row */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-4">
          <div className="w-10 h-10 bg-primary/10 rounded-lg flex items-center justify-center">
            <Monitor className="w-5 h-5 text-primary" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h4 className="font-medium text-text-primary">{device.name}</h4>
              {device.is_default && (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 text-xs font-medium bg-primary/10 text-primary rounded-full">
                  <Star className="w-3 h-3 fill-current" />
                  {t('default_device')}
                </span>
              )}
              {device.device_type === 'app' && (
                <span
                  data-testid="wework-device-badge"
                  className="inline-flex items-center gap-1 px-2 py-0.5 text-xs font-medium bg-primary/10 text-primary rounded-full"
                >
                  {t('wework_device_badge')}
                </span>
              )}
              {isOpenClawDevice(device) && (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 text-xs font-medium bg-red-50 text-red-600 rounded-full">
                  {t('openclaw_badge')}
                </span>
              )}
            </div>
            <div className="flex items-center gap-2">
              <p className="text-sm text-text-muted">
                {device.registered_device_id || device.device_id}
              </p>
              {device.status !== 'offline' && (
                <VersionBadge
                  executorVersion={device.executor_version}
                  latestVersion={device.latest_version}
                  updateAvailable={updateAvailable}
                  onRestart={onRestart ? openRestart : undefined}
                  onUpgrade={
                    onUpgrade &&
                    updateAvailable &&
                    device.status === 'online' &&
                    !isUpgrading &&
                    !isOpenClawDevice(device)
                      ? () => onUpgrade?.(device)
                      : undefined
                  }
                  isUpgrading={isUpgrading}
                  isOpenClaw={isOpenClawDevice(device)}
                />
              )}
            </div>
            {device.update_available &&
              device.device_type === 'remote' &&
              device.status !== 'offline' && (
                <p
                  data-testid="device-manual-upgrade-hint"
                  className="mt-1 text-sm text-text-secondary"
                >
                  {t('version.repullRemoteImage')}
                </p>
              )}
            {/* Slot indicator - only show for online devices */}
            {device.status !== 'offline' && (
              <div className="mt-1">
                <SlotIndicator
                  used={device.slot_used}
                  max={device.slot_max}
                  runningTasks={device.running_tasks}
                />
              </div>
            )}
          </div>
        </div>
        <div className="flex items-center gap-3">
          <div className="flex items-center gap-2">
            <span className={cn('w-2 h-2 rounded-full', getStatusColor(device.status))} />
            <span className="text-sm text-text-secondary">{getStatusText(device.status)}</span>
          </div>
          {/* Upgrade progress */}
          {isUpgrading && (
            <div className="flex items-center gap-2 text-sm text-text-secondary">
              <Loader2 className="w-4 h-4 animate-spin" />
              <span>{upgradeStatus?.message || t('upgrade.inProgress')}</span>
            </div>
          )}

          <TooltipProvider>
            <Tooltip>
              <TooltipTrigger asChild>
                <div>
                  <Button
                    variant="default"
                    size="sm"
                    onClick={() => onStartTask(device.device_id)}
                    disabled={device.status !== 'online' || restarting}
                    className="flex items-center gap-2"
                    data-testid={`start-device-chat-${device.registered_device_id || device.device_id}`}
                  >
                    <Play className="w-4 h-4" />
                    {t('start_task')}
                  </Button>
                </div>
              </TooltipTrigger>
            </Tooltip>
          </TooltipProvider>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="sm"
                className="h-8 w-8 p-0"
                data-testid={`device-menu-${device.id}`}
                aria-label={t('device_actions')}
                onPointerDown={event => {
                  menuPress.current = {
                    pointerId: event.pointerId,
                    x: event.clientX,
                    y: event.clientY,
                  }
                }}
              >
                <MoreVertical className="w-4 h-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              onPointerDownCapture={() => {
                menuPress.current = null
              }}
              onPointerUpCapture={event => {
                // Radix selects on drag release. A live task update can move the menu
                // under the original press even when the pointer never moved.
                const press = menuPress.current
                menuPress.current = null
                if (
                  press &&
                  press.pointerId === event.pointerId &&
                  press.x === event.clientX &&
                  press.y === event.clientY
                ) {
                  event.preventDefault()
                }
              }}
            >
              <DeviceIdeMenuItem ide={ide} deviceId={device.device_id} />
              {onRestart && (
                <DropdownMenuItem
                  onClick={openRestart}
                  disabled={restarting}
                  className="min-h-11 md:min-h-0"
                  data-testid={`restart-cloud-device-${device.id}`}
                >
                  <RotateCcw className="w-4 h-4 mr-2" />
                  {t('restart.action')}
                </DropdownMenuItem>
              )}
              <DropdownMenuItem onClick={() => onEditAlias?.(device)}>
                <Pencil className="w-4 h-4 mr-2" />
                {t('edit_alias')}
              </DropdownMenuItem>
              {!device.is_default && (
                <DropdownMenuItem onClick={() => onSetDefault(device)}>
                  <Star className="w-4 h-4 mr-2" />
                  {t('set_as_default')}
                </DropdownMenuItem>
              )}
              <DropdownMenuItem
                danger
                disabled={deleteDisabled}
                onClick={() => setConfirmDelete(true)}
                data-testid={`delete-device-${device.id}`}
              >
                <Trash2 className="w-4 h-4 mr-2" />
                {t('delete_device')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      {onRestart && (
        <AlertDialog
          open={confirmRestart}
          onOpenChange={open => !restarting && setConfirmRestart(open)}
        >
          <AlertDialogContent data-testid="cloud-device-restart-dialog">
            <AlertDialogHeader>
              <AlertDialogTitle>{t('restart.title')}</AlertDialogTitle>
              <AlertDialogDescription>
                {t(
                  device.running_tasks.length || device.slot_used > 0
                    ? 'restart.busy'
                    : 'restart.description',
                  {
                    name: device.name,
                  }
                )}
              </AlertDialogDescription>
            </AlertDialogHeader>
            {restartError && (
              <p className="text-sm text-destructive" role="alert">
                {restartError}
              </p>
            )}
            <AlertDialogFooter>
              <AlertDialogCancel disabled={restarting} data-testid="cancel-cloud-device-restart">
                {t('delete_cancel')}
              </AlertDialogCancel>
              <AlertDialogAction
                variant="primary"
                data-testid="confirm-cloud-device-restart"
                disabled={restarting}
                onClick={event => {
                  event.preventDefault()
                  void restart()
                }}
              >
                {t(restarting ? 'restart.sending' : 'restart.action')}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}

      <AlertDialog open={confirmDelete} onOpenChange={setConfirmDelete}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('delete_confirm_title')}</AlertDialogTitle>
            <AlertDialogDescription>
              {t('delete_confirm_description', { name: device.name })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel data-testid="cancel-delete-device">
              {t('delete_cancel')}
            </AlertDialogCancel>
            <AlertDialogAction
              variant="primary"
              data-testid="confirm-delete-device"
              disabled={deleteDisabled}
              onClick={() => onDelete(device)}
            >
              {t('delete_device')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Running tasks list */}
      {device.running_tasks.length > 0 && (
        <RunningTasksList
          tasks={device.running_tasks}
          deviceName={device.name}
          onCancelTask={onCancelTask}
        />
      )}
    </div>
  )
}
