import { lazy, Suspense, useState, type ComponentType } from 'react'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { Settings } from 'lucide-react'
import { WorkbenchPaneHeaderActionsPortal } from '@/components/topnav/TitlebarActionsPortal'
import { DESKTOP_TOP_BAR_BUTTON_CLASS } from '@/components/layout/DesktopTopBar'
import { navigateTo } from '@/lib/navigation'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import { ExperienceErrorBoundary } from '@/components/common/ExperienceErrorBoundary'

export interface CollaborationExpAppProps {
  active?: boolean
  search?: string
}

type CollaborationExpModule = { default: ComponentType<CollaborationExpAppProps> }
type CollaborationExpLoader = () => Promise<CollaborationExpModule>

const loadCollaborationExpApp: CollaborationExpLoader = () => import('./CollaborationExpApp')

function CollaborationExpFailure({ onRetry }: { onRetry: () => void }) {
  const { t } = useTranslation('common')
  return (
    <section
      className="flex h-full min-h-0 items-center justify-center bg-background p-5 text-text-primary"
      data-testid="collaboration-exp-error"
      role="alert"
    >
      <div className="max-w-md space-y-4">
        <h1 className="heading-small">{t('workbench.collaboration_exp_error_title')}</h1>
        <p className="text-base text-text-secondary">
          {t('workbench.collaboration_exp_error_description')}
        </p>
        <Button type="button" data-testid="collaboration-exp-retry" onClick={onRetry}>
          {t('workbench.collaboration_exp_retry')}
        </Button>
      </div>
    </section>
  )
}

export function CollaborationExpRoute({
  active = true,
  search = '',
  loadApp = loadCollaborationExpApp,
}: CollaborationExpAppProps & { loadApp?: CollaborationExpLoader }) {
  const { t } = useTranslation('common')
  const [attempt, setAttempt] = useState(() => ({ revision: 0, App: lazy(loadApp) }))
  const App = attempt.App
  const retry = () => {
    setAttempt(current => ({ revision: current.revision + 1, App: lazy(loadApp) }))
  }

  return (
    <>
      {active && (
        <WorkbenchPaneHeaderActionsPortal targetId="titlebar-after-tabs-portal">
          <ControlButton
            type="button"
            variant="unstyled"
            className={`ml-3 ${DESKTOP_TOP_BAR_BUTTON_CLASS}`}
            aria-label={t('workbench.settings')}
            title={t('workbench.settings')}
            data-testid="collaboration-host-settings"
            onClick={() => navigateTo('/settings')}
          >
            <Settings aria-hidden="true" />
          </ControlButton>
        </WorkbenchPaneHeaderActionsPortal>
      )}
      <ExperienceErrorBoundary
        key={attempt.revision}
        fallback={<CollaborationExpFailure onRetry={retry} />}
      >
        <Suspense
          fallback={
            <div
              className="flex h-full items-center justify-center text-sm text-text-secondary"
              data-testid="collaboration-exp-loading"
              role="status"
            >
              {t('workbench.collaboration_exp_loading')}
            </div>
          }
        >
          <App active={active} search={search} />
        </Suspense>
      </ExperienceErrorBoundary>
    </>
  )
}

export default CollaborationExpRoute
