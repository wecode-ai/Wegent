import { getCodeCommentPreviewRightBoundary } from './conversationViewportBoundary'
import { useContext, useMemo, useSyncExternalStore } from 'react'
import {
  createAsyncResource,
  getIdleResourceSnapshot,
  subscribeIdleResource,
} from '@wegent/chat-core/async-resource'
import { useDOMEvent } from '@wegent/collaboration/dom-events'
import { isElectronRuntime } from '@/lib/runtime-environment'
import type { UserMessageServices } from '@wegent/collaboration/conversation'
import { useAttachmentImageServices } from './useAttachmentImageServices'
import {
  getDesktopComposerEditorServices,
  desktopComposerTransferServices,
} from './composer/desktopComposerServices'
import { resolveComposerMentionBrandIconUrl } from './composer/composerMentions'
import { useAttachmentPreview } from './useAttachmentPreview'
import { buildPluginDetailRoute } from '@/features/plugins/pluginNavigation'
import { navigateTo } from '@/lib/navigation'
import { WorkbenchPaneContext } from '@/features/workbench/useWorkbench'
import { useComposerCatalogBinding } from './composer/ComposerCatalogContext'
import type { LocalDeviceSkill } from '@/types/api'
import { LOCAL_WORKBENCH_DEVICE_ALIAS, resolveLocalWorkbenchDeviceId } from '@/lib/workbench-device'
import { resolveHomeRelativeWorkspacePath } from '@/lib/workspace-paths'
import { CloudIssueLinkContext } from './CloudIssueLinkContext'
import { useReferenceNavigation } from './useReferenceNavigation'

const EMPTY_SKILLS: LocalDeviceSkill[] = []

/** Builds the desktop services used to render and activate user-message references. */
export function useDesktopUserMessageServices(hasSkillReferences = false): UserMessageServices {
  const images = useAttachmentImageServices()
  const openAttachment = useAttachmentPreview()
  const electron = isElectronRuntime()
  const pane = useContext(WorkbenchPaneContext)
  const onOpenCloudIssue = useContext(CloudIssueLinkContext)
  const { openConversation, openIssue } = useReferenceNavigation()
  const catalog = useComposerCatalogBinding()
  const listSkills = catalog.listSkills ?? pane?.projectChat.listLocalSkills
  const getHomeDirectory = pane?.getDeviceHomeDirectory
  const catalogEvent = catalog.catalogEvents.catalogChanged
  const active = hasSkillReferences && !!listSkills
  const devices = pane?.state.devices
  const localDeviceId = useMemo(
    () =>
      active
        ? resolveLocalWorkbenchDeviceId(
            devices?.filter(device => device.device_type === 'local') ?? [],
            LOCAL_WORKBENCH_DEVICE_ALIAS
          )
        : null,
    [active, devices]
  )
  const skillsResource = useMemo(() => {
    if (localDeviceId === null || !listSkills) return
    return createAsyncResource<LocalDeviceSkill[]>(
      `message-skills/${localDeviceId}/${catalogEvent ?? ''}`,
      () => listSkills(),
      { refreshOnSubscribe: true }
    )
  }, [listSkills, localDeviceId, catalogEvent])
  const homeResource = useMemo(() => {
    if (localDeviceId === null || !getHomeDirectory) return
    return createAsyncResource(
      `message-skill-home/${localDeviceId}`,
      () => resolveHomeRelativeWorkspacePath('~/', localDeviceId, getHomeDirectory),
      { refreshOnSubscribe: true }
    )
  }, [getHomeDirectory, localDeviceId])
  const skillsQuery = useSyncExternalStore(
    skillsResource?.subscribe ?? subscribeIdleResource,
    skillsResource?.getSnapshot ?? getIdleResourceSnapshot,
    getIdleResourceSnapshot
  )
  const homeQuery = useSyncExternalStore(
    homeResource?.subscribe ?? subscribeIdleResource,
    homeResource?.getSnapshot ?? getIdleResourceSnapshot,
    getIdleResourceSnapshot
  )
  useDOMEvent(
    'window',
    catalogEvent ?? '',
    () => {
      void skillsResource?.reload()
      void homeResource?.reload()
    },
    { enabled: !!skillsResource && !!catalogEvent }
  )
  const localSkills =
    skillsQuery.data ?? (skillsQuery.status === 'error' ? EMPTY_SKILLS : undefined)
  const localSkillHomeDirectory = homeQuery.data
  return useMemo(
    () => ({
      localSkills,
      localSkillHomeDirectory,
      images,
      editor: { ...getDesktopComposerEditorServices(), preserveNativeEmptyCaret: !electron },
      transfers: desktopComposerTransferServices,
      resolveMentionIconUrl: resolveComposerMentionBrandIconUrl,
      onOpenPlugin: reference => navigateTo(buildPluginDetailRoute(reference)),
      onOpenConversation: openConversation,
      onOpenIssue: openIssue,
      onOpenCloudIssue,
      openAttachment: openAttachment ?? undefined,
      getCommentPreviewRightBoundary: getCodeCommentPreviewRightBoundary,
    }),
    [
      images,
      electron,
      localSkills,
      localSkillHomeDirectory,
      openAttachment,
      openConversation,
      openIssue,
      onOpenCloudIssue,
    ]
  )
}
