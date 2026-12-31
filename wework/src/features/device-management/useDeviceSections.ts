import { ArrowLeftRight, KeyRound, PackageCheck, type LucideIcon } from 'lucide-react'
import { useTranslation } from '@/hooks/useTranslation'
import { useDeviceAccountScope } from './deviceAccountSource'
import type { DeviceAccess } from './deviceInventorySource'

export type Section = 'plugins' | 'sync' | 'auth' | 'skills'

interface DeviceSection {
  value: Section
  label: string
  testId: string
  menu?: { icon: LucideIcon; testId: string }
}

export function isDeviceReachable(access: string): access is DeviceAccess {
  return access === 'local' || access === 'remote' || access === 'peer'
}

// Each shortcut opens its matching tab. Skills is available inside the dialog only.
export function useDeviceSections() {
  const { t } = useTranslation('common')
  const { createAccount } = useDeviceAccountScope()
  const sections: DeviceSection[] = [
    {
      value: 'plugins',
      label: t('workbench.device_management_plugins'),
      testId: 'device-management-tab-plugins',
      menu: { icon: PackageCheck, testId: 'plugin-device-installed' },
    },
  ]
  if (createAccount) {
    sections.push({
      value: 'sync',
      label: t('workbench.device_management_account'),
      testId: 'device-account-plugins',
      menu: { icon: ArrowLeftRight, testId: 'plugin-device-sync' },
    })
  }
  sections.push(
    {
      value: 'auth',
      label: t('workbench.device_management_auth'),
      testId: 'device-management-tab-auth',
      menu: { icon: KeyRound, testId: 'plugin-device-auth' },
    },
    {
      value: 'skills',
      label: t('workbench.device_management_skills'),
      testId: 'device-management-tab-skills',
    }
  )
  const shortcuts = sections.flatMap(({ value, label, menu }) =>
    menu ? [{ section: value, label, ...menu }] : []
  )
  return { sections, shortcuts, canSync: Boolean(createAccount) }
}
