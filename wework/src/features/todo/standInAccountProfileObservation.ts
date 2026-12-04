import type { PersonalAssistantAccount } from '@/api/personalAssistantAccount'
import { subscribePersonalStandIn, type PersonalStandInSettings } from '@/api/personalStandIn'
import type { StandInInstanceBinding } from '@/api/standIn'
import { configuredPrimaryStandInDevice } from './standInAccountDevices'

interface ProfileOwner {
  active: boolean
  account?: PersonalAssistantAccount
  binding?: StandInInstanceBinding
  profile?: PersonalStandInSettings
  selection?: { deviceId: string; configuredDevice?: string }
}

/** Adopt saved profiles only after their account selection has been observed. */
export function createAccountProfileObservation(
  readOwner: () => ProfileOwner,
  apply: (profile: PersonalStandInSettings) => void
) {
  let observed = false
  let account: PersonalAssistantAccount | undefined
  let revision: string | undefined
  let primaryDevice: string | undefined
  let pending: PersonalStandInSettings | undefined
  const receive = (profile: PersonalStandInSettings) => {
    const owner = readOwner()
    const target = owner.binding?.target
    if (
      !owner.active ||
      !target ||
      !owner.profile ||
      owner.selection?.deviceId !== target.deviceId ||
      profile.userId !== target.userId ||
      profile.executionDeviceId !== target.deviceId ||
      profile.version <= owner.profile.version
    )
      return
    if (!observed || owner.account !== account || owner.account?.revision !== revision) {
      if (
        !pending ||
        pending.userId !== profile.userId ||
        pending.executionDeviceId !== profile.executionDeviceId ||
        pending.version < profile.version
      )
        pending = profile
      return
    }
    if (owner.selection.configuredDevice === primaryDevice) {
      pending = undefined
      apply(profile)
    }
  }
  return {
    observeAccount(next: PersonalAssistantAccount | undefined) {
      const previous = primaryDevice
      if (!observed || next !== account || next?.revision !== revision) {
        observed = true
        account = next
        revision = next?.revision
        primaryDevice = configuredPrimaryStandInDevice(next)
      }
      const saved = pending
      pending = undefined
      if (saved) receive(saved)
      return previous !== primaryDevice
    },
    subscribe: () => subscribePersonalStandIn(receive),
    reset() {
      observed = false
      account = undefined
      revision = undefined
      primaryDevice = undefined
      pending = undefined
    },
  }
}
