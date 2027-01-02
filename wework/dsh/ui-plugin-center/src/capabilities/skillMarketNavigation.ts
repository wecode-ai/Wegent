import { useContext } from 'react'
import { WorkbenchContext } from '@/features/workbench/useWorkbench'
import { CloudConnectionContext } from '@/features/cloud-connection/CloudConnectionContext'
import { navigateTo } from '@/lib/navigation'
import type { SkillSourceView } from '@/api/wegentSkillSource'

export const sources = ['all', 'wegent', 'shared', 'created'] as const
export interface MarketLocation {
  projectPath: string
  query: string
  filter: (typeof sources)[number]
  page: number
  hideSetup: boolean
  view: SkillSourceView
  history: string[]
  keyword: string
  marketQuery: string
}

// Keep private paths, search terms and catalog cursors out of navigable URLs.
const returns = new WeakMap<object, MarketLocation>()
export function useSkillMarketNavigation() {
  const session = useContext(CloudConnectionContext)?.accountSession
  const services = useContext(WorkbenchContext)?.services
  const owner = session ?? services
  function save(location: MarketLocation) {
    if (owner) returns.set(owner, location)
  }
  return {
    save,
    previous: owner && returns.get(owner),
    manage(location: MarketLocation) {
      save(location)
      navigateTo('/plugins/manage?tab=skills')
    },
  }
}
