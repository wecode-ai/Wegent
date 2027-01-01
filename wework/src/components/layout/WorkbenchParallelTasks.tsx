import type { UnifiedModel } from '@/types/api'
import { ChevronRight, Plus, X } from 'lucide-react'
import {
  IconButton,
  useModelGroupPreview,
  MODEL_WINDOW_THRESHOLD,
  ModelSelectorDesktopPanel,
  ModelSelectorDesktopSources,
  ModelOptionContent,
} from '@wegent/collaboration/controls'
import { controlOption } from '@wegent/collaboration/controls/recipes'
import { Button } from '@wegent/collaboration/markdown/Button'
import { Tooltip } from '@wegent/collaboration/controls/Tooltip'
import type { ConversationExecutionTool } from '@/providers'
import { useTranslation } from '@/hooks/useTranslation'
import { getModelDisplayLabel, groupModelsByFamily } from '@/lib/model-ui'
import { WorkbenchToolIcon } from './WorkbenchToolIcon'
import { MAX_PARALLEL_TASKS, sameTarget, taskTarget, type TaskTarget } from './parallelTaskTargets'
import type { ParallelTasks } from './useWorkbenchParallelModels'

export function WorkbenchParallelList({
  tasks,
  edit,
  showPrimarySettings,
  close,
}: {
  tasks: ParallelTasks
  edit(index: number): void
  showPrimarySettings(): void
  close(): void
}) {
  const { t } = useTranslation('common')
  const { items, tools } = tasks
  const full = items.length >= MAX_PARALLEL_TASKS
  return (
    <section data-testid="workbench-parallel-list" className="flex min-h-0 w-full flex-col">
      <div className="flex shrink-0 items-center justify-between gap-2 px-4 pt-3">
        <h3 className="text-base font-medium">{t('workbench.parallel_tasks')}</h3>
        <span role="status" className="text-xs tabular-nums text-text-secondary">
          {t('workbench.parallel_models_progress', {
            selected: items.length,
            max: MAX_PARALLEL_TASKS,
          })}
        </span>
      </div>
      <p className="px-4 pb-2 pt-1 text-xs text-text-secondary">
        {t(
          full ? 'workbench.parallel_models_limit_reached' : 'workbench.parallel_models_description'
        )}
      </p>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2">
        <ol className="m-0 list-none p-0">
          {items.map((item, index) => {
            const main = index === 0
            const model = tasks.models[index]
            const name = model
              ? getModelDisplayLabel(model)
              : t('workbench.parallel_model_unavailable', { model: item.modelLabel })
            const tool = tools.get(item.toolId)?.label ?? item.toolLabel
            const title = tool + ' · ' + name
            return (
              <li
                key={index}
                className="flex items-center gap-1"
                data-testid={'workbench-parallel-task-' + index}
                data-model-id={model?.modelId ?? model?.name}
              >
                <Button
                  type="button"
                  variant="unstyled"
                  className={controlOption + ' h-11 min-w-0 flex-1 gap-2 hover:bg-muted'}
                  data-testid={
                    main && model
                      ? 'model-selector-parallel-toggle'
                      : 'workbench-parallel-edit-' + index
                  }
                  aria-label={
                    t(
                      main && model
                        ? 'workbench.parallel_models_primary_settings'
                        : 'workbench.parallel_replace'
                    ) +
                    ' · ' +
                    title
                  }
                  onClick={() => (main && model ? showPrimarySettings() : edit(index))}
                >
                  <WorkbenchToolIcon toolId={item.toolId} />
                  <Tooltip label={tool} onlyWhenTruncated>
                    <span className="w-36 max-w-[30%] shrink-0 truncate text-left font-medium">
                      {tool}
                    </span>
                  </Tooltip>
                  <Tooltip label={name} onlyWhenTruncated>
                    <span
                      className={
                        'min-w-0 flex-1 truncate text-left ' +
                        (model ? 'text-text-secondary' : 'text-destructive')
                      }
                    >
                      {name}
                    </span>
                  </Tooltip>
                  {main && (
                    <span className="shrink-0 text-xs text-link">
                      {t('workbench.parallel_primary_task')}
                    </span>
                  )}
                  <ChevronRight className="size-4 shrink-0 text-text-secondary" aria-hidden />
                </Button>
                {!main && (
                  <IconButton
                    type="button"
                    density="compact"
                    data-testid={'workbench-parallel-remove-' + index}
                    aria-label={t('workbench.parallel_remove', { name: title })}
                    onClick={() => tasks.remove(index)}
                  >
                    <X className="size-4" aria-hidden />
                  </IconButton>
                )}
              </li>
            )
          })}
        </ol>
        <Button
          type="button"
          variant="unstyled"
          data-testid="workbench-parallel-add"
          disabled={full}
          onClick={() => edit(items.length)}
          className={controlOption + ' text-link hover:bg-muted disabled:text-text-muted'}
        >
          <Plus aria-hidden className="size-4" />
          {t('workbench.parallel_add_task')}
        </Button>
      </div>
      <div className="flex shrink-0 items-center justify-between border-t border-border/60 p-2">
        <Button
          type="button"
          variant="ghost"
          data-testid="workbench-parallel-single"
          onClick={() => {
            tasks.exit()
            showPrimarySettings()
          }}
        >
          {t('workbench.parallel_single')}
        </Button>
        <Button type="button" data-testid="workbench-parallel-done" onClick={close}>
          {t('workbench.parallel_done')}
        </Button>
      </div>
    </section>
  )
}

export function ParallelTaskOptions({
  tool,
  tasks,
  onChoose,
}: {
  tool: ConversationExecutionTool
  tasks: ParallelTasks
  onChoose(target: TaskTarget): void
}) {
  const { t } = useTranslation('common')
  const selectable = tool.selectableModels
  const models = selectable?.size === tool.models.length ? tool.models : selectable
  const windowed = !!selectable && selectable.size > MODEL_WINDOW_THRESHOLD
  const { data: rows, status } = useModelGroupPreview(windowed ? models : undefined)
  if (!models) return null
  const translate = (key: string, fallback?: string) => t(key, fallback ?? key)
  function option(model: UnifiedModel) {
    const target = taskTarget(tool, model)
    const selected = tasks.items.some(
      (item, index) => (index !== 0 || !tasks.needsPrimary) && sameTarget(target, item)
    )
    return (
      <Button
        type="button"
        variant="unstyled"
        key={target.modelKey}
        className={controlOption + ' hover:bg-muted'}
        data-testid={'workbench-parallel-model-' + (model.modelId ?? model.name)}
        aria-pressed={selected}
        disabled={selected}
        onClick={() => onChoose(target)}
      >
        <ModelOptionContent model={model} translate={translate} selected={selected} />
      </Button>
    )
  }
  if (windowed && !rows)
    return (
      <p role="status" className="m-auto px-4 py-2 text-sm text-text-secondary">
        {t(status === 'error' ? 'project_ai.model_unavailable' : 'common.loading')}
      </p>
    )
  return (
    <ModelSelectorDesktopPanel
      translate={translate}
      embedded
      view="advanced"
      simplePanelHeight={0}
      testId="workbench-model-option-window"
    >
      <ModelSelectorDesktopSources
        translate={translate}
        executionToolLabel={tool.label}
        windowed
        familyGroups={rows ?? groupModelsByFamily(models)}
        renderOptions={models => models.map(option)}
      />
    </ModelSelectorDesktopPanel>
  )
}
