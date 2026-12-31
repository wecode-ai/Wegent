import { getCodeCommentPreviewRightBoundary } from './conversationViewportBoundary'
import { useContext, useMemo } from 'react'
import { createAsyncResource } from '@wegent/chat-core/async-resource'
import { useDOMEvent } from '@wegent/collaboration/dom-events'
import { isElectronRuntime } from '@/lib/runtime-environment'
import {
  createMessageSkillIndex,
  type UserMessageServices,
} from '@wegent/collaboration/conversation'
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

/** Builds the desktop services used to render and activate user-message references. */
export function useDesktopUserMessageServices(): UserMessageServices {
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
  const devices = pane?.state.devices
  const localDeviceId = useMemo(
    () =>
      resolveLocalWorkbenchDeviceId(
        devices?.filter(device => device.device_type === 'local') ?? [],
        LOCAL_WORKBENCH_DEVICE_ALIAS
      )!,
    [devices]
  )
  const skillsResource = useMemo(
    () =>
      createAsyncResource<LocalDeviceSkill[]>(
        `message-skills/${localDeviceId}/${catalogEvent ?? ''}`,
        () => (listSkills ? listSkills() : Promise.resolve([]))
      ),
    [listSkills, localDeviceId, catalogEvent]
  )
  const homeResource = useMemo(
    () =>
      createAsyncResource(`message-skill-home/${localDeviceId}`, () =>
        getHomeDirectory
          ? resolveHomeRelativeWorkspacePath('~/', localDeviceId, getHomeDirectory)
          : Promise.resolve(undefined)
      ),
    [getHomeDirectory, localDeviceId]
  )
  const skillCatalog = useMemo(() => {
    if (!listSkills) return undefined
    const lookup = createMessageSkillIndex()
    return {
      subscribe(notify: () => void) {
        const stopSkills = skillsResource.subscribe(notify)
        const stopHome = getHomeDirectory && homeResource.subscribe(notify)
        return () => {
          stopSkills()
          stopHome?.()
        }
      },
      getSkill: (path: string) =>
        lookup(path, skillsResource.getSnapshot().data, homeResource.getSnapshot().data),
    }
  }, [listSkills, skillsResource, homeResource, getHomeDirectory])
  useDOMEvent(
    'window',
    catalogEvent ?? '',
    () => {
      // Detached resources mark the snapshot stale and wait for a subscriber.
      void skillsResource.reload()
      if (getHomeDirectory) void homeResource.reload()
    },
    { enabled: !!skillCatalog && !!catalogEvent }
  )
  return useMemo(
    () => ({
      skillCatalog,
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
    [images, electron, skillCatalog, openAttachment, openConversation, openIssue, onOpenCloudIssue]
  )
}
