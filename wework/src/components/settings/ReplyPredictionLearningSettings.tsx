import { memo, useCallback, useContext, useMemo, useState, useSyncExternalStore } from 'react'
import { ArrowRight, ChevronDown, ChevronRight, RotateCw } from 'lucide-react'
import { createAsyncResource, subscribeIdleResource } from '@wegent/chat-core/async-resource'
import { Button } from '@wegent/collaboration/markdown/Button'
import { TextField } from '@wegent/collaboration/controls/TextField'
import { Textarea } from '@wegent/collaboration/controls/Textarea'
import { ModelSelector } from '@/components/chat/composer/ModelSelector'
import {
  selectedModelExecutionFields,
  supportsLocalTextGeneration,
} from '@/features/workbench/runtimeModelSelection'
import { WorkbenchContext } from '@/features/workbench/useWorkbench'
import type {
  ReplyPredictionLearningApi,
  ReplyPredictionLearningModelConfig,
  ReplyPredictionLearningReport,
  ReplyPredictionLearningSavePatch,
} from '@/features/workbench/workbenchServices'
import type { UnifiedModel } from '@/types/api'
import { useTranslation } from '@/hooks/useTranslation'
import { SettingsSegmentedControl, SettingsSwitch } from './settings-ui'

const DEFAULT_MODEL_VALUE = 'default-model'
const EMPTY_MODEL_OPTIONS: Record<string, string> = {}
const PRESET_INTERVALS = [6, 24, 72] as const
const MIN_INTERVAL_HOURS = 1
const MAX_INTERVAL_HOURS = 720
const CUSTOM_INTERVAL_VALUE = 'custom'

function isPresetInterval(hours: number): hours is (typeof PRESET_INTERVALS)[number] {
  return PRESET_INTERVALS.some(preset => preset === hours)
}

export function ReplyPredictionLearningSettings({ disabled = false }: { disabled?: boolean }) {
  const workbench = useContext(WorkbenchContext)
  const learningApi = workbench?.services?.replyPredictionApi?.learning
  const availableModels = workbench?.projectChat?.models
  if (!learningApi) return null
  return (
    <ReplyPredictionLearningBody
      learningApi={learningApi}
      availableModels={availableModels}
      disabled={disabled}
    />
  )
}

const ReplyPredictionLearningBody = memo(function ReplyPredictionLearningBody({
  learningApi,
  availableModels,
  disabled,
}: {
  learningApi: ReplyPredictionLearningApi
  availableModels?: UnifiedModel[]
  disabled: boolean
}) {
  const { t, i18n } = useTranslation('common')
  const [resource] = useState(() =>
    createAsyncResource('settings/reply-prediction-learning', () => learningApi.get(), {
      refreshOnSubscribe: true,
    })
  )
  const snapshot = useSyncExternalStore(
    learningApi ? resource.subscribe : subscribeIdleResource,
    resource.getSnapshot,
    resource.getSnapshot
  )
  const [overrideReport, setOverrideReport] = useState<ReplyPredictionLearningReport | null>(null)
  const report = overrideReport ?? snapshot.data ?? null
  const initialLoadFailed = !report && snapshot.status === 'error'
  const loading = !report && !initialLoadFailed
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [reportOpen, setReportOpen] = useState(false)

  const [customIntervalMode, setCustomIntervalMode] = useState(false)
  const [customIntervalDraft, setCustomIntervalDraft] = useState<string | null>(null)
  const [customDraft, setCustomDraft] = useState<string | null>(null)
  const [profileDraft, setProfileDraft] = useState<string | null>(null)

  const enabled = report?.settings.enabled === true
  const intervalHours = report?.settings.intervalHours ?? 6
  const showCustomInterval = customIntervalMode || !isPresetInterval(intervalHours)
  const intervalModeValue = showCustomInterval ? CUSTOM_INTERVAL_VALUE : String(intervalHours)
  const customIntervalText = customIntervalDraft ?? String(intervalHours)

  const savedModel = report?.settings.model ?? null
  const savedCustom = report?.profile.customInstructions ?? ''
  const savedProfile = report?.profile.content ?? ''
  const customValue = customDraft ?? savedCustom
  const profileValue = profileDraft ?? savedProfile
  const customDirty = customDraft !== null && customDraft.trim() !== savedCustom.trim()
  const profileDirty = profileDraft !== null && profileDraft.trim() !== savedProfile.trim()

  const learningModels = useMemo(
    () => availableModels?.filter(supportsLocalTextGeneration) ?? [],
    [availableModels]
  )
  const selectedModel = useMemo(
    () =>
      savedModel
        ? (learningModels.find(
            item =>
              item.name === savedModel.modelName &&
              (!savedModel.modelType || item.type === savedModel.modelType)
          ) ?? null)
        : null,
    [learningModels, savedModel]
  )
  const modelKey = selectedModel
    ? `${selectedModel.type}:${selectedModel.name}`
    : savedModel
      ? `${savedModel.modelType ?? 'runtime'}:${savedModel.modelName}`
      : DEFAULT_MODEL_VALUE

  const applyReport = useCallback(
    (
      next: ReplyPredictionLearningReport,
      clearDrafts?: { custom?: boolean; profile?: boolean; interval?: boolean }
    ) => {
      setOverrideReport(next)
      if (clearDrafts?.custom) setCustomDraft(null)
      if (clearDrafts?.profile) setProfileDraft(null)
      if (clearDrafts?.interval) setCustomIntervalDraft(null)
    },
    []
  )

  const refresh = async () => {
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      applyReport(await learningApi.get())
    } catch {
      setError(t('workbench.reply_prediction_learning_load_failed'))
    } finally {
      setBusy(false)
    }
  }

  const save = useCallback(
    async (patch: ReplyPredictionLearningSavePatch) => {
      setBusy(true)
      setError(null)
      setNotice(null)
      try {
        applyReport(await learningApi.save(patch), {
          custom: patch.customInstructions !== undefined,
          profile: patch.content !== undefined,
          interval: patch.intervalHours !== undefined,
        })
      } catch {
        setError(t('workbench.reply_prediction_learning_save_failed'))
      } finally {
        setBusy(false)
      }
    },
    [applyReport, learningApi, t]
  )

  const commitCustomInterval = () => {
    const parsed = Number.parseInt(customIntervalText.trim(), 10)
    if (!Number.isFinite(parsed)) {
      setCustomIntervalDraft(null)
      return
    }
    const clamped = Math.min(MAX_INTERVAL_HOURS, Math.max(MIN_INTERVAL_HOURS, parsed))
    setCustomIntervalDraft(String(clamped))
    if (clamped !== intervalHours) {
      void save({ intervalHours: clamped })
    }
  }

  const runNow = async () => {
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const result = await learningApi.run(savedModel)
      applyReport(result.report)
      setNotice(t(`workbench.reply_prediction_learning_run_status.${result.status}`))
    } catch {
      setError(t('workbench.reply_prediction_learning_run_failed'))
    } finally {
      setBusy(false)
    }
  }

  const undo = async () => {
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      applyReport(await learningApi.undo(), { profile: true })
    } catch {
      setError(t('workbench.reply_prediction_learning_save_failed'))
    } finally {
      setBusy(false)
    }
  }

  const clearData = async () => {
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      applyReport(await learningApi.clear({ clearSamples: true, clearProfile: true }), {
        profile: true,
      })
    } catch {
      setError(t('workbench.reply_prediction_learning_save_failed'))
    } finally {
      setBusy(false)
    }
  }

  const handleModelSelect = useCallback(
    (model: (typeof learningModels)[number] | null) => {
      if (!model) {
        void save({ model: null })
        return
      }
      const execution = selectedModelExecutionFields(model, {})
      const nextModel: ReplyPredictionLearningModelConfig = {
        modelName: model.name,
        modelType: model.type,
        executionModelId: execution.modelId,
        executionModelType: execution.modelType,
        ...(execution.modelOptions ? { options: execution.modelOptions } : {}),
      }
      void save({ model: nextModel })
    },
    [save]
  )

  const modelSelectorField = useMemo(
    () => ({
      value: modelKey,
      getValue: (item: UnifiedModel) => `${item.type}:${item.name}`,
      defaultOption: {
        value: DEFAULT_MODEL_VALUE,
        label: t('workbench.reply_prediction_learning_model_default'),
      },
      placeholder: savedModel
        ? t('workbench.reply_prediction_learning_model_unavailable', {
            modelName: savedModel.modelName,
          })
        : undefined,
    }),
    [modelKey, savedModel, t]
  )

  const hasHistoryOrProfile = Boolean(
    report &&
    (report.iterations > 0 ||
      report.stats.totalSamples > 0 ||
      report.profile.content.trim() ||
      report.profile.customInstructions.trim())
  )
  const language = i18n.resolvedLanguage
  const { numberFmt, deltaFmt, dateFmt } = useMemo(
    () => ({
      numberFmt: new Intl.NumberFormat(language, { maximumFractionDigits: 1 }),
      deltaFmt: new Intl.NumberFormat(language, {
        maximumFractionDigits: 1,
        signDisplay: 'exceptZero',
      }),
      dateFmt: new Intl.DateTimeFormat(language, { dateStyle: 'medium', timeStyle: 'short' }),
    }),
    [language]
  )
  const latest = report?.latest ?? null
  const lastError = report?.lastError ?? report?.profile.lastError ?? null
  const latestExplanation = latest
    ? latest.blockReason ||
      latest.reason ||
      (latest.blockedBy
        ? t(`workbench.reply_prediction_learning_block_reason.${latest.blockedBy}`, {
            defaultValue: '',
          })
        : '')
    : ''
  const scoreChange =
    latest?.baselineScore != null && latest?.candidateScore != null
      ? latest.candidateScore - latest.baselineScore
      : null

  return (
    <div className="px-4 pb-4" data-testid="reply-prediction-learning-settings">
      <div className="ml-3 divide-y divide-border/50 rounded-lg bg-muted/40 max-md:ml-0">
        <div className="flex items-center justify-between gap-4 px-3.5 py-3">
          <div className="min-w-0">
            <div className="text-sm font-normal text-text-primary">
              {t('workbench.reply_prediction_learning_enable')}
            </div>
            <p className="mt-0.5 text-xs text-text-secondary">
              {t('workbench.reply_prediction_learning_description')}
            </p>
          </div>
          <SettingsSwitch
            checked={enabled}
            disabled={disabled || loading || initialLoadFailed || busy}
            onCheckedChange={next => void save({ enabled: next })}
            aria-label={t('workbench.reply_prediction_learning_enable')}
            data-testid="reply-prediction-learning-enabled"
          />
        </div>

        {initialLoadFailed && (
          <div className="flex items-center justify-between gap-3 px-3.5 py-2.5 text-xs">
            <span
              role="alert"
              className="text-destructive wework:text-red-500"
              data-testid="reply-prediction-learning-error"
            >
              {error ?? t('workbench.reply_prediction_learning_load_failed')}
            </span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={disabled || busy}
              data-testid="reply-prediction-learning-retry"
              onClick={() => void refresh()}
            >
              {t('workbench.reply_prediction_learning_retry')}
            </Button>
          </div>
        )}

        {enabled && (
          <>
            <div className="flex items-center justify-between gap-4 px-3.5 py-2.5 max-md:flex-col max-md:items-stretch">
              <span className="text-xs font-medium text-text-secondary">
                {t('workbench.reply_prediction_learning_model')}
              </span>
              <ModelSelector
                models={learningModels}
                selectedModel={selectedModel}
                selectedModelOptions={EMPTY_MODEL_OPTIONS}
                disabled={disabled || busy}
                buttonAriaLabel={t('workbench.reply_prediction_learning_model')}
                buttonTestId="reply-prediction-learning-model-select"
                buttonClassName="w-full md:w-[220px]"
                menuPlacement="below"
                field={modelSelectorField}
                onSelectModel={handleModelSelect}
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5">
              <span className="text-xs font-medium text-text-secondary">
                {t('workbench.reply_prediction_learning_interval')}
              </span>
              <div className="flex flex-wrap items-center gap-2">
                <SettingsSegmentedControl
                  label={t('workbench.reply_prediction_learning_interval')}
                  value={intervalModeValue}
                  disabled={disabled || busy}
                  onChange={value => {
                    if (value === CUSTOM_INTERVAL_VALUE) {
                      setCustomIntervalMode(true)
                      setCustomIntervalDraft(String(intervalHours))
                      return
                    }
                    const parsed = Number(value)
                    if (isPresetInterval(parsed)) {
                      setCustomIntervalMode(false)
                      setCustomIntervalDraft(null)
                      if (parsed !== intervalHours) void save({ intervalHours: parsed })
                    }
                  }}
                  options={[
                    ...PRESET_INTERVALS.map(hours => ({
                      value: String(hours),
                      label: t('workbench.reply_prediction_learning_interval_hours', { hours }),
                      testId: `reply-prediction-learning-interval-${hours}`,
                    })),
                    {
                      value: CUSTOM_INTERVAL_VALUE,
                      label: t('workbench.reply_prediction_learning_interval_custom'),
                      testId: 'reply-prediction-learning-interval-custom',
                    },
                  ]}
                />
                {showCustomInterval && (
                  <label className="inline-flex items-center gap-1.5 text-xs text-text-secondary">
                    <TextField
                      type="number"
                      density="compact"
                      min={MIN_INTERVAL_HOURS}
                      max={MAX_INTERVAL_HOURS}
                      step={1}
                      inputMode="numeric"
                      disabled={disabled || busy}
                      value={customIntervalText}
                      aria-label={t('workbench.reply_prediction_learning_interval_custom_input')}
                      data-testid="reply-prediction-learning-interval-custom-input"
                      onChange={event => setCustomIntervalDraft(event.target.value)}
                      onBlur={commitCustomInterval}
                      onKeyDown={event => {
                        if (event.key === 'Enter') {
                          event.preventDefault()
                          commitCustomInterval()
                        }
                      }}
                      className="h-8 w-16 px-2 text-center text-xs tabular-nums"
                    />
                    <span>{t('workbench.reply_prediction_learning_interval_unit')}</span>
                  </label>
                )}
              </div>
            </div>

            <div className="space-y-1.5 px-3.5 py-3">
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor="reply-prediction-learning-custom-input"
                  className="text-xs font-medium text-text-secondary"
                >
                  {t('workbench.reply_prediction_learning_custom')}
                </label>
                {customDirty && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={disabled || busy}
                    data-testid="reply-prediction-learning-custom-save"
                    onClick={() => void save({ customInstructions: customValue })}
                  >
                    {t('actions.save')}
                  </Button>
                )}
              </div>
              <Textarea
                id="reply-prediction-learning-custom-input"
                data-testid="reply-prediction-learning-custom"
                rows={2}
                maxLength={500}
                disabled={disabled || busy}
                value={customValue}
                onChange={event => setCustomDraft(event.target.value)}
                placeholder={t('workbench.reply_prediction_learning_custom_placeholder')}
                className="min-h-0 resize-none rounded-md border-border/70 bg-background/70 px-2.5 py-2 text-sm placeholder:text-text-secondary/60 focus-visible:bg-background md:min-h-0"
              />
            </div>
          </>
        )}

        {(enabled || hasHistoryOrProfile) && report && (
          <div className="px-3.5 py-2.5">
            <Button
              type="button"
              variant="ghost"
              className="flex h-auto min-h-0 w-full items-center justify-between gap-2 px-0 py-0.5 text-left text-xs font-normal text-text-primary hover:bg-transparent hover:text-text-primary/80 md:min-h-0"
              data-testid="reply-prediction-learning-report-toggle"
              aria-expanded={reportOpen}
              onClick={() => setReportOpen(open => !open)}
            >
              <span className="inline-flex items-center gap-1.5 font-medium text-text-secondary">
                {reportOpen ? (
                  <ChevronDown className="size-3.5" aria-hidden="true" />
                ) : (
                  <ChevronRight className="size-3.5" aria-hidden="true" />
                )}
                {t('workbench.reply_prediction_learning_report')}
              </span>
              <span className="tabular-nums text-text-secondary">
                {t('workbench.reply_prediction_learning_summary_brief', {
                  samples: report.stats.totalSamples,
                  iterations: report.iterations,
                })}
              </span>
            </Button>

            {reportOpen && (
              <div
                className="mt-3 space-y-3 border-t border-border/40 pt-3 text-xs"
                data-testid="reply-prediction-learning-report-panel"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span
                    className="tabular-nums text-text-secondary"
                    data-testid="reply-prediction-learning-sample-count"
                  >
                    {t('workbench.reply_prediction_learning_breakdown', {
                      exact: report.stats.acceptedExact,
                      edited: report.stats.acceptedEdited,
                      ignored: report.stats.ignored,
                    })}
                  </span>
                  <div className="flex items-center gap-1.5">
                    {enabled && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={disabled || busy}
                        data-testid="reply-prediction-learning-run"
                        onClick={() => void runNow()}
                      >
                        {t('workbench.reply_prediction_learning_run_now')}
                      </Button>
                    )}
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={disabled || busy}
                      aria-label={t('workbench.reply_prediction_learning_refresh')}
                      data-testid="reply-prediction-learning-refresh"
                      onClick={() => void refresh()}
                    >
                      <RotateCw className="size-3.5" aria-hidden="true" />
                    </Button>
                  </div>
                </div>

                {latest && (
                  <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/40 pt-2.5">
                    <div className="min-w-0 space-y-0.5">
                      <p className="flex flex-wrap items-center gap-x-2 text-text-secondary">
                        <span className="font-medium text-text-primary">
                          {t(`workbench.reply_prediction_learning_status.${latest.status}`)}
                        </span>
                        <time dateTime={latest.evaluatedAt}>
                          {dateFmt.format(new Date(latest.evaluatedAt))}
                        </time>
                      </p>
                      {latestExplanation && (
                        <p className="text-text-secondary">{latestExplanation}</p>
                      )}
                    </div>
                    {latest.baselineScore != null && latest.candidateScore != null && (
                      <div className="inline-flex items-center gap-1.5 tabular-nums text-text-primary">
                        <span className="text-text-secondary">
                          {numberFmt.format(latest.baselineScore)}
                        </span>
                        <ArrowRight className="size-3 text-text-secondary" aria-hidden="true" />
                        <span className="font-medium">
                          {numberFmt.format(latest.candidateScore)}
                        </span>
                        {scoreChange != null && (
                          <span className="text-text-secondary">
                            ({deltaFmt.format(scoreChange)})
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                )}

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <label
                      htmlFor="reply-prediction-learning-profile-input"
                      className="font-medium text-text-secondary"
                    >
                      {t('workbench.reply_prediction_learning_profile')}
                    </label>
                    <div className="flex items-center gap-1.5">
                      {report.revision && (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          disabled={disabled || busy}
                          data-testid="reply-prediction-learning-undo"
                          onClick={() => void undo()}
                        >
                          {t('workbench.reply_prediction_learning_undo')}
                        </Button>
                      )}
                      {profileDirty && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={disabled || busy}
                          data-testid="reply-prediction-learning-profile-save"
                          onClick={() => void save({ content: profileValue })}
                        >
                          {t('actions.save')}
                        </Button>
                      )}
                    </div>
                  </div>
                  <Textarea
                    id="reply-prediction-learning-profile-input"
                    data-testid="reply-prediction-learning-profile"
                    rows={3}
                    maxLength={700}
                    disabled={disabled || busy}
                    value={profileValue}
                    onChange={event => setProfileDraft(event.target.value)}
                    placeholder={t('workbench.reply_prediction_learning_profile_empty')}
                    className="min-h-0 resize-y rounded-md border-border/70 bg-background/70 px-2.5 py-2 text-sm placeholder:text-text-secondary/60 focus-visible:bg-background md:min-h-0"
                  />
                </div>

                {report.history.length > 0 && (
                  <ol
                    className="divide-y divide-border/40 border-t border-border/40"
                    data-testid="reply-prediction-learning-history"
                  >
                    {report.history.slice(0, 5).map(round => (
                      <li
                        key={round.id}
                        className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 py-1.5"
                      >
                        <div className="min-w-0">
                          <span className="text-text-primary">
                            #{round.iteration} ·{' '}
                            {t(`workbench.reply_prediction_learning_status.${round.status}`)}
                          </span>
                          <time className="ml-2 text-text-secondary" dateTime={round.evaluatedAt}>
                            {dateFmt.format(new Date(round.evaluatedAt))}
                          </time>
                        </div>
                        {round.baselineScore != null && round.candidateScore != null && (
                          <span className="tabular-nums text-text-secondary">
                            {numberFmt.format(round.baselineScore)} →{' '}
                            {numberFmt.format(round.candidateScore)}
                          </span>
                        )}
                      </li>
                    ))}
                  </ol>
                )}

                {hasHistoryOrProfile && (
                  <div className="flex justify-end pt-1">
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={disabled || busy}
                      data-testid="reply-prediction-learning-clear"
                      onClick={() => void clearData()}
                    >
                      {t('workbench.reply_prediction_learning_clear')}
                    </Button>
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {notice && (
          <p
            role="status"
            className="px-3.5 py-2 text-xs text-text-secondary"
            data-testid="reply-prediction-learning-notice"
          >
            {notice}
          </p>
        )}
        {!initialLoadFailed && error && (
          <p
            role="alert"
            className="px-3.5 py-2 text-xs text-destructive wework:text-red-500"
            data-testid="reply-prediction-learning-error"
          >
            {error}
          </p>
        )}
        {!initialLoadFailed && !error && lastError && (
          <p
            role="alert"
            className="px-3.5 py-2 text-xs text-destructive wework:text-red-500"
            data-testid="reply-prediction-learning-last-error"
          >
            {t('workbench.reply_prediction_learning_last_error', {
              message: lastError.message,
            })}
          </p>
        )}
      </div>
    </div>
  )
})
