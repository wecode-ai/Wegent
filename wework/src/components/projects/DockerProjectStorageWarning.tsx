import { useTranslation } from '@/hooks/useTranslation'
import { dockerProjectsDirectory, inDockerProjectVolume } from './docker-project-storage'

export function DockerProjectStorageWarning({ home, path }: { home?: string; path: string }) {
  const { t } = useTranslation('common')
  if (!home || !path.trim() || inDockerProjectVolume(home, path)) return null

  return (
    <p
      role="status"
      data-testid="docker-project-storage-warning"
      className="mt-2 rounded-lg bg-warning/10 px-3 py-2 text-sm leading-5 text-warning [overflow-wrap:anywhere] wework:bg-amber-500/10 wework:text-amber-700 wework:dark:text-amber-300"
    >
      {t('workbench.docker_project_storage_warning', { path: dockerProjectsDirectory(home) })}
    </p>
  )
}
