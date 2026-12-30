import type { VirtualMessageMeasurement } from '@wegent/collaboration/conversation'
import type { TurnFileChangesSummary } from '@wegent/chat-core/runtime'
import type { WorkbenchMessage } from '@wegent/chat-core/runtime-conversation'
import { useMemo } from 'react'
import { isDesktopRuntime, isElectronRuntime } from '@/lib/runtime-environment'
import { useDesktopUserMessageServices } from './useDesktopUserMessageServices'
import { CodexInlineVisualizationHost } from './CodexInlineVisualizationHost'
import { classifyComposerReference, parseComposerReferences } from './composer/composerMentions'
function logVirtualMeasurement(details: VirtualMessageMeasurement) {
  console.info('[Wework] Streaming virtual message measured', details)
}
export function renderDesktopMessageVisualization(
  part: { file: string; mode?: 'wide'; title?: string },
  fileChanges: TurnFileChangesSummary | undefined
) {
  return <CodexInlineVisualizationHost {...part} fileChanges={fileChanges} />
}

export type DesktopConversationPresentationProp =
  | 'userMessageServices'
  | 'virtualize'
  | 'useContentVisibility'
  | 'onVirtualMeasurement'
  | 'renderVisualization'
export function useDesktopConversationPresentation(messages: WorkbenchMessage[] = []) {
  const hasSkillReferences = useMemo(
    () =>
      messages.some(
        message =>
          message.role === 'user' &&
          message.content.includes('$') &&
          parseComposerReferences(message.content).some(
            ({ label, href }) => classifyComposerReference(label, href) === 'skill'
          )
      ),
    [messages]
  )
  const userMessageServices = useDesktopUserMessageServices(hasSkillReferences)
  return {
    userMessageServices,
    virtualize: isDesktopRuntime(),
    useContentVisibility: !isElectronRuntime(),
    onVirtualMeasurement:
      import.meta.env.VITE_WEWORK_RUNTIME_DEBUG === '1' ? logVirtualMeasurement : undefined,
    renderVisualization: renderDesktopMessageVisualization,
  }
}
