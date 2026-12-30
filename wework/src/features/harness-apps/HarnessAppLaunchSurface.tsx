import { AlertTriangle, Box, RotateCcw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import type { HarnessAppLaunchState } from './harnessAppLaunchState'
import styles from './HarnessAppLaunchSurface.module.css'

interface HarnessAppLaunchSurfaceProps {
  installationId: string
  title: string
  launch: HarnessAppLaunchState | null
}

function LaunchAnimation() {
  return (
    <div
      className={styles.animation}
      data-testid="harness-app-animation-preparing-runtime"
      aria-hidden="true"
    >
      <span className={styles.orbit} />
      <span className={styles.packet} />
      <span className={`${styles.core} ${styles.corePreparing}`}>
        <Box className="h-7 w-7 text-text-secondary" />
      </span>
    </div>
  )
}

export function HarnessAppLaunchSurface({
  installationId,
  title,
  launch,
}: HarnessAppLaunchSurfaceProps) {
  const { t } = useTranslation('common')
  if (launch?.status === 'stopped') {
    return (
      <main className="absolute inset-0 flex items-center justify-center bg-background">
        <Button data-testid={`harness-app-resume-${installationId}`} onClick={launch.retry}>
          {t('workbench.harness_apps_start')}
        </Button>
      </main>
    )
  }
  const failure = launch?.status === 'failed' ? launch : null

  return (
    <main
      className="absolute inset-0 z-10 flex min-h-0 items-center justify-center bg-background px-6"
      data-testid={`harness-app-launch-${installationId}`}
    >
      <div className="flex min-w-0 max-w-md flex-col items-center text-center">
        <div className="flex h-28 w-28 items-center justify-center">
          {failure ? (
            <div className="flex h-16 w-16 items-center justify-center rounded-2xl border border-border/40 bg-surface shadow-sm">
              <AlertTriangle className="h-7 w-7 text-danger" aria-hidden="true" />
            </div>
          ) : (
            <LaunchAnimation />
          )}
        </div>
        {failure ? (
          <>
            <h1 className="mt-5 max-w-full break-words text-lg font-medium text-text-primary">
              {title}
            </h1>
            <p role="alert" className="mt-2 text-sm text-danger">
              {failure.error ?? t('workbench.harness_apps_start_failed')}
            </p>
            <Button
              className="mt-5"
              size="sm"
              data-testid={`harness-app-launch-retry-${installationId}`}
              onClick={failure.retry}
            >
              <RotateCcw className="h-4 w-4" />
              {t('workbench.harness_apps_retry', '重试')}
            </Button>
          </>
        ) : (
          <div
            className="mt-3 max-w-full break-words text-sm text-text-secondary"
            data-testid={`harness-app-launch-loading-${installationId}`}
            role="status"
          >
            {t('workbench.harness_apps_starting_app', { name: title })}
          </div>
        )}
      </div>
    </main>
  )
}
