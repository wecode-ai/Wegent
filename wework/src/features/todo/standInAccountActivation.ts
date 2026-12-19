import type { StandInExecutorApi, StandInInstanceBinding } from '@/api/standIn'
import { cancelStandInActivation, sameTarget } from './standInLocalInstanceSource'

/** Retire only the durable preparation still owned by an abandoned activation. */
export async function retireAbandonedAccountActivation(
  api: StandInExecutorApi,
  localDeviceId: string,
  binding: StandInInstanceBinding,
  abandoned: { deviceId: string; binding: StandInInstanceBinding } | undefined
): Promise<StandInInstanceBinding> {
  if (
    abandoned?.deviceId === localDeviceId &&
    binding.status === 'activating' &&
    binding.version === abandoned.binding.version &&
    sameTarget(binding.target, abandoned.binding.target)
  )
    return cancelStandInActivation(api, localDeviceId, binding)
  return binding
}
