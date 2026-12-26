import { useCallback, useMemo } from 'react'
import {
  providerExecutionToolId,
  unqualifiedExecutionToolId,
} from '@wegent/chat-core/runtime-model-selection'
import { ArrowLeftRight, ExternalLink, RefreshCw, Settings2 } from 'lucide-react'
import { openExternalUrl } from '@/lib/external-links'
import { navigateTo } from '@/lib/navigation'
import type { ActionMenuItem } from '@/components/common/ActionMenu'
import { useTranslation } from '@/hooks/useTranslation'
import { getRuntimeProvider, OPENCODE_ACP_PROVIDER_ID, type RuntimeProviderId } from '@/providers'
import {
  isAntigravityTool,
  type ConversationExecutionTool,
  type conversationToolSetup,
} from '@/features/workbench/runtimeModelSelection'

export interface WorkbenchHarnessSelectorProps {
  conversationToolLabel?: string
  conversationTools: ConversationExecutionTool[]
  boundAgentTab?: ConversationExecutionTool
  setup?: ReturnType<typeof conversationToolSetup>
  onError?(message: string): void
  selectedToolId?: string
  nativeFallbackRuntimes?: ReadonlySet<RuntimeProviderId>
  catalogError?: boolean
  onRetryCatalog?: () => void
  onConversationToolChange(tool: ConversationExecutionTool): void
  onOpenChange?(open: boolean): void
}

export function useToolTriggerRef(onOpenChange?: (open: boolean) => void) {
  return useCallback(
    (node: HTMLButtonElement | null) => {
      if (!node) onOpenChange?.(false)
    },
    [onOpenChange]
  )
}

export function useToolMenuItems(props: WorkbenchHarnessSelectorProps, closeParent?: () => void) {
  const { t } = useTranslation('common')
  const {
    conversationTools,
    setup,
    boundAgentTab,
    onError,
    selectedToolId,
    nativeFallbackRuntimes,
    catalogError = false,
    onRetryCatalog,
    onConversationToolChange,
  } = props
  const { tools, labels, positions } = useMemo(() => {
    const tools = conversationTools.filter(
      tool => tool.preferredModel || Boolean(nativeFallbackRuntimes?.has(tool.runtime))
    )
    const labels = new Map<string, number>()
    const positions = new Map<string, number>()
    for (const [index, tool] of tools.entries()) {
      labels.set(tool.label, (labels.get(tool.label) ?? 0) + 1)
      positions.set(tool.id, index)
    }
    return { tools, labels, positions }
  }, [conversationTools, nativeFallbackRuntimes])
  const choice = (tool: ConversationExecutionTool) => ({
    id: tool.id,
    label: tool.label,
    description:
      (labels.get(tool.label) ?? 0) > 1 ? unqualifiedExecutionToolId(tool.id) : undefined,
    checked: selectedToolId === tool.id,
    testId: getRuntimeProvider(tool.runtime).modelPolicy.toolOptionTestId(tool.id),
    onSelect: () => {
      if (!closeParent || tool.id !== selectedToolId) onConversationToolChange(tool)
    },
  })
  const count = tools.length + (boundAgentTab ? 1 : 0)
  const index = selectedToolId
    ? boundAgentTab?.id === selectedToolId
      ? tools.length
      : (positions.get(selectedToolId) ?? -1)
    : -1
  const items: ActionMenuItem[] = []
  if (catalogError && onRetryCatalog) {
    items.push({
      label: t('workbench.conversation_tools_load_failed_retry', '执行工具加载失败，重试'),
      icon: RefreshCw,
      testId: 'workbench-conversation-tools-retry',
      onSelect: () => {
        closeParent?.()
        onRetryCatalog()
      },
    })
  }
  if (closeParent) {
    // A missing selection during inventory loading is not evidence of disconnection.
    const disconnected =
      index < 0 &&
      Boolean(
        (setup?.claudeCode && selectedToolId === 'claude_code') ||
        (setup?.antigravity && isAntigravityTool(selectedToolId)) ||
        (setup?.openCode && selectedToolId === providerExecutionToolId(OPENCODE_ACP_PROVIDER_ID))
      )
    const onlyTool = boundAgentTab ?? tools[0]
    if (selectedToolId && index < 0 && count === 1 && onlyTool)
      items.push({ ...choice(onlyTool), icon: ArrowLeftRight })
    return { tools, choice, index, items, count, disconnected }
  }
  const addSetup = (id: 'antigravity' | 'opencode', label: string) =>
    items.push({
      label,
      icon: Settings2,
      description: t('workbench.harness_setup_settings'),
      testId: 'workbench-harness-setup-' + id,
      onSelect: () => {
        navigateTo('/settings/harnesses')
      },
    })
  if (setup?.antigravity)
    addSetup(
      'antigravity',
      setup.antigravityAppKey ? 'Antigravity · App Key' : t('workbench.antigravity_login')
    )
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
  if (!tools.length && !items.length)
    items.push({
      label: t('workbench.conversation_tools_empty'),
      disabled: true,
      testId: 'workbench-conversation-tools-empty',
    })

  return { tools, choice, index, items, count, disconnected: false }
}
