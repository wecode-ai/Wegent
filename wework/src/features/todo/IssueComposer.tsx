import { formatShortcut } from '@ui-sdk/core'
import type { ProjectRuntimeTaskDraft } from '@/features/workbench/workbenchContextTypes'
import {
  isDefaultWorkItemProject,
  type CloudLoopItem,
  type CloudProject,
  type CloudProjectMember,
} from '@/api/deliveries'
import { type ProjectChatControls, type ProjectWorkControls } from '@/components/chat/ChatInput'
import { AttachmentBadges } from '@/components/chat/composer/AttachmentBadges'
import { ModelSelector } from '@/components/chat/composer/ModelSelector'
import { BufferedChatInput } from '@/components/layout/BufferedChatInput'
import { WorkbenchHarnessSelector } from '@/components/layout/WorkbenchHarnessSelector'
import { Tooltip } from '@/components/ui/tooltip'
import { useOptionalCloudConnection } from '@/features/cloud-connection/useCloudConnection'
import {
  inferRuntimeName,
  selectedModelExecutionFields,
} from '@/features/workbench/runtimeModelSelection'
import { useConversationToolSelection } from '@/features/workbench/useConversationToolSelection'
import { WorkbenchPaneContext } from '@/features/workbench/useWorkbench'
import { resolveWorkbenchOwnership } from '@/features/workbench/workbenchOwnership'
import { useTranslation } from '@/hooks/useTranslation'
import { getPreferredStandaloneDeviceId } from '@/lib/device-selection'
import { resolveRuntimeTaskProjects } from '@/lib/runtime-project'
import { resolveRuntimeTaskWorkspaceSelection } from '@/lib/runtime-task-workspace-binding'
import {
  findWorkbenchDevice,
  resolveLocalWorkbenchDeviceId,
  resolveRemoteModelDeviceId,
} from '@/lib/workbench-device'
import { cn } from '@/lib/utils'
import type { ProjectExecutionMode, ProjectWithTasks } from '@/types/api'
import { issueDraftFromText } from '@wegent/collaboration'
import { DialogSurface } from '@wegent/collaboration/controls/DialogSurface'
import { SelectField } from '@wegent/collaboration/controls/SelectField'
import { TabsList, TabsRoot, TabsTab } from '@wegent/collaboration/controls/Tabs'
import { TextField as ControlInput } from '@wegent/collaboration/controls/TextField'
import { useEscapeKey, useFocusRequest } from '@wegent/collaboration/dom-events'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { Bot, Check, Folder, LayoutDashboard, Maximize2, Minimize2, X } from 'lucide-react'
import { useContext, useMemo, useRef, useState, useSyncExternalStore, type MouseEvent } from 'react'
import { collaborationExecutionMode } from './collaborationWorkspacePolicy'
import { ConnectedIssueProjectWork } from './ConnectedIssueProjectWork'
import {
  createIssueComposerDraftSource,
  hasIssueComposerDraft,
  issueComposerDraftKey,
  type IssueComposerDraft,
} from './issueComposerDraftSource'
import { IssueComposerFields } from './IssueComposerFields'
import { TaskDescriptionEditor } from './TaskDescriptionEditor'
import { WorkItemComposerGuide } from './WorkItemComposerGuide'

interface IssueComposerProps {
  projects: CloudProject[]
  initialBoardKey: string
  initialStartExecution?: boolean
  initialContent?: string
  localProjects?: ProjectWithTasks[]
  projectMembers?: Record<string, CloudProjectMember[]>
  initialLocalProjectId?: number | null
  presentation?: 'page' | 'popup'
  busy?: boolean
  error?: string | null
  onCancel: () => void
  onCreate: (input: {
    boardKey: string
    title: string
    description: string
    files: File[]
    createTask: boolean
    taskRequest?: ProjectRuntimeTaskDraft
    continueCreating?: boolean
    status?: CloudLoopItem['status']
    priority?: CloudLoopItem['priority']
    tags?: string[]
    assigneeUserId?: number | null
  }) => Promise<boolean | void> | boolean | void
}

export function IssueComposer({
  projects,
  initialBoardKey,
  initialStartExecution = false,
  initialContent = '',
  localProjects = [],
  projectMembers = {},
  initialLocalProjectId = null,
  presentation = 'page',
  busy = false,
  error,
  onCancel,
  onCreate,
}: IssueComposerProps) {
  const { t } = useTranslation()
  const workbench = useContext(WorkbenchPaneContext)
  const initialMode = initialStartExecution ? 'task' : 'issue'
  const [continueCreating, setContinueCreating] = useState(false)
  const [tagDraft, setTagDraft] = useState('')
  const workbenchRuntimeWork = workbench?.state?.runtimeWork
  const projectRuntimeWork = useMemo(
    () =>
      workbenchRuntimeWork ?? {
        projects: localProjects.map(project => ({
          project: {
            key: `local-project-${project.id}`,
            id: project.id,
            name: project.name,
            description: project.description,
            kind: 'local' as const,
            source: 'local_project' as const,
          },
          deviceWorkspaces: [],
          totalTasks: project.tasks?.length ?? 0,
        })),
        chats: [],
        totalTasks: 0,
      },
    [workbenchRuntimeWork, localProjects]
  )
  const runtimeTaskProjects = resolveRuntimeTaskProjects(localProjects, projectRuntimeWork)
  const makeDraftSource = () =>
    createIssueComposerDraftSource({
      initialBoardKey,
      initialMode,
      initialContent,
      initialLocalProjectId: initialLocalProjectId ?? runtimeTaskProjects[0]?.id ?? null,
    })
  const [draftSource, setDraftSource] = useState(makeDraftSource)
  if (draftSource.key !== issueComposerDraftKey(initialBoardKey, initialMode))
    setDraftSource(makeDraftSource())
  const draftSnapshot = useSyncExternalStore(draftSource.subscribe, draftSource.getSnapshot)
  const {
    boardKey,
    title,
    content,
    creationMode,
    localProjectId,
    status,
    priority,
    tags,
    assigneeUserId,
    fullScreen,
    stagedAttachments,
  } = draftSnapshot
  const setField = <K extends keyof IssueComposerDraft>(
    field: K,
    value: IssueComposerDraft[K] | ((current: IssueComposerDraft[K]) => IssueComposerDraft[K])
  ) => {
    draftSource.update({
      [field]: typeof value === 'function' ? value(draftSource.getSnapshot()[field]) : value,
    })
  }
  const setFullScreen = draftSource.setFullScreen
  const [localDeviceWorkspaceId, setLocalDeviceWorkspaceId] = useState<number | null>(null)
  const selectedLocalProject =
    runtimeTaskProjects.find(project => project.id === localProjectId) ?? null
  const selectedWorkspace = useMemo(
    () =>
      resolveRuntimeTaskWorkspaceSelection({
        runtimeWork: projectRuntimeWork,
        projectUiId: localProjectId,
        deviceWorkspaceId: localDeviceWorkspaceId,
      }),
    [projectRuntimeWork, localProjectId, localDeviceWorkspaceId]
  )
  const selectedWorkspaceBinding = selectedWorkspace?.binding ?? null
  const selectedWorkspaceDeviceId = selectedWorkspace?.deviceId ?? null
  const selectLocalProject = (projectId: number | null) => {
    setField('localProjectId', projectId)
    setLocalDeviceWorkspaceId(null)
  }
  const selectLocalProjectWorkspace = (projectId: number, deviceWorkspaceId: number | null) => {
    setField('localProjectId', projectId)
    setLocalDeviceWorkspaceId(deviceWorkspaceId)
  }
  const selectBoard = (nextBoardKey: string) => {
    if (nextBoardKey === boardKey) return
    setField('boardKey', nextBoardKey)
    setField('status', 'inbox')
    setField('assigneeUserId', null)
  }
  const selectedWorkItemProject =
    projects.find(project => `${project.project_store}:${String(project.id)}` === boardKey) ??
    projects[0] ??
    null
  const isPersonalTaskBoard = isDefaultWorkItemProject(selectedWorkItemProject)
  const newLightweightItemLabel = isPersonalTaskBoard
    ? t('todo.new_task', '新建任务')
    : t('todo.new_issue', '新建事项')
  const createLightweightItemLabel = isPersonalTaskBoard
    ? t('todo.add_task', '添加任务')
    : t('todo.create_issue', '创建 Issue')
  const selectedProjectMembers = projectMembers[boardKey] ?? []
  const selectedAssigneeName =
    selectedProjectMembers.find(member => member.user_id === assigneeUserId)?.user_name ?? null
  const statusOptions = selectedWorkItemProject?.board_config?.statuses ?? [
    { id: 'inbox', name: t('todo.status_inbox', '收集箱') },
    { id: 'pending', name: t('todo.status_pending', '待处理') },
    { id: 'in_progress', name: t('todo.status_in_progress', '进行中') },
  ]
  const projectOptions = [
    ...(!projects.some(project => project.project_store + ':' + project.id === boardKey) && boardKey
      ? [
          {
            value: boardKey,
            label:
              selectedWorkItemProject?.name ?? t('workbench.default_work_item_board', '我的任务'),
          },
        ]
      : []),
    ...projects.map(project => ({
      value: project.project_store + ':' + project.id,
      label: project.name,
    })),
  ]
  const panelRef = useRef<HTMLElement | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const titleInputRef = useRef<HTMLInputElement | null>(null)
  useEscapeKey(
    () => {
      if (draftSource.getSnapshot().fullScreen) setFullScreen(false)
      else onCancel()
    },
    true,
    panelRef
  )
  useFocusRequest(panelRef, presentation, {
    enabled: presentation === 'popup',
    animationFrame: true,
    selector: '[data-testid="workspace-issue-input"]',
    restoreFocus: true,
  })
  const hasDraft = hasIssueComposerDraft(draftSnapshot)
  const stageFiles = draftSource.stageFiles
  const removeAttachment = draftSource.removeAttachment
  const clearDraft = () => {
    draftSource.clear()
    setTagDraft('')
  }
  const cloudConnection = useOptionalCloudConnection()
  const ownershipKey = resolveWorkbenchOwnership(cloudConnection, workbench?.state.user ?? null).key
  const requestedToolDeviceId =
    selectedWorkspaceDeviceId ??
    getPreferredStandaloneDeviceId(
      workbench?.state.devices ?? [],
      workbench?.state.standaloneDeviceId ?? null
    )
  const toolDeviceId =
    findWorkbenchDevice(workbench?.state.devices ?? [], requestedToolDeviceId)?.device_id ??
    resolveLocalWorkbenchDeviceId(workbench?.state.devices ?? [], requestedToolDeviceId) ??
    requestedToolDeviceId
  const canSwitchConversationTools = Boolean(creationMode === 'task' && workbench)
  const toolSelectionScopeKey = `issue-composer:${boardKey}:${selectedLocalProject?.id ?? ''}:${selectedWorkspaceDeviceId ?? ''}:${localDeviceWorkspaceId ?? ''}`
  const toolSelection = useConversationToolSelection({
    enabled: canSwitchConversationTools,
    catalogEnabled: canSwitchConversationTools,
    localDevice: !resolveRemoteModelDeviceId(workbench?.state.devices ?? [], toolDeviceId),
    canSwitchTools: canSwitchConversationTools,
    scopeKey: toolSelectionScopeKey,
    ownershipKey,
    deviceId: toolDeviceId,
    readCatalog: workbench?.services.standInApi?.catalog,
    models: workbench?.projectChat.models ?? [],
    selectedModel: workbench?.projectChat.selectedModel ?? null,
    onSelectModel: model => workbench?.projectChat.setSelectedModel(model),
  })
  const conversationToolSelector = canSwitchConversationTools ? (
    <WorkbenchHarnessSelector
      conversationToolLabel={toolSelection.conversationToolLabel}
      conversationTools={toolSelection.conversationTools}
      selectedToolId={toolSelection.selectedToolId}
      catalogError={toolSelection.catalogError}
      onRetryCatalog={toolSelection.retryCatalog}
      onConversationToolChange={toolSelection.chooseConversationTool}
      onOpenChange={toolSelection.setToolMenuOpen}
    />
  ) : undefined
  const projectChat: ProjectChatControls = {
    ...(workbench?.projectChat ?? {
      models: [],
      skills: [],
      selectedModel: null,
      selectedModelOptions: {},
      selectedSkills: [],
      isOptionsLocked: false,
      setSelectedModel: () => undefined,
      setSelectedModelOption: () => undefined,
      toggleSkill: () => undefined,
      listLocalSkills: async () => [],
    }),
    ...(canSwitchConversationTools && toolSelection.selectedToolId
      ? {
          models: toolSelection.models,
          selectedModel: toolSelection.selectedModel,
          getSelectedModel: () => toolSelection.selectedModel,
        }
      : {}),
    scopeKey: `issue-composer:${boardKey}`,
    attachments: stagedAttachments.map(item => item.attachment),
    uploadingFiles: new Map(),
    errors: new Map(),
    handleFileSelect: async files => stageFiles(files),
    removeAttachment: async attachmentId => removeAttachment(attachmentId),
  }
  const createIssue = async (
    submittedContent: string,
    submittedTitle?: string,
    keepOpen = false,
    executionMode: ProjectExecutionMode = 'current_workspace'
  ) => {
    const description = submittedContent.trim()
    const pendingTag = tagDraft.trim().replace(/^#/, '')
    const submittedTags = pendingTag && !tags.includes(pendingTag) ? [...tags, pendingTag] : tags
    const derivedDraft = issueDraftFromText(description)
    const submittedDraft = {
      title:
        creationMode === 'issue'
          ? (submittedTitle ?? title).trim() || derivedDraft.title
          : derivedDraft.title,
      description,
    }
    if (
      !boardKey ||
      !submittedDraft.title ||
      busy ||
      (creationMode === 'task' && toolSelection.requiresToolSelection)
    )
      return false
    const selectedModel = projectChat.getSelectedModel?.() ?? projectChat.selectedModel
    const selectedModelOptions =
      projectChat.getSelectedModelOptions?.() ?? projectChat.selectedModelOptions
    const executionModel = selectedModelExecutionFields(selectedModel, selectedModelOptions)
    const submission = draftSource.captureSubmission()
    const created = await onCreate({
      boardKey,
      ...submittedDraft,
      files: stagedAttachments.map(item => item.file),
      createTask: creationMode === 'task',
      ...(creationMode === 'task'
        ? {
            taskRequest: {
              schemaVersion: 2,
              ...(selectedModel ? { runtime: inferRuntimeName(selectedModel) } : {}),
              message: description,
              ...(selectedWorkspaceBinding ?? {}),
              ...(selectedLocalProject && executionMode === 'git_worktree'
                ? {
                    execution: {
                      workspace: {
                        source: 'git_worktree' as const,
                      },
                    },
                  }
                : {}),
              ...executionModel,
              modelSelection:
                selectedModel && executionModel.modelId
                  ? {
                      modelName: executionModel.modelId,
                      modelType: executionModel.modelType ?? selectedModel.type,
                      options: executionModel.modelOptions ?? {},
                    }
                  : null,
              additionalSkills: projectChat.selectedSkills,
            },
          }
        : {}),
      ...(keepOpen ? { continueCreating: true } : {}),
      ...(status !== 'inbox' ? { status } : {}),
      ...(priority !== 'none' ? { priority } : {}),
      ...(submittedTags.length ? { tags: submittedTags } : {}),
      ...(assigneeUserId != null ? { assigneeUserId } : {}),
    })
    if (
      created !== false &&
      submission.accept(keepOpen, submittedTags) &&
      keepOpen &&
      draftSource.hasSubscribers()
    ) {
      setTagDraft('')
      window.requestAnimationFrame(() => {
        if (draftSource.hasSubscribers()) titleInputRef.current?.focus()
      })
    }
    return created
  }
  const updateCompactContent = (value: string) => {
    if (draftSource.getSnapshot().fullScreen) return

    setField('content', value)
  }
  const updateDescription = (value: string) => {
    setField('content', value)
  }
  const applyIssueTemplate = (event: MouseEvent<HTMLButtonElement>) => {
    const value = event.currentTarget.dataset.templateContent ?? ''

    setField('content', value)
    window.requestAnimationFrame(() => {
      panelRef.current?.querySelector<HTMLElement>('[data-testid="workspace-issue-input"]')?.focus()
    })
  }
  const commitTagDraft = () => {
    const nextTag = tagDraft.trim().replace(/^#/, '')
    if (nextTag && !tags.includes(nextTag)) setField('tags', current => [...current, nextTag])
    setTagDraft('')
  }
  const openFullScreen = () => {
    const compactInput = panelRef.current?.querySelector<HTMLElement>(
      '[data-testid="workspace-issue-input"]'
    )
    const renderedContent =
      compactInput instanceof HTMLTextAreaElement
        ? compactInput.value
        : (compactInput?.innerText ?? compactInput?.textContent ?? '')
    const normalizedRenderedContent = renderedContent.endsWith('\n')
      ? renderedContent.slice(0, -1)
      : renderedContent
    const latestContent = normalizedRenderedContent.trim()
      ? normalizedRenderedContent
      : draftSource.getSnapshot().content

    setField('content', latestContent)
    setField(
      'title',
      currentTitle => currentTitle.trim() || issueDraftFromText(latestContent).title
    )

    setFullScreen(true)
  }
  const closeFullScreen = () => {
    setFullScreen(false)
  }
  const fallbackProjectWork: ProjectWorkControls | undefined =
    runtimeTaskProjects.length > 0
      ? {
          projects: runtimeTaskProjects,
          devices: [],
          runtimeWork: projectRuntimeWork,
          currentProject: selectedLocalProject,
          currentProjectId: selectedLocalProject?.id,
          selectedDeviceWorkspaceId: localDeviceWorkspaceId,
          executionMode: 'current_workspace',
          executionModeLocked: true,
          onSelectProject: selectLocalProject,
          onSelectStandaloneDevice: () => undefined,
          onSelectProjectWorkspace: selectLocalProjectWorkspace,
          onExecutionModeChange: () => undefined,
          showProjectClearButton: false,
        }
      : undefined
  const renderComposer = (resolvedProjectWork: ProjectWorkControls | undefined) => {
    const executionMode: ProjectExecutionMode =
      collaborationExecutionMode(
        selectedLocalProject,
        selectedWorkItemProject?.execution_environment?.workspace_policy,
        resolvedProjectWork?.worktreeAvailability
      ) === 'git_worktree'
        ? 'git_worktree'
        : 'current_workspace'

    return (
      <div
        data-testid="workspace-issue-composer-input-shell"
        className="relative font-normal text-text-primary"
      >
        <BufferedChatInput
          value={content}
          onChange={updateCompactContent}
          onSubmit={submittedContent =>
            createIssue(submittedContent ?? content, title, false, executionMode)
          }
          disabled={busy}
          submitDisabled={
            busy || !boardKey || (creationMode === 'task' && toolSelection.requiresToolSelection)
          }
          error={error}
          placeholder={t('workbench.input_placeholder', '随心输入')}
          inputTestId="workspace-issue-input"
          nativeEmptyCaret
          submitButtonTestId="workspace-issue-submit"
          variant="desktop"
          projectChat={projectChat}
          projectWork={
            resolvedProjectWork
              ? {
                  ...resolvedProjectWork,
                  executionMode,
                  executionModeLocked: true,
                }
              : undefined
          }
          showProjectWorkBar={creationMode === 'task' && runtimeTaskProjects.length > 0}
          showExecutionTools={creationMode === 'task'}
          showWorkspaceMenu={false}
          toolbarLeadingContext={
            creationMode === 'issue' ? (
              <SelectField
                testId="workspace-issue-project-compact"
                appearance="composer"
                accessibleLabel={t('todo.issue_project_label', '项目空间')}
                value={boardKey}
                options={projectOptions}
                onChange={selectBoard}
                disabled={busy || projects.length === 0}
                triggerContent={
                  <span className="flex min-w-0 items-center gap-2">
                    <LayoutDashboard
                      className="h-4 w-4 shrink-0 text-text-secondary"
                      aria-hidden="true"
                    />
                    <span className="truncate">
                      {selectedWorkItemProject?.name ??
                        t('workbench.default_work_item_board', '我的任务')}
                    </span>
                  </span>
                }
                className="max-w-48"
              />
            ) : runtimeTaskProjects.length === 0 ? (
              conversationToolSelector
            ) : undefined
          }
          projectWorkBarMiddleContext={
            creationMode === 'task' && selectedWorkItemProject ? (
              <WorkItemComposerGuide
                integrated
                toolbar
                project={selectedWorkItemProject}
                projects={projects}
                onSelectProject={project =>
                  selectBoard(`${project.project_store}:${String(project.id)}`)
                }
              />
            ) : undefined
          }
          projectWorkBarTrailingContext={
            creationMode === 'task' && runtimeTaskProjects.length > 0
              ? conversationToolSelector
              : undefined
          }
          modelSelectorOverride={
            creationMode === 'task' && toolSelection.showToolRequiredModelOverride ? (
              <ModelSelector
                models={[]}
                selectedModel={null}
                selectedModelOptions={{}}
                disabled
                emptyTriggerLabel={t('workbench.conversation_tool_selection_required')}
                onSelectModel={() => undefined}
                onSelectModelOption={() => undefined}
              />
            ) : undefined
          }
        />
        {creationMode === 'issue' ? (
          <Tooltip
            label={t('todo.expand_issue_editor', '全屏编辑')}
            side="top"
            align="end"
            className="absolute right-3 top-3 z-10"
          >
            <ControlButton
              variant="unstyled"
              type="button"
              data-testid="workspace-issue-expand"
              onClick={openFullScreen}
              className="flex h-11 w-11 items-center justify-center rounded-lg text-text-muted transition-colors hover:bg-muted hover:text-text-primary focus-visible:bg-muted focus-visible:text-text-primary focus-visible:outline-none md:h-8 md:w-8"
              aria-label={t('todo.expand_issue_editor', '全屏编辑')}
            >
              <Maximize2 className="h-4 w-4" />
            </ControlButton>
          </Tooltip>
        ) : null}
        {creationMode === 'issue' && !content.trim() ? (
          <div
            data-testid="workspace-issue-templates"
            className="mt-2 flex flex-wrap items-center gap-1.5 px-1"
          >
            <span className="mr-1 text-xs text-text-muted">
              {t('todo.issue_templates_label', '从模板开始')}
            </span>
            {[
              {
                key: 'feature',
                label: t('todo.issue_template_feature', '开发功能'),
                content: t(
                  'todo.issue_template_feature_content',
                  '目标：\n\n背景：\n\n范围：\n\n验收标准：\n'
                ),
              },
              {
                key: 'bug',
                label: t('todo.issue_template_bug', '修复问题'),
                content: t(
                  'todo.issue_template_bug_content',
                  '问题现象：\n\n复现步骤：\n\n期望结果：\n'
                ),
              },
              {
                key: 'research',
                label: t('todo.issue_template_research', '调研方案'),
                content: t(
                  'todo.issue_template_research_content',
                  '待回答问题：\n\n输出要求：\n\n决策标准：\n'
                ),
              },
            ].map(template => (
              <ControlButton
                variant="primary"
                size="sm"
                key={template.key}
                type="button"
                data-testid={`workspace-issue-template-${template.key}`}
                data-template-content={template.content}
                disabled={busy}
                onClick={applyIssueTemplate}
                className="h-7 rounded-lg bg-muted px-2.5 text-xs text-text-secondary transition hover:bg-text-primary/10 hover:text-text-primary focus-visible:outline-none keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-focus/30 disabled:opacity-40"
              >
                {template.label}
              </ControlButton>
            ))}
          </div>
        ) : null}
      </div>
    )
  }

  return (
    <div
      onKeyDown={event => {
        if (presentation !== 'popup' && !fullScreen && event.key === 'Escape' && !busy) {
          event.stopPropagation()
          onCancel()
          return
        }
        if (
          fullScreen &&
          event.key === 'Enter' &&
          (event.metaKey || event.ctrlKey) &&
          !busy &&
          boardKey &&
          title.trim()
        ) {
          event.preventDefault()
          void createIssue(content, title, continueCreating)
          return
        }
      }}
      data-testid="workspace-issue-composer"
      onClick={event => {
        if (
          !busy &&
          presentation === 'popup' &&
          !fullScreen &&
          event.target === event.currentTarget
        ) {
          onCancel()
        }
      }}
      className={cn(
        'flex min-h-0 flex-1 items-center justify-center overflow-y-auto px-6 py-10',
        presentation === 'popup' &&
          !fullScreen &&
          'fixed inset-0 z-modal bg-black/30 px-6 py-10 backdrop-blur-[2px]',
        fullScreen && 'overflow-hidden'
      )}
    >
      <DialogSurface
        active={presentation === 'popup' || fullScreen}
        initialFocus={() =>
          panelRef.current?.querySelector<HTMLElement>('[data-testid="workspace-issue-input"]') ??
          null
        }
        onClose={() => {
          if (busy) return
          if (fullScreen) {
            setFullScreen(false)
          } else onCancel()
        }}
        render={
          <section
            ref={panelRef}
            data-testid="workspace-issue-composer-panel"
            aria-label={
              presentation === 'popup' || fullScreen ? newLightweightItemLabel : undefined
            }
            className={cn(
              'w-full max-w-[736px]',
              presentation === 'popup' &&
                !fullScreen &&
                'max-h-full overflow-y-auto rounded-2xl border border-border bg-background p-6 shadow-xl',
              fullScreen &&
                'fixed bottom-4 left-4 right-4 top-[54px] z-modal flex w-auto max-h-none max-w-none flex-col overflow-hidden rounded-2xl border border-border bg-background p-0 shadow-xl'
            )}
          />
        }
      >
        {fullScreen ? (
          <>
            <header className="flex h-12 shrink-0 items-center px-4">
              <span className="inline-flex min-w-0 items-center gap-1.5 text-xs text-text-muted">
                <Folder className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate">
                  {selectedWorkItemProject?.name ??
                    t('workbench.default_work_item_board', '我的任务')}{' '}
                  · {newLightweightItemLabel}
                </span>
              </span>
              <div
                data-testid="workspace-issue-header-actions"
                className="ml-auto flex items-center gap-1"
              >
                <ControlButton
                  variant="unstyled"
                  type="button"
                  data-testid="workspace-issue-collapse"
                  onClick={closeFullScreen}
                  className="flex h-11 w-11 items-center justify-center rounded-lg text-text-secondary hover:bg-muted hover:text-text-primary md:h-8 md:w-8"
                  aria-label={t('todo.collapse_issue_editor', '收起编辑器')}
                >
                  <Minimize2 className="h-4 w-4" />
                </ControlButton>
                <ControlButton
                  variant="unstyled"
                  type="button"
                  data-testid="workspace-issue-close"
                  onClick={onCancel}
                  className="flex h-11 w-11 items-center justify-center rounded-lg text-text-secondary hover:bg-muted hover:text-text-primary md:h-8 md:w-8"
                  aria-label={t('common.close', '关闭')}
                >
                  <X className="h-4 w-4" />
                </ControlButton>
              </div>
            </header>
            <div
              data-testid="workspace-issue-editor-body"
              className="flex min-h-0 w-full flex-1 flex-col px-6 py-4"
              onDragOver={event => {
                if (event.dataTransfer.types.includes('Files')) event.preventDefault()
              }}
              onDropCapture={event => {
                const files = Array.from(event.dataTransfer.files)
                if (!files.length) return
                event.preventDefault()
                event.stopPropagation()
                stageFiles(files)
              }}
            >
              <div className="min-h-0 flex-1 overflow-y-auto">
                <main className="mx-auto flex min-h-full w-full max-w-[860px] flex-col pb-6 pt-6">
                  <ControlInput
                    appearance="plain"
                    ref={titleInputRef}
                    autoFocus
                    maxLength={255}
                    data-testid="workspace-issue-title"
                    aria-label={t('todo.issue_title_label', '标题')}
                    value={title}
                    disabled={busy}
                    onChange={event => setField('title', event.target.value)}
                    placeholder={t('todo.issue_title_placeholder', 'Issue 标题')}
                    className="block h-11 w-full text-heading-md font-medium leading-8 tracking-normal placeholder:text-text-muted/55 disabled:opacity-60"
                  />

                  <IssueComposerFields
                    draft={draftSnapshot}
                    projects={projects}
                    busy={busy}
                    selectBoard={selectBoard}
                    statusOptions={statusOptions}
                    selectedWorkItemProject={selectedWorkItemProject}
                    selectedAssigneeName={selectedAssigneeName}
                    selectedProjectMembers={selectedProjectMembers}
                    setField={setField}
                    tagDraft={tagDraft}
                    setTagDraft={setTagDraft}
                    commitTagDraft={commitTagDraft}
                    fileInputRef={fileInputRef}
                    stageFiles={stageFiles}
                    attachmentCount={stagedAttachments.length}
                  />

                  <section
                    data-testid="workspace-issue-description-region"
                    className="mt-6 flex min-h-[360px] flex-1 flex-col border-t border-border pt-5"
                  >
                    <TaskDescriptionEditor
                      value={content}
                      onChange={updateDescription}
                      onPasteFiles={stageFiles}
                      disabled={busy}
                      testId="workspace-issue-description"
                      ariaLabel={t('todo.issue_description_label', '描述')}
                      placeholder={t(
                        'todo.issue_description_placeholder',
                        '补充背景、目标、验收标准或其他上下文…'
                      )}
                      className="issue-description-editor min-h-[280px] flex-1"
                    />
                    <AttachmentBadges
                      attachments={stagedAttachments.map(item => item.attachment)}
                      uploadingFiles={new Map()}
                      errors={new Map()}
                      onRemoveAttachment={removeAttachment}
                    />
                    <p className="mt-3 shrink-0 text-xs text-text-muted">
                      {t('todo.issue_markdown_hint', '支持 Markdown，可拖拽或粘贴文件')}
                    </p>
                  </section>
                  {error ? (
                    <p className="mt-4 text-sm text-destructive" role="alert">
                      {error}
                    </p>
                  ) : null}
                </main>
              </div>
              <footer className="shrink-0 border-t border-border pt-3">
                <div className="mx-auto flex w-full max-w-[860px] items-center gap-2">
                  <ControlButton
                    variant="unstyled"
                    type="button"
                    data-testid="workspace-issue-continue-creating"
                    aria-pressed={continueCreating}
                    disabled={busy}
                    onClick={() => setContinueCreating(current => !current)}
                    className={cn(
                      'flex h-8 items-center gap-2 rounded-lg px-2 text-xs transition disabled:opacity-50',
                      continueCreating
                        ? 'bg-muted text-text-primary'
                        : 'text-text-secondary hover:bg-muted hover:text-text-primary'
                    )}
                  >
                    <span
                      className={cn(
                        'flex h-4 w-4 items-center justify-center rounded border',
                        continueCreating
                          ? 'border-text-primary bg-text-primary text-background'
                          : 'border-border'
                      )}
                    >
                      {continueCreating ? <Check className="h-3 w-3" /> : null}
                    </span>
                    {t('todo.issue_continue_creating', '创建后继续')}
                  </ControlButton>
                  {hasDraft ? (
                    <>
                      <span
                        data-testid="workspace-issue-draft-status"
                        className="text-xs text-text-muted"
                      >
                        {t('todo.issue_draft_saved', '草稿已自动保存')}
                      </span>
                      <ControlButton
                        variant="unstyled"
                        type="button"
                        data-testid="workspace-issue-clear-draft"
                        disabled={busy}
                        onClick={clearDraft}
                        className="h-8 rounded-lg px-2 text-xs text-text-secondary hover:bg-muted hover:text-text-primary disabled:opacity-50"
                      >
                        {t('todo.clear_issue_draft', '清除草稿')}
                      </ControlButton>
                    </>
                  ) : null}
                  <span className="flex-1" />
                  <span className="hidden text-xs text-text-muted sm:inline">
                    {isPersonalTaskBoard
                      ? t('todo.task_create_shortcut', '{{shortcut}} 添加任务', {
                          shortcut: formatShortcut('mod+Enter'),
                        })
                      : t('todo.issue_create_shortcut', '{{shortcut}} 创建 Issue', {
                          shortcut: formatShortcut('mod+Enter'),
                        })}
                  </span>
                  <ControlButton
                    variant="primary"
                    size="sm"
                    type="button"
                    data-testid="workspace-issue-fullscreen-submit"
                    disabled={busy || !boardKey || !title.trim()}
                    onClick={() => void createIssue(content, title, continueCreating)}
                    className="flex h-8 items-center gap-2 rounded-lg bg-text-primary px-3.5 text-sm font-medium text-background transition hover:opacity-90 disabled:opacity-40"
                  >
                    {busy ? t('todo.creating', '创建中…') : createLightweightItemLabel}
                    <Check className="h-4 w-4" />
                  </ControlButton>
                </div>
              </footer>
            </div>
          </>
        ) : (
          <>
            {presentation === 'page' ? (
              <div className="mb-8 flex flex-col items-center text-center">
                <Bot className="mb-5 h-9 w-9 text-text-muted/55" aria-hidden="true" />
                <h1
                  data-testid="workspace-issue-heading"
                  className="text-heading-md font-medium leading-7 tracking-normal text-text-primary/95"
                >
                  {creationMode === 'issue'
                    ? isPersonalTaskBoard
                      ? t('todo.task_composer_title', '要记录什么？')
                      : t('todo.issue_composer_title', '要推进什么？')
                    : t('todo.issue_task_composer_title', '要执行什么？')}
                </h1>
                <p className="mt-2 max-w-[520px] text-sm leading-5 text-text-muted">
                  {creationMode === 'issue'
                    ? isPersonalTaskBoard
                      ? t(
                          'todo.task_composer_subtitle',
                          '先记录到我的任务，准备好后再推进或开始执行。'
                        )
                      : t(
                          'todo.issue_composer_subtitle',
                          '描述目标、问题或交付，创建后会进入当前项目空间。'
                        )
                    : t(
                        'todo.issue_task_composer_subtitle',
                        '描述需要完成的工作，并选择本地工作空间和执行配置。'
                      )}
                </p>
              </div>
            ) : (
              <div className="mb-5 flex items-center justify-between">
                <div className="flex min-w-0 items-center gap-2">
                  <LayoutDashboard className="h-4 w-4 shrink-0 text-text-muted" />
                  <div className="min-w-0">
                    <h2 className="truncate text-sm font-medium text-text-primary">
                      {newLightweightItemLabel}
                    </h2>
                    <p className="truncate text-xs text-text-muted">
                      {selectedWorkItemProject?.name ??
                        t('workbench.default_work_item_board', '我的任务')}
                    </p>
                  </div>
                </div>
                <ControlButton
                  variant="unstyled"
                  type="button"
                  data-testid="workspace-issue-close"
                  onClick={onCancel}
                  className="flex h-11 w-11 items-center justify-center rounded-lg text-text-secondary hover:bg-muted hover:text-text-primary md:h-8 md:w-8"
                  aria-label={t('common.close', '关闭')}
                >
                  <X className="h-4 w-4" />
                </ControlButton>
              </div>
            )}
            <div className="mb-3">
              <TabsRoot
                value={creationMode}
                onValueChange={next => {
                  if (next) setField('creationMode', next)
                }}
                render={<div className="contents" />}
              >
                <TabsList
                  data-testid="workspace-issue-creation-tabs"
                  className="inline-flex h-9 items-center rounded-xl bg-muted p-1"
                  aria-label={t('todo.issue_creation_mode', '创建方式')}
                >
                  <TabsTab
                    value={'issue'}
                    type="button"
                    data-testid="workspace-create-issue-tab"
                    className={cn(
                      'h-7 rounded-lg px-3 text-sm font-medium transition',
                      creationMode === 'issue'
                        ? 'bg-background text-text-primary shadow-sm'
                        : 'text-text-secondary hover:text-text-primary'
                    )}
                  >
                    {isPersonalTaskBoard
                      ? t('todo.add_task_tab', '添加任务')
                      : t('todo.create_issue_tab', '创建 Issue')}
                  </TabsTab>
                  <TabsTab
                    value={'task'}
                    type="button"
                    data-testid="workspace-create-task-tab"
                    className={cn(
                      'h-7 rounded-lg px-3 text-sm font-medium transition',
                      creationMode === 'task'
                        ? 'bg-background text-text-primary shadow-sm'
                        : 'text-text-secondary hover:text-text-primary'
                    )}
                  >
                    {isPersonalTaskBoard
                      ? t('todo.create_and_run_task_tab', '创建并执行')
                      : t('todo.create_task_tab', '创建任务')}
                  </TabsTab>
                </TabsList>
              </TabsRoot>
              <p
                data-testid="workspace-issue-creation-mode-description"
                className="mt-2 text-xs text-text-muted"
              >
                {creationMode === 'issue'
                  ? isPersonalTaskBoard
                    ? t(
                        'todo.add_task_mode_description',
                        '先加入看板，稍后再补充负责人或启动执行。'
                      )
                    : t(
                        'todo.create_issue_mode_description',
                        'Issue 用于记录一个需要持续推进的目标、问题或交付。'
                      )
                  : t(
                      'todo.create_task_mode_description',
                      '任务会绑定工作空间和执行配置，创建后可立即开始处理。'
                    )}
              </p>
            </div>
            {creationMode === 'task' && workbench?.selectProject && selectedLocalProject ? (
              <ConnectedIssueProjectWork
                projects={runtimeTaskProjects}
                project={selectedLocalProject}
                selectedDeviceWorkspaceId={localDeviceWorkspaceId}
                onSelectProject={selectLocalProject}
                onSelectProjectWorkspace={selectLocalProjectWorkspace}
              >
                {renderComposer}
              </ConnectedIssueProjectWork>
            ) : (
              renderComposer(fallbackProjectWork)
            )}
            {hasDraft ? (
              <div className="mt-3 flex items-center justify-end gap-2">
                <span
                  data-testid="workspace-issue-draft-status"
                  className="text-xs text-text-muted"
                >
                  {t('todo.issue_draft_saved', '草稿已自动保存')}
                </span>
                <ControlButton
                  variant="unstyled"
                  type="button"
                  data-testid="workspace-issue-clear-draft"
                  disabled={busy}
                  onClick={clearDraft}
                  className="h-7 rounded-lg px-2 text-xs text-text-secondary hover:bg-muted hover:text-text-primary disabled:opacity-50"
                >
                  {t('todo.clear_issue_draft', '清除草稿')}
                </ControlButton>
              </div>
            ) : null}
          </>
        )}
      </DialogSurface>
    </div>
  )
}
