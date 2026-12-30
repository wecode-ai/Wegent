import { invokeDesktopHost } from '@/api/dsh/desktopHost'
import { TransientNotice } from '@/components/common/TransientNotice'
import { useTranslation } from '@/hooks/useTranslation'
import { fileManagerRevealLabel } from '@/lib/file-manager'
import { isElectronRuntime } from '@/lib/runtime-environment'
import { useMemo, useState, useSyncExternalStore } from 'react'
import { createDesktopDownloadNoticeSource } from './desktopDownloadNoticeSource'

const DOWNLOAD_NOTICE_DURATION_MS = 4500

const noopSubscribe = () => () => {}
const emptySnapshot = () => null

export function DesktopDownloadNotice() {
  const { t } = useTranslation('common')
  const [source] = useState(createDesktopDownloadNoticeSource)
  const electronRuntime = isElectronRuntime()
  const notice = useSyncExternalStore(
    electronRuntime ? source.subscribe : noopSubscribe,
    electronRuntime ? source.getSnapshot : emptySnapshot,
    emptySnapshot
  )
  const revealLabel = fileManagerRevealLabel(t)
  const action = useMemo(
    () =>
      notice
        ? {
            label: revealLabel,
            testId: 'desktop-download-reveal-action',
            pending: false,
            dismiss: true,
            onClick: () => {
              void invokeDesktopHost<void>('shell.showItemInFolder', {
                path: notice.savePath,
              }).catch(error => {
                console.warn('[Wework] Failed to reveal downloaded file', error)
              })
            },
          }
        : undefined,
    [notice, revealLabel]
  )

  return (
    <TransientNotice
      noticeKey={notice ? String(notice.sequence) : undefined}
      message={
        notice
          ? t('workbench.desktop_download_saved', '已下载 {{filename}}', {
              filename: notice.filename,
            })
          : null
      }
      tone="success"
      duration={DOWNLOAD_NOTICE_DURATION_MS}
      portal
      className="top-28 z-system-popover w-max max-w-[calc(100vw-2rem)]"
      testId="desktop-download-notice"
      onClear={source.clear}
      action={action}
    />
  )
}
