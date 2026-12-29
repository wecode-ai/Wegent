import { useId, useMemo, useState, useSyncExternalStore, type Ref, type ReactNode } from 'react'
import type { Attachment } from '@wegent/chat-core/runtime'
import { projectDirectory } from '../projectDirectory'
import { ComposerProjectSelector } from '../composer/ComposerProjectSelector'
import type { ComposerExternalMentionCandidate } from '../composer/composerAutocompleteInputTypes'
import { ProjectComposerBody, ComposerToolbar, type ComposerInputHandle } from '../composer'
import { ComposerAutocompleteInput } from '../composer/ComposerAutocompleteInput'
import { ComposerAttachmentBadges } from '../issue-detail/ComposerAttachmentBadges'
import type { AttachmentImageServices } from '../issue-detail/AttachmentImageView'
import { ComposerErrorBanner } from '../composer/ComposerErrorBanner'
import type { CollaborationTranslate } from '../i18n'
import type {
  CollaborationMember,
  CollaborationProject,
  CollaborationWorkspace,
  CollaborationIssue,
} from '../types'
import { parseComposerMentions } from '../composer/composerMentions'
import { IssueOwnerPicker } from './IssueOwnerPicker'
import {
  createIssueHomeAttachmentDraft,
  type IssueHomePendingFile,
} from './issueHomeAttachmentDraft'
import { issueHomeOwners, type IssueHomeOwner } from './issueHomeOwners'
import type { CollaborationGroup } from '../types'
import type { SharedWorkspaceApi, WorkspaceProjectAgent } from '../ports/SharedWorkspaceApi'
import { BrowserIssueHomeTask, type BrowserIssueHomeTaskDraft } from './BrowserIssueHomeTask'
import { IssueHomeModeTabs } from './IssueHomeModeTabs'

const emptyAgents: WorkspaceProjectAgent[] = []
const emptyGroups: CollaborationGroup[] = []

type PendingFile = IssueHomePendingFile
export interface IssueHomeTaskComposerProps {
  active?: boolean
  selectedProject?: CollaborationProject
  projects: CollaborationProject[]
  workspaces?: CollaborationWorkspace[]
  projectId: string
  onSelectProject(id: string): void
  projectLabel: string
  ref: Ref<ComposerInputHandle>
  value: string
  onChange(value: string): void
  onDraftChange?(value: string): void
  ownerControl?: ReactNode
  environmentNotice?: ReactNode
  onSubmit(value: string, standInDeviceId?: string, standInId?: string): Promise<boolean>
  disabled: boolean
  placeholder: string
  error: string | null
  members: ComposerExternalMentionCandidate[]
  attachments: Attachment[]
  onFileSelect(files: File | File[]): void
  onRemoveAttachment(id: number): void
  pendingFiles?: File[]
  onRemovePendingFile(file: File): void
  onResetDraft?(): void
  onPendingChange?(pending: boolean): void
  projectControl?: ReactNode
  onTaskCreated?(
    issue: CollaborationIssue,
    task: import('../ports/SharedWorkspaceApi').WorkspaceRuntimeTaskAddress,
    confirmed?: boolean
  ): void
}
const images: AttachmentImageServices<PendingFile> = {
  identity: item => String(item.id),
  async load(item) {
    const url = URL.createObjectURL(item.file)
    return { url, release: () => URL.revokeObjectURL(url) }
  },
  async download(_item, url, filename) {
    const link = document.createElement('a')
    link.href = url
    link.download = filename
    link.click()
  },
}

/** Issue creation uses the same editor, autocomplete, surface and toolbar as Tasks. */
export function IssueHomeComposer({
  ref,
  value,
  onChange,
  onDraftProjectChange,
  onSubmit,
  pending,
  members,
  agents = emptyAgents,
  groups = emptyGroups,
  issues = [],
  projects,
  workspaces,
  projectId,
  onSelectProject,
  translate,
  placeholder,
  projectLabel,
  error,
  environmentNotice,
  renderTaskComposer,
  browserHome,
  currentUserId,
}: {
  currentUserId?: number
  ref: Ref<ComposerInputHandle>
  value: string
  onChange(value: string): void
  onDraftProjectChange?(id: string | null): void
  onSubmit(
    content: string,
    owner: IssueHomeOwner | null,
    files: File[],
    standInDeviceId?: string,
    standInId?: string
  ): Promise<boolean>
  pending: boolean
  members: CollaborationMember[]
  agents?: WorkspaceProjectAgent[]
  groups?: CollaborationGroup[]
  issues?: CollaborationIssue[]
  projects: CollaborationProject[]
  workspaces?: CollaborationWorkspace[]
  projectId: string
  onSelectProject(id: string): void
  translate: CollaborationTranslate
  placeholder: string
  projectLabel: string
  memberLabel: string
  error: string | null
  environmentNotice?: ReactNode
  renderTaskComposer?(props: IssueHomeTaskComposerProps): ReactNode
  browserHome?: {
    api: SharedWorkspaceApi
    translate(key: string): string
    onTaskCreated: NonNullable<IssueHomeTaskComposerProps['onTaskCreated']>
  }
}) {
  const [taskMode, setTaskMode] = useState(false)
  const [taskPending, setTaskPending] = useState(false)
  const [taskDrafts] = useState(() => new Map<string, BrowserIssueHomeTaskDraft>())
  const composerId = useId()
  const [attachmentDraft] = useState(createIssueHomeAttachmentDraft)
  const files = useSyncExternalStore(
    attachmentDraft.subscribe,
    attachmentDraft.getSnapshot,
    attachmentDraft.getSnapshot
  )
  const [referenceError, setReferenceError] = useState(false)
  const [draft, setDraft] = useState({ external: value, value })
  if (draft.external !== value) setDraft({ external: value, value })
  const [ownerOverride, setOwnerOverride] = useState<{
    projectId: string
    id: string | null
  } | null>(null)
  const candidates = useMemo(
    () =>
      issueHomeOwners(projectId, members, agents, groups, translate).map(candidate =>
        candidate.owner.kind === 'user' && String(candidate.owner.id) === String(currentUserId)
          ? {
              ...candidate,
              title: `${candidate.title} · ${translate('issue_creation.do_myself', '我来做')}`,
            }
          : candidate
      ),
    [members, agents, groups, projectId, translate, currentUserId]
  )
  const draftText = draft.external === value ? draft.value : value
  const updateDraftProject = (text: string) => {
    const dirty = Boolean(text || attachmentDraft.getSnapshot().length)
    if (!dirty || projectId) onDraftProjectChange?.(dirty ? projectId : null)
  }
  const addFiles: typeof attachmentDraft.add = input => {
    attachmentDraft.add(input)
    updateDraftProject(draftText)
  }
  const removeFiles: typeof attachmentDraft.remove = matches => {
    attachmentDraft.remove(matches)
    updateDraftProject(draftText)
  }
  const removeFile = (id: number | string) => removeFiles(item => item.id === id)
  const issueCandidates = issues.map(issue => ({
    id: `issue-${issue.id}`,
    type: 'issue' as const,
    title: `#${issue.sequence_number} ${issue.title}`,
    metaLabel: 'Issue',
    reference: `[$#${issue.sequence_number} ${issue.title.replace(/[[\]\n]/g, '')}](wework-issue://${encodeURIComponent(projectId)}/${encodeURIComponent(issue.id)})`,
    testId: `collaboration-home-mention-issue-${issue.id}`,
    searchAliases: [issue.title, String(issue.sequence_number)],
  }))
  const firstMentionedMember = (draft: string) => {
    for (const mention of parseComposerMentions(draft)) {
      const member = candidates.find(candidate => candidate.reference === mention.reference)
      if (member) return member.id
    }
    return null
  }
  const draftChanged = (nextValue: string) => {
    setDraft({ external: value, value: nextValue })
    if (Boolean(draftText) !== Boolean(nextValue)) updateDraftProject(nextValue)
  }
  const automaticOwner = firstMentionedMember(draftText)
  const ownerId = ownerOverride?.projectId === projectId ? ownerOverride.id : automaticOwner
  const ownerControl = (
    <IssueOwnerPicker
      showLabel={Boolean(renderTaskComposer)}
      owners={candidates}
      value={ownerId}
      disabled={pending}
      translate={translate}
      onChange={id => setOwnerOverride({ projectId, id })}
    />
  )
  const submit = async (
    draft: string,
    standInDeviceId?: string,
    standInId?: string,
    startTask?: (content: string, files: File[]) => Promise<boolean>
  ) => {
    if (!projectId) return false
    const mentions = parseComposerMentions(draft)
    if (
      mentions.some(
        mention =>
          /\]\(wework-(member|agent|group|issue):\/\//.test(mention.reference) &&
          ![...candidates, ...issueCandidates].some(
            candidate => candidate.reference === mention.reference
          )
      )
    ) {
      setReferenceError(true)
      return false
    }
    setReferenceError(false)
    const selectedOwner =
      ownerOverride?.projectId === projectId ? ownerOverride.id : firstMentionedMember(draft)
    if (selectedOwner && !candidates.some(candidate => candidate.id === selectedOwner)) {
      setReferenceError(true)
      return false
    }
    let content = draft
    for (const mention of [...mentions].reverse()) {
      if (/\]\(wework-(member|agent|group):\/\//.test(mention.reference)) {
        content = content.slice(0, mention.start) + mention.name + content.slice(mention.end)
      }
    }
    const pendingFiles = files.map(item => item.file)
    const accepted = startTask
      ? await startTask(content.trim(), pendingFiles)
      : await onSubmit(
          content.trim(),
          candidates.find(candidate => candidate.id === selectedOwner)?.owner ?? null,
          pendingFiles,
          ...(standInDeviceId ? [standInDeviceId, ...(standInId ? [standInId] : [])] : [])
        )
    if (accepted) {
      resetDraft()
      onChange('')
    }
    return accepted
  }
  const resetDraft = () => {
    attachmentDraft.reset()
    onDraftProjectChange?.(null)
    setOwnerOverride(null)
    setDraft({ external: value, value: '' })
  }
  const project = projectDirectory.byId(projects).get(projectId)
  const hostComposer = Boolean(renderTaskComposer)
  const projectOptions = useMemo(
    () =>
      hostComposer ? [] : projects.map(project => ({ value: project.id, label: project.name })),
    [projects, hostComposer]
  )
  const projectSelector = (
    <ComposerProjectSelector
      testId="collaboration-issue-project"
      labelTestId="collaboration-issue-project-label"
      label={browserHome?.translate('personalHome.collaborationProject') ?? projectLabel}
      value={projectId}
      disabled={pending || taskPending}
      onChange={onSelectProject}
      options={projectOptions}
    />
  )
  const validationError = referenceError ? translate('issue_creation.invalid_reference') : null
  if (renderTaskComposer)
    return (
      <>
        {renderTaskComposer({
          selectedProject: project,
          projects,
          workspaces,
          projectId,
          onSelectProject,
          projectLabel,
          ref,
          value,
          onChange,
          onDraftChange: draftChanged,
          ownerControl,
          environmentNotice,
          onSubmit: submit,
          disabled: pending,
          placeholder,
          error: validationError ?? error,
          members: [...candidates, ...issueCandidates],
          attachments: files,
          pendingFiles: files.map(item => item.file),
          onRemovePendingFile: file => removeFiles(item => item.file === file),
          onResetDraft: resetDraft,
          onFileSelect: addFiles,
          onRemoveAttachment: removeFile,
        })}
      </>
    )
  const renderComposer = (task?: {
    controls: ReactNode
    pending: boolean
    ready: boolean
    error: string | null
    submit(content: string, files: File[]): Promise<boolean>
  }) => (
    <>
      <ComposerErrorBanner error={validationError ?? task?.error ?? error} />
      <ProjectComposerBody
        workBar={
          task ? (
            <>
              {projectSelector}
              {task.controls}
            </>
          ) : (
            projectSelector
          )
        }
        ref={ref}
        translate={translate}
        value={value}
        onChange={draft => {
          draftChanged(draft)
          onChange(draft)
        }}
        onSubmit={value => submit(value, undefined, undefined, task?.submit)}
        disabled={pending || (task?.pending ?? false)}
        requireText
        isModelSelectionReady={Boolean(projectId) && (task?.ready ?? true)}
        placeholder={
          browserHome && !task
            ? browserHome.translate('issue_creation.web_record_placeholder')
            : placeholder
        }
        inputTestId={task ? 'personal-home-task-content' : 'collaboration-home-issue-content'}
        attachments={[]}
        uploadingCount={0}
        attachmentErrorCount={0}
        onFileSelect={addFiles}
        onRemoveAttachment={removeFile}
        renderAttachments={() => (
          <ComposerAttachmentBadges
            attachments={files}
            uploadingFiles={new Map()}
            errors={new Map()}
            onRemoveAttachment={removeFile}
            imageServices={images}
            labels={{
              removeAttachment: translate('todo.remove_attachment'),
              pastedText: translate('todo.pasted_text_attachment'),
              addingText: translate('todo.adding_pasted_text_attachment'),
              showText: translate('todo.show_text_attachment'),
              appshot: translate('todo.appshot_attachment'),
            }}
          />
        )}
        renderEditor={props => (
          <ComposerAutocompleteInput
            {...props}
            translate={translate}
            mentionScope="external"
            externalMentionCandidates={[...candidates, ...issueCandidates]}
          />
        )}
        renderToolbar={props => (
          <ComposerToolbar
            {...props}
            translate={translate}
            disabled={pending || task?.pending}
            showExecutionTools={false}
            models={[]}
            selectedModel={null}
            selectedModelOptions={{}}
            isModelSelectionReady={Boolean(projectId) && (task?.ready ?? true)}
            renderModelSelector={() => null}
            onSelectModel={() => {}}
            onSelectModelOption={() => {}}
            onFileSelect={addFiles}
            sendButtonTestId={task ? 'personal-home-start-task' : 'collaboration-home-create-issue'}
            sendButtonLabel={
              browserHome
                ? browserHome.translate(
                    task ? 'issue_creation.create_task' : 'issue_creation.record_submit'
                  )
                : undefined
            }
            leadingContext={task ? undefined : ownerControl}
          />
        )}
      />
    </>
  )
  if (!browserHome)
    return (
      <>
        {environmentNotice}
        {renderComposer()}
      </>
    )
  const runtime = browserHome.api.runtime
  const taskAvailable = Boolean(runtime && browserHome.api.taskBindings)
  const mode = taskMode && taskAvailable ? 'task' : 'record'
  return (
    <section
      className="flex w-full min-w-0 flex-col gap-3"
      data-testid="collaboration-issue-workspace"
    >
      <IssueHomeModeTabs
        id={composerId}
        taskMode={mode === 'task'}
        taskAvailable={taskAvailable}
        disabled={pending || taskPending}
        onChange={setTaskMode}
        translate={browserHome.translate}
      />
      {environmentNotice}
      <div
        id={composerId + '-' + mode + '-panel'}
        role="tabpanel"
        aria-labelledby={composerId + '-' + mode + '-tab'}
      >
        {mode === 'task' && runtime && project ? (
          <BrowserIssueHomeTask
            key={project.id}
            api={browserHome.api}
            runtime={runtime}
            project={project}
            drafts={taskDrafts}
            translate={translate}
            onCreated={browserHome.onTaskCreated}
            translateStatus={browserHome.translate}
            onPendingChange={setTaskPending}
            render={renderComposer}
          />
        ) : (
          renderComposer()
        )}
      </div>
    </section>
  )
}
