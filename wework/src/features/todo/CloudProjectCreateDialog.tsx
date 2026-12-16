import type { ComponentProps } from 'react'
import { ProjectCreateDialog, type ProjectCreateTarget } from '@wegent/collaboration'
import { CloudConnectionDialog } from '@/features/cloud-connection/CloudConnectionDialog'
import { useOptionalCloudConnection } from '@/features/cloud-connection/useCloudConnection'

type Props = Omit<ComponentProps<typeof ProjectCreateDialog>, 'targets' | 'defaultLocation'> & {
  create: ProjectCreateTarget['create'] | undefined
}

export function CloudProjectCreateDialog({ create, ...props }: Props) {
  const cloud = useOptionalCloudConnection()
  if (!cloud.isConnected || !create) {
    return (
      <CloudConnectionDialog
        open
        onlineCloudDeviceCount={0}
        onClose={props.onClose}
        onConnected={props.onClose}
      />
    )
  }
  return (
    <ProjectCreateDialog
      {...props}
      defaultLocation="cloud"
      targets={[{ location: 'cloud', create }]}
    />
  )
}
