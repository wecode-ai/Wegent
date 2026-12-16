import { useState, type ComponentProps } from 'react'
import { ProjectCreateDialog, type ProjectCreateTarget } from '@wegent/collaboration'
import { CloudConnectionDialog } from '@/features/cloud-connection/CloudConnectionDialog'
import { useOptionalCloudConnection } from '@/features/cloud-connection/useCloudConnection'

type Props = Omit<ComponentProps<typeof ProjectCreateDialog>, 'targets' | 'defaultLocation'> & {
  create: ProjectCreateTarget['create'] | undefined
}

export function CloudProjectCreateDialog({ create, ...props }: Props) {
  const cloud = useOptionalCloudConnection()
  const target = cloud.isConnected && create ? { location: 'cloud' as const, create } : null
  const [hasDraft, setHasDraft] = useState(Boolean(target))
  return (
    <>
      {(target || hasDraft) && (
        <ProjectCreateDialog {...props} defaultLocation="cloud" targets={target ? [target] : []} />
      )}
      {!target && (
        <CloudConnectionDialog
          open
          onlineCloudDeviceCount={0}
          onClose={props.onClose}
          onConnected={() => setHasDraft(true)}
        />
      )}
    </>
  )
}
