import { Hourglass, Hand, BookmarkCheck, Moon, Camera, Mic, Volume2, VolumeX } from 'lucide-react'
import { useTranslation } from '@/hooks/useTranslation'
import type { RightWorkspaceBrowserState } from './RightWorkspacePanel.types'

export function BrowserTabMedia({
  media,
  activity,
}: Pick<RightWorkspaceBrowserState, 'media' | 'activity'>) {
  const { t } = useTranslation('common')
  const Icon =
    activity &&
    { temporary: Hourglass, handoff: Hand, deliverable: BookmarkCheck, suspended: Moon }[activity]
  return (
    <>
      {Icon && (
        <span title={t('workbench.browser_activity_' + activity)}>
          <Icon
            role="img"
            aria-label={t('workbench.browser_activity_' + activity)}
            className="size-3.5 shrink-0"
          />
        </span>
      )}
      {media?.camera && (
        <Camera
          role="img"
          aria-label={t('workbench.browser_tab_camera')}
          className="size-3.5 shrink-0"
        />
      )}
      {media?.microphone && (
        <Mic role="img" aria-label={t('workbench.browser_tab_mic')} className="size-3.5 shrink-0" />
      )}
      {media?.muted ? (
        <VolumeX
          role="img"
          aria-label={t('workbench.browser_tab_muted')}
          className="size-3.5 shrink-0"
        />
      ) : (
        media?.audible && (
          <Volume2
            role="img"
            aria-label={t('workbench.browser_tab_audible')}
            className="size-3.5 shrink-0"
          />
        )
      )}
    </>
  )
}
