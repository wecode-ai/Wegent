import { unqualifiedExecutionToolId } from '@wegent/chat-core/runtime-model-selection'
import { composerContextAction } from '@wegent/collaboration/controls/recipes'
import { Tooltip } from '@wegent/collaboration/controls/Tooltip'
import { Bot, ChevronDown, ExternalLink, RefreshCw, Settings2 } from 'lucide-react'
import { useState } from 'react'
import { openExternalUrl } from '@/lib/external-links'
import { navigateTo } from '@/lib/navigation'
import { ActionMenu, type ActionMenuItem } from '@/components/common/ActionMenu'
import { useTranslation } from '@/hooks/useTranslation'
import { getRuntimeProvider, type RuntimeProviderId } from '@/providers'
import type {
  ConversationExecutionTool,
  conversationToolSetup,
} from '@/features/workbench/runtimeModelSelection'

interface WorkbenchHarnessSelectorProps {
  conversationToolLabel?: string
  conversationTools: ConversationExecutionTool[]
  setup?: ReturnType<typeof conversationToolSetup>
  onError?(message: string): void
  selectedToolId?: string
  nativeFallbackRuntimes?: ReadonlySet<RuntimeProviderId>
  catalogError?: boolean
  onRetryCatalog?: () => void
  onConversationToolChange(tool: ConversationExecutionTool): void
  onOpenChange?(open: boolean): void
}

export function WorkbenchHarnessSelector({
  conversationToolLabel,
  conversationTools,
  setup,
  onError,
  selectedToolId,
  nativeFallbackRuntimes,
  catalogError = false,
  onRetryCatalog,
  onConversationToolChange,
  onOpenChange,
}: WorkbenchHarnessSelectorProps) {
  const { t } = useTranslation('common')
  const [open, setOpen] = useState(false)
  const selectionLabel = t('workbench.harness_selector', '选择执行工具')
  const triggerText = conversationToolLabel ?? selectionLabel
  const tools = conversationTools.filter(
    tool => tool.preferredModel || Boolean(nativeFallbackRuntimes?.has(tool.runtime))
  )
  const labels = new Map<string, number>()
  for (const tool of tools) labels.set(tool.label, (labels.get(tool.label) ?? 0) + 1)

  const items: ActionMenuItem[] = tools.map(tool => ({
    label: tool.label,
    description:
      (labels.get(tool.label) ?? 0) > 1 ? unqualifiedExecutionToolId(tool.id) : undefined,
    checked: selectedToolId === tool.id,
    icon: Bot,
    testId: getRuntimeProvider(tool.runtime).modelPolicy.toolOptionTestId(tool.id),
    onSelect: () => onConversationToolChange(tool),
  }))
  if (catalogError && onRetryCatalog) {
    items.push({
      label: t('workbench.conversation_tools_load_failed_retry', '执行工具加载失败，重试'),
      icon: RefreshCw,
      testId: 'workbench-conversation-tools-retry',
      onSelect: onRetryCatalog,
    })
  }
  const addSetup = (id: string, label: string) =>
    items.push({
      label,
      icon: Settings2,
      description: t('workbench.harness_setup_settings'),
      testId: 'workbench-harness-setup-' + id,
      onSelect: () => navigateTo('/settings/harnesses'),
    })
  if (setup?.antigravity) addSetup('antigravity', t('workbench.antigravity_login'))
  if (setup?.openCode) addSetup('opencode', t('workbench.harness_setup_opencode'))
  if (setup?.claudeCode)
    items.push({
      label: t('workbench.harness_setup_claude'),
      icon: ExternalLink,
      testId: 'workbench-harness-setup-claude_code',
      onSelect: async () => {
        try {
          await openExternalUrl('https://code.claude.com/docs/en/setup', { target: 'system' })
        } catch {
          onError?.(t('workbench.browser_open_external_failed'))
        }
      },
    })
  if (!items.length)
    items.push({
      label: t('workbench.conversation_tools_empty'),
      disabled: true,
      testId: 'workbench-conversation-tools-empty',
    })

  return (
    <ActionMenu
      ariaLabel={selectionLabel}
      testId="workbench-harness-selector"
      icon={Bot}
      triggerLabel={
        <>
          <Tooltip label={triggerText} disabled={open} onlyWhenTruncated>
            <span className="max-w-36 truncate">{triggerText}</span>
          </Tooltip>
          <ChevronDown className="h-4 w-4 shrink-0" aria-hidden="true" />
        </>
      }
      placement="bottom-end"
      onOpenChange={nextOpen => {
        setOpen(nextOpen)
        onOpenChange?.(nextOpen)
      }}
      density="dense"
      unstyledTrigger
      triggerClassName={`${composerContextAction} shrink-0`}
      items={items}
    />
  )
}
