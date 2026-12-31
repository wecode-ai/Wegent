import type { WeworkDshSidebarNavigationModuleProps } from '@/features/dsh-runtime/dshSidebarNavigation'
import { isCloudConnectionUiAvailable } from '@/features/cloud-connection/cloudConnectionAvailability'
import { CloudConnectionSidebarButton } from './CloudConnectionSidebarButton'
import { SidebarDevicePopover } from './SidebarDevicePopover'

export default function CloudWorkSidebarNavigation(props: WeworkDshSidebarNavigationModuleProps) {
  if (!isCloudConnectionUiAvailable()) return null
  const { devices, deviceSummary, cloudWorkStatus, item, presentation, selected } = props
  const entry = (close?: () => void, rowClassName?: string) => (
    <CloudConnectionSidebarButton
      rowClassName={rowClassName}
      deviceSummary={deviceSummary}
      cloudWorkStatus={cloudWorkStatus}
      selected={selected}
      deviceMenuRoute={close ? item.path : undefined}
      onOpenCloudWork={() => props.onNavigate(item.path)}
      onOpenDialog={props.onOpenDialog}
      onOpenSettings={() => props.onOpenSettings('connections')}
      onSelectCloudDevice={id => props.onSelectStandaloneDevice?.(id)}
      onAddDevice={props.onAddRemoteDevice}
      onLeave={close}
    />
  )
  if (presentation !== 'account' && presentation !== 'account-menu') return entry()
  const inStatusBar = presentation === 'account'
  if (inStatusBar !== deviceSummary.hasOtherDevices) return null
  return (
    <SidebarDevicePopover
      devices={devices}
      count={deviceSummary.onlineCount}
      statusBarCount={inStatusBar ? deviceSummary.onlineOtherDeviceCount : undefined}
      cloudWorkStatus={cloudWorkStatus}
      onAddDevice={props.onAddRemoteDevice}
      onOpenCloudWork={() => props.onNavigate(item.path)}
      renderEntry={entry}
    />
  )
}
