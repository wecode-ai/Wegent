import { useRef, useState, lazy, Suspense, type ReactNode } from 'react'
import { TabsList, TabsPanel, TabsRoot, TabsTab } from '@wegent/collaboration/controls'
import { MacOSTitleBarDragRegion } from '@/components/layout/MacOSTitleBarDragRegion'
import { useTranslation } from '@/hooks/useTranslation'
const SkillsPanel = lazy(() => import('./SkillsPanel').then(m => ({ default: m.SkillsPanel })))

export function CapabilityWorkspace({
  children,
  initialSkills,
  sidebarCollapsed = false,
  topBarLeftActions,
}: {
  children: ReactNode
  initialSkills?: boolean
  sidebarCollapsed?: boolean
  topBarLeftActions?: ReactNode
}) {
  const { t } = useTranslation('capabilities')
  const saveSkills = useRef<() => void>(null)
  const [restoreSkills, setRestoreSkills] = useState(initialSkills)
  const [active, setSelected] = useState(initialSkills ? 'skills' : 'plugins')
  return (
    <TabsRoot
      value={active}
      onValueChange={next => {
        if (next !== 'plugins' && next !== 'skills') return
        if (next === 'plugins' && saveSkills.current) {
          saveSkills.current()
          setRestoreSkills(true)
        }
        setSelected(next)
      }}
      className="flex min-h-0 min-w-0 flex-1 flex-col bg-background text-text-primary"
      data-testid="capability-workspace"
    >
      <div className="mx-auto flex w-full max-w-[1120px] shrink-0 items-center gap-3 px-5 pt-3 md:px-10">
        {topBarLeftActions && (
          <div data-testid="plugins-topbar-left-actions" className="shrink-0">
            {topBarLeftActions}
          </div>
        )}
        <TabsList
          appearance="surface"
          aria-label={t('capabilityTabs')}
          className="electron-titlebar-interactive-region"
        >
          {(['plugins', 'skills'] as const).map(tab => (
            <TabsTab
              appearance="surface"
              key={tab}
              value={tab}
              data-testid={`capability-tab-${tab}`}
            >
              {t(tab)}
            </TabsTab>
          ))}
        </TabsList>
        <MacOSTitleBarDragRegion className="min-h-8 flex-1" />
      </div>
      <TabsPanel
        keepMounted
        value="plugins"
        data-testid="capability-panel-plugins"
        className={active === 'plugins' ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}
      >
        {children}
      </TabsPanel>
      <TabsPanel
        value="skills"
        data-testid="capability-panel-skills"
        className={active === 'skills' ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}
      >
        {active === 'skills' && (
          <Suspense fallback={<p role="status">{t('loading')}</p>}>
            <SkillsPanel
              sidebarCollapsed={sidebarCollapsed}
              returning={restoreSkills}
              saveRef={saveSkills}
            />
          </Suspense>
        )}
      </TabsPanel>
    </TabsRoot>
  )
}
