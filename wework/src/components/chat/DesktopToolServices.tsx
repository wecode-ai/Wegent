import { useLayoutEffect, useMemo, useRef, type ReactNode } from 'react'
import type { ToolBlock } from '@wegent/chat-core/runtime-conversation'
import type { McpAppConversationServices } from '@/api/mcpApps'
import { McpAppsProvider, McpAppSlot } from '@/features/mcp-apps/McpAppsProvider'
import { useTranslation } from '@/hooks/useTranslation'
import {
  type ToolInteractionServices,
  ToolInteractionServicesProvider,
  useToolInteractionServices,
} from '@wegent/collaboration/conversation'
import { MarkdownServicesProvider } from '@wegent/collaboration/markdown'
import {
  devicePathBasename,
  devicePathDirname,
  joinDevicePath,
  normalizeDevicePath,
} from '@/lib/device-workspace-path'
import { readWorkspaceFileBytes } from '@/lib/workspace-file-bytes'
import { navigateTo } from '@/lib/navigation'
import { trackBusinessEvent } from '@/telemetry/businessEvents'
import { DesktopConversationTranslation } from './DesktopConversationTranslation'
import { useDesktopMarkdownServices } from './useDesktopMarkdownServices'
import { useWorkspaceFileReader } from './WorkspaceFileReaderContext'
import { DesktopGitAccountConfigurationProvider } from '@/components/settings/DesktopGitAccountConfigurationProvider'

interface ToolImageTarget {
  deviceId: string
  workspacePath: string
}

const IMAGE_MIME_TYPES: Record<string, string> = {
  avif: 'image/avif',
  bmp: 'image/bmp',
  gif: 'image/gif',
  jpeg: 'image/jpeg',
  jpg: 'image/jpeg',
  png: 'image/png',
  svg: 'image/svg+xml',
  webp: 'image/webp',
}

const openProxySettings = () => navigateTo('/settings/personal/proxy')

export function DesktopToolServices({
  children,
  imageTarget,
  mcpApp,
  trackAssistantMessageCopy = false,
}: {
  children: ReactNode
  imageTarget?: ToolImageTarget | null
  mcpApp?: McpAppConversationServices
  trackAssistantMessageCopy?: boolean
}) {
  const { t } = useTranslation('common')
  const inheritedServices = useToolInteractionServices()
  const markdown = useDesktopMarkdownServices(imageTarget)
  const readWorkspaceFileChunk = useWorkspaceFileReader()
  const deviceId = imageTarget?.deviceId
  const workspacePath = imageTarget?.workspacePath
  const toolServices = useMemo(() => {
    const base: ToolInteractionServices = {
      ...inheritedServices,
      openProxySettings,
      onOutputAction: (action, outputKind) => {
        if (outputKind && !trackAssistantMessageCopy) return
        trackBusinessEvent('ai_output_action_completed', {
          action,
          source: 'chat',
          ...(outputKind && { output_kind: outputKind }),
        })
      },
      requestUserInputSource: mcpApp?.address ?? inheritedServices.requestUserInputSource,
      renderMcpApp: mcpApp
        ? (block: ToolBlock, turnId?: string) => (
            <McpAppSlot key={block.id} block={block} turnId={turnId} />
          )
        : undefined,
    }
    if (!deviceId || !workspacePath) return base
    return {
      ...base,
      readImageFile: async (path: string) => {
        if (!readWorkspaceFileChunk) throw new Error('Workspace file reader is unavailable')
        const root = normalizeDevicePath(workspacePath)
        const normalizedPath = normalizeDevicePath(path)
        const filePath = /^(\/|[a-zA-Z]:\/)/.test(normalizedPath)
          ? normalizedPath
          : joinDevicePath(root, normalizedPath)
        const bytes = await readWorkspaceFileBytes(
          {
            device_id: deviceId,
            workspace_path: devicePathDirname(filePath),
            path: devicePathBasename(filePath),
          },
          readWorkspaceFileChunk
        )
        const extension = filePath.split('.').pop()?.toLowerCase() ?? ''
        return new Blob([bytes], {
          type: IMAGE_MIME_TYPES[extension] ?? 'application/octet-stream',
        })
      },
    }
  }, [
    deviceId,
    workspacePath,
    readWorkspaceFileChunk,
    mcpApp,
    inheritedServices,
    trackAssistantMessageCopy,
  ])
  const sendMessage = mcpApp?.sendMessage
  const messageAdmission = useRef<McpAppConversationServices | undefined>(undefined)
  useLayoutEffect(() => {
    messageAdmission.current = mcpApp
    return () => {
      messageAdmission.current = undefined
    }
  }, [mcpApp])
  const content = mcpApp ? (
    <McpAppsProvider
      key={`${mcpApp.address.deviceId}:${mcpApp.address.taskId}:${Boolean(sendMessage)}`}
      address={mcpApp.address}
      api={mcpApp.api}
      onMessage={
        sendMessage
          ? async message => {
              const confirmation = await import('@/api/dsh/desktopHost').then(
                ({ invokeDesktopHost }) =>
                  invokeDesktopHost<{ response: number }>('dialog.message', {
                    type: 'question',
                    message,
                    buttons: [t('mcp_apps.cancel'), t('mcp_apps.send')],
                    defaultId: 0,
                    cancelId: 0,
                  })
              )
              if (confirmation.response !== 1) throw new Error('User declined the app message')
              const current = messageAdmission.current
              if (
                !current?.sendMessage ||
                current.address.deviceId !== mcpApp.address.deviceId ||
                current.address.taskId !== mcpApp.address.taskId
              )
                throw new Error('MCP App message admission is no longer available')
              const accepted = await current.sendMessage(message)
              if (!accepted) throw new Error('The conversation could not accept the app message')
            }
          : undefined
      }
    >
      {children}
    </McpAppsProvider>
  ) : (
    children
  )
  return (
    <DesktopConversationTranslation>
      <MarkdownServicesProvider value={markdown}>
        <ToolInteractionServicesProvider value={toolServices}>
          <DesktopGitAccountConfigurationProvider deviceId={imageTarget?.deviceId} conversation>
            {content}
          </DesktopGitAccountConfigurationProvider>
        </ToolInteractionServicesProvider>
      </MarkdownServicesProvider>
    </DesktopConversationTranslation>
  )
}
