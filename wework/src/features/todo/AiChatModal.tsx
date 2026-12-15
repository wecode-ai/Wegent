import type { ProjectRuntimeTaskDraft } from '@/features/workbench/workbenchContextTypes'
import { IssueTaskConversationPanel } from '@wegent/collaboration'
import { DialogSurface } from '@wegent/collaboration/controls/DialogSurface'
import { SelectField } from '@wegent/collaboration/controls/SelectField'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { ArrowUpRight, Bot, MessageSquare, Plus, Undo2, X } from 'lucide-react'
import { useCallback, useMemo, useRef, useState } from 'react'

import type { CloudLoopItem, CloudProject } from '@/api/deliveries'
import { TemporaryChatPanel } from '@/components/layout/workspace-panels/TemporaryChatPanel'
import { useWorkbenchPaneContext } from '@/features/workbench/useWorkbench'
import { useTranslation } from '@/hooks/useTranslation'
import { resolveRuntimeTaskProjects } from '@/lib/runtime-project'
import {
  runtimeTaskProjectUiId,
  withoutRuntimeTaskWorkspaceBinding,
} from '@/lib/runtime-task-workspace-binding'
import { cn } from '@/lib/utils'
import { findWorkbenchDevice, getWorkbenchDeviceDisplayName } from '@/lib/workbench-device'
import type {
  ProjectExecutionMode,
  ProjectWithTasks,
  RuntimeSendRequest,
  RuntimeTaskAddress,
  RuntimeTaskCreateRequest,
} from '@/types/api'
import { ConnectedIssueProjectWork } from './ConnectedIssueProjectWork'
import type { IssueConversationRun } from './issueRunDraft'
import { IssueRunComposer, type IssueComposerControls } from './IssueRunSettings'
import {
  useProjectRuntimeTaskComposer,
  type UseProjectRuntimeTaskComposerOptions,
} from './useProjectRuntimeTaskComposer'
import { WorkItemComposerGuide } from './WorkItemComposerGuide'
import { buildWorkItemRuntimeContext } from './workItemRuntimeContext'

type AiChatModalProps = {
  localProjects: ProjectWithTasks[]
  /** When false the panel stays mounted (conversation state and stream keep
   * running) but the overlay is hidden, so reopening shows the last messages
   * even while the temporary task is still executing. */
  open: boolean
  onClose: () => void
  onBack?: () => void
  initialAddress?: RuntimeTaskAddress | null
  initialLocalProjectId?: number | null
  initialDeviceWorkspaceId?: number | null
  initialTaskRequest?: ProjectRuntimeTaskDraft | null
  inheritFromTask?: RuntimeTaskAddress | null
  taskTitle?: string | null
  initialTaskInput?: string
  onOpenRuntimeTask?: (address: RuntimeTaskAddress) => Promise<void> | void
  onAddressChange?: (address: RuntimeTaskAddress) => void
  onTaskCreated?: (
    address: RuntimeTaskAddress,
    localProject: ProjectWithTasks | null,
    deviceWorkspaceId: number | null
  ) => Promise<void> | void
  prepareTask?: (
    address: RuntimeTaskAddress,
    localProject: ProjectWithTasks | null
  ) => void | (() => void | Promise<void>) | Promise<void | (() => void | Promise<void>)>
  embedded?: boolean
  issueRun?: IssueConversationRun
  resolveTaskInput?: UseProjectRuntimeTaskComposerOptions['resolveTaskInput']
} & (
  | { project: CloudProject; task?: CloudLoopItem }
  | { project?: undefined; task: Pick<CloudLoopItem, 'id' | 'title' | 'description' | 'status'> }
)

interface AutomaticIssueTaskComposerProps {
  project: ProjectWithTasks | null
  deviceWorkspaceId: number | null
  projectWork?: Parameters<typeof TemporaryChatPanel>[0]['projectWork']
  selectedExecutionMode?: ProjectExecutionMode
  selectedWorktreeBranch: string | null
  onExecutionModeChange: (mode: ProjectExecutionMode) => void
  onWorktreeBranchChange: (branch: string | null) => void
  inheritFromTask: RuntimeTaskAddress | null
  taskRequest: ProjectRuntimeTaskDraft | null
  runtimeContext: Pick<RuntimeSendRequest, 'cloudProjectId' | 'origin' | 'additionalContext'>
  prepareTask?: AiChatModalProps['prepareTask']
  onTaskCreated?: AiChatModalProps['onTaskCreated']
  resolveDeviceId?: UseProjectRuntimeTaskComposerOptions['resolveDeviceId']
  resolveTaskInput?: AiChatModalProps['resolveTaskInput']
  panelProps: Omit<
    Parameters<typeof TemporaryChatPanel>[0],
    'createTask' | 'projectWork' | 'currentProject'
  >
}

interface IssueTaskWorkspaceSelection {
  projectId: number | null
  executionMode: ProjectExecutionMode
  worktreeBranch: string | null
}

function AutomaticIssueTaskComposer({
  project,
  deviceWorkspaceId,
  projectWork,
  selectedExecutionMode,
  selectedWorktreeBranch,
  onExecutionModeChange,
  onWorktreeBranchChange,
  inheritFromTask,
  taskRequest,
  runtimeContext,
  prepareTask,
  onTaskCreated,
  resolveTaskInput,
  resolveDeviceId,
  panelProps,
}: AutomaticIssueTaskComposerProps) {
  const taskRequestWorkspace = taskRequest?.execution?.workspace
  const executionModeLocked = Boolean(inheritFromTask || taskRequestWorkspace)
  const executionMode: ProjectExecutionMode = inheritFromTask
    ? 'current_workspace'
    : taskRequestWorkspace
      ? taskRequestWorkspace.source === 'git_worktree'
        ? 'git_worktree'
        : 'current_workspace'
      : selectedExecutionMode
        ? selectedExecutionMode
        : 'current_workspace'
  const worktreeBranch = taskRequestWorkspace?.branch ?? selectedWorktreeBranch
  const selectedWorkspaceExecution: RuntimeTaskCreateRequest['execution'] | undefined =
    executionMode === 'git_worktree'
      ? {
          workspace: {
            source: 'git_worktree',
            ...(worktreeBranch?.trim() ? { branch: worktreeBranch.trim() } : {}),
          },
        }
      : undefined
  const resolvedTaskRequest =
    taskRequest && !taskRequestWorkspace
      ? {
          ...taskRequest,
          execution: selectedWorkspaceExecution,
        }
      : taskRequest
  const createConversation = useProjectRuntimeTaskComposer({
    project,
    deviceWorkspaceId,
    workspaceExecution:
      inheritFromTask || taskRequest ? undefined : (selectedWorkspaceExecution ?? null),
    workspaceSource: inheritFromTask,
    taskRequest: resolvedTaskRequest,
    runtimeContext,
    prepareTask,
    onTaskCreated,
    resolveTaskInput,
    resolveDeviceId,
  })

  return (
    <TemporaryChatPanel
      {...panelProps}
      currentProject={project}
      createTask={createConversation}
      projectWork={
        projectWork
          ? {
              ...projectWork,
              executionMode,
              executionModeLocked,
              worktreeBranch,
              onExecutionModeChange,
              onWorktreeBranchChange: branch => {
                onExecutionModeChange(executionMode)
                onWorktreeBranchChange(branch)
              },
            }
          : undefined
      }
    />
  )
}

function lastAddressStorageKey(projectId: string | number, taskId?: string): string {
  return `wework-ai-chat:${projectId}:${taskId ?? 'project'}`
}

function storedLastAddress(key: string): RuntimeTaskAddress | null {
  try {
    const value = window.localStorage.getItem(key)
    return value ? (JSON.parse(value) as RuntimeTaskAddress) : null
  } catch {
    return null
  }
}

export function AiChatModal({
  project,
  localProjects,
  task,
  open,
  onClose,
  onBack,
  initialAddress = null,
  initialLocalProjectId = null,
  initialDeviceWorkspaceId = null,
  initialTaskRequest = null,
  inheritFromTask = null,
  taskTitle,
  initialTaskInput = '',
  onOpenRuntimeTask,
  onAddressChange,
  onTaskCreated,
  prepareTask,
  embedded = false,
  resolveTaskInput,
  issueRun,
}: AiChatModalProps) {
  const { t } = useTranslation('common')
  const { state } = useWorkbenchPaneContext()
  const runtimeTaskProjects = useMemo(
    () => resolveRuntimeTaskProjects(localProjects, state?.runtimeWork),
    [localProjects, state?.runtimeWork]
  )
  const hasPreparedEnvironmentTarget = Boolean(
    initialTaskRequest?.deviceId?.trim() && initialTaskRequest.workspacePath?.trim()
  )
  const projectId = project?.id ?? 'no-project'
  const storageKey = lastAddressStorageKey(projectId, task?.id)
  const initialAddressKey = initialAddress ? JSON.stringify(initialAddress) : null
  const hasInitialAddress = Boolean(initialAddress)
  const [addressState, setAddressState] = useState<{
    initialAddressKey: string | null
    address: RuntimeTaskAddress | null
  }>(() => ({
    initialAddressKey,
    address:
      initialAddress ??
      (project?.project_store === 'backend' ? null : storedLastAddress(storageKey)),
  }))
  const currentAddress =
    addressState.initialAddressKey === initialAddressKey
      ? addressState.address
      : (initialAddress ?? addressState.address)
  const issueId = task?.id
  const conversationAddress = useMemo(
    () =>
      currentAddress && issueId && project
        ? {
            ...currentAddress,
            issueExecution: { projectId: String(project.id), issueId },
            ...(project.project_store === 'backend'
              ? { projectSession: { projectId: String(project.id), issueId } }
              : {}),
          }
        : currentAddress,
    [currentAddress, project, issueId]
  )
  const openRuntimeTask = useCallback(async () => {
    const address = conversationAddress ?? initialAddress
    if (!onOpenRuntimeTask || !address) return
    await onOpenRuntimeTask(address)
    onClose()
  }, [conversationAddress, initialAddress, onClose, onOpenRuntimeTask])
  const notifiedInitialAddressRef = useRef(hasInitialAddress)
  // Compose a fresh temporary task (panel remounts without a saved address)
  // or return to the current conversation. The panel only reads the address on
  // mount, so explicit toggles bump the remount key; creating a new runtime
  // task must NOT remount (the panel already switched to it internally).
  const [composeNew, setComposeNew] = useState(false)
  const [sessionKey, setSessionKey] = useState(0)
  const [localProjectId, setLocalProjectId] = useState<number | null>(() => {
    const requestedProjectId = runtimeTaskProjectUiId(state?.runtimeWork, initialTaskRequest)
    const initialProjectId = hasPreparedEnvironmentTarget
      ? null
      : (requestedProjectId ?? initialLocalProjectId)
    const matched = runtimeTaskProjects.find(candidate => candidate.id === initialProjectId)
    return matched?.id ?? null
  })
  const [localDeviceWorkspaceId, setLocalDeviceWorkspaceId] = useState<number | null>(
    initialTaskRequest?.deviceWorkspaceId ?? initialDeviceWorkspaceId
  )
  const selectedLocalProject =
    runtimeTaskProjects.find(candidate => candidate.id === localProjectId) ?? null
  const [workspaceSelection, setWorkspaceSelection] = useState<IssueTaskWorkspaceSelection | null>(
    null
  )
  const activeWorkspaceSelection =
    workspaceSelection?.projectId === localProjectId ? workspaceSelection : null
  const updateWorkspaceSelection = useCallback(
    (update: Partial<Omit<IssueTaskWorkspaceSelection, 'projectId'>>) => {
      setWorkspaceSelection(current => {
        const active =
          current?.projectId === localProjectId
            ? current
            : {
                projectId: localProjectId,
                executionMode: 'current_workspace',
                worktreeBranch: null,
              }
        return { ...active, ...update }
      })
    },
    [localProjectId]
  )
  const selectLocalProject = useCallback((projectId: number | null) => {
    setLocalProjectId(projectId)
    setLocalDeviceWorkspaceId(null)
  }, [])
  const selectLocalProjectWorkspace = useCallback(
    (projectId: number, deviceWorkspaceId: number | null) => {
      setLocalProjectId(projectId)
      setLocalDeviceWorkspaceId(deviceWorkspaceId)
    },
    []
  )
  const runtimeContext = useMemo(
    () => ({
      ...(project ? buildWorkItemRuntimeContext(project, task) : {}),
      ...(initialTaskRequest?.origin ? { origin: initialTaskRequest.origin } : {}),
    }),
    [initialTaskRequest, project, task]
  )
  const executionDeviceName = useMemo(() => {
    const deviceId = initialAddress?.deviceId ?? null
    return getWorkbenchDeviceDisplayName(
      findWorkbenchDevice(state?.devices ?? [], deviceId),
      deviceId,
      t('workbench.runtime_config_current_device_source')
    )
  }, [initialAddress?.deviceId, state?.devices, t])

  const taskRequest = useMemo(() => {
    if (!initialTaskRequest) return null
    const directEnvironmentTarget =
      !selectedLocalProject &&
      initialTaskRequest.deviceId?.trim() &&
      initialTaskRequest.workspacePath?.trim()
        ? {
            deviceId: initialTaskRequest.deviceId.trim(),
            workspacePath: initialTaskRequest.workspacePath.trim(),
          }
        : {}
    return {
      ...withoutRuntimeTaskWorkspaceBinding(initialTaskRequest),
      ...directEnvironmentTarget,
      ...runtimeContext,
    }
  }, [initialTaskRequest, runtimeContext, selectedLocalProject])
  const rememberAddress = useCallback(
    (address: RuntimeTaskAddress | null) => {
      if (!address) return
      if (project?.project_store !== 'backend')
        window.localStorage.setItem(storageKey, JSON.stringify(address))
      setAddressState({ initialAddressKey, address })
      setComposeNew(false)
      if (!notifiedInitialAddressRef.current) {
        notifiedInitialAddressRef.current = true
        if (!hasInitialAddress) onAddressChange?.(address)
      }
    },
    [hasInitialAddress, initialAddressKey, onAddressChange, project?.project_store, storageKey]
  )

  const startNewConversation = useCallback(() => {
    setComposeNew(current => !current)
    setSessionKey(key => key + 1)
  }, [])
  const renderNewTaskComposer = (
    instanceId: string,
    testId: string,
    options: { expanded?: boolean; key?: number; startFresh?: boolean } = {}
  ) => {
    const inherited = taskRequest?.workspaceSourceTask ?? inheritFromTask
    const composer = (
      projectWork?: Parameters<typeof TemporaryChatPanel>[0]['projectWork'],
      workspace?: Pick<RuntimeTaskAddress, 'deviceId' | 'workspacePath'>
    ) => {
      const catalogWorkspace =
        inherited ??
        (taskRequest?.deviceId
          ? { deviceId: taskRequest.deviceId, workspacePath: taskRequest.workspacePath }
          : workspace)
      const panel = (run?: IssueComposerControls) => (
        <AutomaticIssueTaskComposer
          key={options.key}
          project={selectedLocalProject}
          deviceWorkspaceId={localDeviceWorkspaceId}
          projectWork={projectWork}
          selectedExecutionMode={activeWorkspaceSelection?.executionMode}
          selectedWorktreeBranch={activeWorkspaceSelection?.worktreeBranch ?? null}
          onExecutionModeChange={mode => updateWorkspaceSelection({ executionMode: mode })}
          onWorktreeBranchChange={branch => updateWorkspaceSelection({ worktreeBranch: branch })}
          inheritFromTask={inheritFromTask}
          taskRequest={taskRequest}
          runtimeContext={runtimeContext}
          prepareTask={prepareTask}
          onTaskCreated={onTaskCreated}
          resolveTaskInput={resolveTaskInput}
          resolveDeviceId={run?.resolveDeviceId}
          panelProps={{
            modelControls: run?.modelControls,
            composerHeader: run?.composerHeader,
            source: null,
            catalogWorkspace:
              run && !selectedLocalProject ? { deviceId: run.deviceId } : catalogWorkspace,
            instanceId,
            testId,
            initialInput: initialTaskInput,
            initialAddress: options.startFresh ? null : currentAddress,
            onAddressChange: rememberAddress,
            runtimeContext,
            allowInitialGoal: true,
            emptyStateText: t(
              'todo.issue_task_composer_empty',
              '描述这个任务要完成什么，发送后会创建任务并关联当前 Issue。'
            ),
            placeholder: t('todo.issue_task_composer_placeholder', '描述要执行的任务'),
            expanded: options.expanded,
            wideComposer: options.expanded,
            showProjectWorkBar: Boolean(projectWork),
            projectWorkBarMiddleContext: project ? (
              <WorkItemComposerGuide integrated toolbar project={project} />
            ) : undefined,
          }}
        />
      )
      if (!issueRun || project || !task) return panel()
      return (
        <IssueRunComposer
          run={issueRun}
          issueId={String(task.id)}
          initialInput={initialTaskInput}
          projectDevice={selectedLocalProject ? catalogWorkspace?.deviceId || null : undefined}
        >
          {panel}
        </IssueRunComposer>
      )
    }

    return !hasPreparedEnvironmentTarget && !inheritFromTask ? (
      <ConnectedIssueProjectWork
        projects={runtimeTaskProjects}
        project={selectedLocalProject}
        selectedDeviceWorkspaceId={localDeviceWorkspaceId}
        executionMode={activeWorkspaceSelection?.executionMode}
        worktreeBranch={activeWorkspaceSelection?.worktreeBranch ?? null}
        onSelectProject={selectLocalProject}
        onSelectProjectWorkspace={selectLocalProjectWorkspace}
        onExecutionModeChange={mode => updateWorkspaceSelection({ executionMode: mode })}
        onWorktreeBranchChange={branch => updateWorkspaceSelection({ worktreeBranch: branch })}
        inheritFromTask={inheritFromTask}
      >
        {composer}
      </ConnectedIssueProjectWork>
    ) : (
      composer()
    )
  }

  if (initialAddress) {
    if (embedded) {
      return (
        <IssueTaskConversationPanel
          issueId={task?.id}
          taskTitle={taskTitle || task?.title}
          open={open}
          existingTask={true}
          executionDeviceName={executionDeviceName}
          onClose={onClose}
          onBack={onBack}
          translate={(key, fallback, options) => t(key, { ...options, defaultValue: fallback })}
          onOpenTask={onOpenRuntimeTask ? openRuntimeTask : undefined}
        >
          <TemporaryChatPanel
            key={`${initialAddress.deviceId}:${initialAddress.taskId}`}
            currentProject={selectedLocalProject}
            source={initialAddress}
            instanceId={`work-item-task:${projectId}:${task?.id ?? 'project'}:${initialAddress.deviceId}:${initialAddress.taskId}`}
            testId="work-item-task-chat-panel"
            initialAddress={conversationAddress}
            onAddressChange={rememberAddress}
            runtimeContext={runtimeContext}
            sendEphemeral={false}
            emptyStateText={t('workbench.task_conversation_empty', '该任务还没有对话记录。')}
            placeholder={t('workbench.quick_reply_task', '快速回复这个任务')}
            expanded
          />
        </IssueTaskConversationPanel>
      )
    }

    const statusLabel = {
      inbox: t('workbench.work_item_status_inbox', '收集箱'),
      pending: t('workbench.work_item_status_pending', '待开始'),
      in_progress: t('workbench.work_item_status_in_progress', '进行中'),
      in_review: t('workbench.work_item_status_in_review', '待确认'),
      completed: t('workbench.work_item_status_completed', '已完成'),
    }[task?.status ?? 'pending']

    return (
      <div
        data-testid="ai-chat-modal-backdrop"
        className={cn(
          'fixed inset-x-0 bottom-0 top-[38px] z-critical bg-background',
          !open && 'hidden'
        )}
      >
        <DialogSurface
          active={open}
          onClose={onClose}
          render={
            <section
              data-testid="ai-chat-modal"
              className="grid h-full min-h-0 grid-cols-[minmax(320px,38%)_minmax(0,1fr)]"
              aria-label={t('workbench.project_chat')}
            />
          }
        >
          <aside
            data-testid="work-item-task-context"
            className="flex min-h-0 flex-col border-r border-border bg-background"
          >
            <header className="flex h-12 shrink-0 items-center gap-2 border-b border-border px-4">
              <ControlButton
                variant="unstyled"
                type="button"
                data-testid="ai-chat-modal-close"
                onClick={onClose}
                aria-label={t('workbench.back_to_work_item', '返回工作空间')}
                className="flex h-7 w-7 items-center justify-center rounded-lg text-text-secondary transition hover:bg-muted hover:text-text-primary"
              >
                <X className="h-4 w-4" />
              </ControlButton>
              <span className="min-w-0 flex-1 truncate text-sm font-medium text-text-primary">
                {t('workbench.work_item_detail', 'Issue 详情')}
              </span>
            </header>
            <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
              <div className="flex items-center gap-2 text-xs text-text-muted">
                {project ? <span>{project.name} ·</span> : null}
                <span>{task?.id}</span>
                <span>·</span>
                <span>{statusLabel}</span>
              </div>
              <h2 className="mt-3 text-heading-md font-medium leading-tight text-text-primary">
                {task?.title}
              </h2>
              {task?.description ? (
                <p className="mt-4 whitespace-pre-wrap text-sm leading-6 text-text-secondary">
                  {task.description}
                </p>
              ) : null}
              <dl className="mt-6 grid grid-cols-[72px_minmax(0,1fr)] gap-x-3 gap-y-3 border-t border-border pt-5 text-sm">
                <dt className="text-text-muted">{t('workbench.runtime_task', '执行任务')}</dt>
                <dd className="truncate text-text-primary">{taskTitle || initialAddress.taskId}</dd>
                <dt className="text-text-muted">{t('workbench.device', '设备')}</dt>
                <dd className="truncate text-text-primary" data-testid="ai-chat-execution-device">
                  {executionDeviceName || initialAddress.deviceId}
                </dd>
              </dl>
            </div>
          </aside>

          <div className="flex min-h-0 min-w-0 flex-col bg-background">
            <header className="flex h-12 shrink-0 items-center gap-2 border-b border-border px-4">
              <MessageSquare className="h-4 w-4 text-text-secondary" />
              <span className="min-w-0 flex-1 truncate text-sm font-medium text-text-primary">
                {taskTitle || t('workbench.task_conversation', '任务对话')}
              </span>
              {onOpenRuntimeTask ? (
                <ControlButton
                  variant="outline"
                  size="sm"
                  type="button"
                  data-testid="ai-chat-open-runtime-task"
                  onClick={() => void openRuntimeTask()}
                  className="flex h-8 items-center gap-1.5 rounded-lg border border-border px-3 text-sm text-text-primary transition hover:bg-muted"
                >
                  {t('workbench.open_full_task', '打开完整任务')}
                  <ArrowUpRight className="h-3.5 w-3.5" />
                </ControlButton>
              ) : null}
            </header>
            <TemporaryChatPanel
              key={`${initialAddress.deviceId}:${initialAddress.taskId}`}
              currentProject={selectedLocalProject}
              source={initialAddress}
              instanceId={`work-item-task:${projectId}:${task?.id ?? 'project'}:${initialAddress.deviceId}:${initialAddress.taskId}`}
              testId="work-item-task-chat-panel"
              initialAddress={conversationAddress}
              onAddressChange={rememberAddress}
              runtimeContext={runtimeContext}
              sendEphemeral={false}
              emptyStateText={t('workbench.task_conversation_empty', '该任务还没有对话记录。')}
              placeholder={t('workbench.quick_reply_task', '快速回复这个任务')}
              expanded
            />
          </div>
        </DialogSurface>
      </div>
    )
  }

  if (embedded) {
    return (
      <IssueTaskConversationPanel
        issueId={task?.id}
        taskTitle={taskTitle || task?.title}
        open={open}
        existingTask={false}
        composerTitle={
          issueRun?.resource.team_id && !project ? t('independentIssues.agentRunAction') : undefined
        }
        onClose={onClose}
        onBack={onBack}
        translate={(key, fallback, options) => t(key, { ...options, defaultValue: fallback })}
      >
        {renderNewTaskComposer(
          `work-item-new-task:${projectId}:${task?.id ?? 'project'}`,
          'work-item-new-task-chat-panel',
          { expanded: true, startFresh: true }
        )}
      </IssueTaskConversationPanel>
    )
  }

  return (
    <div
      data-testid="ai-chat-modal-backdrop"
      className={cn(
        'fixed inset-0 z-critical flex items-center justify-center bg-black/40 p-6',
        !open && 'hidden'
      )}
      onMouseDown={event => {
        if (event.currentTarget === event.target) onClose()
      }}
    >
      <DialogSurface
        active={open}
        onClose={onClose}
        render={
          <section
            data-testid="ai-chat-modal"
            className="flex h-[80vh] max-h-[820px] w-[880px] max-w-full flex-col overflow-hidden rounded-2xl border border-border bg-background shadow-2xl"
            aria-label={t('workbench.project_chat')}
          />
        }
      >
        <header className="flex h-12 shrink-0 items-center gap-2 border-b border-border px-4">
          <Bot className="h-4 w-4 shrink-0 text-primary wework:text-violet-600" />
          <span className="text-sm font-semibold text-text-primary">
            {t('workbench.project_chat')}
          </span>
          {task ? (
            <span className="min-w-0 truncate text-xs text-text-muted">
              {task.id} · {task.title}
            </span>
          ) : null}
          <SelectField
            testId="ai-chat-runtime-project"
            accessibleLabel={t('workbench.project_space_chat.runtime_project')}
            value={String(selectedLocalProject?.id ?? '')}
            options={[
              { value: '', label: t('workbench.project_space_chat.no_runtime_project') },
              ...localProjects.map(project => ({
                value: String(project.id),
                label: t('workbench.project_space_chat.runtime_project_prefix', {
                  name: project.name,
                }),
              })),
            ]}
            onChange={value => setLocalProjectId(value ? Number(value) : null)}
            className="ml-2 max-w-52 shrink-0"
          />
          <span className="flex-1" />
          <ControlButton
            variant="unstyled"
            type="button"
            data-testid="ai-chat-new-conversation"
            title={
              composeNew
                ? t('workbench.project_space_chat.back_to_conversation')
                : t('workbench.project_space_chat.new_conversation')
            }
            aria-label={
              composeNew
                ? t('workbench.project_space_chat.back_to_conversation')
                : t('workbench.project_space_chat.new_conversation')
            }
            onClick={startNewConversation}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-text-secondary transition-colors hover:bg-muted hover:text-text-primary"
          >
            {composeNew ? <Undo2 className="h-3.5 w-3.5" /> : <Plus className="h-4 w-4" />}
          </ControlButton>
          <ControlButton
            variant="unstyled"
            type="button"
            data-testid="ai-chat-modal-close"
            onClick={onClose}
            aria-label={t('workbench.project_chat_close')}
            className="-mr-1 flex h-7 w-7 items-center justify-center rounded-lg text-text-secondary transition hover:bg-muted hover:text-text-primary"
          >
            <X className="h-4 w-4" />
          </ControlButton>
        </header>
        {renderNewTaskComposer(
          `ai-chat:${projectId}:${task?.id ?? 'project'}:${sessionKey}`,
          'ai-chat-panel',
          { key: sessionKey, startFresh: composeNew }
        )}
      </DialogSurface>
    </div>
  )
}
