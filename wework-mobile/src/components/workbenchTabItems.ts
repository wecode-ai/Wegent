import homeImage from '../../assets/workbench-tabs/home.png'
import homeSelectedImage from '../../assets/workbench-tabs/home-selected.png'
import assistantImage from '../../assets/workbench-tabs/assistant.png'
import assistantSelectedImage from '../../assets/workbench-tabs/assistant-selected.png'
import appsImage from '../../assets/workbench-tabs/apps.png'
import appsSelectedImage from '../../assets/workbench-tabs/apps-selected.png'
import { createContext, type ReactNode } from 'react'

export const WorkbenchTabActiveContext = createContext<boolean | undefined>(undefined)
export const WorkbenchTabBarVisibilityContext = createContext<((hidden: boolean) => void) | null>(
  null
)

export const workbenchTabs = [
  {
    id: 'home',
    label: '首页',
    icon: homeImage,
    selectedIcon: homeSelectedImage,
  },
  {
    id: 'assistant',
    label: '助理',
    icon: assistantImage,
    selectedIcon: assistantSelectedImage,
  },
  {
    id: 'apps',
    label: '应用',
    icon: appsImage,
    selectedIcon: appsSelectedImage,
  },
] as const

export type WorkbenchTab = (typeof workbenchTabs)[number]['id']

export interface MobileWorkbenchTabsProps {
  renderHome: (active: boolean, bottomDockOffset?: number) => ReactNode
  renderAssistant: (bottomDockOffset?: number) => ReactNode
  renderApps: (bottomDockOffset?: number) => ReactNode
}
