import { useContext } from 'react'
import { ActiveTaskNavigationContext } from '@/features/workbench/workbenchContexts'
import { openPrimaryWorkspaceView } from './workspaceDisplayTabs'
import { useWorkspaceTabsReader } from './workspaceTabsContextValue'

export function useOpenWorkspaceTask() {
  const readTabs = useWorkspaceTabsReader()
  const navigation = useContext(ActiveTaskNavigationContext)
  return () => {
    if (!readTabs || !navigation) throw new Error('Missing workspace navigation')
    openPrimaryWorkspaceView(readTabs(), 'task')
    if (!navigation.current) throw new Error('Task view did not mount')
    return navigation.current
  }
}
