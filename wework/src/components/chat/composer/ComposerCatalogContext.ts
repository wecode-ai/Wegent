import { createContext, useContext } from 'react'
import type {
  ComposerCatalogEvents,
  ComposerCatalogStore,
} from '@wegent/collaboration/composer/useComposerCatalog'
import type { LocalDeviceApp, LocalDeviceSkill } from '@/types/api'
import type { RuntimeComposerCommand } from '@wegent/chat-core/runtime-composer-snapshot'
import type { ComposerExecutionMentionCatalog } from '@wegent/collaboration/composer'
import { desktopComposerCatalogEvents, desktopComposerCatalogStore } from './desktopComposerCatalog'

export interface ComposerCatalogBinding {
  appsStore: ComposerCatalogStore<LocalDeviceApp>
  catalogEvents: ComposerCatalogEvents
  listCapabilities?: (needs: {
    skills: boolean
    plugins: boolean
  }) => Promise<{ skills: LocalDeviceSkill[]; apps: LocalDeviceApp[] }>
  listApps?: () => Promise<LocalDeviceApp[]>
  listSkills?: () => Promise<LocalDeviceSkill[]>
  nativeCommandsStore?: ComposerCatalogStore<RuntimeComposerCommand>
  getExecutionMentionCatalog?: () => ComposerExecutionMentionCatalog
  openMarketplace?: () => void
}

export const ComposerCatalogContext = createContext<ComposerCatalogBinding>({
  appsStore: desktopComposerCatalogStore,
  catalogEvents: desktopComposerCatalogEvents,
})
export const useComposerCatalogBinding = () => useContext(ComposerCatalogContext)
