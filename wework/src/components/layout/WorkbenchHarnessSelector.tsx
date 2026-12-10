import { unqualifiedExecutionToolId } from '@wegent/chat-core/runtime-model-selection'
import { Bot, ChevronDown } from 'lucide-react'
import { ActionMenu } from '@/components/common/ActionMenu'
import { useTranslation } from '@/hooks/useTranslation'
import type { ConversationExecutionTool } from '@/features/workbench/runtimeModelSelection'

interface WorkbenchHarnessSelectorProps {
  conversationToolLabel?: string
  conversationTools: ConversationExecutionTool[]
  selectedToolId?: string
  canUseNativeClaude?: boolean
  disallowEmptySelection?: boolean
  onConversationToolChange(tool: ConversationExecutionTool): void
  onOpenChange?(open: boolean): void
}

export function WorkbenchHarnessSelector({
  conversationToolLabel,
  conversationTools,
  selectedToolId,
  canUseNativeClaude = false,
  disallowEmptySelection = false,
  onConversationToolChange,
  onOpenChange,
}: WorkbenchHarnessSelectorProps) {
  const { t } = useTranslation('common')
  const selectionLabel = t('workbench.harness_selector', '选择执行工具')
  const tools = disallowEmptySelection
    ? conversationTools
    : conversationTools.filter(
        tool => tool.preferredModel || (tool.id === 'claude_code' && canUseNativeClaude)
      )
  const labels = new Map<string, number>()
  for (const tool of tools) labels.set(tool.label, (labels.get(tool.label) ?? 0) + 1)

  return (
    <ActionMenu
      ariaLabel={selectionLabel}
      testId="workbench-harness-selector"
      icon={Bot}
      triggerLabel={
        <>
          <span className="max-w-40 truncate">{conversationToolLabel ?? selectionLabel}</span>
          <ChevronDown className="size-4 shrink-0 text-text-secondary" aria-hidden="true" />
        </>
      }
      placement="bottom-end"
      onOpenChange={onOpenChange}
      density="compact"
      triggerClassName="flex items-center gap-1.5 rounded-lg px-2 text-sm text-text-primary hover:bg-background/70 focus-visible:outline-none keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-primary/30"
      items={
        tools.length
          ? tools.map(tool => ({
              label: tool.label,
              description:
                (labels.get(tool.label) ?? 0) > 1
                  ? unqualifiedExecutionToolId(tool.id)
                  : disallowEmptySelection && !tool.preferredModel
                    ? t('workbench.conversation_tool_no_models')
                    : undefined,
              checked: selectedToolId === tool.id,
              disabled: disallowEmptySelection && !tool.preferredModel,
              icon: Bot,
              testId:
                tool.id === 'codex' || tool.id === 'claude_code'
                  ? `workbench-harness-option-${tool.id}`
                  : `workbench-conversation-tool-${tool.id}`,
              onSelect: () => onConversationToolChange(tool),
            }))
          : [
              {
                label: t('workbench.conversation_tools_empty'),
                disabled: true,
                testId: 'workbench-conversation-tools-empty',
              },
            ]
      }
    />
  )
}
