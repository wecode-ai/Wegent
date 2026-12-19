import { useState, type ReactNode } from 'react'
import { TabsList, TabsPanel, TabsRoot, TabsTab } from '@wegent/collaboration/controls'
import { MacOSTitleBarDragRegion } from '@/components/layout/MacOSTitleBarDragRegion'
import { useTranslation } from '@/hooks/useTranslation'
import { navigateTo } from '@/lib/navigation'
import { SkillsPanel } from './SkillsPanel'

export function CapabilityWorkspace({
  children,
  topBarLeftActions,
  showPluginDetail,
}: {
  children: ReactNode
  topBarLeftActions?: ReactNode
  showPluginDetail: boolean
}) {
  const { t } = useTranslation('capabilities')
  const [selected, setSelected] = useState('plugins')
  const active = showPluginDetail ? 'plugins' : selected
  return (
    <TabsRoot
      value={active}
      onValueChange={next => {
        if (next !== 'plugins' && next !== 'skills') return
        setSelected(next)
        if (showPluginDetail) navigateTo('/plugins')
      }}
      className="flex min-h-0 min-w-0 flex-1 flex-col bg-background text-text-primary"
      data-testid="capability-workspace"
    >
      <div className="mx-auto flex w-full max-w-[1120px] shrink-0 items-center gap-3 px-5 pt-3 md:px-10">
        {topBarLeftActions}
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
        {active === 'skills' && <SkillsPanel onManagePlugin={() => setSelected('plugins')} />}
      </TabsPanel>
    </TabsRoot>
  )
}
