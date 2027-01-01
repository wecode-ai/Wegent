import { useCallback, useMemo } from 'react'
import { unqualifiedExecutionToolId } from '@wegent/chat-core/runtime-model-selection'
import { ExternalLink, RefreshCw, Settings2 } from 'lucide-react'
import { openExternalUrl } from '@/lib/external-links'
import { navigateTo } from '@/lib/navigation'
import type { ActionMenuItem } from '@/components/common/ActionMenu'
import { useTranslation } from '@/hooks/useTranslation'
import {
  getDefaultRuntimeProvider,
  getRuntimeProvider,
  type ManagedProviderPreset,
  type RuntimeProviderId,
} from '@/providers'
import {
  isAntigravityTool,
  type ConversationExecutionTool,
  type conversationToolSetup,
} from '@/features/workbench/runtimeModelSelection'

export interface WorkbenchHarnessSelectorProps {
  ownershipKey?: string
  scopeKey?: string
  toolIndex?: ReadonlyMap<string, ConversationExecutionTool>
  deviceId?: string | null
  refreshModels?: () => void
  loadingModels?: boolean
  requiresSelection?: boolean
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

export type PickerTool = ConversationExecutionTool & { setupTarget?: 'models' | 'harnesses' }

const fallbackTools = new WeakMap<
  ConversationExecutionTool[],
  {
    runtimes?: ReadonlySet<RuntimeProviderId>
    bound?: ConversationExecutionTool
    setup?: ConversationExecutionTool
    showSetup: boolean
    tools: PickerTool[]
  }
>()

const modelTools = new WeakMap<ConversationExecutionTool[], ConversationExecutionTool[]>()

// Only a confirmed installation on the local device can offer model setup.
// Keep this action out of the launch catalog and parallel task targets.
export function toolForModelSetup(menu: WorkbenchHarnessSelectorProps) {
  if (!menu.setup || menu.loadingModels || menu.catalogError) return
  const tool = menu.toolIndex?.get(getDefaultRuntimeProvider().id)
  if (
    tool?.providerAvailable &&
    !tool.preferredModel &&
    !menu.nativeFallbackRuntimes?.has(tool.runtime)
  )
    return tool
}

export function useAvailableTools(
  { conversationTools, nativeFallbackRuntimes, boundAgentTab }: WorkbenchHarnessSelectorProps,
  setup?: ConversationExecutionTool,
  showSetup = false
) {
  return useMemo(() => {
    if (!nativeFallbackRuntimes && !boundAgentTab && !setup && !showSetup) {
      let choices = modelTools.get(conversationTools)
      if (!choices) {
        choices = conversationTools.filter(tool => tool.preferredModel)
        modelTools.set(conversationTools, choices)
      }
      return choices
    }
    const cached = fallbackTools.get(conversationTools)
    if (
      cached &&
      cached.runtimes === nativeFallbackRuntimes &&
      cached.bound === boundAgentTab &&
      cached.setup === setup &&
      cached.showSetup === showSetup
    )
      return cached.tools
    const tools: PickerTool[] = []
    for (const tool of conversationTools) {
      if (tool.preferredModel || nativeFallbackRuntimes?.has(tool.runtime)) tools.push(tool)
      else if (tool === setup) tools.push({ ...tool, setupTarget: 'models' })
      else if (showSetup && tool.installed) tools.push({ ...tool, setupTarget: 'harnesses' })
    }
    if (boundAgentTab) tools.push(boundAgentTab)
    fallbackTools.set(conversationTools, {
      runtimes: nativeFallbackRuntimes,
      bound: boundAgentTab,
      setup,
      showSetup,
      tools,
    })
    return tools
  }, [conversationTools, nativeFallbackRuntimes, boundAgentTab, setup, showSetup])
}

export function isDisconnectedTool({ setup, selectedToolId }: WorkbenchHarnessSelectorProps) {
  // The inventory can be empty during a refresh. Require an explicit unavailable status.
  return Boolean(
    (setup?.claudeCode && selectedToolId === 'claude_code') ||
    (setup?.antigravity && isAntigravityTool(selectedToolId)) ||
    (selectedToolId && setup?.presets.has(selectedToolId))
  )
}

export function useToolSetupItems(
  { setup, toolIndex, onError }: WorkbenchHarnessSelectorProps,
  connectPreset?: (preset: ManagedProviderPreset) => void,
  close?: () => void
) {
  const { t } = useTranslation('common')
  const items: ActionMenuItem[] = []
  const openSettings = () => {
    close?.()
    navigateTo('/settings/harnesses')
  }
  const addSetup = (id: string, label: string, onSelect = openSettings) =>
    items.push({
      label,
      icon: Settings2,
      description: t('workbench.harness_setup_settings'),
      testId: 'workbench-harness-setup-' + id,
      onSelect,
    })
  const primary = toolIndex?.get(getDefaultRuntimeProvider().id)
  if (setup && primary?.installed === false)
    addSetup(primary.id, t('workbench.harness_setup_preset', { name: primary.label }))
  if (setup?.antigravity)
    addSetup(
      'antigravity',
      setup.antigravityAppKey ? 'Antigravity · App Key' : t('workbench.antigravity_login')
    )
  if (setup) {
    for (const preset of setup.presets.values()) {
      addSetup(
        preset.kind,
        t('workbench.harness_setup_preset', { name: preset.label }),
        connectPreset ? () => connectPreset(preset) : openSettings
      )
    }
  }
  if (setup?.claudeCode)
    items.push({
      label: t('workbench.harness_setup_claude'),
      icon: ExternalLink,
      testId: 'workbench-harness-setup-claude_code',
      onSelect: async () => {
        close?.()
        try {
          await openExternalUrl('https://code.claude.com/docs/en/setup', { target: 'system' })
        } catch {
          onError?.(t('workbench.browser_open_external_failed'))
        }
      },
    })
  return items
}

export function useToolMenuItems(props: WorkbenchHarnessSelectorProps) {
  const { t } = useTranslation('common')
  const tools = useAvailableTools(props)
  const setup = useToolSetupItems(props)
  const { selectedToolId, onConversationToolChange, catalogError, onRetryCatalog } = props
  const labels = useMemo(() => {
    const counts = new Map<string, number>()
    for (const tool of tools) counts.set(tool.label, (counts.get(tool.label) ?? 0) + 1)
    return counts
  }, [tools])
  const items: ActionMenuItem[] = tools.map(tool => ({
    id: tool.id,
    label: tool.label,
    description:
      (labels.get(tool.label) ?? 0) > 1 ? unqualifiedExecutionToolId(tool.id) : undefined,
    checked: selectedToolId === tool.id,
    testId: getRuntimeProvider(tool.runtime).modelPolicy.toolOptionTestId(tool.id),
    onSelect: () => onConversationToolChange(tool),
  }))
  if (catalogError && onRetryCatalog) {
    items.push({
      label: t('workbench.conversation_tools_load_failed_retry'),
      icon: RefreshCw,
      testId: 'workbench-conversation-tools-retry',
      onSelect: onRetryCatalog,
    })
  }
  items.push(...setup)
  if (!items.length)
    items.push({
      label: t('workbench.conversation_tools_empty'),
      disabled: true,
      testId: 'workbench-conversation-tools-empty',
    })
  return items
}
