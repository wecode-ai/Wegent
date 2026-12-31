import {
  useAvailability,
  type ComposerAvailability,
} from '@/components/chat/composer/composerAvailability'
import type { ProjectChatControls } from '@/components/chat/ChatInput'
import { hasComposerAttachments } from '@/features/workbench/workbenchProviderHelpers'
import type { ScopedDraftStore } from '@/features/workbench/scopedDraftStore'
import { TaskHomeContext } from '@/features/workbench/workbenchContexts'
import { useTranslation } from '@/hooks/useTranslation'
import { useFirstUseGuide } from '@/features/discovery/useFirstUseGuide'
import { Button } from '@wegent/collaboration/markdown/Button'
import type { DeviceInfo, ProjectExecutionMode, RuntimeDeviceWorkspace } from '@/types/api'
import { findWorkbenchDevice } from '@/lib/workbench-device'
import { worktreeWorkspaceDeviceId } from '@wegent/chat-core/worktree-availability'
import {
  getProjectMenuDeviceName,
  workspacePathSummary,
} from '@wegent/collaboration/controls/project-work-bar-utils'
import { ChevronDown, ChevronUp } from 'lucide-react'
import {
  useCallback,
  useContext,
  useId,
  useMemo,
  useSyncExternalStore,
  type MouseEventHandler,
  type ReactNode,
} from 'react'

export interface TaskHomeGuidance {
  owner: string
  active: boolean
  availability: ComposerAvailability
  controls: ProjectChatControls
  hasComments: boolean
  hasPendingSetup: boolean
  goal: boolean
  error?: string | null
  draftStore: ScopedDraftStore
  scopeKey: string
  editable: boolean
  location:
    | { kind: 'standalone'; device: DeviceInfo | null }
    | { kind: 'pending' }
    | {
        kind: 'project'
        workspace: RuntimeDeviceWorkspace
        devices: DeviceInfo[]
        executionMode: ProjectExecutionMode
      }
  requiredSelection?: 'tool' | 'model'
}

interface TaskHomeGuideProps extends TaskHomeGuidance {
  visible: boolean
  projectName?: string | null
  onFocusComposer: () => void
  onInsert: (text: string) => void
  children: ReactNode
}

export function TaskHomeGuide(props: TaskHomeGuideProps) {
  const { t } = useTranslation('common')
  const home = useContext(TaskHomeContext)
  if (!home) throw new Error('TaskHomeGuide must be used within TaskHomeProvider')
  const { inventory } = home
  const id = useId()
  const { editor } = props.availability
  const state = useAvailability(editor)
  const visible = props.visible && state !== null && state !== 'specialized'
  const { draftStore, scopeKey, controls } = props
  const configured = props.hasPendingSetup || state === 'configured'
  const hasContext =
    hasComposerAttachments(controls) ||
    props.hasComments ||
    controls.selectedSkills.length > 0 ||
    props.goal
  // Read the live draft when a delayed inventory or a modal finally clears.
  const shouldOpen = useCallback(
    () => inventory === 'empty' && !configured && !hasContext && !draftStore.read(scopeKey).value,
    [inventory, configured, hasContext, draftStore, scopeKey]
  )
  const { expanded, target, toggle, dismissPending } = useFirstUseGuide(
    `wework.guide.task.${props.owner}`,
    home,
    visible && props.active && inventory ? shouldOpen : undefined
  )
  if (!visible) return null
  const Chevron = expanded ? ChevronUp : ChevronDown
  return (
    <div ref={target} className="flex flex-wrap items-start gap-x-1 text-sm text-text-secondary">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="max-w-full gap-1 whitespace-normal px-2"
        data-testid="home-guide-toggle"
        aria-expanded={expanded}
        aria-controls={id}
        onClick={toggle}
      >
        {t('workbench.home_guide.title')}
        <Chevron aria-hidden="true" />
      </Button>
      <div
        className="min-w-0 flex-[1_1_22rem]"
        onFocusCapture={dismissPending}
        onClickCapture={dismissPending}
      >
        <div id={id}>
          {expanded && (
            <TaskHomeActions
              {...props}
              configured={configured}
              hasContext={hasContext}
              permissionBlocked={state === 'permission'}
            />
          )}
        </div>
        {!expanded && props.children}
      </div>
    </div>
  )
}

interface TaskHomeActionsProps extends TaskHomeGuideProps {
  hasContext: boolean
  configured: boolean
  permissionBlocked: boolean
}

const examples = {
  standalone: { intro: 'start', label: 'fill', prompt: 'example', resume: 'resume_task' },
  pending: null,
  project: {
    intro: 'project_start',
    label: 'project_fill',
    prompt: 'project_example',
    resume: 'resume_project',
  },
} as const

interface GuideAction {
  id: string
  label: string
  popup?: 'dialog' | 'menu'
  run: MouseEventHandler<HTMLButtonElement>
}

function useTaskHomeActions(props: TaskHomeActionsProps) {
  const { availability, draftStore, scopeKey, hasContext, editable, onFocusComposer } = props
  const { t } = useTranslation('common', { keyPrefix: 'workbench' })
  const ready = useAvailability(availability.canSend)
  const openTool = useAvailability(availability.tools)
  const openModels = useAvailability(availability.models)
  const openProjects = useAvailability(availability.projects)
  const subscribe = useCallback(
    (notify: () => void) => draftStore.subscribePresence(scopeKey, notify),
    [draftStore, scopeKey]
  )
  const hasText = () => draftStore.read(scopeKey).value !== ''
  const editing = useSyncExternalStore(subscribe, hasText, hasText) || hasContext
  const { kind } = props.location
  const example = examples[kind]
  let draft: GuideAction | undefined
  if (editable && editing) {
    draft = { id: 'edit', label: t('home_guide.edit'), run: onFocusComposer }
  } else if (editable && example) {
    draft = {
      id: 'example',
      label: t(`home_guide.${example.label}`),
      run: () => {
        // Recheck unpublished edits before inserting an example.
        if (hasText()) onFocusComposer()
        else props.onInsert(t(`home_guide.${example.prompt}`))
      },
    }
  }
  const focus: GuideAction = { id: 'focus', label: t('home_guide.focus'), run: onFocusComposer }
  const project: GuideAction | undefined = openProjects
    ? {
        id: 'project',
        popup: 'dialog',
        label: t('home_guide.workspace'),
        run: event => openProjects(event.currentTarget),
      }
    : undefined
  const selector: GuideAction | undefined =
    props.requiredSelection === 'tool' && openTool
      ? { id: 'tool', popup: 'menu', label: t('harness_selector'), run: openTool }
      : openModels
        ? { id: 'models', popup: 'dialog', label: t('home_guide.models'), run: () => openModels() }
        : undefined

  // Pair each instruction with a mounted control. The first action also owns
  // keyboard order, so a missing or disabled selector cannot be advertised.
  function step(message: string, ...choices: (GuideAction | undefined)[]) {
    return {
      message: t(`home_guide.${message}`),
      context: example && kind,
      actions: choices.filter((choice): choice is GuideAction => Boolean(choice)),
    }
  }
  const compose = (message: string) => step(message, draft, selector, project)
  const { controls } = props
  if (!example)
    return project ? step('location', project, draft, selector) : step('unavailable', draft)
  if (!editable) return step('unavailable', project)
  if (controls.errors.size || controls.uploadingFiles.size) return compose('attachments')
  if (props.requiredSelection) {
    return selector
      ? step(selector.id === 'tool' ? 'tool' : 'model', selector, draft, project)
      : step('check', focus, project)
  }
  if (props.permissionBlocked) return step('permission', focus, selector, project)
  if (props.error || controls.permissionError) return compose('retry')
  if (props.goal && props.hasComments) return compose('goal_comments')
  if (ready) {
    return { ...compose(props.goal ? 'goal_ready' : 'send'), context: example.resume }
  }
  if (props.goal) return compose('goal')
  return compose(editing ? 'draft' : example.intro)
}

function TaskHomeActions(props: TaskHomeActionsProps) {
  const { t } = useTranslation('common')
  const { message, context, actions } = useTaskHomeActions(props)
  const { location } = props
  const project = location.kind === 'project' ? location : null
  const devices = project?.devices
  const target = worktreeWorkspaceDeviceId(project?.workspace)
  const device = useMemo(
    () => (devices && target ? (findWorkbenchDevice(devices, target) ?? undefined) : undefined),
    [devices, target]
  )
  const deviceLabel =
    getProjectMenuDeviceName(
      location.kind === 'standalone' ? (location.device ?? undefined) : device,
      project?.workspace ?? null,
      t('todo.workflow_execution_local_device')
    ) ?? t('workbench.environment_device_unknown')
  const details = {
    device: deviceLabel,
    name: props.projectName,
    folder: project && workspacePathSummary(project.workspace.workspacePath),
    mode:
      project &&
      t(
        project.executionMode === 'git_worktree'
          ? 'workbench.execution_mode_git_worktree'
          : 'workbench.execution_mode_current_workspace'
      ),
  }
  return (
    <div className="mb-2 min-w-0 px-2 pt-1">
      <p aria-live="polite" aria-atomic="true" className="break-words leading-6">
        {message} {context && t(`workbench.home_guide.${context}`, details)}{' '}
        {props.controls.parallelSelection?.selectedKeys.size
          ? t('workbench.parallel_models_description')
          : props.configured && t('workbench.home_guide.configured')}
      </p>
      <div className="mt-1 flex flex-wrap gap-1">
        {actions.map((action, index) => (
          <Button
            key={action.id}
            type="button"
            size="sm"
            className="max-w-full whitespace-normal"
            variant={index === 0 ? 'outline' : 'ghost'}
            data-testid={`home-guide-${action.id}`}
            aria-haspopup={action.popup}
            onClick={action.run}
          >
            {action.label}
          </Button>
        ))}
      </div>
    </div>
  )
}
