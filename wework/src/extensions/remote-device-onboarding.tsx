import { useTranslation } from '@/hooks/useTranslation'
import type { RemoteDeviceOnboardingExtension } from './remote-device-onboarding-contract'

export const remoteDeviceOnboardingExtension: RemoteDeviceOnboardingExtension = {
  Notice() {
    const { t } = useTranslation('common')

    return (
      <p className="mt-3 rounded-md bg-surface px-3 py-2 text-xs leading-5 text-text-primary">
        {t('workbench.remote_docker_version_notice')}
      </p>
    )
  },
  CommandDetails: () => null,
}
