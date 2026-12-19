import { inactiveRecipientError, useIssueAssigneeController } from './useIssueAssigneeController'
import { useIssueDetailAttachmentActions } from './useIssueDetailAttachmentActions'
import { useIssueDescriptionOverflow } from './useIssueDescriptionOverflow'
import { IssueDescriptionLoadContext } from './IssueDescriptionLoad'
import { useIssuePendingFiles } from './issuePendingFiles'
import { useEditorFocusRequest } from '../dom-events'
import { useIssueDetailCollections } from './useIssueDetailCollections'
import { useCommentChildIssue } from './useCommentChildIssue'
import { composerMarkdownText } from '../composer/composerMarkdownParser'
import { useIssueFieldSaves } from './useIssueFieldSaves'
import { useIssueTitleSize } from './useIssueTitleSize'
import { persistIssueDetailFields } from './persistIssueDetailFields'
import { createIssueCommentActions, defaultIssueCommentBoard } from './issueCommentActions'
import { runnerEnvironmentError } from '../execution-environment/runnerEnvironmentError'
import { collectProjectTags } from '../project-board/projectTags'
import {
  useCallback,
  useContext,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type SetStateAction,
} from 'react'
import {
  issueExecutionElapsedMinutes,
  isScheduleRangeInvalid,
  issueAssigneeTarget,
  parseIssueAssigneeTarget,
  useIssueDetailDraft,
  type DueDateSourceContext,
  type IssueDetailDraftValue,
  type IssueAssigneeTarget,
  type SharedIssueDetailCreateInput,
} from './index'
import { issueDraftFromText } from '../issueDraft'
import { canManageCollaborationIssueSecurity } from '../permissions'
import { markdownAttachmentRows } from './attachmentMarkdown'
import { useIssueCreation } from './useIssueCreation'
import {
  issueEditorStatuses,
  memberNameById,
  todoDraftKey,
  readTodoDraft,
  descendantIds,
  todoDueDateFromSource,
  type CloudLoopItem,
  type CloudLoopItemCollaborator,
  type AttachmentRow,
  type TodoEditorProps,
} from './issueEditorSupport'

export function useSharedIssueDetailModel(props: TodoEditorProps) {
  const { allItems, onClose } = props
  const editorPort = props.port
  const extensions = props.extensions
  const t = props.translate ?? ((_key: string, fallback = _key) => fallback)
  const showChildren = props.showChildren !== false
  const showAssignee = props.showAssignee !== false
  const createProps = props.mode === 'create' ? props : null
  const draftForm = createProps?.draftForm
  const editProps = props.mode === 'edit' ? props : null
  const isCreate = createProps !== null
  const canStartWork = !isCreate && props.canStartWork !== false && Boolean(props.onCreateTask)
  const editable = (isCreate && !props.closeDisabled) || editProps?.editable === true
  const workspacePanel = props.presentation === 'workspace-panel'
  const createModal = isCreate && !workspacePanel && props.presentation !== 'embedded'
  const readFirst = workspacePanel && props.readFirst === true && !isCreate
  const showPanelControls = props.showPanelControls !== false
  const showFullscreenControl = props.showFullscreenControl !== false
  const item = editProps?.item ?? null
  const creation = useIssueCreation(editorPort)
  const isAITableEdit = item !== null && editProps?.project?.task_provider === 'dingtalk_aitable'
  const project = createProps?.project ?? editProps?.project
  const [commentChildren, setCommentChildren] = useState<CloudLoopItem[]>([])

  const statusOptions = issueEditorStatuses(
    project?.board_config?.statuses,
    t,
    !project && Boolean(draftForm || (item && !item.cloud_project_id))
  )

  const draftKey =
    createProps && !createProps.draftForm
      ? todoDraftKey(createProps.project.id, createProps.draftScope ?? createProps.initialStatus)
      : null
  const [draft] = useState(() => (draftKey ? readTodoDraft(draftKey) : null))
  const [createMilestoneId, setCreateMilestoneId] = useState<string | null>(
    draft ? draft.milestoneId : (createProps?.initialMilestoneId ?? null)
  )

  const fieldSaves = useIssueFieldSaves(
    item,
    updated => {
      if (props.mode === 'edit') props.onUpdated(updated)
    },
    extensions?.onSaveError
  )
  const pendingDraftFields = useMemo(
    () =>
      new Set([
        ...fieldSaves.pendingFields,
        ...(fieldSaves.pendingFields.has('schedule') ? ['startDate', 'dueDate'] : []),
      ]),
    [fieldSaves.pendingFields]
  )
  const {
    draft: issueDraft,
    getDescriptionBase,
    getDraft,
    setField: setIssueDraftField,
    dirty: issueDirty,
    restoredContentDirty,
  } = useIssueDetailDraft({
    source: item,
    storage: draftKey ? { key: draftKey, milestoneId: createMilestoneId } : undefined,
    allowedParentIds: allItems.map(candidate => candidate.id),
    pendingFields: pendingDraftFields,
    initial: draftForm?.initial ?? {
      title: createProps?.initialTitle ?? draft?.title ?? '',
      description: draft?.markdown ?? '',
      status: createProps?.initialStatus ?? 'inbox',
      priority: draft?.priority ?? 'none',
      parentId: draft?.parentId ?? createProps?.initialParent?.id ?? '',
      startDate: draft?.startDate ?? '',
      dueDate: draft?.dueDate ?? '',
      assigneeTarget: draft?.assigneeTarget ?? '',
      tags: draft?.tags ?? createProps?.initialTags ?? [],
    },
    normalizeDescription: extensions?.normalizeDescription,
    startDateFromSource: extensions?.startDateFromSource ?? todoDueDateFromSource,
    dueDateFromSource: extensions?.dueDateFromSource ?? todoDueDateFromSource,
  })
  const [editingContent, setEditingContent] = useState(!readFirst || restoredContentDirty)
  const {
    title,
    description,
    status,
    priority,
    parentId,
    startDate,
    dueDate,
    assigneeTarget,
    tags,
  } = issueDraft

  function setDraftField<K extends keyof IssueDetailDraftValue>(
    field: K,
    value: SetStateAction<IssueDetailDraftValue[K]>
  ) {
    const dirty = setIssueDraftField(field, value)
    draftForm?.onDirtyChange?.(dirty)
  }
  const setTitle = (value: SetStateAction<string>) => setDraftField('title', value)
  const setDescription = (value: SetStateAction<string>) => setDraftField('description', value)
  const collections = useIssueDetailCollections(props)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const assigneeController = useIssueAssigneeController({
    props,
    item,
    project,
    editorPort,
    collections,
    fieldSaves,
    assigneeTarget,
    setIssueDraftField,
    setDraftField,
    getDraft,
    setSaveError,
    t,
  })
  const createCommentChild = useCommentChildIssue({
    port: editorPort,
    project,
    parent: item,
    resolveTarget: assigneeController.resolveAssigneeTarget,
    assign: assigneeController.persistAssignee,
    onCreated: child =>
      setCommentChildren(current => [...current.filter(value => value.id !== child.id), child]),
  })

  function saveScheduleRange(start: string, due: string) {
    if (!item || !editable || isScheduleRangeInvalid(start, due)) return
    void fieldSaves.save('schedule', source => {
      const convert = (
        value: string,
        original: string | null,
        from: typeof todoDueDateFromSource,
        to?: (value: string, context: DueDateSourceContext) => string
      ) =>
        value
          ? (to?.(value, {
              sourceValue: original,
              sourceInputValue: from(original),
            }) ?? value)
          : null
      return persistIssueDetailFields(
        source,
        {
          start_at: convert(
            start,
            source.start_at ?? null,
            extensions?.startDateFromSource ?? todoDueDateFromSource,
            extensions?.startDateToSource
          ),
          due_at: convert(
            due,
            source.due_at,
            extensions?.dueDateFromSource ?? todoDueDateFromSource,
            extensions?.dueDateToSource
          ),
        },
        editorPort.issues
      )
    })
  }

  function setScheduleRange(nextStart: string, nextDue: string) {
    setDraftField('startDate', nextStart)
    setDraftField('dueDate', nextDue)
    saveScheduleRange(nextStart, nextDue)
  }

  function changeProperty<K extends keyof IssueDetailDraftValue>(
    field: K,
    value: SetStateAction<IssueDetailDraftValue[K]>
  ) {
    if (field === 'assigneeTarget') {
      assigneeController.saveAssigneeProperty(value as SetStateAction<IssueAssigneeTarget>)
      return
    }
    const next =
      typeof value === 'function'
        ? (value as (current: IssueDetailDraftValue[K]) => IssueDetailDraftValue[K])(
            getDraft()[field]
          )
        : value
    setDraftField(field, next)
    if (!item || !editable) return
    if (field === 'startDate' || field === 'dueDate') {
      const start = field === 'startDate' ? (next as string) : startDate
      const due = field === 'dueDate' ? (next as string) : dueDate
      saveScheduleRange(start, due)
      return
    }
    const key = field === 'parentId' ? 'parent_id' : field
    void fieldSaves.save(field, async source => {
      try {
        return await persistIssueDetailFields(
          source,
          { [key]: field === 'parentId' ? next || null : next },
          editorPort.issues
        )
      } catch (error) {
        if (field === 'status' && runnerEnvironmentError(error, t)) {
          const latest = fieldSaves.getSource() ?? item
          if (latest?.id === source.id)
            setIssueDraftField('status', current => (current === next ? latest.status : current))
        }
        throw error
      }
    })
  }
  const setStatus = (value: SetStateAction<CloudLoopItem['status']>) =>
    changeProperty('status', value)
  const setPriority = (value: SetStateAction<CloudLoopItem['priority']>) =>
    changeProperty('priority', value)
  const setDueDate = (value: SetStateAction<string>) => changeProperty('dueDate', value)
  const setStartDate = (value: SetStateAction<string>) => changeProperty('startDate', value)
  const scheduleRangeInvalid = isScheduleRangeInvalid(startDate, dueDate)
  const setTags = (value: SetStateAction<string[]>) => changeProperty('tags', value)
  const tagSuggestions = collectProjectTags(
    createProps?.project ?? editProps?.project ?? {},
    allItems
  ).sort((a, b) => a.localeCompare(b, 'zh-CN'))
  const pendingAttachments = useIssuePendingFiles(
    editorPort,
    draftKey
      ? JSON.stringify([
          draftKey,
          project?.project_store,
          props.currentUserId ?? project?.current_user_id,
          project?.access_role,
        ])
      : null
  )
  const { files: pendingFiles, fileId: pendingFileId } = pendingAttachments
  const {
    deliveries,
    setDeliveries,
    selectedDelivery,
    setSelectedDelivery,
    tasks,
    attachments,
    collaborators,
    setCollaborators,
    projectMembers,
    projectAgents,
    projectGroups,
    refreshExecutionArtifacts,
    openDelivery,
  } = collections
  const [editingDelivery, setEditingDelivery] = useState<{ id: string } | null>(null)

  const [inlinePreviewAttachmentIds, setInlinePreviewAttachmentIds] = useState<Set<string>>(
    new Set()
  )

  const [addingCollaborator, setAddingCollaborator] = useState(false)
  const collaboratorAvailabilityId = useId()
  const collaboratorEditingSupported = editorPort.collaborators.editingSupported !== false
  const canEditCollaborators =
    editable && collaboratorEditingSupported && editorPort.collaborators.canEdit !== false
  const collaboratorAvailabilityNote = !collaboratorEditingSupported ? (
    <span
      id={collaboratorAvailabilityId}
      data-testid="issue-collaborators-unavailable"
      className="min-w-0 max-w-full whitespace-normal break-words text-xs text-text-secondary"
    >
      {t('todo.collaborators_unavailable', '此项目暂不支持编辑参与者')}
    </span>
  ) : null
  const [collaboratorBusy, setCollaboratorBusy] = useState(false)
  const [collaboratorError, setCollaboratorError] = useState<string | null>(null)
  const [descriptionExpanded, setDescriptionExpanded] = useState(false)
  const [expandedRailSections, setExpandedRailSections] = useState<Record<string, boolean>>({})
  const descriptionDirty = Boolean(
    item &&
    description !==
      (extensions?.normalizeDescription ?? ((value: string) => value))(item.description ?? '')
  )
  const descriptionLoad = useContext(IssueDescriptionLoadContext)
  const descriptionBodyMissing = descriptionLoad?.issueId === item?.id && descriptionLoad?.bodyMissing
  const savingDescription = fieldSaves.pendingFields.has('description')
  const titleScope = `${isCreate ? 'create' : 'edit'}:${project?.id ?? ''}:${item?.id ?? ''}`
  const [invalidTitleScope, setInvalidTitleScope] = useState<string | null>(null)
  const titleInvalid = invalidTitleScope === titleScope && !title.trim()
  const titleErrorId = useId()
  async function saveTitle() {
    if (!editable) return
    if (!title.trim()) {
      setInvalidTitleScope(titleScope)
      fieldSaves.discardFailure('title')
      return
    }
    setInvalidTitleScope(null)
    if (!item) return
    const next = title.trim()
    setTitle(next)
    if (next === (fieldSaves.getSource() ?? item).title && !fieldSaves.pendingFields.has('title')) {
      fieldSaves.discardFailure('title')
      return
    }
    await fieldSaves.save('title', source =>
      persistIssueDetailFields(source, { title: next }, editorPort.issues)
    )
  }

  const [fullScreen, setFullScreen] = useState(false)
  const [assignmentChainOpen, setAssignmentChainOpen] = useState(false)
  const [assignmentChainTrigger, setAssignmentChainTrigger] = useState<HTMLButtonElement | null>(
    null
  )
  const [statusHistoryOpen, setStatusHistoryOpen] = useState(false)
  const [statusHistoryAnchor, setStatusHistoryTrigger] = useState<HTMLButtonElement | null>(null)
  const detailScrollRef = useRef<HTMLDivElement>(null)
  const titleRef = useIssueTitleSize({
    value: title,
    issueId: item?.id ?? null,
    editing: editingContent,
    expanded: fullScreen,
    workspacePanel,
  })
  const descriptionWidget = useIssueDescriptionOverflow(
    workspacePanel && !descriptionExpanded,
    description
  )
  const descriptionCollapseRef = descriptionWidget.target
  const descriptionOverflowing = descriptionWidget.overflowing
  const descriptionId = useId()
  const repeatedDescriptionHeading = useMemo(() => {
    if (!workspacePanel || editingContent) return false
    const heading = composerMarkdownText(description, { firstLine: true })
    return heading === title.trim() && composerMarkdownText(description) !== heading
  }, [description, editingContent, title, workspacePanel])
  const descriptionCanExpand = descriptionOverflowing || repeatedDescriptionHeading
  const propertiesTriggerRef = useRef<HTMLButtonElement>(null)
  const [propertiesExpanded, setPropertiesExpanded] = useState(false)
  const propertiesId = useId()
  const [contentFocusRequest, setContentFocusRequest] = useState<{
    target: 'title' | 'description'
  } | null>(null)

  const beginContentEditing = useCallback(
    (target: 'title' | 'description') => {
      if (!readFirst || !editable || editingContent || descriptionBodyMissing) return
      setContentFocusRequest({ target })
      setDescriptionExpanded(true)
      setEditingContent(true)
    },
    [descriptionBodyMissing, editable, editingContent, readFirst]
  )

  const contentFocusTarget = useMemo(
    () => ({
      get current() {
        const element =
          contentFocusRequest?.target === 'title'
            ? titleRef.current
            : (descriptionCollapseRef.current?.querySelector<HTMLElement>(
                '[contenteditable="true"], textarea'
              ) ?? null)
        return element
          ? {
              element,
              focus() {
                element.focus()
                if (
                  element instanceof HTMLTextAreaElement &&
                  contentFocusRequest?.target === 'title'
                )
                  element.setSelectionRange(element.value.length, element.value.length)
              },
            }
          : null
      },
    }),
    [contentFocusRequest, descriptionCollapseRef, titleRef]
  )
  useEditorFocusRequest(contentFocusTarget, contentFocusRequest, {
    enabled: editingContent && contentFocusRequest !== null,
  })
  const editItemId = item?.id ?? null
  const attachmentActions = useIssueDetailAttachmentActions({
    editorPort,
    extensions,
    t,
    editable,
    editItemId,
    collections,
    pendingAttachments,
    isCreate,
  })
  const allAttachments = useMemo(() => {
    const merged = new Map<string, AttachmentRow>()
    markdownAttachmentRows(description).forEach(attachment =>
      merged.set(attachment.id, { ...attachment, content_type: null })
    )
    attachments.forEach(attachment => merged.set(attachment.id, attachment))
    return Array.from(merged.values())
  }, [attachments, description])
  const visibleAttachments = useMemo(() => {
    const inlineAttachmentIds = new Set(
      markdownAttachmentRows(description).map(attachment => attachment.id)
    )
    return allAttachments.filter(
      attachment =>
        !inlineAttachmentIds.has(attachment.id) || !inlinePreviewAttachmentIds.has(attachment.id)
    )
  }, [allAttachments, description, inlinePreviewAttachmentIds])
  const effectiveTasks = useMemo(() => {
    if (!props.initialTaskBindings) return tasks
    const initialTaskIds = new Set(props.initialTaskBindings.map(task => String(task.id)))
    return [
      ...props.initialTaskBindings,
      ...tasks.filter(task => !initialTaskIds.has(String(task.id))),
    ]
  }, [props.initialTaskBindings, tasks])

  const excludedParentIds = item ? descendantIds(allItems, item.id) : new Set<string>()
  if (item) excludedParentIds.add(item.id)
  const parentOptions = allItems.filter(candidate => !excludedParentIds.has(candidate.id))
  const childIssueId = item?.id
  const childIssueProjectId = item?.cloud_project_id
  const { childItems, childProgress } = useMemo(() => {
    const childItems: CloudLoopItem[] = []
    const childProgress = { approval: 0, active: 0, idle: 0, done: 0 }
    if (!childIssueId) return { childItems, childProgress }

    const byId = new Map<string, CloudLoopItem>()
    for (const child of commentChildren) byId.set(child.id, child)
    for (const child of allItems) byId.set(child.id, child)
    for (const child of byId.values()) {
      if (
        child.parent_id !== childIssueId ||
        child.cloud_project_id !== childIssueProjectId ||
        (workspacePanel && child.can_view_detail === false)
      ) {
        continue
      }
      childItems.push(child)
      if (child.status === 'completed') childProgress.done++
      else if (child.status === 'in_progress' || child.status === 'in_review')
        childProgress.active++
      else childProgress.idle++
    }
    return { childItems, childProgress }
  }, [allItems, commentChildren, childIssueId, childIssueProjectId, workspacePanel])
  const itemHasActiveTask = item ? (extensions?.isExecutionActive?.(item) ?? false) : false
  const displayedTasks = props.showCurrentTaskOnly
    ? itemHasActiveTask
      ? effectiveTasks.slice(0, 1)
      : []
    : effectiveTasks
  const executionChildItems = showChildren || props.onOpenRelatedIssue ? [] : childItems
  const executionTaskCount = executionChildItems.length + displayedTasks.length
  const hasExecutionDetails =
    executionTaskCount > 0 || deliveries.length > 0 || (showChildren && childItems.length > 0)
  const executionElapsedMinutes = issueExecutionElapsedMinutes(item?.ai_state)
  const executionElapsedLabel =
    executionElapsedMinutes === null
      ? t('todo.not_started', '未开始')
      : executionElapsedMinutes < 60
        ? t('todo.elapsed_minutes', '{{count}} 分钟', {
            count: executionElapsedMinutes,
          })
        : executionElapsedMinutes < 1440
          ? t('todo.elapsed_hours', '{{count}} 小时', {
              count: Math.floor(executionElapsedMinutes / 60),
            })
          : t('todo.elapsed_days', '{{count}} 天', {
              count: Math.floor(executionElapsedMinutes / 1440),
            })
  const hasDraftContent = Boolean(
    title ||
    description ||
    priority !== 'none' ||
    parentId ||
    startDate ||
    dueDate ||
    assigneeTarget ||
    tags.length > 0 ||
    pendingFiles.length > 0
  )
  const pendingAttachmentRows: AttachmentRow[] = pendingFiles.map(file => ({
    id: pendingFileId(file),
    display_name: file.name,
    content_type: file.type || null,
    size_bytes: file.size,
  }))
  const readPendingAttachment = useCallback(
    async (attachmentId: string) => {
      const file = pendingFiles.find(candidate => pendingFileId(candidate) === attachmentId)
      if (!file) throw new Error('Pending attachment is unavailable')
      return file
    },
    [pendingFileId, pendingFiles]
  )
  const childRailExpanded = Boolean(expandedRailSections.children)
  const executionRailExpanded = Boolean(expandedRailSections.executions)
  const deliveryRailExpanded = Boolean(expandedRailSections.deliveries)
  const visibleRailChildren = childRailExpanded ? childItems : childItems.slice(0, 2)
  const visibleRailTasks = executionRailExpanded ? effectiveTasks : effectiveTasks.slice(0, 2)
  const visibleRailDeliveries = deliveryRailExpanded ? deliveries : deliveries.slice(0, 2)
  const toggleRailSection = (section: 'children' | 'executions' | 'deliveries') => {
    setExpandedRailSections(current => ({
      ...current,
      [section]: !current[section],
    }))
  }
  const statusLabel =
    statusOptions.find(option => option.id === status)?.name ?? t('todo.not_set', '未设置')
  const parentItem = allItems.find(candidate => candidate.id === parentId)
  const { canAssign } = assigneeController
  const boardCommentActions =
    item && editProps && (editable || canAssign)
      ? createIssueCommentActions({
          issue: item,
          board: project
            ? (props.commentBoard ?? defaultIssueCommentBoard(project, allItems, statusOptions, t))
            : undefined,
          statuses: statusOptions,
          editable,
          canAssign,
          currentUserId: props.currentUserId ?? project?.current_user_id,
          confirmAssignee: target =>
            assigneeController.confirmOutsideTarget(target as IssueAssigneeTarget),
          issues: editorPort.issues,
          onUpdated: updated => {
            if (collections.isActive()) editProps.onUpdated(updated)
          },
          translate: t,
        })
      : undefined
  const commentActions = boardCommentActions && {
    ...boardCommentActions,
    async move(target: string) {
      if (!boardCommentActions.assigneeMoves?.includes(target))
        return boardCommentActions.move(target)
      return assigneeController.runIssueAssignment(async owner => {
        const result = await boardCommentActions.move(target)
        if (result !== false) assigneeController.completeIssueAssignment(owner)
        return result
      })
    },
  }
  const canManageIssueSecurity =
    project !== undefined && canManageCollaborationIssueSecurity(project)
  const creator = item
    ? item.created_by_user_name ||
      (item.created_by_user_id === project?.current_user_id ? project.current_user_name : null) ||
      memberNameById(projectMembers, item.created_by_user_id) ||
      (item.created_by_user_id > 0 ? `#${item.created_by_user_id}` : '—')
    : null
  const createTitle = title.trim() || issueDraftFromText(description).title

  async function submitCreate(notifyAssignee = true) {
    if (props.mode !== 'create' || !createTitle || saving || scheduleRangeInvalid) return
    if (props.draftForm && !title.trim()) return
    setSaving(true)
    setSaveError(null)
    if (props.draftForm) {
      try {
        await props.draftForm.submit(getDraft())
      } catch (cause) {
        if (collections.isActive())
          setSaveError(
            inactiveRecipientError(cause, t)?.message ??
              (cause instanceof Error ? cause.message : t('todo.save_issue_failed'))
          )
      } finally {
        if (collections.isActive()) setSaving(false)
      }
      return
    }
    const createInput: SharedIssueDetailCreateInput = {
      title: createTitle,
      description,
      priority,
      status,
      tags,
    }
    const startAt = startDate
      ? (extensions?.startDateToSource?.(startDate, {
          sourceValue: null,
          sourceInputValue: '',
        }) ?? startDate)
      : ''
    const dueAt = dueDate
      ? (extensions?.dueDateToSource?.(dueDate, {
          sourceValue: null,
          sourceInputValue: '',
        }) ?? dueDate)
      : ''
    const creatorName =
      props.project.current_user_name ||
      memberNameById(projectMembers, props.project.current_user_id ?? null)
    const createAssignee = parseIssueAssigneeTarget(assigneeTarget)
    const hasHumanAssignee = assigneeTarget.startsWith('user:')
    Object.assign(createInput, {
      ...(createMilestoneId ? { milestone_id: createMilestoneId } : {}),
      ...(parentId ? { parent_id: parentId } : {}),
      ...(startAt ? { start_at: startAt } : {}),
      ...(dueAt ? { due_at: dueAt } : {}),
      ...(creatorName ? { creator_name: creatorName } : {}),
      ...(hasHumanAssignee
        ? {
            assignee_user_id: createAssignee.assigneeUserId,
            notify_assignee: notifyAssignee,
          }
        : {}),
    })
    const create = async (
      overrides: Partial<SharedIssueDetailCreateInput> = {}
    ): Promise<CloudLoopItem> => {
      const target = await assigneeController.resolveAssigneeTarget(assigneeTarget)
      if (!collections.isActive()) throw new Error('Issue editor scope changed')
      const progress = await creation.create(
        props.project.id,
        { ...createInput, ...overrides },
        Boolean(target)
      )
      let created = progress.issue
      if (!collections.isActive()) return created
      // Human ownership must be part of creation so task.created automation
      // cannot start AI work before a follow-up assignment reaches the server.
      if (progress.syncAssignee && target !== issueAssigneeTarget(created)) {
        try {
          created = await assigneeController.persistAssignee(created, target, notifyAssignee)
        } catch (cause) {
          if (!(cause instanceof Error && cause.name === 'RunnerSelectionCancelled')) throw cause
          if (collections.isActive()) {
            setSaveError(
              t(
                'todo.created_assignment_cancelled',
                '任务已创建，已取消指派。重新提交可继续指派同一任务。'
              )
            )
          }
          return created
        }
      }
      if (!collections.isActive()) return created
      await creation.upload(created.id, pendingFiles)
      if (!collections.isActive()) return created
      if (draftKey) {
        localStorage.removeItem(draftKey)
        pendingAttachments.clearPersisted()
      }
      await props.onCreated(created)
      return created
    }
    try {
      await create()
    } catch (cause) {
      if (!collections.isActive()) return
      const handled = await props.onCreateError?.(cause, async (overrides = {}) => {
        setSaving(true)
        setSaveError(null)
        try {
          return await create(overrides)
        } finally {
          setSaving(false)
        }
      })
      if (handled) return
      setSaveError(
        inactiveRecipientError(cause, t)?.message ??
          (cause instanceof Error ? cause.message : t('todo.create_issue_failed', '创建任务失败'))
      )
    } finally {
      setSaving(false)
    }
  }

  async function saveDetails() {
    if (!item || !editable || descriptionBodyMissing || !descriptionDirty || savingDescription) return
    const base = getDescriptionBase()
    const updated = await fieldSaves.save('description', source => {
      const original =
        base && source.description !== base.description ? { ...source, ...base } : source
      return persistIssueDetailFields(original, { description }, editorPort.issues)
    })
    if (updated && readFirst && getDraft().description === description) {
      setEditingContent(false)
      setDescriptionExpanded(false)
    }
  }

  function cancelContentEditing() {
    if (!item || savingDescription) return
    fieldSaves.discardFailure('description')
    const source = fieldSaves.getSource() ?? item
    setDescription(
      (extensions?.normalizeDescription ?? ((value: string) => value))(source.description ?? '')
    )
    setSaveError(null)
    setEditingContent(false)
    setDescriptionExpanded(false)
  }

  async function addCollaborator(ids: number[]) {
    if (!canEditCollaborators || !editItemId || !ids.length || collaboratorBusy) return
    setCollaboratorBusy(true)
    setCollaboratorError(null)
    const owner = collections.getOwner()
    try {
      for (const id of ids) {
        const collaborator = await editorPort.collaborators.add(editItemId, id)
        if (collections.isActive(owner))
          setCollaborators(current => [
            ...current.filter(entry => entry.user_id !== id),
            collaborator,
          ])
      }
      if (collections.isActive(owner)) setAddingCollaborator(false)
    } catch (cause) {
      if (!collections.isActive(owner)) return
      setCollaboratorError(
        cause instanceof Error ? cause.message : t('todo.add_collaborator_failed', '添加参与者失败')
      )
      throw cause
    } finally {
      if (collections.isActive(owner)) setCollaboratorBusy(false)
    }
  }

  async function removeCollaborator(collaborator: CloudLoopItemCollaborator): Promise<boolean> {
    if (!canEditCollaborators || !editItemId || collaboratorBusy) return false
    setCollaboratorBusy(true)
    setCollaboratorError(null)
    const owner = collections.getOwner()
    try {
      await editorPort.collaborators.remove(editItemId, collaborator.user_id)
      if (!collections.isActive(owner)) return false
      setCollaborators(current => current.filter(entry => entry.id !== collaborator.id))
      return true
    } catch (cause) {
      if (!collections.isActive(owner)) return false
      setCollaboratorError(
        cause instanceof Error
          ? cause.message
          : t('todo.remove_collaborator_failed', '移除参与者失败')
      )
      return false
    } finally {
      if (collections.isActive(owner)) setCollaboratorBusy(false)
    }
  }

  function handleKeyDown(event: ReactKeyboardEvent) {
    // Portaled controls own their keyboard events even though React bubbles them here.
    if (event.defaultPrevented || !event.currentTarget.contains(event.target as Node)) return
    if (event.key === 'Escape' && !createModal) {
      event.stopPropagation()
      if (workspacePanel && editingContent && !savingDescription) {
        event.preventDefault()
        setEditingContent(false)
        setDescriptionExpanded(false)
        return
      }
      ;(props.onEscape ?? onClose)()
      return
    }
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault()
      if (isCreate) void submitCreate()
      else void saveDetails()
    }
  }

  function handleDrop(event: React.DragEvent) {
    event.preventDefault()
    if (draftForm) return
    if (isCreate) void attachmentActions.stageFiles(event.dataTransfer.files)
    else if (editable) void attachmentActions.addAttachments(event.dataTransfer.files)
  }
  const resourcePeople = item?.resource_participants
  const participantDisplay = useMemo(() => {
    if (!workspacePanel) return null
    const faces = collaborators.slice(0, 4).map(person => ({
      key: 'user:' + person.id,
      name: person.user_name,
    }))
    let teams = 0
    let people = collaborators.length
    for (const resource of resourcePeople ?? []) {
      if (resource.kind === 'group') {
        teams++
      } else {
        people++
        if (faces.length < 4) faces.push({ key: 'agent:' + resource.id, name: resource.name })
      }
    }
    return { faces, people, teams }
  }, [collaborators, resourcePeople, workspacePanel])
  return {
    ...assigneeController,
    ...attachmentActions,
    props,
    allItems,
    onClose,
    editorPort,
    extensions,
    t,
    showChildren,
    showAssignee,
    createProps,
    editProps,
    isCreate,
    createModal,
    canStartWork,
    editable,
    workspacePanel,
    readFirst,
    showPanelControls,
    showFullscreenControl,
    item,
    isAITableEdit,
    project,
    createCommentChild,
    statusOptions,
    createMilestoneId,
    setCreateMilestoneId,
    fieldSaves,
    issueDirty,
    editingContent,
    title,
    description,
    status,
    priority,
    parentId,
    startDate,
    dueDate,
    assigneeTarget,
    tags,
    setTitle,
    setDescription,
    changeProperty,
    setStatus,
    setPriority,
    setDueDate,
    setStartDate,
    setScheduleRange,
    scheduleRangeInvalid,
    setTags,
    tagSuggestions,
    collections,
    deliveries,
    setDeliveries,
    selectedDelivery,
    setSelectedDelivery,
    collaborators,
    participantDisplay,
    projectMembers,
    projectAgents,
    projectGroups,
    refreshExecutionArtifacts,
    openDelivery,
    editingDelivery,
    setEditingDelivery,
    setInlinePreviewAttachmentIds,
    addingCollaborator,
    setAddingCollaborator,
    collaboratorAvailabilityId,
    collaboratorEditingSupported,
    canEditCollaborators,
    collaboratorAvailabilityNote,
    collaboratorBusy,
    collaboratorError,
    setCollaboratorError,
    descriptionExpanded,
    setDescriptionExpanded,
    saving,
    saveError,
    setSaveError,
    descriptionDirty,
    savingDescription,
    titleInvalid,
    titleErrorId,
    saveTitle,
    fullScreen,
    setFullScreen,
    assignmentChainOpen,
    setAssignmentChainOpen,
    assignmentChainTrigger,
    setAssignmentChainTrigger,
    statusHistoryOpen,
    setStatusHistoryOpen,
    statusHistoryAnchor,
    setStatusHistoryTrigger,
    detailScrollRef,
    titleRef,
    descriptionWidget,
    descriptionOverflowing,
    descriptionId,
    repeatedDescriptionHeading,
    descriptionCanExpand,
    propertiesTriggerRef,
    propertiesExpanded,
    setPropertiesExpanded,
    propertiesId,
    beginContentEditing,
    editItemId,
    allAttachments,
    visibleAttachments,
    effectiveTasks,
    parentOptions,
    childItems,
    childProgress,
    completedChildCount: childProgress.done,
    displayedTasks,
    executionChildItems,
    executionTaskCount,
    hasExecutionDetails,
    executionElapsedMinutes,
    executionElapsedLabel,
    hasDraftContent,
    pendingAttachmentRows,
    readPendingAttachment,
    childRailExpanded,
    executionRailExpanded,
    deliveryRailExpanded,
    visibleRailChildren,
    visibleRailTasks,
    visibleRailDeliveries,
    toggleRailSection,
    statusLabel,
    parentItem,
    commentActions,
    canManageIssueSecurity,
    creator,
    createTitle,
    submitCreate,
    saveDetails,
    cancelContentEditing,
    addCollaborator,
    removeCollaborator,
    handleKeyDown,
    handleDrop,
  }
}
export type IssueDetailModel = ReturnType<typeof useSharedIssueDetailModel>
