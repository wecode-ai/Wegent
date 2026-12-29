import { ActionMenu } from '@/components/common/ActionMenu'
import { MenuSelect, TimeMenu, WeekdayMenu, type MenuOption } from '@/components/common/MenuSelect'
import { SectionTitle, SettingsGroup, SettingsRow } from '@/components/common/SettingsGroup'
import { SettingsSwitch } from '@/components/settings/settings-ui'
import { useStableEvent } from '@/features/workbench/useStableEvent'
import { useTranslation } from '@/hooks/useTranslation'
import { isCurrentAppDevice } from '@/lib/app-device-registration'
import {
  canUseForProjectCreation,
  isCloudDevice,
  isDeviceBelowWeWorkVersion,
  isRemoteDevice,
  WEWORK_MIN_EXECUTOR_VERSION,
} from '@/lib/device-capabilities'
import { findWorkbenchDevice, resolveWorkbenchDeviceId } from '@/lib/workbench-device'
import type {
  DeviceInfo,
  RuntimeProjectWork,
  RuntimeTaskAddress,
  RuntimeWorkListResponse,
  UnifiedModel,
} from '@/types/api'
import type {
  Automation,
  AutomationConversationMode,
  AutomationRun,
  AutomationSource,
} from '@/types/automation'
import { SearchableSelect } from '@wegent/collaboration/controls/SearchableSelect'
import { ModelSelector } from '@/components/chat/composer/ModelSelector'
import { Textarea as ControlTextarea } from '@wegent/collaboration/controls/Textarea'
import { TextField as ControlInput } from '@wegent/collaboration/controls/TextField'
import { useFocusRequest } from '@wegent/collaboration/dom-events'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { WorkdayOnlyField } from '@wegent/collaboration/project-manage'
import { CirclePause, CirclePlay, Info, Loader2, Play, Settings, Trash2, X } from 'lucide-react'
import { memo, useMemo, useRef, useState } from 'react'
import {
  automationProjectTargetForPath,
  automationTaskKey,
  buildAutomationProjectOptions,
  buildAutomationTaskOptions,
  findAutomationProjectOption,
  scheduleFromAutomationDraft,
  type AutomationDraft,
  type CronPreset,
  type CustomFrequency,
} from './automationDraft'
import { Tooltip } from '@wegent/collaboration/controls/Tooltip'

const ProjectSelect = memo(MenuSelect)

function RunningAutomationIcon({ className }: { className?: string }) {
  return <Loader2 className={[className, 'animate-spin'].filter(Boolean).join(' ')} />
}

interface AutomationDetailWorkspaceProps {
  draft: AutomationDraft
  inheritStandIn?: boolean
  calendarMode?: boolean
  scheduleOwnerName?: string
  scheduleExecutors?: MenuOption[]
  scheduleError?: string | null
  saveUnavailable?: boolean
  compact?: boolean
  dialogMode?: boolean
  automation: Automation | null
  runs: AutomationRun[]
  locale: string
  devices: DeviceInfo[]
  projects: RuntimeProjectWork[]
  models: UnifiedModel[]
  currentRuntimeTask: RuntimeTaskAddress | null
  runtimeWork: RuntimeWorkListResponse | null
  localDeviceIds: string[]
  cloudAvailable: boolean
  saving: boolean
  dirty: boolean
  running: boolean
  onChange: <K extends keyof AutomationDraft>(key: K, value: AutomationDraft[K]) => void
  onModelChange: (model: UnifiedModel | null) => void
  onSourceChange: (source: AutomationSource) => void
  onClose: () => void
  onSave: () => void
  onRun: () => void
  onToggle: () => void
  onDelete: () => void
  onOpenRun?: (run: AutomationRun) => void
  validationError?: string | null
}

export function AutomationDetailWorkspace({
  draft,
  inheritStandIn = false,
  calendarMode = false,
  scheduleOwnerName,
  scheduleExecutors,
  scheduleError,
  saveUnavailable = false,
  compact = false,
  dialogMode = false,
  automation,
  runs,
  locale,
  devices,
  projects,
  models,
  currentRuntimeTask,
  runtimeWork,
  localDeviceIds,
  cloudAvailable,
  saving,
  dirty,
  running,
  onChange,
  onModelChange,
  onSourceChange,
  onClose,
  onSave,
  onRun,
  onToggle,
  onDelete,
  onOpenRun,
  validationError,
}: AutomationDetailWorkspaceProps) {
  const { t } = useTranslation('common')
  const executors = !automation && scheduleExecutors?.length ? scheduleExecutors : undefined
  const newSchedule = Boolean(executors || (calendarMode && !automation && scheduleOwnerName))
  const [frequencySettingsOpen, setFrequencySettingsOpen] = useState(false)
  const nameRef = useRef<HTMLInputElement>(null)
  const promptRef = useRef<HTMLTextAreaElement>(null)
  useFocusRequest(
    !draft.name.trim() ? nameRef : promptRef,
    JSON.stringify([validationError, draft.name, draft.prompt]),
    { enabled: Boolean(validationError && (!draft.name.trim() || !draft.prompt.trim())) }
  )
  const tasks = useMemo(
    () => (calendarMode ? [] : buildAutomationTaskOptions(runtimeWork)),
    [calendarMode, runtimeWork]
  )
  const taskOptions = useMemo(
    () =>
      tasks.map(option => {
        const device = findWorkbenchDevice(devices, option.address.deviceId)
        return { ...option, device, disabled: !device || !canUseForProjectCreation(device) }
      }),
    [tasks, devices]
  )
  const showProject = !calendarMode && !inheritStandIn && draft.conversationMode === 'independent'
  const sourceDevices = useMemo(() => {
    if (!showProject) return []
    const cloud = draft.source === 'cloud'
    return devices.filter(device => (isCloudDevice(device) || isRemoteDevice(device)) === cloud)
  }, [devices, showProject, draft.source])
  const reasoning = draft.modelOptions.reasoningEffort ?? 'medium'
  const catalogModel = useMemo(
    () =>
      showProject
        ? models.find(
            model =>
              model.type === draft.modelType &&
              (model.name === draft.modelId || (model.modelId ?? model.name) === draft.modelId)
          )
        : null,
    [showProject, models, draft.modelId, draft.modelType]
  )
  const selectedDeviceId = showProject
    ? (resolveWorkbenchDeviceId(devices, draft.deviceId) ?? '')
    : ''
  const projectOptions = useMemo(
    () => (showProject ? buildAutomationProjectOptions(projects, selectedDeviceId) : []),
    [showProject, projects, selectedDeviceId]
  )
  const projectMenu = useMemo(() => {
    if (!showProject) return
    const target = draft.projectTarget
    const selected = findAutomationProjectOption(projectOptions, target)
    const options: MenuOption[] = [{ value: '', label: t('todo.none', '无') }]
    if (target && !selected)
      options.push({
        value: 'saved-project',
        label:
          target.runtimeProjectName ??
          target.workspacePath ??
          t('todo.automation_saved_project', '已保存的项目'),
        disabled: true,
      })
    const worktree = t('workbench.project_workspace_kind_worktree', 'Worktree')
    for (const { key, name, workspaceKind, workspaceLabel } of projectOptions) {
      const detail = workspaceLabel && workspaceLabel !== name ? ' · ' + workspaceLabel : ''
      options.push({
        value: key,
        label: workspaceKind === 'worktree' ? name + ' · ' + worktree + detail : name,
      })
    }
    return { options, value: selected?.key ?? (target ? 'saved-project' : '') }
  }, [showProject, draft.projectTarget, projectOptions, t])
  const selectContinuation = (address: RuntimeTaskAddress | null) => {
    onChange('continuationAddress', address)
    if (!address) return
    onChange('source', localDeviceIds.includes(address.deviceId) ? 'local' : 'cloud')
    onChange('deviceId', address.deviceId)
    onChange(
      'projectTarget',
      automationProjectTargetForPath(
        projects,
        resolveWorkbenchDeviceId(devices, address.deviceId) ?? address.deviceId,
        address.workspacePath
      )
    )
  }

  const chooseTask = useStableEvent((value: string) => {
    const target = taskOptions.find(option => option.key === value && !option.disabled)
    selectContinuation(target?.address ?? null)
  })
  const chooseProject = useStableEvent((value: string) => {
    if (!value) return onChange('projectTarget', null)
    const project = projectOptions.find(option => option.key === value)
    if (project) onChange('projectTarget', project.target)
  })
  return (
    <section
      data-testid="automation-detail-panel"
      className={`relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background ${newSchedule && compact ? 'mx-auto max-w-2xl px-4 pt-5' : ''}`}
    >
      <header
        className={`flex shrink-0 items-start justify-between gap-3 ${compact ? 'pb-3' : 'min-h-16 px-6 pt-4'}`}
      >
        <div className="min-w-0 flex-1">
          <span
            className={`block text-sm font-medium ${compact ? 'text-text-secondary' : 'text-focus wework:text-blue-500'}`}
          >
            {newSchedule ? (
              <span className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-text-secondary">
                <span className="text-base text-text-primary">
                  {t('standIn.workspace.calendar_create')}
                </span>
                {executors ? (
                  <span className="flex min-w-0 items-center gap-1.5 font-normal">
                    <span className="shrink-0">{t('standIn.workspace.schedule_executor')}</span>
                    <MenuSelect
                      testId="automation-schedule-executor"
                      accessibleLabel={t('standIn.workspace.schedule_executor')}
                      placeholder={t('standIn.workspace.schedule_choose_executor')}
                      value={draft.scheduleExecutor ?? ''}
                      options={executors}
                      onChange={value => onChange('scheduleExecutor', value)}
                      disabled={saving}
                      pill
                    />
                  </span>
                ) : (
                  <span
                    className="min-w-0 truncate font-normal"
                    data-testid="automation-schedule-owner"
                  >
                    {t('standIn.workspace.schedule_run_by', { name: scheduleOwnerName })}
                  </span>
                )}
              </span>
            ) : automation ? (
              t(
                automation.enabled
                  ? 'todo.automation_status_active'
                  : 'todo.automation_status_paused'
              )
            ) : (
              t('todo.automation_status_new', '新建')
            )}
          </span>
          <ControlInput
            appearance={compact ? 'outline' : 'plain'}
            ref={nameRef}
            aria-label={t('todo.automation_name', '名称')}
            aria-invalid={Boolean(validationError && !draft.name.trim())}
            data-testid="automation-name-input"
            value={draft.name}
            onChange={event => onChange('name', event.target.value)}
            className={
              compact
                ? 'mt-2 w-full border-solid placeholder:text-text-tertiary focus:border-text-tertiary'
                : 'mt-2 w-full text-heading-md font-medium tracking-[-0.02em] placeholder:text-text-tertiary'
            }
            placeholder={t('todo.automation_name', '名称')}
            autoFocus={!automation}
          />
        </div>
        {!dialogMode && (
          <div className="relative flex shrink-0 items-center gap-1">
            {automation ? (
              <>
                <ActionMenu
                  ariaLabel={t('todo.automation_actions', '自动化操作')}
                  testId={`automation-detail-actions-${automation.id}`}
                  placement="bottom-end"
                  items={[
                    {
                      testId: 'automation-run-now-button',
                      label: t('todo.automation_run_now', '立即运行'),
                      icon: running ? RunningAutomationIcon : Play,
                      disabled: running,
                      onSelect: onRun,
                    },
                    {
                      testId: 'automation-detail-delete',
                      label: t('workbench.delete', '删除'),
                      icon: Trash2,
                      danger: true,
                      onSelect: onDelete,
                    },
                  ]}
                />
                <ControlButton
                  variant="unstyled"
                  type="button"
                  data-testid={`automation-detail-toggle-${automation.id}`}
                  onClick={onToggle}
                  className="flex h-8 w-8 items-center justify-center rounded-lg text-text-secondary hover:bg-surface"
                  aria-label={
                    automation.enabled
                      ? t('todo.automation_pause', '暂停')
                      : t('todo.automation_resume', '恢复')
                  }
                >
                  {automation.enabled ? (
                    <CirclePause className="h-4 w-4" />
                  ) : (
                    <CirclePlay className="h-4 w-4" />
                  )}
                </ControlButton>
              </>
            ) : null}
            <ControlButton
              variant="unstyled"
              type="button"
              data-testid="automation-detail-close"
              onClick={onClose}
              className="flex h-8 w-8 items-center justify-center rounded-lg text-text-secondary hover:bg-surface"
              aria-label={t('workbench.close', '关闭')}
            >
              <X className="h-4 w-4" />
            </ControlButton>
          </div>
        )}
      </header>

      <div className={`min-h-0 flex-1 overflow-y-auto ${compact ? 'pb-4' : 'px-6 pb-28 pt-3'}`}>
        <ControlTextarea
          ref={promptRef}
          aria-label={t(
            calendarMode ? 'standIn.workspace.calendar_event' : 'todo.automation_prompt',
            '任务说明'
          )}
          aria-invalid={Boolean(validationError && !draft.prompt.trim())}
          data-testid="automation-prompt-input"
          value={draft.prompt}
          onChange={event => onChange('prompt', event.target.value)}
          className={`min-h-24 w-full resize-y appearance-none border border-solid border-border bg-background px-3 py-3 text-sm leading-6 text-text-primary outline-none transition-colors placeholder:text-text-tertiary focus:border-text-tertiary ${compact ? 'rounded-lg' : 'rounded-2xl'}`}
          placeholder={t(
            calendarMode ? 'standIn.workspace.calendar_event' : 'todo.automation_prompt',
            '任务说明'
          )}
        />

        {validationError && (
          <p role="alert" data-testid="automation-draft-error" className="mt-2 text-sm text-error">
            {validationError}
          </p>
        )}
        {scheduleError && (
          <p role="alert" className="mt-2 text-sm text-error">
            {scheduleError}
          </p>
        )}

        {!calendarMode && (
          <>
            <SectionTitle
              title={t('todo.automation_details', '详情')}
              action={<Info className="h-4 w-4" />}
            />
            <SettingsGroup>
              <SettingsRow
                label={t('todo.automation_goal_mode', '持续完成目标')}
                description={t(
                  'todo.automation_goal_description',
                  '将任务说明作为目标持续推进，直到目标完成'
                )}
              >
                <SettingsSwitch
                  data-testid="automation-goal-switch"
                  checked={draft.goalEnabled}
                  onCheckedChange={checked => onChange('goalEnabled', checked)}
                  aria-label={t('todo.automation_goal_mode', '持续完成目标')}
                />
              </SettingsRow>
              <SettingsRow label={t('todo.automation_run_in', '运行于')}>
                <MenuSelect
                  testId="automation-conversation-mode"
                  accessibleLabel={t('todo.automation_run_in', '运行于')}
                  value={draft.conversationMode}
                  onChange={value => {
                    const mode = value as AutomationConversationMode
                    onChange('conversationMode', mode)
                    if (mode === 'continue_thread' && !draft.continuationAddress) {
                      const currentKey = automationTaskKey(currentRuntimeTask)
                      const target =
                        taskOptions.find(option => option.key === currentKey && !option.disabled) ??
                        taskOptions.find(option => !option.disabled) ??
                        null
                      selectContinuation(target?.address ?? null)
                    }
                  }}
                  options={[
                    {
                      value: 'independent',
                      label: t('todo.automation_new_task', '新任务'),
                    },
                    {
                      value: 'continue_thread',
                      label: t('todo.automation_continue_conversation', '现有任务'),
                    },
                  ]}
                />
              </SettingsRow>
              {draft.conversationMode === 'continue_thread' ? (
                <SettingsRow label={t('workbench.task', '任务')}>
                  <AutomationTaskSelect
                    value={automationTaskKey(draft.continuationAddress)}
                    onChange={chooseTask}
                    options={taskOptions}
                    localDeviceIds={localDeviceIds}
                  />
                </SettingsRow>
              ) : inheritStandIn ? (
                <p className="px-3 py-2 text-xs text-text-muted">
                  {t('standIn.workspace.schedule_inherits_settings')}
                </p>
              ) : (
                <>
                  <SettingsRow label={t('todo.automation_location', '运行位置')}>
                    <MenuSelect
                      testId="automation-source-select"
                      accessibleLabel={t('todo.automation_location', '运行位置')}
                      value={draft.source}
                      disabled={Boolean(automation)}
                      onChange={value => onSourceChange(value as AutomationSource)}
                      options={[
                        { value: 'local', label: t('todo.automation_local', '本地') },
                        {
                          value: 'cloud',
                          label: t('todo.automation_cloud', '云端'),
                          disabled: !cloudAvailable,
                        },
                      ]}
                    />
                  </SettingsRow>
                  <SettingsRow label={t('workbench.device', '设备')}>
                    <MenuSelect
                      testId="automation-device-select"
                      accessibleLabel={t('workbench.device', '设备')}
                      value={selectedDeviceId}
                      onChange={value => {
                        onChange('deviceId', value)
                        onChange(
                          'projectTarget',
                          currentRuntimeTask?.deviceId === value
                            ? automationProjectTargetForPath(
                                projects,
                                value,
                                currentRuntimeTask.workspacePath
                              )
                            : null
                        )
                        if (currentRuntimeTask?.deviceId !== value) {
                          onChange('conversationMode', 'independent')
                        }
                      }}
                      options={[
                        {
                          value: '',
                          label: t('todo.automation_select_device', '选择设备'),
                        },
                        ...sourceDevices.map(device => ({
                          value: device.device_id,
                          label: deviceOptionLabel(device, localDeviceIds, t),
                          disabled: !canUseForProjectCreation(device),
                        })),
                      ]}
                    />
                  </SettingsRow>
                  <SettingsRow label={t('workbench.project', '项目')}>
                    <ProjectSelect
                      testId="automation-project-select"
                      accessibleLabel={t('workbench.project', '项目')}
                      value={projectMenu?.value ?? ''}
                      onChange={chooseProject}
                      options={projectMenu?.options ?? []}
                    />
                  </SettingsRow>
                  <SettingsRow label={t('workbench.model', '模型')}>
                    <ModelSelector
                      models={models}
                      selectedModel={catalogModel ?? null}
                      selectedModelOptions={{}}
                      disabled={false}
                      buttonTestId="automation-model-select"
                      buttonAriaLabel={t('workbench.model', '模型')}
                      field={{
                        value: draft.modelId ? draft.modelType + ':' + draft.modelId : '',
                        getValue: model => model.type + ':' + (model.modelId ?? model.name),
                        defaultOption: { value: '', label: t('todo.automatic', '自动') },
                        placeholder: draft.modelId || undefined,
                      }}
                      onSelectModel={onModelChange}
                    />
                  </SettingsRow>
                  <SettingsRow label={t('todo.reasoning', '推理')}>
                    <MenuSelect
                      testId="automation-reasoning-select"
                      accessibleLabel={t('todo.reasoning', '推理')}
                      value={reasoning}
                      onChange={value =>
                        onChange('modelOptions', { ...draft.modelOptions, reasoningEffort: value })
                      }
                      options={[
                        { value: 'low', label: t('todo.reasoning_low', '低') },
                        { value: 'medium', label: t('todo.reasoning_medium', '中') },
                        { value: 'high', label: t('todo.reasoning_high', '高') },
                        { value: 'xhigh', label: t('todo.reasoning_xhigh', '极高') },
                      ]}
                    />
                  </SettingsRow>
                </>
              )}
            </SettingsGroup>
          </>
        )}

        <SectionTitle
          title={t('todo.automation_frequency', '频率')}
          action={
            draft.scheduleType !== 'one_time' ? (
              <ControlButton
                variant="unstyled"
                type="button"
                data-testid="automation-frequency-settings"
                aria-label={t('todo.automation_frequency_settings')}
                aria-expanded={frequencySettingsOpen}
                onClick={() => setFrequencySettingsOpen(open => !open)}
                className="flex h-11 w-11 items-center justify-center rounded-md hover:bg-surface md:h-7 md:w-7"
              >
                <Settings className="h-4 w-4" />
              </ControlButton>
            ) : undefined
          }
        />
        <FrequencySettings draft={draft} showAdvanced={frequencySettingsOpen} onChange={onChange} />
        {calendarMode && (
          <p className="mt-2 text-xs text-text-muted">
            {t('standIn.workspace.schedule_inherits_settings')}
          </p>
        )}

        {automation && !dialogMode ? (
          <RunHistory runs={runs} locale={locale} onOpenRun={onOpenRun} />
        ) : null}
      </div>

      {dialogMode || !automation || dirty ? (
        <footer
          className={`flex w-full min-w-0 justify-end gap-2 border-t border-border py-3 ${compact ? 'shrink-0 bg-background' : 'absolute bottom-0 right-0 bg-background/95 px-6 backdrop-blur'}`}
        >
          {dialogMode && automation && (
            <ControlButton
              variant="unstyled"
              type="button"
              data-testid={`automation-detail-toggle-${automation.id}`}
              disabled={saving}
              onClick={onToggle}
              className="h-8 rounded-lg px-3 text-sm hover:bg-surface"
            >
              {t(automation.enabled ? 'todo.automation_pause' : 'todo.automation_resume')}
            </ControlButton>
          )}
          {!automation ? (
            <ControlButton
              variant="unstyled"
              type="button"
              onClick={onClose}
              className="h-8 rounded-lg px-3 text-sm hover:bg-surface"
            >
              {t('workbench.cancel', '取消')}
            </ControlButton>
          ) : null}
          <ControlButton
            variant="primary"
            size="sm"
            type="button"
            data-testid="automation-save-button"
            onClick={onSave}
            disabled={saving || saveUnavailable || (dialogMode && !dirty)}
            className="inline-flex h-8 items-center gap-2 rounded-lg bg-text-primary px-3.5 text-sm font-medium text-background disabled:opacity-50"
          >
            {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
            {calendarMode
              ? t('standIn.workspace.connection_schedule_save')
              : t('workbench.save', '保存')}
          </ControlButton>
        </footer>
      ) : null}
    </section>
  )
}

function deviceDisplayName(
  device: DeviceInfo,
  localDeviceIds: string[],
  t: (key: string, fallback: string) => string
): string {
  const name = isCurrentAppDevice(device, localDeviceIds)
    ? t('todo.automation_this_computer', '此电脑')
    : device.name?.trim() || t('workbench.environment_device_unknown', '未知设备')
  return isRemoteDevice(device)
    ? `${name} · ${t('workbench.remote_host_docker_group', '远程 Docker 设备')}`
    : name
}

function deviceOptionLabel(
  device: DeviceInfo,
  localDeviceIds: string[],
  t: (key: string, fallback: string, options?: Record<string, string>) => string
): string {
  const name = deviceDisplayName(device, localDeviceIds, t)
  if (device.status === 'offline') {
    return `${name} · ${t('workbench.project_device_status_offline', '离线')}`
  }
  if (isDeviceBelowWeWorkVersion(device)) {
    return `${name} · ${t(
      isCloudDevice(device)
        ? 'workbench.cloud_host_version_required'
        : 'workbench.remote_host_upgrade_required',
      isCloudDevice(device)
        ? `需要 v${WEWORK_MIN_EXECUTOR_VERSION} 或以上`
        : `需升级到 v${WEWORK_MIN_EXECUTOR_VERSION}`,
      { version: WEWORK_MIN_EXECUTOR_VERSION }
    )}`
  }
  if (!canUseForProjectCreation(device)) {
    return `${name} · ${t('workbench.project_device_status_unavailable', '不可用')}`
  }
  return name
}

function FrequencySettings({
  draft,
  showAdvanced,
  onChange,
}: {
  draft: AutomationDraft
  showAdvanced: boolean
  onChange: <K extends keyof AutomationDraft>(key: K, value: AutomationDraft[K]) => void
}) {
  const { t } = useTranslation('common')
  const repeatOptions = [
    { value: 'weekdays', label: t('todo.weekdays', '周一至周五') },
    { value: 'daily', label: t('todo.daily', '每天') },
    { value: 'weekly', label: t('todo.weekly', '每周') },
    { value: 'custom', label: t('todo.custom', '自定义') },
    { value: 'one_time', label: t('todo.automation_schedule_once', '仅一次') },
  ]
  const customFrequencyOptions = [
    { value: 'hourly', label: t('todo.automation_every_hour', '每小时') },
    { value: 'daily', label: t('todo.daily', '每天') },
    { value: 'weekly', label: t('todo.weekly', '每周') },
    { value: 'monthly', label: t('todo.automation_monthly', '每月') },
    { value: 'yearly', label: t('todo.automation_yearly', '每年') },
    { value: 'cron', label: t('todo.automation_cron_expression') },
  ]
  const repeatValue = draft.scheduleType === 'one_time' ? 'one_time' : draft.cronPreset
  const intervalUnitLabel = {
    hourly: t('todo.automation_hour_unit', '小时'),
    daily: t('todo.automation_day_unit', '天'),
    weekly: t('todo.automation_week_unit', '周'),
    monthly: t('todo.automation_month_unit', '月'),
    yearly: t('todo.automation_year_unit', '年'),
    cron: '',
  }[draft.customFrequency]

  const setRepeat = (value: string) => {
    if (value === 'one_time') {
      onChange('scheduleType', 'one_time')
      return
    }
    onChange('scheduleType', 'cron')
    onChange('cronPreset', value as CronPreset)
  }

  return (
    <SettingsGroup>
      <SettingsRow label={t('todo.automation_repeat', '重复')}>
        <MenuSelect
          testId="automation-repeat-menu"
          accessibleLabel={t('todo.automation_repeat', '重复')}
          value={repeatValue}
          options={repeatOptions}
          onChange={setRepeat}
        />
      </SettingsRow>
      {draft.scheduleType === 'one_time' ? (
        <SettingsRow label={t('todo.automation_execute_at', '执行时间')}>
          <ControlInput
            appearance="plain"
            data-testid="automation-execute-at-input"
            type="datetime-local"
            step="1"
            value={draft.executeAt}
            onChange={event => onChange('executeAt', event.target.value)}
            className="text-right"
          />
        </SettingsRow>
      ) : null}
      {draft.scheduleType === 'cron' && draft.cronPreset === 'custom' ? (
        <>
          <SettingsRow label={t('todo.automation_repeat', '重复')}>
            <MenuSelect
              testId="automation-custom-frequency-menu"
              accessibleLabel={t('todo.automation_repeat', '重复')}
              value={draft.customFrequency}
              options={customFrequencyOptions}
              onChange={value => onChange('customFrequency', value as CustomFrequency)}
              pill
            />
          </SettingsRow>
          {draft.customFrequency === 'cron' ? (
            <SettingsRow label={t('todo.automation_cron_expression')}>
              <ControlInput
                appearance="plain"
                data-testid="automation-cron-expression"
                aria-label={t('todo.automation_cron_expression')}
                value={draft.cronExpression}
                onChange={event => onChange('cronExpression', event.target.value)}
                className="w-40 text-right"
              />
            </SettingsRow>
          ) : (
            <SettingsRow label={t('todo.automation_every', '每隔')}>
              <span className="flex items-center gap-2 text-sm">
                <ControlInput
                  appearance="plain"
                  data-testid="automation-custom-interval"
                  type="number"
                  min="1"
                  value={draft.customInterval}
                  onChange={event => onChange('customInterval', event.target.value)}
                  className="w-10 text-right [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
                />
                <span className="text-text-secondary">{intervalUnitLabel}</span>
              </span>
            </SettingsRow>
          )}
          {draft.customFrequency === 'weekly' ? (
            <SettingsRow label={t('todo.automation_on', '开启')}>
              <WeekdayMenu
                testId="automation-custom-weekdays"
                value={draft.customWeekdays}
                onChange={value => onChange('customWeekdays', value)}
              />
            </SettingsRow>
          ) : null}
        </>
      ) : null}
      {draft.scheduleType === 'cron' && draft.cronPreset === 'weekly' ? (
        <SettingsRow label={t('todo.automation_on', '开启')}>
          <WeekdayMenu
            testId="automation-weekly-day"
            value={[draft.weeklyDay]}
            single
            onChange={value => onChange('weeklyDay', value[0] ?? '1')}
          />
        </SettingsRow>
      ) : null}
      {draft.scheduleType === 'cron' &&
      !(draft.cronPreset === 'custom' && ['hourly', 'cron'].includes(draft.customFrequency)) ? (
        <SettingsRow label={t('todo.automation_time', '时间')}>
          <TimeMenu
            testId="automation-cron-time"
            value={draft.cronTime}
            onChange={value => onChange('cronTime', value)}
          />
        </SettingsRow>
      ) : null}
      {draft.scheduleType === 'cron' && scheduleFromAutomationDraft(draft).type === 'cron' ? (
        <div className="px-4 py-1">
          <WorkdayOnlyField
            checked={draft.workdayOnly}
            onChange={value => onChange('workdayOnly', value)}
            label={t('todo.automation_workday_only')}
            description={t('todo.automation_workday_only_hint')}
            testId="automation-workday-only"
          />
        </div>
      ) : null}
      {showAdvanced && draft.scheduleType !== 'one_time' ? (
        <SettingsRow
          label={t('todo.automation_timezone')}
          description={t('todo.automation_timezone_hint')}
        >
          <ControlInput
            appearance="plain"
            data-testid="automation-timezone-input"
            aria-label={t('todo.automation_timezone')}
            value={draft.timezone}
            onChange={event => onChange('timezone', event.target.value)}
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            className="w-full text-right"
          />
        </SettingsRow>
      ) : null}
      <SettingsRow label={t('todo.automation_notifications', '通知')}>
        <MenuSelect
          testId="automation-notification-menu"
          accessibleLabel={t('todo.automation_notifications', '通知')}
          value={draft.notificationPolicy}
          options={[
            { value: 'all_runs', label: t('todo.automation_all_runs', '所有运行') },
            {
              value: 'attention_only',
              label: t('todo.automation_attention_only', '仅需要关注时'),
            },
            { value: 'never', label: t('todo.automation_notifications_never', '不通知') },
          ]}
          onChange={value =>
            onChange('notificationPolicy', value as AutomationDraft['notificationPolicy'])
          }
        />
      </SettingsRow>
    </SettingsGroup>
  )
}

function TaskSelect({
  localDeviceIds,
  value,
  onChange,
  options,
}: {
  value: string
  onChange: (value: string) => void
  options: AutomationTaskMenuOption[]
  localDeviceIds: string[]
}) {
  const { t } = useTranslation('common')
  const choices = options.map(({ key, label, device, disabled }) => {
    const name = device
      ? deviceOptionLabel(device, localDeviceIds, t)
      : t('workbench.environment_device_unknown', '未知设备')
    return {
      value: key,
      label: `${label} · ${name}`,
      disabled,
      testId: 'automation-target-task-select-option-' + key,
    }
  })
  const selected = choices.find(option => option.value === value)
  return (
    <SearchableSelect
      testId="automation-target-task-select"
      value={value}
      onChange={onChange}
      options={choices}
      accessibleLabel={t('todo.automation_target_task', '目标任务')}
      searchPlaceholder={t('todo.search_tasks', '搜索任务')}
      emptyLabel={t(
        'todo.automation_pin_local_task_first',
        '请先置顶一个可用设备上的任务，再使用已安排任务'
      )}
      density="dense"
      appearance="plain"
      className="max-w-72"
      contentClassName="w-[352px]"
      header={
        <div className="px-3 pb-2 pt-1 text-sm font-medium text-text-tertiary">
          {t('todo.automation_target_task', '目标任务')}
        </div>
      }
      triggerContent={
        <span className="truncate">
          {selected?.label ?? t('todo.automation_select_pinned_task', '选择一个已固定任务')}
        </span>
      }
    />
  )
}

// The parent supplies a fresh list of local aliases for each draft update.
const AutomationTaskSelect = memo(
  TaskSelect,
  (prev, next) =>
    prev.value === next.value &&
    prev.onChange === next.onChange &&
    prev.options === next.options &&
    prev.localDeviceIds.length === next.localDeviceIds.length &&
    prev.localDeviceIds.every((id, index) => id === next.localDeviceIds[index])
)

type AutomationTaskMenuOption = ReturnType<typeof buildAutomationTaskOptions>[number] & {
  device: DeviceInfo | null
  disabled: boolean
}

function RunHistory({
  runs,
  locale,
  onOpenRun,
}: {
  runs: AutomationRun[]
  locale: string
  onOpenRun?(run: AutomationRun): void
}) {
  const { t } = useTranslation('common')
  return (
    <div className="mt-8" data-testid="automation-run-history">
      <h3 className="mb-2 px-1 text-sm font-medium text-text-tertiary">
        {t('todo.automation_run_history', '运行记录')}
      </h3>
      <div className="divide-y divide-border overflow-hidden rounded-2xl border border-border px-4">
        {runs.length === 0 ? (
          <p className="py-4 text-sm text-text-secondary">
            {t('todo.automation_no_runs', '尚无运行记录')}
          </p>
        ) : (
          runs.slice(0, 20).map(run => (
            <div
              key={run.id}
              data-testid={`automation-run-${run.id}`}
              className="flex min-h-12 items-center gap-3 py-2 text-sm"
            >
              <span data-testid={`automation-run-status-${run.id}`} className="w-24 shrink-0">
                {runStatusLabel(run.status, t)}
              </span>
              <span className="min-w-0 flex-1 truncate text-text-tertiary">
                {formatDate(run.scheduledFor, locale)}
              </span>
              {run.error ? (
                <Tooltip label={run.error ?? ''} onlyWhenTruncated="not-full">
                  <span className="max-w-48 truncate text-destructive wework:text-red-600">
                    {run.error}
                  </span>
                </Tooltip>
              ) : null}
              {run.taskId && run.deviceId && onOpenRun && (
                <ControlButton
                  variant="unstyled"
                  type="button"
                  data-testid={`automation-run-open-${run.id}`}
                  onClick={() => onOpenRun(run)}
                  className="min-h-8 shrink-0 rounded-md px-2 text-sm underline hover:bg-surface"
                >
                  {t('standIn.workspace.open_work')}
                </ControlButton>
              )}
            </div>
          ))
        )}
      </div>
    </div>
  )
}

function runStatusLabel(
  status: AutomationRun['status'],
  t: (key: string, fallback: string) => string
) {
  const labels: Record<AutomationRun['status'], string> = {
    pending: t('todo.automation_status_pending', '等待中'),
    running: t('todo.automation_status_running', '运行中'),
    succeeded: t('todo.automation_status_succeeded', '已完成'),
    failed: t('todo.automation_status_failed', '失败'),
    skipped: t('todo.automation_status_skipped', '已跳过'),
    needs_attention: t('todo.automation_status_attention', '需要关注'),
    cancelled: t('todo.automation_status_cancelled', '已取消'),
  }
  return labels[status] ?? status
}

function formatDate(value: string, locale: string): string {
  return new Intl.DateTimeFormat(locale, {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(new Date(value))
}
