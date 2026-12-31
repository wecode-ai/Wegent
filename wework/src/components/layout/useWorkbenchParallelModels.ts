import { useCallback, useMemo, useState } from 'react'
import {
  RUNTIME_COMMAND_APPROVAL_OPTION,
  RUNTIME_PERMISSION_MODE_OPTION,
  restrictedRuntimePermissionModes,
  runtimeCommandApprovalMode,
  runtimePermissionMode,
  supportedRuntimeCommandApprovals,
} from '@wegent/chat-core/runtime-permission'
import { getDefaultModelOptions, inferModelFamily, MODEL_SELECTION_OPTION } from '@/lib/model-ui'
import type { ChatSubmitOptions, ProjectChatControls } from '@/components/chat/ChatInput'
import {
  inferRuntimeName,
  type ConversationExecutionTool,
} from '@/features/workbench/runtimeModelSelection'
import { toSelectionConfig } from '@/features/workbench/workbenchModelSelection'
import { useTranslation } from '@/hooks/useTranslation'
import type { ModelOptions, UnifiedModel } from '@/types/api'
import type { RuntimePaneSendOptions } from './workbenchPaneSessionTypes'
import {
  MAX_PARALLEL_TASKS,
  readTaskTargets,
  rememberTaskTargets,
  resolveTarget,
  sameTarget,
  taskTarget,
  type TaskTarget,
  type ToolIndex,
} from './parallelTaskTargets'

interface ParallelDraft {
  scope: string
  items: readonly TaskTarget[]
  missingPrimary?: boolean
}

export interface ParallelTasks {
  items: readonly TaskTarget[]
  tools: ToolIndex
  needsPrimary: boolean
  count: number
  onEnter(): void
  setItem(index: number, target: TaskTarget): void
  remove(index: number): void
  exit(): void
}

type ParallelChat = Pick<
  ProjectChatControls,
  'selectedModel' | 'selectedModelOptions' | 'permissionControls'
>
type Tool = ConversationExecutionTool
type ParallelLaunches = NonNullable<RuntimePaneSendOptions['parallelModels']>

function launchOptions(
  model: UnifiedModel,
  chat: ParallelChat,
  primary: boolean
): ModelOptions | undefined {
  const permission =
    chat.permissionControls?.value ?? runtimePermissionMode(chat.selectedModelOptions)
  if (restrictedRuntimePermissionModes(model)?.includes(permission) === false) return
  const approvals = supportedRuntimeCommandApprovals(model)
  const requested =
    chat.permissionControls?.commandApproval ??
    runtimeCommandApprovalMode(chat.selectedModelOptions)
  const approval = !approvals || approvals.includes(requested) ? requested : 'manual'
  if (approvals?.length && !approvals.includes(approval)) return
  const { collaborationMode } = chat.selectedModelOptions
  const keepModelOptions =
    primary &&
    chat.selectedModel &&
    inferModelFamily(chat.selectedModel) === inferModelFamily(model)
  return {
    ...(keepModelOptions ? chat.selectedModelOptions : getDefaultModelOptions(model)),
    [RUNTIME_PERMISSION_MODE_OPTION]: permission,
    [RUNTIME_COMMAND_APPROVAL_OPTION]: approval,
    ...(collaborationMode ? { collaborationMode } : {}),
    [MODEL_SELECTION_OPTION]: 'model',
  }
}

export function useWorkbenchParallelModels({
  enabled,
  projectChat,
  tools,
  selectedToolId,
  scopeKey,
  ownershipKey,
  deviceId,
  chooseTool,
  submit,
  setError,
}: {
  enabled: boolean
  projectChat: ParallelChat
  tools: ToolIndex
  selectedToolId?: string
  scopeKey: string
  ownershipKey: string
  deviceId?: string | null
  chooseTool(tool: Tool, model: UnifiedModel, options: ModelOptions): void | false
  submit: (
    value?: string,
    options?: ChatSubmitOptions & Pick<RuntimePaneSendOptions, 'parallelModels'>
  ) => Promise<boolean | undefined>
  setError: (message: string) => void
}) {
  const { t } = useTranslation('common')
  const storageKey = useMemo(
    () => 'wework.parallelTasks.' + JSON.stringify([ownershipKey, deviceId ?? null]),
    [ownershipKey, deviceId]
  )
  const scope = storageKey + '/' + scopeKey
  const [draft, setDraft] = useState<ParallelDraft>()
  if (draft && draft.scope !== scope) setDraft(undefined)
  const active = draft?.scope === scope ? draft : undefined
  const primary = enabled && selectedToolId ? tools.get(selectedToolId) : undefined
  const selectedModel = projectChat.selectedModel

  // List edits are already saved. Settings can independently change the first row.
  const rememberPrimaryChange = useCallback(
    (items: readonly TaskTarget[]) => {
      if (active && items.length > 1 && !sameTarget(active.items[0], items[0]))
        rememberTaskTargets(storageKey, items)
    },
    [active, storageKey]
  )

  const tasks = useMemo<ParallelTasks | undefined>(() => {
    if (!primary || !selectedModel) return
    const current = taskTarget(primary, selectedModel)
    const needsPrimary = !!active?.missingPrimary && !sameTarget(active.items[0], current)
    const main = needsPrimary ? active.items[0] : current
    const items = active ? active.items.slice() : [main]
    // Promoting an existing target from primary settings exchanges the two rows.
    const promoted = items.findIndex(item => sameTarget(main, item))
    if (promoted > 0) items[promoted] = items[0]
    items[0] = main
    const choosePrimary = (target: TaskTarget, model: UnifiedModel) => {
      const options = launchOptions(model, projectChat, true)
      if (!options) {
        setError(
          target.toolLabel +
            ' · ' +
            target.modelLabel +
            ' · ' +
            t('workbench.permission_mode_choose_supported')
        )
        return false
      }
      return chooseTool(tools.get(target.toolId)!, model, options) !== false
    }
    const update = (next: TaskTarget[], missingPrimary = needsPrimary) => {
      rememberTaskTargets(storageKey, next)
      setDraft({ scope, items: next, missingPrimary })
    }
    return {
      count: items.length - 1,
      onEnter() {
        if (active) {
          if (!sameTarget(active.items[0], main) || Boolean(active.missingPrimary) !== needsPrimary)
            update(items)
          return
        }
        const saved = readTaskTargets(storageKey)
        if (!saved) return setDraft({ scope, items })
        const model = resolveTarget(tools, saved[0])
        const ready = model && (sameTarget(current, saved[0]) || choosePrimary(saved[0], model))
        setDraft({ scope, items: saved, missingPrimary: !ready })
      },
      tools,
      items,
      needsPrimary,
      setItem(index, target) {
        const model = resolveTarget(tools, target)
        if (
          !model ||
          index < 0 ||
          index >= MAX_PARALLEL_TASKS ||
          index > items.length ||
          items.some((item, i) => i !== index && sameTarget(item, target))
        )
          return
        const next = items.slice()
        next[index] = target
        if (!index && !choosePrimary(target, model)) return
        update(next, index !== 0 && needsPrimary)
      },
      remove(index) {
        if (index > 0) update(items.filter((_, i) => i !== index))
      },
      exit() {
        rememberPrimaryChange(items)
        setDraft(undefined)
      },
    }
  }, [
    active,
    primary,
    rememberPrimaryChange,
    selectedModel,
    tools,
    storageKey,
    scope,
    chooseTool,
    projectChat,
    setError,
    t,
  ])

  const submitSelected = async (value?: string, options?: ChatSubmitOptions) => {
    const items = tasks?.items
    if (!items || (items.length === 1 && !tasks?.needsPrimary)) return submit(value, options)
    const parallelModels: ParallelLaunches[number][] = []
    for (const [i, target] of items.entries()) {
      const model = resolveTarget(tools, target)
      const label = target.toolLabel + ' · ' + target.modelLabel
      if (!model) {
        setError(t('workbench.parallel_model_unavailable', { model: label }))
        return false
      }
      const launch = launchOptions(model, projectChat, !i)
      if (!launch) {
        setError(label + ' · ' + t('workbench.permission_mode_choose_supported'))
        return false
      }
      if (!i) {
        if (!tasks?.needsPrimary) continue
        setError(t('workbench.parallel_model_unavailable', { model: label }))
        return false
      }
      parallelModels.push({
        label,
        runtime: inferRuntimeName(model),
        selection: toSelectionConfig(model, launch),
      })
    }
    rememberPrimaryChange(items)
    const accepted = await submit(value, { ...options, parallelModels })
    if (accepted) setDraft(current => (current === active ? undefined : current))
    return accepted
  }
  return { submit: submitSelected, tasks }
}
