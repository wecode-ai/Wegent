import { getRuntimeProviderForModel, listRuntimeProviders } from '@/providers'
import { formatOperationError } from '@/lib/operation-error'
import { ModelSelector } from '@/components/chat/composer/ModelSelector'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import { getDefaultModelOptions } from '@/lib/model-ui'
import {
  isSelectableSupervisorModel,
  supervisorModelSupportsDeepMode,
} from '@/lib/supervisor-model-selection'
import { cn } from '@/lib/utils'
import type {
  ModelOptions,
  ModelSelectionConfig,
  RuntimeSupervisorMode,
  RuntimeSupervisorReviewMode,
  RuntimeSupervisorReviewTargets,
  RuntimeSupervisorState,
  RuntimeSupervisorSuggestion,
  RuntimeSupervisorTriggerMode,
  UnifiedModel,
} from '@/types/api'
import { useClock } from '@wegent/collaboration/clock'
import { DialogSurface } from '@wegent/collaboration/controls/DialogSurface'
import {
  SelectContent,
  SelectItem,
  SelectRoot,
  SelectTrigger,
} from '@wegent/collaboration/controls/SelectParts'
import { normalizeSelectValue } from '@wegent/collaboration/controls/selectValue'
import { modelSelectionIdentityOptions } from '@wegent/collaboration/controls/runtimeModelSelection'
import { TextField as ControlInput } from '@wegent/collaboration/controls/TextField'
import { Textarea as ControlTextarea } from '@wegent/collaboration/controls/Textarea'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import {
  AlertCircle,
  Check,
  Loader2,
  MessageSquareText,
  PencilLine,
  Play,
  ShieldCheck,
  X,
} from 'lucide-react'
import { memo, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { Tooltip } from '@/components/ui/tooltip'

export interface TaskSupervisorConfig {
  mode: RuntimeSupervisorMode
  instructions: string
  modelSelection: ModelSelectionConfig | null
  intervalSeconds: number
  reviewMode?: RuntimeSupervisorReviewMode
  triggerMode?: RuntimeSupervisorTriggerMode
  reviewTargets?: RuntimeSupervisorReviewTargets | null
  maxAutoCorrectionsPerUserTurn?: number
  dataEgressAcknowledged?: boolean
}

type TaskSupervisorExtraConfig = Pick<
  TaskSupervisorConfig,
  | 'reviewMode'
  | 'triggerMode'
  | 'reviewTargets'
  | 'maxAutoCorrectionsPerUserTurn'
  | 'dataEgressAcknowledged'
>

interface TaskSupervisorControlProps {
  open: boolean
  supervisor?: RuntimeSupervisorState | null
  initialConfig?: TaskSupervisorConfig | null
  defaultModelSelection?: ModelSelectionConfig | null
  defaultIntervalSeconds?: number
  defaultInstructions?: string
  models?: UnifiedModel[]
  onOpenChange: (open: boolean) => void
  onSet: (
    mode: RuntimeSupervisorMode,
    instructions: string,
    modelSelection: ModelSelectionConfig | null,
    intervalSeconds: number,
    extra?: TaskSupervisorExtraConfig
  ) => Promise<RuntimeSupervisorState | null>
  onClear: () => Promise<void>
  onRunNow?: () => Promise<RuntimeSupervisorState | null>
  className?: string
}

export function TaskSupervisorControl({
  open,
  supervisor,
  initialConfig,
  defaultModelSelection,
  defaultIntervalSeconds = 30,
  defaultInstructions = '',
  models = [],
  onOpenChange,
  onSet,
  onClear,
  onRunNow,
  className,
}: TaskSupervisorControlProps) {
  if (!open) return null

  return (
    <TaskSupervisorDialogContent
      key={`${supervisor?.mode ?? initialConfig?.mode ?? 'disabled'}:${supervisor?.modelSelection?.modelName ?? initialConfig?.modelSelection?.modelName ?? defaultModelSelection?.modelName ?? ''}:${supervisor?.intervalSeconds ?? initialConfig?.intervalSeconds ?? defaultIntervalSeconds}`}
      supervisor={supervisor}
      initialConfig={initialConfig}
      defaultModelSelection={defaultModelSelection}
      defaultIntervalSeconds={defaultIntervalSeconds}
      defaultInstructions={defaultInstructions}
      models={models}
      onOpenChange={onOpenChange}
      onSet={onSet}
      onClear={onClear}
      onRunNow={onRunNow}
      className={className}
    />
  )
}

interface TaskSupervisorStatusButtonProps {
  supervisor: RuntimeSupervisorState
  onClick: () => void
  onRunNow?: () => Promise<RuntimeSupervisorState | null>
}

export function TaskSupervisorStatusButton({
  supervisor,
  onClick,
  onRunNow,
}: TaskSupervisorStatusButtonProps) {
  const { t } = useTranslation('common')
  const [runningNow, setRunningNow] = useState(false)
  const [runError, setRunError] = useState<string | null>(null)
  const pendingCount = supervisor.suggestions.filter(
    suggestion => suggestion.status === 'pending'
  ).length
  const latestSuggestionAt = supervisor.suggestions.reduce(
    (latest, suggestion) => Math.max(latest, suggestion.createdAt),
    0
  )
  const latestCheckFoundNoCorrection =
    Boolean(supervisor.lastEvaluatedAt) && latestSuggestionAt < (supervisor.lastEvaluatedAt ?? 0)
  const statusLabel =
    supervisor.status === 'checking'
      ? t('workbench.supervisor_checking')
      : supervisor.status === 'error'
        ? t('workbench.supervisor_error')
        : latestCheckFoundNoCorrection
          ? t('workbench.supervisor_aligned')
          : t('workbench.supervisor_active')
  const triggerMode = supervisor.triggerMode ?? 'interval'
  const isIntervalTrigger = triggerMode === 'interval'
  const nextCheckAt =
    isIntervalTrigger && supervisor.lastEvaluatedAt
      ? supervisor.lastEvaluatedAt + (supervisor.intervalSeconds ?? 60) * 1_000
      : null
  const now = useClock(Boolean(nextCheckAt), { until: nextCheckAt ?? undefined })

  const nextCheckLabel = isIntervalTrigger
    ? nextCheckAt
      ? t('workbench.supervisor_next_check', {
          time: formatCountdown(Math.max(0, nextCheckAt - now)),
        })
      : t('workbench.supervisor_waiting_first_check')
    : triggerMode === 'manual'
      ? t('workbench.supervisor_trigger_manual')
      : t('workbench.supervisor_trigger_on_turn_complete')

  const runNow = async () => {
    if (!onRunNow) return
    setRunningNow(true)
    setRunError(null)
    try {
      await onRunNow()
    } catch (error) {
      setRunError(formatOperationError(error, t('workbench.supervisor_run_now_failed')))
    } finally {
      setRunningNow(false)
    }
  }

  return (
    <div className="w-full">
      <div
        data-testid="task-supervisor-status-row"
        className="flex min-h-11 w-full items-center gap-2"
      >
        <ControlButton
          variant="unstyled"
          type="button"
          data-testid="task-supervisor-toggle-button"
          onClick={onClick}
          className="flex min-w-0 flex-1 items-center gap-3 rounded-md py-2 text-left text-sm text-text-primary hover:bg-hover"
        >
          <Tooltip label={statusLabel ?? ''} onlyWhenTruncated="not-full">
            <span
              data-testid="task-supervisor-status-icon"
              aria-label={statusLabel}
              className="flex h-[18px] w-[18px] shrink-0 items-center justify-center text-text-secondary"
            >
              {supervisor.status === 'error' ? (
                <AlertCircle className="h-[18px] w-[18px] text-warning wework:text-amber-600" />
              ) : supervisor.status === 'checking' ? (
                <Loader2 className="h-[18px] w-[18px] animate-spin" />
              ) : latestCheckFoundNoCorrection ? (
                <Check className="h-[18px] w-[18px] text-success wework:text-green-500" />
              ) : (
                <ShieldCheck className="h-[18px] w-[18px]" />
              )}
            </span>
          </Tooltip>
          <span className="min-w-0 flex-1 truncate">{t('workbench.supervisor_title')}</span>
          <span
            data-testid="task-supervisor-status-next-check"
            className="shrink-0 text-xs text-text-muted"
          >
            {nextCheckLabel}
          </span>
          {pendingCount > 0 && (
            <span className="rounded-full bg-text-primary px-1.5 text-xs text-background">
              {pendingCount}
            </span>
          )}
        </ControlButton>
        {onRunNow && (
          <ControlButton
            variant="unstyled"
            type="button"
            data-testid="task-supervisor-status-run-now-button"
            disabled={runningNow || supervisor.status === 'checking'}
            onClick={() => void runNow()}
            aria-label={t('workbench.supervisor_run_now')}
            className="flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-md text-text-primary hover:bg-hover disabled:cursor-not-allowed disabled:text-text-muted"
          >
            {runningNow ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Play className="h-4 w-4" />
            )}
          </ControlButton>
        )}
      </div>
      {runError && (
        <p className="ml-[30px] text-xs text-destructive wework:text-red-600">{runError}</p>
      )}
    </div>
  )
}

function TaskSupervisorDialogContent({
  supervisor,
  initialConfig,
  defaultModelSelection,
  defaultIntervalSeconds = 30,
  defaultInstructions = '',
  models = [],
  onOpenChange,
  onSet,
  onClear,
  onRunNow,
  className,
}: Omit<TaskSupervisorControlProps, 'open'>) {
  const { t } = useTranslation('common')
  const configuredModelSelection: ModelSelectionConfig | null | undefined =
    supervisor?.modelSelection ?? initialConfig?.modelSelection ?? defaultModelSelection
  const { selectableModels, configuredModel, modelsByKey } = useMemo(() => {
    const selectableModels = models.filter(isSelectableSupervisorModel)
    const configured = models.find(model => modelMatchesSelection(model, configuredModelSelection))
    const configuredModel = configured
      ? isSelectableSupervisorModel(configured)
        ? configured
        : undefined
      : cloudModelFromSelection(configuredModelSelection)
    if (!configured && configuredModel) selectableModels.unshift(configuredModel)
    return {
      selectableModels,
      configuredModel,
      modelsByKey: new Map(selectableModels.map(model => [modelSelectionKey(model), model])),
    }
  }, [models, configuredModelSelection])
  const [mode, setMode] = useState<RuntimeSupervisorMode>(
    supervisor?.mode ?? initialConfig?.mode ?? 'auto'
  )
  const [instructions, setInstructions] = useState(
    supervisor?.instructions ?? initialConfig?.instructions ?? defaultInstructions
  )
  const [selectedModelKey, setSelectedModelKey] = useState<string | null>(null)
  const selectedModel = selectedModelKey
    ? (modelsByKey.get(selectedModelKey) ?? null)
    : ((configuredModelSelection ? configuredModel : selectableModels[0]) ?? null)
  const [selectedModelOptions, setSelectedModelOptions] = useState<ModelOptions>(
    configuredModelSelection?.options ?? getDefaultModelOptions(selectedModel)
  )
  const modelKey = modelSelectionKey(selectedModel ?? undefined)
  const supportsDeepMode = supervisorModelSupportsDeepMode(selectedModel)
  const [triggerMode, setTriggerMode] = useState<RuntimeSupervisorTriggerMode>(
    supervisor?.triggerMode ?? initialConfig?.triggerMode ?? 'interval'
  )
  const [reviewMode, setReviewMode] = useState<RuntimeSupervisorReviewMode>(
    supervisor?.reviewMode ?? initialConfig?.reviewMode ?? 'fast'
  )
  const [intervalSeconds, setIntervalSeconds] = useState(() => {
    const initial =
      supervisor?.intervalSeconds ?? initialConfig?.intervalSeconds ?? defaultIntervalSeconds
    const initialTrigger = supervisor?.triggerMode ?? initialConfig?.triggerMode ?? 'interval'
    return initialTrigger === 'interval' && initial < 60 ? 60 : initial
  })
  const [maxAutoCorrections, setMaxAutoCorrections] = useState<number>(
    supervisor?.maxAutoCorrectionsPerUserTurn ?? initialConfig?.maxAutoCorrectionsPerUserTurn ?? 3
  )
  const [targetPathsText, setTargetPathsText] = useState<string>(() =>
    (supervisor?.reviewTargets?.filePaths ?? initialConfig?.reviewTargets?.filePaths ?? []).join(
      ', '
    )
  )
  const [targetCommitRange, setTargetCommitRange] = useState<string>(
    supervisor?.reviewTargets?.commitRange ?? initialConfig?.reviewTargets?.commitRange ?? ''
  )
  const effectiveReviewMode: RuntimeSupervisorReviewMode =
    triggerMode === 'interval' || !supportsDeepMode ? 'fast' : reviewMode
  const effectiveIntervalSeconds =
    triggerMode === 'interval' && intervalSeconds < 60 ? 60 : intervalSeconds
  const [saving, setSaving] = useState(false)
  const [runningNow, setRunningNow] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const lastCheckedAt = supervisor?.lastEvaluatedAt
    ? formatCheckTime(supervisor.lastEvaluatedAt)
    : null
  const nextCheckAt =
    supervisor?.lastEvaluatedAt && triggerMode === 'interval'
      ? formatCheckTime(
          supervisor.lastEvaluatedAt +
            (supervisor.intervalSeconds ?? effectiveIntervalSeconds) * 1_000
        )
      : null

  const save = async () => {
    if (!selectedModel) return
    setSaving(true)
    setError(null)
    try {
      const { codexProviderName, codexProviderType } = selectedModel.config ?? {}
      const runtimeProviderId = getRuntimeProviderForModel(selectedModel)?.id
      const modelSelection = {
        modelName: selectedModel.name,
        modelType: selectedModel.type,
        options: {
          ...selectedModelOptions,
          ...modelSelectionIdentityOptions(selectedModel, selectedModelOptions),
          ...(runtimeProviderId === 'claude_code' ? { runnerModelRuntime: 'claude_code' } : {}),
          ...(typeof codexProviderName === 'string' ? { codexProviderName } : {}),
          ...(typeof codexProviderType === 'string' ? { codexProviderType } : {}),
        },
      }
      const parsedPaths = targetPathsText
        .split(/[\n,]/)
        .map(item => item.trim())
        .filter(Boolean)
      const trimmedRange = targetCommitRange.trim()
      const reviewTargets: RuntimeSupervisorReviewTargets | null =
        parsedPaths.length > 0 || trimmedRange
          ? {
              ...(parsedPaths.length > 0 ? { filePaths: parsedPaths } : {}),
              ...(trimmedRange ? { commitRange: trimmedRange } : {}),
            }
          : null
      await onSet(mode, instructions, modelSelection, effectiveIntervalSeconds, {
        reviewMode: effectiveReviewMode,
        triggerMode,
        reviewTargets,
        maxAutoCorrectionsPerUserTurn: Math.min(10, Math.max(1, Math.round(maxAutoCorrections))),
        dataEgressAcknowledged: true,
      })
      onOpenChange(false)
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : String(saveError))
    } finally {
      setSaving(false)
    }
  }

  const disable = async () => {
    setSaving(true)
    setError(null)
    try {
      await onClear()
      onOpenChange(false)
    } catch (clearError) {
      setError(clearError instanceof Error ? clearError.message : String(clearError))
    } finally {
      setSaving(false)
    }
  }

  const runNow = async () => {
    if (!onRunNow) return
    setRunningNow(true)
    setError(null)
    try {
      await onRunNow()
    } catch (runError) {
      setError(
        runError instanceof Error ? runError.message : t('workbench.supervisor_run_now_failed')
      )
    } finally {
      setRunningNow(false)
    }
  }

  return createPortal(
    <div
      data-testid="task-supervisor-dialog-overlay"
      className="fixed inset-0 z-modal flex items-center justify-center bg-black/20 px-4"
      onMouseDown={event => {
        if (event.target === event.currentTarget && !saving && !runningNow) {
          onOpenChange(false)
        }
      }}
    >
      <DialogSurface
        onClose={() => {
          if (!saving && !runningNow) onOpenChange(false)
        }}
        render={
          <div
            aria-labelledby="task-supervisor-dialog-title"
            className={cn(
              'max-h-[calc(100vh-2rem)] w-full max-w-[420px] overflow-y-auto rounded-2xl border border-border/80 bg-background p-5 text-text-primary shadow-xl',
              className
            )}
          />
        }
      >
        <div className="mb-4 flex items-start justify-between gap-4">
          <div className="min-w-0">
            <h2 id="task-supervisor-dialog-title" className="text-sm font-medium text-text-primary">
              {t('workbench.supervisor_title')}
            </h2>
            <p className="mt-1 text-xs leading-5 text-text-muted">
              {t('workbench.supervisor_description')}
            </p>
          </div>
          <ControlButton
            variant="unstyled"
            type="button"
            data-testid="task-supervisor-close-button"
            autoFocus
            disabled={saving || runningNow}
            onClick={() => onOpenChange(false)}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-text-muted hover:bg-muted hover:text-text-primary disabled:opacity-40"
            aria-label={t('common.close', '关闭')}
          >
            <X className="h-4 w-4" />
          </ControlButton>
        </div>

        {supervisor && (
          <div
            data-testid="task-supervisor-status"
            className="mb-3 flex items-center justify-between gap-3 rounded-lg bg-surface px-3 py-2 text-xs leading-5 text-text-secondary"
          >
            <div className="min-w-0">
              <p>
                {supervisor.status === 'checking'
                  ? t('workbench.supervisor_checking_detail')
                  : lastCheckedAt
                    ? t('workbench.supervisor_last_checked', { time: lastCheckedAt })
                    : t('workbench.supervisor_waiting_first_check')}
              </p>
              {supervisor.status !== 'checking' && nextCheckAt && (
                <p data-testid="task-supervisor-next-check" className="text-text-muted">
                  {t('workbench.supervisor_next_check', { time: nextCheckAt })}
                </p>
              )}
            </div>
            {onRunNow && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                data-testid="task-supervisor-run-now-button"
                disabled={saving || runningNow || supervisor.status === 'checking'}
                onClick={runNow}
                className="shrink-0"
              >
                {runningNow && <Loader2 className="animate-spin" />}
                {t('workbench.supervisor_run_now')}
              </Button>
            )}
          </div>
        )}

        <div data-testid="task-supervisor-panel" className="w-full">
          <label className="block text-xs font-medium text-text-secondary">
            {t('workbench.supervisor_mode')}
          </label>
          <div className="mt-1 grid grid-cols-2 gap-1">
            {(['suggest', 'auto'] as const).map(option => (
              <ControlButton
                variant="unstyled"
                key={option}
                type="button"
                data-testid={`task-supervisor-mode-${option}`}
                className={cn(
                  'rounded-md border px-2 py-1.5 text-xs',
                  mode === option
                    ? 'border-text-primary bg-text-primary text-background'
                    : 'border-border bg-background text-text-secondary hover:bg-surface'
                )}
                onClick={() => setMode(option)}
              >
                {t(`workbench.supervisor_mode_${option}`)}
              </ControlButton>
            ))}
          </div>

          <div className="mt-3 grid grid-cols-2 gap-2">
            <label className="block text-xs font-medium text-text-secondary">
              {t('workbench.supervisor_model')}
              <div
                data-testid="task-supervisor-model"
                data-value={modelKey}
                className="mt-1 min-w-0"
              >
                <ModelSelector
                  models={selectableModels}
                  selectedModel={selectedModel}
                  selectedModelOptions={selectedModelOptions}
                  disabled={saving || runningNow || selectableModels.length === 0}
                  onSelectModel={model => {
                    if (!model) return false
                    setSelectedModelKey(modelSelectionKey(model))
                    setSelectedModelOptions(getDefaultModelOptions(model))
                    return true
                  }}
                  onSelectModelAndOptions={(model, options) => {
                    setSelectedModelKey(modelSelectionKey(model))
                    setSelectedModelOptions(options)
                  }}
                  onSelectModelOption={(optionId, value) =>
                    setSelectedModelOptions(current => ({ ...current, [optionId]: value }))
                  }
                  menuPlacement="below"
                  buttonClassName="!w-full rounded-md border border-border bg-background px-2 hover:bg-surface"
                  menuClassName="w-72"
                />
              </div>
              {!selectedModel && (
                <span className="mt-1 block font-normal text-text-muted">
                  {t('workbench.supervisor_model_unavailable')}
                </span>
              )}
            </label>
            <label className="block text-xs font-medium text-text-secondary">
              {t('workbench.supervisor_trigger_mode')}
              <SelectRoot
                value={triggerMode}
                onValueChange={selectedValue => {
                  if (
                    selectedValue === 'on_turn_complete' ||
                    selectedValue === 'interval' ||
                    selectedValue === 'manual'
                  ) {
                    setTriggerMode(selectedValue)
                    if (selectedValue === 'interval') {
                      setReviewMode('fast')
                      setIntervalSeconds(prev => (prev < 60 ? 60 : prev))
                    }
                  }
                }}
              >
                <SelectTrigger
                  density="compact"
                  data-testid="task-supervisor-trigger-mode"
                  className="mt-1 w-full"
                />
                <SelectContent>
                  <SelectItem value="on_turn_complete">
                    {t('workbench.supervisor_trigger_on_turn_complete')}
                  </SelectItem>
                  <SelectItem value="interval">
                    {t('workbench.supervisor_trigger_interval')}
                  </SelectItem>
                  <SelectItem value="manual">{t('workbench.supervisor_trigger_manual')}</SelectItem>
                </SelectContent>
              </SelectRoot>
            </label>
          </div>

          {triggerMode === 'interval' && (
            <label className="mt-3 block text-xs font-medium text-text-secondary">
              {t('workbench.supervisor_frequency')}
              <SelectRoot
                value={normalizeSelectValue(effectiveIntervalSeconds)}
                onValueChange={selectedValue => {
                  if (selectedValue !== null) return setIntervalSeconds(Number(selectedValue))
                }}
              >
                <SelectTrigger
                  density="compact"
                  data-testid="task-supervisor-frequency"
                  className="mt-1 w-full"
                />
                <SelectContent>
                  {[60, 300].map(seconds => (
                    <SelectItem key={seconds} value={String(seconds)}>
                      {t(`workbench.supervisor_frequency_${seconds}`)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </SelectRoot>
            </label>
          )}

          <div className="mt-3">
            <label className="block text-xs font-medium text-text-secondary">
              {t('workbench.supervisor_review_mode')}
            </label>
            <div className="mt-1 grid grid-cols-2 gap-1">
              {(['fast', 'deep'] as const).map(option => {
                const disabled = option === 'deep' && !supportsDeepMode
                return (
                  <ControlButton
                    variant="unstyled"
                    key={option}
                    type="button"
                    disabled={disabled}
                    data-testid={`task-supervisor-review-mode-${option}`}
                    className={cn(
                      'rounded-md border px-2 py-1.5 text-xs disabled:cursor-not-allowed disabled:opacity-45',
                      effectiveReviewMode === option
                        ? 'border-text-primary bg-text-primary text-background'
                        : 'border-border bg-background text-text-secondary hover:bg-surface'
                    )}
                    onClick={() => {
                      setReviewMode(option)
                      if (option === 'deep' && triggerMode === 'interval') {
                        setTriggerMode('on_turn_complete')
                      }
                    }}
                  >
                    {t(`workbench.supervisor_review_mode_${option}`)}
                  </ControlButton>
                )
              })}
            </div>
            <p className="mt-1 text-xs leading-4 text-text-muted">
              {effectiveReviewMode === 'deep'
                ? t('workbench.supervisor_review_mode_deep_hint')
                : !supportsDeepMode
                  ? t('workbench.supervisor_review_mode_deep_requires_cli')
                  : t('workbench.supervisor_review_mode_fast_hint')}
            </p>
          </div>

          {mode === 'auto' && (
            <label className="mt-3 block text-xs font-medium text-text-secondary">
              {t('workbench.supervisor_max_auto_corrections')}
              <SelectRoot
                value={String(maxAutoCorrections)}
                onValueChange={selectedValue => {
                  if (selectedValue !== null) setMaxAutoCorrections(Number(selectedValue))
                }}
              >
                <SelectTrigger
                  density="compact"
                  data-testid="task-supervisor-max-auto-corrections"
                  className="mt-1 w-full"
                />
                <SelectContent>
                  {[1, 2, 3, 5, 10].map(cap => (
                    <SelectItem key={cap} value={String(cap)}>
                      {t('workbench.supervisor_max_auto_corrections_option', { count: cap })}
                    </SelectItem>
                  ))}
                </SelectContent>
              </SelectRoot>
            </label>
          )}

          <div className="mt-3 grid grid-cols-2 gap-2">
            <label className="block text-xs font-medium text-text-secondary">
              {t('workbench.supervisor_focus_paths')}
              <ControlInput
                type="text"
                density="compact"
                data-testid="task-supervisor-focus-paths"
                value={targetPathsText}
                onChange={event => setTargetPathsText(event.target.value)}
                placeholder={t('workbench.supervisor_focus_paths_placeholder')}
                className="mt-1 w-full rounded-md border border-border bg-background px-2 py-1.5 text-xs text-text-primary outline-none placeholder:text-text-muted keyboard:focus:border-primary"
              />
            </label>
            <label className="block text-xs font-medium text-text-secondary">
              {t('workbench.supervisor_commit_range')}
              <ControlInput
                type="text"
                density="compact"
                data-testid="task-supervisor-commit-range"
                value={targetCommitRange}
                onChange={event => setTargetCommitRange(event.target.value)}
                placeholder="HEAD~1..HEAD"
                className="mt-1 w-full rounded-md border border-border bg-background px-2 py-1.5 text-xs text-text-primary outline-none placeholder:text-text-muted keyboard:focus:border-primary"
              />
            </label>
          </div>

          <label
            className="mt-3 block text-xs font-medium text-text-secondary"
            htmlFor="task-supervisor-instructions"
          >
            {t('workbench.supervisor_instructions')}
          </label>
          <ControlTextarea
            id="task-supervisor-instructions"
            data-testid="task-supervisor-instructions"
            value={instructions}
            onChange={event => setInstructions(event.target.value)}
            placeholder={t('workbench.supervisor_instructions_placeholder')}
            className="mt-1 min-h-24 w-full resize-y rounded-md border border-border bg-background px-2.5 py-2 text-sm text-text-primary outline-none placeholder:text-text-muted keyboard:focus:border-primary"
          />

          <p
            data-testid="task-supervisor-egress-notice"
            className="mt-2 rounded-md bg-surface px-2.5 py-1.5 text-xs leading-4 text-text-muted"
          >
            {t('workbench.supervisor_egress_notice')}
          </p>

          {supervisor?.lastError && (
            <p className="mt-2 text-xs text-warning wework:text-amber-700">
              {supervisor.lastError}
            </p>
          )}
          {error && <p className="mt-2 text-xs text-destructive wework:text-red-600">{error}</p>}

          <div className="mt-3 flex items-center justify-between gap-2">
            {supervisor || initialConfig ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                data-testid="task-supervisor-disable-button"
                disabled={saving || runningNow}
                onClick={disable}
              >
                {t('workbench.supervisor_disable')}
              </Button>
            ) : (
              <span />
            )}
            <Button
              type="button"
              variant="primary"
              size="sm"
              data-testid="task-supervisor-save-button"
              disabled={saving || runningNow || !modelKey}
              onClick={save}
            >
              {saving && <Loader2 className="animate-spin" />}
              {t('workbench.supervisor_save')}
            </Button>
          </div>
        </div>
      </DialogSurface>
    </div>,
    document.body
  )
}

function modelSelectionKey(model: UnifiedModel | undefined): string {
  if (!model) return ''
  let runtimeProviderId: string | undefined
  for (const provider of listRuntimeProviders()) {
    runtimeProviderId = provider.modelPolicy.resolveModelProviderId?.(model)
    if (runtimeProviderId) break
  }
  if (model.type === 'runtime' && runtimeProviderId) {
    return JSON.stringify([model.type, model.name, runtimeProviderId])
  }
  return [
    model.type,
    model.name,
    model.namespace ?? '',
    model.resourceUserId === undefined ? '' : String(model.resourceUserId),
  ].join(':')
}

function modelMatchesSelection(
  model: UnifiedModel,
  selection: ModelSelectionConfig | null | undefined
): boolean {
  if (!selection || model.name !== selection.modelName) return false
  if (selection.modelType && model.type !== selection.modelType) return false
  let selectionProviderId: string | undefined
  let modelProviderId: string | undefined
  for (const provider of listRuntimeProviders()) {
    selectionProviderId ??= provider.modelPolicy.resolveOptionProviderId?.(selection.options)
    modelProviderId ??= provider.modelPolicy.resolveModelProviderId?.(model)
  }
  if (selectionProviderId && modelProviderId !== selectionProviderId) return false
  const namespace = selection.options?.weworkCloudModelNamespace
  if (namespace && model.namespace !== namespace) return false
  const resourceUserId = selection.options?.weworkCloudModelResourceUserId
  return !resourceUserId || String(model.resourceUserId) === resourceUserId
}

function cloudModelFromSelection(
  selection: ModelSelectionConfig | null | undefined
): UnifiedModel | undefined {
  if (!selection?.modelName || !selection.modelType || selection.modelType === 'runtime')
    return undefined
  const namespace = selection.options?.weworkCloudModelNamespace
  const resourceUserIdValue = selection.options?.weworkCloudModelResourceUserId
  const resourceUserId = resourceUserIdValue === undefined ? undefined : Number(resourceUserIdValue)
  if (
    !namespace?.trim() ||
    resourceUserId === undefined ||
    !Number.isSafeInteger(resourceUserId) ||
    resourceUserId < 0
  ) {
    return undefined
  }
  return {
    name: selection.modelName,
    type: selection.modelType,
    namespace,
    resourceUserId,
  }
}

function formatCheckTime(timestamp: number): string {
  return new Date(timestamp).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
}

function formatCountdown(durationMs: number): string {
  const totalSeconds = Math.ceil(durationMs / 1_000)
  const hours = Math.floor(totalSeconds / 3_600)
  const minutes = Math.floor((totalSeconds % 3_600) / 60)
  const seconds = totalSeconds % 60
  const parts = [minutes, seconds]
  if (hours > 0) parts.unshift(hours)
  return parts.map(part => String(part).padStart(2, '0')).join(':')
}

interface SupervisorSuggestionCardsProps {
  suggestions: RuntimeSupervisorSuggestion[]
  onAccept: (suggestion: RuntimeSupervisorSuggestion) => Promise<void>
  onDismiss: (suggestion: RuntimeSupervisorSuggestion) => Promise<void>
  onFillDraft?: (suggestion: RuntimeSupervisorSuggestion) => void
}

export const SupervisorSuggestionCards = memo(function SupervisorSuggestionCards({
  suggestions,
  onAccept,
  onDismiss,
  onFillDraft,
}: SupervisorSuggestionCardsProps) {
  const visible = useMemo(
    () => suggestions.filter(suggestion => suggestion.status === 'pending').slice(-2),
    [suggestions]
  )
  if (visible.length === 0) return null
  return (
    <div data-testid="task-supervisor-suggestions" className="mb-2 space-y-2">
      {visible.map(suggestion => (
        <SupervisorSuggestionCard
          key={suggestion.id}
          suggestion={suggestion}
          onAccept={onAccept}
          onDismiss={onDismiss}
          onFillDraft={onFillDraft}
        />
      ))}
    </div>
  )
})

function SupervisorSuggestionCard({
  suggestion,
  onAccept,
  onDismiss,
  onFillDraft,
}: Omit<SupervisorSuggestionCardsProps, 'suggestions'> & {
  suggestion: RuntimeSupervisorSuggestion
}) {
  const { t } = useTranslation('common')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const resolve = async (action: SupervisorSuggestionCardsProps['onAccept']) => {
    setBusy(true)
    setError(null)
    try {
      await action(suggestion)
    } catch (cause) {
      setError(formatOperationError(cause, t('workbench.supervisor_resolve_failed')))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div
      data-testid="task-supervisor-suggestion"
      className="rounded-lg border border-border/80 bg-surface px-3 py-2.5 shadow-sm"
    >
      <div className="flex items-start gap-2">
        <MessageSquareText className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
        <div className="min-w-0 flex-1">
          <div className="text-xs font-medium text-text-secondary">
            {t('workbench.supervisor_suggestion')}
          </div>
          <p className="mt-1 whitespace-pre-wrap text-sm leading-5 text-text-primary">
            {suggestion.message}
          </p>
          {suggestion.rationale && (
            <p className="mt-1 text-xs leading-5 text-text-muted">{suggestion.rationale}</p>
          )}
        </div>
      </div>
      {error && (
        <p
          role="alert"
          data-testid="task-supervisor-suggestion-error"
          className="mt-1 text-xs text-destructive"
        >
          {error}
        </p>
      )}
      <div className="mt-2 flex justify-end gap-1">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="task-supervisor-dismiss-suggestion"
          disabled={busy}
          onClick={() => void resolve(onDismiss)}
        >
          <X />
          {t('workbench.supervisor_dismiss')}
        </Button>
        {onFillDraft && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="task-supervisor-fill-draft-suggestion"
            disabled={busy}
            onClick={() => onFillDraft(suggestion)}
          >
            <PencilLine />
            {t('workbench.supervisor_fill_draft')}
          </Button>
        )}
        <Button
          type="button"
          variant="primary"
          size="sm"
          data-testid="task-supervisor-accept-suggestion"
          disabled={busy}
          onClick={() => void resolve(onAccept)}
        >
          <Check />
          {t('workbench.supervisor_send_correction')}
        </Button>
      </div>
    </div>
  )
}
