import type { CloudProject } from '@/api/deliveries'
import { CloudConnectionContext } from '@/features/cloud-connection/CloudConnectionContext'
import { useTranslation } from '@/hooks/useTranslation'
import { copyTextToClipboard } from '@/lib/clipboard'
import { openExternalUrl } from '@/lib/external-links'
import { ProjectLinkActions } from '@wegent/collaboration'
import { useContext } from 'react'

export function ProjectWebActions({
  project,
  issueId,
}: {
  project?: Pick<CloudProject, 'id' | 'workspace_id' | 'project_store'>
  issueId?: string
}) {
  const cloud = useContext(CloudConnectionContext)
  const { t } = useTranslation('common')
  if (!project || !cloud?.webUrl) return null
  return (
    <ProjectLinkActions
      project={project}
      issueId={issueId}
      translate={t}
      webUrl={cloud.webUrl}
      copyText={copyTextToClipboard}
      openWeb={url => openExternalUrl(url, { target: 'system' })}
    />
  )
}
