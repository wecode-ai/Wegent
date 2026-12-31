import type { WorkbenchModelPicker } from '@/components/layout/WorkbenchHarnessSelector'
import { useStableEvent } from '@/features/workbench/useStableEvent'
import type {
  Attachment,
  LocalDeviceApp,
  LocalDeviceSkill,
  ModelOptions,
  RuntimeContextUsage,
  RuntimeTaskAddress,
  UnifiedModel,
} from '@/types/api'
import type { CodeCommentContext, WorkspaceFileApi, WorkspaceTarget } from '@/types/workspace-files'
import { forwardRef, useImperativeHandle, useMemo, useRef, useState, type ReactNode } from 'react'
import { useTranslation } from '@/hooks/useTranslation'

import type { ProjectWorkControls } from '../ChatInput'
import { AttachmentBadges } from './AttachmentBadges'
import { ComposerToolbar } from './ComposerToolbar'
import {
  ComposerTextarea,
  type ComposerSubmitOptions,
  type ComposerTextareaHandle,
} from './ComposerTextarea'
import { ProjectWorkBar } from './ProjectWorkBar'
import type { QuickPhrase } from '@/desktop/appPreferences'
import type { MessageSequenceMenu } from '@wegent/collaboration/composer/QuickPhraseMenu'
import type { CloudProject } from '@/api/deliveries'
import { resolveStoredWorkspacePaths } from '@/lib/workspace-path-transfer'
import { mergePopoutWorkspaceProjects } from '@/features/workbench/popoutWorkspaceContext'
import type {
  ComposerCloudMentionCandidate,
  ComposerCloudMentionSource,
  ComposerConversationMentionCandidate,
} from './composerMentionCandidates'
import {
  type ComposerExternalMentionCandidate,
  type ComposerExternalMentionSource,
  type ComposerFollowUpBehavior,
} from './composerTextareaTypes'
import type {
  ModelSelectorCloseReason,
  ParallelModelSelection,
} from '@wegent/collaboration/controls/model-selector-types'
import type { ComposerPermissionControls } from '@wegent/collaboration/controls'
import { applyWorkspacePathTransfer } from './composerPathTransfer'
import { applyQuickPhrase } from '@wegent/collaboration/composer/applyQuickPhrase'
import {
  ComposerErrorBanner,
  PROJECT_CHAT_WORK_BAR_CLASS,
  ProjectComposerBody,
} from '@wegent/collaboration/composer'
import { desktopComposerTransferServices } from './desktopComposerServices'
import { useComposerModelSelector } from './useComposerModelSelector'
import { logRuntimeTaskCreateStage } from '@/lib/runtime-create-diagnostics'

interface ProjectChatComposerProps {
  composerScopeKey?: string
  presentation?: 'chat' | 'document' | 'configuration'
  value: string
  onChange: (value: string) => void
  onBlur?: () => void
  onCompositionStart?: () => void
  onCompositionEnd?: () => void
  onSubmit: (submittedValue?: string, options?: ComposerSubmitOptions) => void
  disabled: boolean
  showPluginPicker?: boolean
  pluginPickerIconOnly?: boolean
  submitDisabled?: boolean
  requireText?: boolean
  allowEmptySubmit?: boolean
  disabledReason?: string
  placeholder: string
  inputTestId?: string
  nativeEmptyCaret?: boolean
  submitButtonTestId?: string
  submitLabel?: string
  showSubmitButton?: boolean
  showAttachmentActions?: boolean
  models: UnifiedModel[]
  selectedModel: UnifiedModel | null
  activeModel?: UnifiedModel | null
  hasConversationContext?: boolean
  selectedModelOptions: ModelOptions
  permissionControls?: ComposerPermissionControls | null
  parallelSelection?: ParallelModelSelection
  modelSelectorOpenSignal?: number
  onModelSelectorOpenChange?: (open: boolean, closeReason?: ModelSelectorCloseReason) => void
  isModelSelectionReady: boolean
  attachments: Attachment[]
  codeComments?: CodeCommentContext[]
  uploadingFiles: Map<string, { file: File; progress: number }>
  attachmentErrors: Map<string, string>
  onDismissAttachmentError?: (filename: string) => void
  contextUsage?: RuntimeContextUsage
  runtimeTokenMetricsAddress?: RuntimeTaskAddress | null
  onSelectModel: (model: UnifiedModel | null) => boolean | void
  onSelectModelAndOptions?: (model: UnifiedModel, options: ModelOptions) => void
  onSelectModelOption: (optionId: string, value: string) => void
  onBlockedModelSelect?: (model: UnifiedModel, message?: string) => void
  onFileSelect: (files: File | File[]) => void
  onOpenSkillFile?: (path: string) => void
  workspaceTarget?: WorkspaceTarget | null
  workspaceFileApi?: WorkspaceFileApi
  cloudMentionSource?: ComposerCloudMentionSource
  getConversationMentionCandidates?: () => ComposerConversationMentionCandidate[]
  externalMentionCandidates?: ComposerExternalMentionSource
  mentionScope?: 'all' | 'external'
  cloudProjectCandidates?: ComposerCloudMentionCandidate[]
  cloudSpaceEnabled?: boolean
  onSelectExternalMention?: (candidate: ComposerExternalMentionCandidate) => void
  onSelectCloudProject?: (project: CloudProject) => void
  planModeActive?: boolean
  onSetPlanMode?: () => void
  onClearPlanMode?: () => void
  swarmModeActive?: boolean
  onSetSwarmMode?: () => void
  onClearSwarmMode?: () => void
  onSetGoal?: () => void
  onSelectPersistentModel?: (model: UnifiedModel) => void
  onConfigureSupervisor?: () => void
  supervisorEnabled?: boolean
  supervisorPending?: boolean
  onCompactContext?: () => void
  goalDraftActive?: boolean
  onCancelGoalDraft?: () => void
  onRemoveAttachment: (attachmentId: number) => void
  onClearCodeComments?: () => void
  onListLocalSkills?: () => Promise<LocalDeviceSkill[]>
  onListLocalApps?: () => Promise<LocalDeviceApp[]>
  projectWork?: ProjectWorkControls
  projectPhrases?: QuickPhrase[]
  sequenceMenu?: MessageSequenceMenu
  showProjectWorkBar?: boolean
  projectWorkBar?: ReactNode
  showModelSelector?: boolean
  showExecutionTools?: boolean
  isStreaming?: boolean
  showPauseButton?: boolean
  onPause?: () => void
  showWorkspaceMenu?: boolean
  collapseWhenIdle?: boolean
  alwaysShowComposerToolbar?: boolean
  inputLeadingContext?: ReactNode
  hideDraftEditor?: boolean
  contextHeader?: ReactNode
  allowContextHeaderCollapse?: boolean
  /** Called when Backspace is pressed on an empty composer (e.g. dismiss Plugin Creator). */
  onDismissInputLeadingContext?: () => void
  toolbarLeadingContext?: ReactNode
  projectWorkBarMiddleContext?: ReactNode
  projectWorkBarTrailingContext?: ReactNode
  projectWorkBarEndContext?: ReactNode
  workbenchPicker?: WorkbenchModelPicker
  modelSelectorOverride?: ReactNode
  modelSelectorEmptyState?: ReactNode
  modelSelectorCatalogNotice?: ReactNode
  sendKey?: 'enter' | 'cmd_enter'
  followUpBehavior?: ComposerFollowUpBehavior
}

export const ProjectChatComposer = forwardRef<ComposerTextareaHandle, ProjectChatComposerProps>(
  function ProjectChatComposer(
    {
      value,
      composerScopeKey,
      presentation,
      onChange,
      onBlur,
      onCompositionStart,
      onCompositionEnd,
      onSubmit,
      disabled,
      showPluginPicker = true,
      pluginPickerIconOnly = false,
      submitDisabled = false,
      requireText = false,
      allowEmptySubmit = false,
      disabledReason,
      placeholder,
      inputTestId,
      nativeEmptyCaret,
      submitButtonTestId,
      submitLabel,
      showSubmitButton,
      showAttachmentActions,
      models,
      selectedModel,
      activeModel,
      hasConversationContext,
      selectedModelOptions,
      permissionControls,
      parallelSelection,
      modelSelectorOpenSignal,
      onModelSelectorOpenChange,
      isModelSelectionReady,
      attachments,
      codeComments = [],
      uploadingFiles,
      attachmentErrors,
      onDismissAttachmentError,
      contextUsage,
      runtimeTokenMetricsAddress,
      onSelectModel,
      onSelectModelAndOptions,
      onSelectModelOption,
      onBlockedModelSelect,
      onFileSelect,
      onOpenSkillFile,
      workspaceTarget,
      workspaceFileApi,
      cloudMentionSource,
      getConversationMentionCandidates,
      externalMentionCandidates,
      mentionScope,
      cloudProjectCandidates,
      cloudSpaceEnabled,
      onSelectExternalMention,
      onSelectCloudProject,
      planModeActive = false,
      onSetPlanMode,
      onClearPlanMode,
      swarmModeActive = false,
      onSetSwarmMode,
      onClearSwarmMode,
      onSetGoal,
      onSelectPersistentModel,
      onConfigureSupervisor,
      supervisorEnabled = false,
      supervisorPending = false,
      onCompactContext,
      goalDraftActive = false,
      onCancelGoalDraft,
      onRemoveAttachment,
      onClearCodeComments,
      onListLocalSkills,
      onListLocalApps,
      projectWork,
      projectPhrases,
      sequenceMenu,
      showProjectWorkBar = true,
      showExecutionTools = true,
      showModelSelector,
      isStreaming = false,
      showPauseButton,
      onPause,
      showWorkspaceMenu,
      collapseWhenIdle = false,
      alwaysShowComposerToolbar = false,
      inputLeadingContext,
      hideDraftEditor = false,
      contextHeader,
      allowContextHeaderCollapse,
      onDismissInputLeadingContext,
      toolbarLeadingContext,
      projectWorkBarMiddleContext,
      projectWorkBar,
      projectWorkBarTrailingContext,
      projectWorkBarEndContext,
      workbenchPicker,
      modelSelectorOverride,
      modelSelectorEmptyState,
      modelSelectorCatalogNotice,
      sendKey = 'enter',
      followUpBehavior = 'queue',
    },
    ref
  ) {
    const { t } = useTranslation('common')
    const composerRef = useRef<ComposerTextareaHandle>(null)
    const modelSelector = useComposerModelSelector(
      modelSelectorOpenSignal,
      onModelSelectorOpenChange
    )
    const [predictionStatusTarget, setPredictionStatusTarget] = useState<HTMLDivElement | null>(
      null
    )

    useImperativeHandle(
      ref,
      () => ({
        get element() {
          return composerRef.current?.element ?? null
        },
        focus: () => composerRef.current?.focus(),
        getValue: () => composerRef.current?.getValue() ?? value,
        captureInsertion: () => composerRef.current?.captureInsertion?.() ?? null,
        insertReference: reference => composerRef.current?.insertReference(reference),
        setValue: (nextValue, selectionOffset) =>
          composerRef.current?.setValue(nextValue, selectionOffset),
      }),
      [value]
    )
    const getLiveValue = () => composerRef.current?.getValue() ?? value
    const [phraseError, setPhraseError] = useState<string | null>(null)
    const workspaceMenuProjects = useMemo(
      () =>
        projectWork
          ? mergePopoutWorkspaceProjects(projectWork.projects, projectWork.runtimeWork)
          : [],
      [projectWork]
    )
    const handleQuickPhraseSelect = useStableEvent((phrase: QuickPhrase) => {
      if (!composerRef.current) return
      setPhraseError(null)
      applyQuickPhrase(phrase, composerRef.current, {
        clearPlan: onClearPlanMode,
        cancelGoal: onCancelGoalDraft,
        setPlan: onSetPlanMode,
        setGoal: onSetGoal,
      })
      if (phrase.attachmentPaths?.length) {
        void resolveStoredWorkspacePaths(
          phrase.attachmentPaths,
          workspaceTarget?.workspaceSource === 'remote'
        )
          .then(transfer =>
            applyWorkspacePathTransfer(getLiveValue(), transfer, onChange, onFileSelect)
          )
          .catch(cause => setPhraseError(cause instanceof Error ? cause.message : String(cause)))
      }
    })

    const previousAdmission = useRef('')
    if (import.meta.env.MODE === 'e2e' || import.meta.env.VITE_WEWORK_E2E === 'true') {
      const admission = {
        composerScopeKey,
        disabled,
        submitDisabled,
        isModelSelectionReady,
        hasText: Boolean(value.trim()),
        attachmentCount: attachments.length,
        uploadingCount: uploadingFiles.size,
        requireText,
        allowEmptySubmit,
      }
      const key = JSON.stringify(admission)
      if (previousAdmission.current !== key) {
        previousAdmission.current = key
        logRuntimeTaskCreateStage('composer-admission', admission)
      }
    }

    return (
      <>
        <ComposerErrorBanner error={phraseError} />
        <ProjectComposerBody
          presentation={presentation}
          ref={composerRef}
          translate={(key, fallback, options) => t(key, { ...options, defaultValue: fallback })}
          value={value}
          onChange={onChange}
          onSubmit={onSubmit}
          onBlur={onBlur}
          onCompositionStart={onCompositionStart}
          onCompositionEnd={onCompositionEnd}
          disabled={disabled}
          submitDisabled={submitDisabled}
          requireText={requireText}
          allowEmptySubmit={allowEmptySubmit}
          isModelSelectionReady={isModelSelectionReady}
          placeholder={placeholder}
          inputTestId={inputTestId}
          nativeEmptyCaret={nativeEmptyCaret}
          attachments={attachments}
          uploadingCount={uploadingFiles.size}
          attachmentErrorCount={attachmentErrors.size}
          codeCommentCount={codeComments.length}
          disabledReason={disabledReason}
          supervisorPending={supervisorPending}
          onConfigureSupervisor={onConfigureSupervisor}
          inputLeadingContext={inputLeadingContext}
          hideDraftEditor={hideDraftEditor}
          contextHeader={contextHeader}
          allowContextHeaderCollapse={allowContextHeaderCollapse}
          onDismissInputLeadingContext={onDismissInputLeadingContext}
          hasToolbarLeadingContext={Boolean(toolbarLeadingContext)}
          planModeActive={planModeActive}
          swarmModeActive={swarmModeActive}
          goalDraftActive={goalDraftActive}
          collapseWhenIdle={collapseWhenIdle}
          alwaysShowComposerToolbar={alwaysShowComposerToolbar}
          isStreaming={isStreaming}
          sendKey={sendKey}
          followUpBehavior={followUpBehavior}
          onFileSelect={onFileSelect}
          onRemoveAttachment={onRemoveAttachment}
          transferServices={desktopComposerTransferServices}
          workBar={
            projectWorkBar ??
            (showProjectWorkBar && projectWork && (
              <ProjectWorkBar
                selectorLabel={projectWork.projectSelectorLabel}
                menuLabels={projectWork.projectMenuLabels}
                projects={projectWork.projects}
                devices={projectWork.devices}
                runtimeWork={projectWork.runtimeWork}
                currentProject={projectWork.currentProject}
                currentProjectId={projectWork.currentProjectId}
                currentStandaloneDeviceId={projectWork.currentStandaloneDeviceId}
                selectedDeviceWorkspaceId={projectWork.selectedDeviceWorkspaceId}
                pendingProjectWorkspaceProjectId={projectWork.pendingProjectWorkspaceProjectId}
                extensionContext={projectWork}
                onSelectProject={projectWork.onSelectProject}
                onSelectStandaloneDevice={projectWork.onSelectStandaloneDevice}
                onSelectProjectWorkspace={projectWork.onSelectProjectWorkspace}
                onBindProjectWorkspace={projectWork.onBindProjectWorkspace}
                onCreateProjectMode={projectWork.onCreateProjectMode}
                showClearButton={projectWork.showProjectClearButton}
                showProjectSelector={projectWork.showProjectSelector}
                projectMenuOpenSignal={projectWork.projectMenuOpenSignal}
                projectMenuAnchorElement={projectWork.projectMenuAnchorElement}
                middleContext={projectWorkBarMiddleContext}
                trailingContext={projectWorkBarTrailingContext}
                endContext={projectWorkBarEndContext}
                className={PROJECT_CHAT_WORK_BAR_CLASS}
              />
            ))
          }
          renderAttachments={onShowTextAttachment => (
            <AttachmentBadges
              workspacePath={workspaceTarget?.path}
              attachments={attachments}
              uploadingFiles={uploadingFiles}
              errors={attachmentErrors}
              onDismissAttachmentError={onDismissAttachmentError}
              codeComments={codeComments}
              onRemoveAttachment={onRemoveAttachment}
              onShowTextAttachment={onShowTextAttachment}
              onClearCodeComments={onClearCodeComments}
            />
          )}
          renderEditor={editorProps => (
            <ComposerTextarea
              {...editorProps}
              alignSlashMenuToComposer
              hidden={hideDraftEditor}
              bindDesktopComposer={!hideDraftEditor}
              predictionStatusTarget={hideDraftEditor ? undefined : predictionStatusTarget}
              onOpenModelSelector={
                modelSelectorOverride === undefined ? modelSelector.requestOpen : undefined
              }
              modelSelectorOpen={modelSelector.open}
              onSubmit={(submittedValue, options) =>
                editorProps.onSubmit(submittedValue ?? getLiveValue(), options)
              }
              onOpenSkillFile={onOpenSkillFile}
              workspaceTarget={workspaceTarget}
              workspaceFileApi={workspaceFileApi}
              cloudMentionSource={cloudMentionSource}
              getConversationMentionCandidates={getConversationMentionCandidates}
              externalMentionCandidates={externalMentionCandidates}
              mentionScope={mentionScope}
              cloudProjectCandidates={cloudProjectCandidates}
              cloudSpaceEnabled={cloudSpaceEnabled}
              onSelectExternalMention={onSelectExternalMention}
              onSelectCloudProject={onSelectCloudProject}
              onListLocalSkills={onListLocalSkills}
              onListLocalApps={onListLocalApps}
              models={models}
              selectedModel={selectedModel}
              selectedModelOptions={selectedModelOptions}
              planModeActive={planModeActive}
              onSetPlanMode={onSetPlanMode}
              swarmModeActive={swarmModeActive}
              onSetSwarmMode={onSetSwarmMode}
              onSetGoal={onSetGoal}
              onSelectPersistentModel={onSelectPersistentModel}
              onSelectModel={onSelectModel}
              onBlockedModelSelect={onBlockedModelSelect}
              isModelSelectionReady={isModelSelectionReady}
            />
          )}
          renderToolbar={toolbarProps => (
            <ComposerToolbar
              composerScopeKey={composerScopeKey}
              captureInsertion={() => composerRef.current?.captureInsertion?.() ?? null}
              onInsertPluginReference={reference => {
                composerRef.current?.insertReference(reference)
                composerRef.current?.focus()
              }}
              className={toolbarProps.className}
              canSend={toolbarProps.canSend}
              sendButtonTestId={submitButtonTestId}
              sendButtonLabel={submitLabel}
              showSubmitButton={showSubmitButton ?? presentation !== 'configuration'}
              showAttachmentActions={
                !hideDraftEditor && (showAttachmentActions ?? presentation !== 'configuration')
              }
              showDraftActions={!hideDraftEditor}
              disabled={disabled}
              showPluginPicker={showPluginPicker}
              pluginPickerIconOnly={pluginPickerIconOnly}
              showExecutionTools={showExecutionTools}
              permissionControls={permissionControls}
              showPermissionSummary={!hasConversationContext && !projectWork?.currentRuntimeTask}
              showModelSelector={showModelSelector}
              models={models}
              selectedModel={selectedModel}
              activeModel={activeModel}
              hasConversationContext={hasConversationContext}
              selectedModelOptions={selectedModelOptions}
              parallelSelection={parallelSelection}
              modelSelectorOpenSignal={modelSelector.openSignal}
              onModelSelectorOpenChange={modelSelector.onOpenChange}
              isModelSelectionReady={isModelSelectionReady}
              onSelectModel={onSelectModel}
              onSelectModelAndOptions={onSelectModelAndOptions}
              onSelectModelOption={onSelectModelOption}
              onBlockedModelSelect={onBlockedModelSelect}
              workbenchPicker={workbenchPicker}
              modelSelectorOverride={modelSelectorOverride}
              modelSelectorEmptyState={modelSelectorEmptyState}
              modelSelectorCatalogNotice={modelSelectorCatalogNotice}
              contextUsage={contextUsage}
              runtimeTokenMetricsAddress={runtimeTokenMetricsAddress}
              onFileSelect={onFileSelect}
              planModeActive={!hideDraftEditor && planModeActive}
              onSetPlanMode={hideDraftEditor ? undefined : onSetPlanMode}
              onClearPlanMode={onClearPlanMode}
              swarmModeActive={!hideDraftEditor && swarmModeActive}
              onSetSwarmMode={hideDraftEditor ? undefined : onSetSwarmMode}
              onClearSwarmMode={onClearSwarmMode}
              onSetGoal={hideDraftEditor ? undefined : onSetGoal}
              onConfigureSupervisor={onConfigureSupervisor}
              supervisorEnabled={supervisorEnabled}
              supervisorPending={supervisorPending}
              onCompactContext={onCompactContext}
              goalDraftActive={!hideDraftEditor && goalDraftActive}
              onCancelGoalDraft={onCancelGoalDraft}
              isStreaming={isStreaming}
              showPauseButton={showPauseButton}
              onPause={onPause}
              showWorkspaceMenu={showWorkspaceMenu}
              projectWorkMenuContext={
                showWorkspaceMenu && projectWork
                  ? {
                      currentProjectId: projectWork.currentProjectId,
                      extensionContext: projectWork,
                      projectName: projectWork.currentProject?.name,
                      projects: workspaceMenuProjects,
                      onSelectProject: projectWork.onSelectProject,
                    }
                  : undefined
              }
              onQuickPhraseSelect={handleQuickPhraseSelect}
              sequenceMenu={sequenceMenu}
              projectPhrases={projectPhrases}
              onSubmit={toolbarProps.onSubmit}
              sendKey={sendKey}
              followUpBehavior={followUpBehavior}
              leadingContext={
                <>
                  {toolbarLeadingContext}
                  <div ref={setPredictionStatusTarget} className="empty:hidden" />
                </>
              }
              onListLocalApps={onListLocalApps}
              workspaceTarget={workspaceTarget}
            />
          )}
        />
      </>
    )
  }
)
