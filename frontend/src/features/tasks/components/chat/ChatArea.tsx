// SPDX-FileCopyrightText: 2025 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

'use client'

import React, { useEffect, useCallback, useMemo, useState, useRef } from 'react'
import { Command, MessageSquareText, ShieldX, X } from 'lucide-react'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import { CopyWebLink, createCollaborationTranslator } from '@wegent/collaboration'
import MessagesArea from '../message/MessagesArea'
import { OlderTaskHistoryButton } from './OlderTaskHistoryButton'
import { QuickAccessCards } from './QuickAccessCards'
import { SloganDisplay } from './SloganDisplay'
import { ChatInputCard } from '../input/ChatInputCard'
import PipelineStageIndicator from './PipelineStageIndicator'
import PipelineNextStepDialog from './PipelineNextStepDialog'
import {
  buildPipelineNextStepDraft,
  type PipelineNextStepMessage,
  type PipelineNextStepPayload,
} from './pipelineNextStep'
import { ScrollToBottomIndicator } from './ScrollToBottomIndicator'
import { ScrollbarMarkers } from './ScrollbarMarkers'
import { GuidedQuestions } from '@/features/knowledge/document/components/GuidedQuestions'
import type { PipelineStageInfo } from '@/apis/tasks'
import { useChatAreaState } from './useChatAreaState'
import {
  useChatStreamHandlers,
  type SendMessageOptions,
  type SendWithModelOptions,
} from './useChatStreamHandlers'
import { taskMentionName } from './MentionAutocomplete'
import { allBotsHavePredefinedModel, DEFAULT_MODEL_NAME } from '../selector/ModelSelector'
import { QuoteProvider, SelectionTooltip, useQuote } from '../text-selection'
import type { Attachment, SubtaskContextBrief, Task, TaskType, Team } from '@/types/api'
import type { PipelineContextPassing } from '@/types/api'
import type { Model } from '../../hooks/useModelSelection'
import type { ContextItem, ExternalKnowledgeRef, QueueMessageContext } from '@/types/context'
import { useTranslation } from '@/hooks/useTranslation'
import { useTaskSession } from '@/features/tasks/session/TaskSession'
import { useOptionalTaskSession } from '@/features/tasks/session/TaskSession'
import { Button } from '@/components/ui/button'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { useToast } from '@/hooks/use-toast'
import { useScrollManagement } from '../hooks/useScrollManagement'
import { useFloatingInput } from '../hooks/useFloatingInput'
import { getAttachment } from '@/apis/attachments'
import { userApis } from '@/apis/user'
import { useAttachmentUpload } from '../hooks/useAttachmentUpload'
import { useSchemeMessageActions } from '@/lib/scheme'
import { QueryParamAutoSend } from '../params'
import { useSkillSelector } from '../../hooks/useSkillSelector'
import { useModelSelection } from '../../hooks/useModelSelection'
import { useDefaultTeam } from '../../hooks/useDefaultTeam'
import { useUrlTeam } from '../../hooks/useUrlTeam'
import { useRecentTaskTeams } from '../../hooks/useRecentTaskTeams'
import { useUser } from '@/features/common/UserContext'
import { QueueMessageHandler } from '@/features/inbox'
import type { ChatAreaExtension } from './types'
import { useProjectContext } from '@/features/projects/contexts/projectContext'
import { mergeTaskMentionTasks } from './taskMentionTasks'
import { useChatStatusIndicator } from '@/features/tasks/hooks/useChatStatusIndicator'
import {
  buildInteractiveFormCancellation,
  findPendingInteractiveForm,
  isInteractiveFormExpired,
} from './interactiveFormPending'
import {
  parseQuickLaunchIntent,
  removeQuickLaunchQueryParams,
  type QuickLaunchIntent,
} from './quick-launch/launch-intent'
import { shouldClearDeviceSelectionForQuickLauncher } from './quick-launch/execution-target'
import type { QuickPresetSelection } from './quick-launch/types'
import { useDevices } from '@/contexts/DeviceContext'
import {
  filterTeamsByMode,
  getTeamGenerateMode,
  teamSupportsBothGenerationModes,
  type TeamModeFilter,
} from '../selector/team-selector-utils'
import type { UnifiedMessage } from '@wegent/chat-core'
import type { ArtifactPromptRequest } from '@/types/knowledge-artifact'
import type { KnowledgeCapabilityDraftRequest } from '@/types/knowledge-capability'
import { getFirstSearchParam, getSearchParam, stringifySearchParams } from '@/lib/search-params'
import {
  getTaskQueryParam,
  removeGenerationModeQueryParam,
  removeTaskQueryParams,
  removeTeamQueryParam,
} from '@/features/tasks/utils/task-query-params'
import type { ImageGenerationConfig, VideoCapabilities, VideoGenerationMode } from '@/apis/models'
import { readVideoFrameRate } from './mediaMetadata'
import {
  exceedsReferenceMaterialLimits,
  resolveReferenceMaterialLimits,
} from './referenceMaterialLimits'
import { formatAspectRatioLimit, formatVideoPixelLimit } from './generationFormatting'
import { buildExternalContextId } from './selectedKnowledge'
import {
  formatsToAcceptString,
  getFileExtension,
  isAudioExtension,
  isImageExtension,
  isVideoExtension,
} from '@/apis/attachments'
import type { AttachmentTypeLimits } from '@/hooks/useMultiAttachment'
import { teamHidesVideoParam, teamUsesModeSpecCategory } from '@/features/tasks/utils/teamModeSpec'

/**
 * Threshold in pixels for determining when to collapse selectors.
 * When the controls container width is less than this value, selectors will collapse.
 */
const COLLAPSE_SELECTORS_THRESHOLD = 420

function hasVideoInputAttachment(attachment: Attachment): boolean {
  if (attachment.mime_type?.toLowerCase().startsWith('video/')) {
    return true
  }
  return isVideoExtension(attachment.file_extension)
}

function getVideoInputSupport(model: Model | null | undefined): boolean | null {
  if (!model || model.name === DEFAULT_MODEL_NAME) {
    return null
  }
  const capabilities = model.config?.modelCapabilities as { supportsVideo?: boolean } | undefined
  return capabilities?.supportsVideo === true
}

function isAllowedGenerationFormat(format: string, formats: string[]): boolean {
  const normalized = format.toLowerCase().replace(/^\./, '')
  return formats.some(value => {
    const allowed = value.toLowerCase().replace(/^\./, '')
    return allowed === normalized || (allowed === 'jpeg' && normalized === 'jpg')
  })
}

function buildExternalRefFromContext(context: SubtaskContextBrief): ExternalKnowledgeRef | null {
  if (!context.external_provider || context.external_mode !== 'explicit' || !context.external_id) {
    return null
  }
  return {
    provider: context.external_provider,
    mode: 'explicit',
    id: context.external_id,
    name: context.name,
    scope: context.external_scope ?? undefined,
    target_type: context.external_target_type ?? undefined,
    node_id: context.external_node_id ?? undefined,
    document_id: context.external_document_id ?? undefined,
    parent_id: context.external_parent_id ?? undefined,
  }
}

/** Generation mode type - video or image */
type GenerateMode = 'video' | 'image'

function isGenerateMode(taskType: TaskType): taskType is GenerateMode {
  return taskType === 'video' || taskType === 'image'
}

function buildUrlTeamSelectionKey(scope: string, teamId: string | null) {
  return teamId === null ? null : JSON.stringify([scope, teamId])
}

const PIPELINE_NEXT_STEP_CONTEXT_TYPES = new Set<SubtaskContextBrief['context_type']>([
  'attachment',
  'knowledge_base',
])

function isPipelineNextStepContext(context: unknown): context is SubtaskContextBrief {
  if (!context || typeof context !== 'object') {
    return false
  }

  const candidate = context as Partial<SubtaskContextBrief>
  return (
    typeof candidate.id === 'number' &&
    typeof candidate.name === 'string' &&
    typeof candidate.status === 'string' &&
    PIPELINE_NEXT_STEP_CONTEXT_TYPES.has(
      candidate.context_type as SubtaskContextBrief['context_type']
    )
  )
}

function getPipelineNextStepContexts(contexts: unknown): SubtaskContextBrief[] | undefined {
  if (!Array.isArray(contexts)) {
    return undefined
  }

  const validContexts = contexts.filter(isPipelineNextStepContext)
  return validContexts.length > 0 ? validContexts : undefined
}

function getPipelineContextPassingForStage(
  team: Team | null | undefined,
  stageInfo: PipelineStageInfo | null
): PipelineContextPassing {
  const stageIndex = stageInfo?.current_stage ?? 0
  return team?.bots?.[stageIndex]?.contextPassing ?? 'none'
}

function getSystemQuickLaunchFunctionId(selection: QuickPresetSelection): string | null {
  if (selection.launcher.type !== 'system_function') {
    return null
  }

  const [prefix, ...idParts] = selection.launcher.key.split(':')
  if (prefix !== 'system' || idParts.length === 0) {
    return null
  }

  const functionId = idParts.join(':').trim()
  return functionId || null
}

interface ChatAreaProps {
  teams: Team[]
  isTeamsLoading: boolean
  /** Error from the latest failed team list load, so the UI can offer a retry. */
  loadError?: Error | null
  /** Whether the raw team cache (before any mode filtering) is empty. */
  rawTeamsEmpty?: boolean
  selectedTeamForNewTask?: Team | null
  showRepositorySelector?: boolean
  taskType?: TaskType
  teamModeFilter?: TeamModeFilter
  onShareButtonRender?: (button: React.ReactNode) => void
  onRefreshTeams?: () => Promise<Team[]>
  /** Initial knowledge base to pre-select when starting a new chat from knowledge page */
  initialKnowledgeBase?: {
    id: number
    name: string
    namespace: string
    document_count?: number
  } | null
  /** Callback when a new task is created (used for binding knowledge base) */
  onTaskCreated?: (taskId: number) => void
  /** Knowledge base ID for knowledge type tasks */
  knowledgeBaseId?: number
  /** Selected document IDs from KnowledgeSourcePanel (for notebook mode context injection) */
  selectedDocumentIds?: number[]
  /** Reason why input is disabled (e.g., device offline). If set, input will be disabled and show this message. */
  disabledReason?: string
  /** When true, hide all selectors (team, model, skills, attachments, etc.) - only show text input + send button */
  hideSelectors?: boolean
  /** Callback when user switches between video and image mode (only used in generate page) */
  onGenerateModeChange?: (mode: GenerateMode) => void
  /** Guided questions to display when starting a new conversation (for notebook mode) */
  guidedQuestions?: string[]
  /** When true, input is always positioned at bottom even when there are no messages (used in knowledge notebook mode) */
  inputAlwaysAtBottom?: boolean
  /** When true, render the message list and input inside a narrow split-view chat pane. */
  isSplitViewOpen?: boolean
  /** Custom content to display when there are no messages (used in knowledge notebook mode for KnowledgeBaseSummaryCard) */
  emptyStateContent?: React.ReactNode
  /** Extension for team editing functionality (injected from parent to avoid module coupling) */
  extension?: ChatAreaExtension
  /** One-shot prompt submitted through the normal chat send path. */
  externalPromptRequest?: ArtifactPromptRequest | null
  onExternalPromptConsumed?: (requestId: string) => void
  /** One-shot request that opens and prefills a new task without sending. */
  externalDraftRequest?: KnowledgeCapabilityDraftRequest | null
  onExternalDraftConsumed?: (requestId: string) => void
}

/**
 * Inner component that uses the QuoteContext.
 * Must be rendered inside QuoteProvider.
 */
function ChatAreaContent({
  teams: catalogTeams,
  isTeamsLoading,
  loadError = null,
  rawTeamsEmpty = catalogTeams.length === 0,
  selectedTeamForNewTask,
  showRepositorySelector = true,
  taskType = 'chat',
  teamModeFilter = taskType,
  onShareButtonRender,
  onRefreshTeams,
  initialKnowledgeBase,
  onTaskCreated,
  knowledgeBaseId,
  selectedDocumentIds,
  disabledReason,
  hideSelectors,
  onGenerateModeChange,
  guidedQuestions,
  inputAlwaysAtBottom,
  isSplitViewOpen = false,
  emptyStateContent,
  extension,
  externalPromptRequest,
  onExternalPromptConsumed,
  externalDraftRequest,
  onExternalDraftConsumed,
}: ChatAreaProps) {
  const { t, getCurrentLanguage } = useTranslation('chat')
  const { user } = useUser()
  const { toast } = useToast()
  const router = useRouter()
  const pathname = usePathname()
  const { setSelectedDeviceId } = useDevices()
  const chatStreamContext = useOptionalTaskSession()
  const chatStatus = useChatStatusIndicator()

  // Pipeline stage info state - shared between PipelineStageIndicator and MessagesArea
  const [pipelineStageInfo, setPipelineStageInfo] = useState<PipelineStageInfo | null>(null)
  const [isPipelineNextStepOpen, setIsPipelineNextStepOpen] = useState(false)
  const [isPipelineNextStepConfirming, setIsPipelineNextStepConfirming] = useState(false)
  const [pendingReplacementMessage, setPendingReplacementMessage] = useState<string | null>(null)
  const [pendingReplacementOptions, setPendingReplacementOptions] =
    useState<SendMessageOptions | null>(null)
  const [quickLaunchIntent, setQuickLaunchIntent] = useState<QuickLaunchIntent | null>(null)
  const [isPendingReplacementOpen, setIsPendingReplacementOpen] = useState(false)
  const [isPendingReplacementConfirming, setIsPendingReplacementConfirming] = useState(false)
  const [pendingFormReplacementMessage, setPendingFormReplacementMessage] = useState<string | null>(
    null
  )
  const [pendingFormReplacementOptions, setPendingFormReplacementOptions] =
    useState<SendMessageOptions | null>(null)
  const [isPendingFormReplacementOpen, setIsPendingFormReplacementOpen] = useState(false)
  const [isPendingFormReplacementConfirming, setIsPendingFormReplacementConfirming] =
    useState(false)
  const [pendingQuickPhrase, setPendingQuickPhrase] = useState<string | null>(null)
  const [isQuickPhraseOverwriteOpen, setIsQuickPhraseOverwriteOpen] = useState(false)
  const [pendingExternalDraft, setPendingExternalDraft] =
    useState<KnowledgeCapabilityDraftRequest | null>(null)
  const [focusInputAtEndSignal, setFocusInputAtEndSignal] = useState(0)
  const { quote, clearQuote, formatQuoteForMessage } = useQuote()

  // Task context
  const {
    tasks,
    selectedTask,
    selectedTaskDetail,
    selectTask,
    accessDenied,
    taskState: sessionTaskState,
    loadOlderHistory,
  } = useTaskSession()
  const effectiveTaskId = selectedTask?.id ?? selectedTaskDetail?.id

  const taskState =
    sessionTaskState && sessionTaskState.taskId === effectiveTaskId ? sessionTaskState : null
  const runtimeTaskStatus = taskState?.runtime.taskStatus
  const pendingInteractiveForm = useMemo(
    () => findPendingInteractiveForm(taskState?.messages?.values()),
    [taskState?.messages]
  )

  const [mediaAttachmentLimits, setMediaAttachmentLimits] = useState<{
    maxAttachments?: number
    maxByType?: AttachmentTypeLimits
  }>({})
  const validateAttachmentFileRef = useRef<(file: File) => Promise<string | null>>(async () => null)
  const validateAttachmentFileProxy = useCallback(
    (file: File) => validateAttachmentFileRef.current(file),
    []
  )

  const searchParams = useSearchParams()
  const searchParamsString = stringifySearchParams(searchParams)
  const taskIdFromUrl = getFirstSearchParam(searchParams, ['taskId', 'task_id', 'taskid'])
  const teamIdFromUrl = getSearchParam(searchParams, 'teamId')
  const activeQuickLaunchIntent =
    quickLaunchIntent?.teamId === Number(teamIdFromUrl) ? quickLaunchIntent : null
  const { recentTeamIds, isLoading: isRecentTeamsLoading } = useRecentTaskTeams(
    taskType,
    !effectiveTaskId && !taskIdFromUrl && !teamIdFromUrl && !selectedTeamForNewTask
  )
  const earlyDefaultTeam = useDefaultTeam(
    taskType,
    (isTeamsLoading || Boolean(loadError)) &&
      !effectiveTaskId &&
      !taskIdFromUrl &&
      !teamIdFromUrl &&
      !selectedTeamForNewTask
  )
  const isNewChat = !effectiveTaskId && !taskIdFromUrl
  const {
    team: urlTeam,
    failed: urlTeamFailed,
    retry: retryUrlTeam,
  } = useUrlTeam(teamIdFromUrl, isNewChat)
  const recommendedTeam =
    teamIdFromUrl && getSearchParam(searchParams, 'recommend') === '1' ? urlTeam : null
  // Explicit navigation is resolved by ID; offset pages can omit existing agents.
  const resolvedTeam = urlTeam ?? earlyDefaultTeam
  const teams = useMemo(
    () =>
      resolvedTeam && !catalogTeams.some(team => team.id === resolvedTeam.id)
        ? [resolvedTeam, ...catalogTeams]
        : catalogTeams,
    [catalogTeams, resolvedTeam]
  )

  // Select the team before resolving generation models. Attachment limits are synchronized
  const chatState = useChatAreaState({
    teams,
    taskType,
    teamModeFilter,
    selectedTeamForNewTask,
    initialKnowledgeBase,
    maxAttachments: mediaAttachmentLimits.maxAttachments,
    maxAttachmentsByType: mediaAttachmentLimits.maxByType,
    validateAttachmentFile: validateAttachmentFileProxy,
  })
  const isModeSpecVideo =
    taskType === 'chat' && teamUsesModeSpecCategory(chatState.selectedTeam, 'video')
  const hideVideoDuration = teamHidesVideoParam(chatState.selectedTeam, 'duration')
  const usesVideoModel = taskType === 'video' || isModeSpecVideo
  const messageVideoModelId = useMemo(() => {
    const messages = taskState?.messages
    if (!messages) return null
    const userMessages = Array.from(messages.values()).filter(message => message.type === 'user')
    for (let index = userMessages.length - 1; index >= 0; index -= 1) {
      const result = userMessages[index].result as { video_config?: { model?: string } } | undefined
      if (result?.video_config?.model) {
        return result.video_config.model
      }
    }
    return null
  }, [taskState?.messages])
  const taskVideoModelId = messageVideoModelId ?? selectedTaskDetail?.model_id ?? null

  // A Chat Team with video mode selects the Bot's video model while the
  // backend runs planning on the Bot's secondary LLM.
  // Uses unified useModelSelection hook with modelCategoryType='video'
  const videoModelSelection = useModelSelection({
    teamId: chatState.selectedTeam?.id ?? null,
    taskId: effectiveTaskId ?? null,
    taskModelId: taskVideoModelId,
    taskModelType: selectedTaskDetail?.force_override_bot_model_type ?? null,
    selectedTeam: chatState.selectedTeam,
    disabled: !usesVideoModel,
    enabled: usesVideoModel,
    modelCategoryType: 'video',
  })
  const selectVideoModelByKey = videoModelSelection.selectModelByKey

  // Image model selection state - only enabled for image mode
  // Uses unified useModelSelection hook with modelCategoryType='image'
  const imageModelSelection = useModelSelection({
    teamId: chatState.selectedTeam?.id ?? null,
    taskId: effectiveTaskId ?? null,
    selectedTeam: chatState.selectedTeam,
    disabled: taskType !== 'image',
    enabled: taskType === 'image',
    modelCategoryType: 'image',
  })

  const videoConfig = videoModelSelection.selectedModel?.config?.videoConfig as
    | {
        resolution?: string
        ratio?: string
        duration?: number
        max_reference_images?: number
        capabilities?: VideoCapabilities
      }
    | undefined
  const videoCapabilities = videoConfig?.capabilities
  const imageConfig = imageModelSelection.selectedModel?.config?.imageConfig as
    | ImageGenerationConfig
    | undefined
  const imageCapabilities = imageConfig?.capabilities
  const imageReferenceFormats = imageCapabilities?.image_formats
  const videoGenerationModes = useMemo(
    () =>
      teamHidesVideoParam(chatState.selectedTeam, 'generation_mode')
        ? []
        : (videoCapabilities?.generation_modes ?? []),
    [chatState.selectedTeam, videoCapabilities?.generation_modes]
  )
  const [selectedVideoGenerationMode, setSelectedVideoGenerationMode] = useState<
    string | undefined
  >(undefined)

  useEffect(() => {
    setSelectedVideoGenerationMode(videoGenerationModes[0]?.id)
  }, [videoModelSelection.selectedModel?.name, videoGenerationModes])

  const activeVideoGenerationMode = useMemo<VideoGenerationMode | undefined>(
    () =>
      videoGenerationModes.find(mode => mode.id === selectedVideoGenerationMode) ??
      videoGenerationModes[0],
    [selectedVideoGenerationMode, videoGenerationModes]
  )

  const hasReferenceVideo = useMemo(
    () =>
      chatState.attachmentState.attachments.some(attachment =>
        isVideoExtension(attachment.file_extension)
      ) ||
      Array.from(chatState.attachmentState.uploadingFiles.values()).some(uploading =>
        isVideoExtension(getFileExtension(uploading.file.name))
      ),
    [chatState.attachmentState.attachments, chatState.attachmentState.uploadingFiles]
  )

  const videoMaterialLimits = useMemo(
    () =>
      resolveReferenceMaterialLimits({
        capabilities: videoCapabilities,
        mode: activeVideoGenerationMode,
        legacyImageLimit: videoConfig?.max_reference_images,
        hasReferenceVideo,
      }),
    [
      activeVideoGenerationMode,
      hasReferenceVideo,
      videoCapabilities,
      videoConfig?.max_reference_images,
    ]
  )

  const maxAttachmentsFromModel = useMemo(() => {
    if (taskType === 'image') {
      return imageCapabilities?.max_reference_images ?? imageConfig?.max_reference_images
    }
    if (usesVideoModel) {
      return videoMaterialLimits.total ?? videoConfig?.max_reference_images
    }
    return undefined
  }, [
    taskType,
    usesVideoModel,
    imageCapabilities?.max_reference_images,
    imageConfig?.max_reference_images,
    videoMaterialLimits.total,
    videoConfig?.max_reference_images,
  ])

  const maxAttachmentsByType = useMemo(() => {
    if (!usesVideoModel) return undefined
    return {
      image: videoMaterialLimits.image,
      imageWithVideo: videoCapabilities?.max_reference_images_with_video,
      video: videoMaterialLimits.video,
      audio: videoMaterialLimits.audio,
    }
  }, [usesVideoModel, videoCapabilities?.max_reference_images_with_video, videoMaterialLimits])

  const videoImageMaterialAccept = useMemo(
    () => formatsToAcceptString(videoCapabilities?.image_formats, 'image/*'),
    [videoCapabilities?.image_formats]
  )
  const imageMaterialAccept = useMemo(
    () => formatsToAcceptString(imageReferenceFormats, 'image/*'),
    [imageReferenceFormats]
  )

  const materialAccept = useMemo(() => {
    if (taskType === 'image') return imageMaterialAccept
    if (!usesVideoModel) return undefined
    const isKeyframeMode =
      activeVideoGenerationMode?.id === 'first_last_frame' ||
      activeVideoGenerationMode?.id === 'keyframe'
    const imageAllowed =
      activeVideoGenerationMode?.image_required ||
      activeVideoGenerationMode?.first_frame_required ||
      videoCapabilities?.supports_image_input !== false
    const videoAllowed =
      !isKeyframeMode &&
      videoCapabilities?.supports_video_input === true &&
      activeVideoGenerationMode?.video_allowed !== false
    const audioAllowed =
      !isKeyframeMode &&
      videoCapabilities?.supports_audio_input === true &&
      activeVideoGenerationMode?.audio_allowed !== false
    return [
      imageAllowed ? videoImageMaterialAccept : '',
      videoAllowed ? formatsToAcceptString(videoCapabilities?.video_formats, 'video/*') : '',
      audioAllowed ? formatsToAcceptString(videoCapabilities?.audio_formats, 'audio/*') : '',
    ]
      .filter(Boolean)
      .join(',')
  }, [
    activeVideoGenerationMode,
    imageMaterialAccept,
    taskType,
    usesVideoModel,
    videoCapabilities,
    videoImageMaterialAccept,
  ])

  const validateAttachmentFile = useCallback(
    async (file: File): Promise<string | null> => {
      const extension = getFileExtension(file.name)
      const format = extension.replace(/^\./, '').toLowerCase()
      if (taskType === 'image') {
        if (
          imageCapabilities?.supports_image_input === false ||
          (imageCapabilities?.max_reference_images ?? imageConfig?.max_reference_images) === 0
        ) {
          return t('generate.material_errors.model_image')
        }
        if (
          imageReferenceFormats?.length &&
          !isAllowedGenerationFormat(format, imageReferenceFormats)
        ) {
          return t('generate.material_errors.format', {
            format: format.toUpperCase(),
            formats: imageReferenceFormats.map(value => value.toUpperCase()).join(', '),
          })
        }
        const maxSizeMb = imageCapabilities?.image_max_size_mb
        if (maxSizeMb && file.size > maxSizeMb * 1024 * 1024) {
          return t('generate.material_errors.max_size', {
            current: Number((file.size / (1024 * 1024)).toFixed(1)),
            max: maxSizeMb,
          })
        }
        return null
      }
      if (!usesVideoModel || !videoCapabilities) return null
      const isImage = isImageExtension(extension)
      const isVideo = isVideoExtension(extension)
      const isAudio = isAudioExtension(extension)
      const isImageMime = file.type.toLowerCase().startsWith('image/')
      const isKeyframeMode =
        activeVideoGenerationMode?.id === 'first_last_frame' ||
        activeVideoGenerationMode?.id === 'keyframe'
      if (isKeyframeMode && !isImage) {
        if (isImageMime && videoCapabilities.image_formats?.length) {
          return t('generate.material_errors.format', {
            format: format.toUpperCase(),
            formats: videoCapabilities.image_formats.map(value => value.toUpperCase()).join(', '),
          })
        }
        return t('generate.material_errors.mode_image_only')
      }
      if (!isImage && !isVideo && !isAudio) {
        return t('generate.material_errors.material_type')
      }
      if (isImage && videoCapabilities.supports_image_input === false) {
        return t('generate.material_errors.model_image')
      }
      if (isVideo && activeVideoGenerationMode?.video_allowed === false) {
        return t('generate.material_errors.mode_video')
      }
      if (isAudio && activeVideoGenerationMode?.audio_allowed === false) {
        return t('generate.material_errors.mode_audio')
      }
      if (isVideo && videoCapabilities.supports_video_input !== true) {
        return t('generate.material_errors.model_video')
      }
      if (isAudio && videoCapabilities.supports_audio_input !== true) {
        return t('generate.material_errors.model_audio')
      }
      const formats = isImage
        ? videoCapabilities.image_formats
        : isVideo
          ? videoCapabilities.video_formats
          : videoCapabilities.audio_formats
      if (formats?.length && !isAllowedGenerationFormat(format, formats)) {
        return t('generate.material_errors.format', {
          format: format.toUpperCase(),
          formats: formats.map(value => value.toUpperCase()).join(', '),
        })
      }
      const maxSizeMb = isImage
        ? videoCapabilities.image_max_size_mb
        : isVideo
          ? videoCapabilities.video_max_size_mb
          : videoCapabilities.audio_max_size_mb
      if (maxSizeMb && file.size > maxSizeMb * 1024 * 1024) {
        return t('generate.material_errors.max_size', {
          current: Number((file.size / (1024 * 1024)).toFixed(1)),
          max: maxSizeMb,
        })
      }
      if (isImage) {
        const dimensions = await new Promise<{ width: number; height: number } | null>(resolve => {
          const image = new Image()
          const url = URL.createObjectURL(file)
          image.onload = () => {
            URL.revokeObjectURL(url)
            resolve({ width: image.naturalWidth, height: image.naturalHeight })
          }
          image.onerror = () => {
            URL.revokeObjectURL(url)
            resolve(null)
          }
          image.src = url
        })
        if (
          !dimensions &&
          (videoCapabilities.image_min_dimension != null ||
            videoCapabilities.image_max_dimension != null ||
            videoCapabilities.image_min_aspect_ratio != null ||
            videoCapabilities.image_max_aspect_ratio != null)
        ) {
          return t('generate.material_errors.image_metadata_unreadable')
        }
        if (dimensions) {
          const min = videoCapabilities.image_min_dimension
          const max = videoCapabilities.image_max_dimension
          const aspectRatio = dimensions.width / dimensions.height
          if (
            (min && (dimensions.width < min || dimensions.height < min)) ||
            (max && (dimensions.width > max || dimensions.height > max))
          ) {
            return t('generate.material_errors.image_dimension', {
              min: min ?? 1,
              max: max ?? t('generate.material_errors.unlimited'),
              width: dimensions.width,
              height: dimensions.height,
            })
          }
          if (
            (videoCapabilities.image_min_aspect_ratio &&
              aspectRatio < videoCapabilities.image_min_aspect_ratio) ||
            (videoCapabilities.image_max_aspect_ratio &&
              aspectRatio > videoCapabilities.image_max_aspect_ratio)
          ) {
            return t('generate.material_errors.image_aspect_ratio', {
              min:
                videoCapabilities.image_min_aspect_ratio != null
                  ? formatAspectRatioLimit(videoCapabilities.image_min_aspect_ratio)
                  : t('generate.material_errors.unlimited'),
              max:
                videoCapabilities.image_max_aspect_ratio != null
                  ? formatAspectRatioLimit(videoCapabilities.image_max_aspect_ratio)
                  : t('generate.material_errors.unlimited'),
              width: dimensions.width,
              height: dimensions.height,
            })
          }
        }
      }
      if (isVideo || isAudio) {
        const metadata = await new Promise<{
          duration: number | null
          width: number
          height: number
        } | null>(resolve => {
          const media = document.createElement(isVideo ? 'video' : 'audio')
          const url = URL.createObjectURL(file)
          media.onloadedmetadata = () => {
            URL.revokeObjectURL(url)
            const video = media as HTMLVideoElement
            resolve({
              duration: Number.isFinite(media.duration) ? media.duration : null,
              width: isVideo ? video.videoWidth : 0,
              height: isVideo ? video.videoHeight : 0,
            })
          }
          media.onerror = () => {
            URL.revokeObjectURL(url)
            resolve(null)
          }
          media.src = url
        })
        const duration = metadata?.duration ?? null
        const min = isVideo
          ? videoCapabilities.video_min_duration_sec
          : videoCapabilities.audio_min_duration_sec
        const max = isVideo
          ? videoCapabilities.video_max_duration_sec
          : videoCapabilities.audio_max_duration_sec
        const requiresVideoMetadata =
          isVideo &&
          (videoCapabilities.video_min_dimension != null ||
            videoCapabilities.video_max_dimension != null ||
            videoCapabilities.video_min_pixels != null ||
            videoCapabilities.video_max_pixels != null ||
            videoCapabilities.video_min_aspect_ratio != null ||
            videoCapabilities.video_max_aspect_ratio != null ||
            videoCapabilities.video_min_fps != null ||
            videoCapabilities.video_max_fps != null)
        if (!metadata && requiresVideoMetadata) {
          return t('generate.material_errors.video_metadata_unreadable')
        }
        if (duration == null && (min != null || max != null)) {
          return t('generate.material_errors.duration_unreadable')
        }
        if (
          duration != null &&
          ((min != null && duration < min) || (max != null && duration > max))
        ) {
          return t('generate.material_errors.duration_range', {
            min: min ?? 0,
            max: max ?? t('generate.material_errors.unlimited'),
            current: Number(duration.toFixed(1)),
          })
        }
        if (isVideo && metadata?.width && metadata.height) {
          const { width, height } = metadata
          const minDimension = videoCapabilities.video_min_dimension
          const maxDimension = videoCapabilities.video_max_dimension
          const pixels = width * height
          const aspectRatio = width / height
          if (
            (minDimension && (width < minDimension || height < minDimension)) ||
            (maxDimension && (width > maxDimension || height > maxDimension))
          ) {
            return t('generate.material_errors.video_dimension', {
              min: minDimension ?? 1,
              max: maxDimension ?? t('generate.material_errors.unlimited'),
              width,
              height,
            })
          }
          if (
            (videoCapabilities.video_min_pixels && pixels < videoCapabilities.video_min_pixels) ||
            (videoCapabilities.video_max_pixels && pixels > videoCapabilities.video_max_pixels)
          ) {
            return t('generate.material_errors.video_pixels', {
              min:
                videoCapabilities.video_min_pixels != null
                  ? formatVideoPixelLimit(videoCapabilities.video_min_pixels)
                  : t('generate.material_errors.unlimited'),
              max:
                videoCapabilities.video_max_pixels != null
                  ? formatVideoPixelLimit(videoCapabilities.video_max_pixels)
                  : t('generate.material_errors.unlimited'),
              current: formatVideoPixelLimit(pixels),
              width,
              height,
            })
          }
          if (
            (videoCapabilities.video_min_aspect_ratio &&
              aspectRatio < videoCapabilities.video_min_aspect_ratio) ||
            (videoCapabilities.video_max_aspect_ratio &&
              aspectRatio > videoCapabilities.video_max_aspect_ratio)
          ) {
            return t('generate.material_errors.video_aspect_ratio', {
              min:
                videoCapabilities.video_min_aspect_ratio != null
                  ? formatAspectRatioLimit(videoCapabilities.video_min_aspect_ratio)
                  : t('generate.material_errors.unlimited'),
              max:
                videoCapabilities.video_max_aspect_ratio != null
                  ? formatAspectRatioLimit(videoCapabilities.video_max_aspect_ratio)
                  : t('generate.material_errors.unlimited'),
              width,
              height,
            })
          }
          const minFps = videoCapabilities.video_min_fps
          const maxFps = videoCapabilities.video_max_fps
          if (minFps != null || maxFps != null) {
            const fps = await readVideoFrameRate(file)
            if (fps == null) {
              return t('generate.material_errors.video_fps_unreadable')
            }
            if ((minFps != null && fps < minFps) || (maxFps != null && fps > maxFps)) {
              return t('generate.material_errors.video_fps', {
                min: minFps ?? 0,
                max: maxFps ?? t('generate.material_errors.unlimited'),
                current: Number(fps.toFixed(2)),
              })
            }
          }
        }
      }
      return null
    },
    [
      activeVideoGenerationMode,
      imageCapabilities,
      imageConfig?.max_reference_images,
      imageReferenceFormats,
      t,
      taskType,
      usesVideoModel,
      videoCapabilities,
    ]
  )

  useEffect(() => {
    validateAttachmentFileRef.current = validateAttachmentFile
  }, [validateAttachmentFile])

  useEffect(() => {
    setMediaAttachmentLimits({
      maxAttachments: maxAttachmentsFromModel,
      maxByType: maxAttachmentsByType,
    })
  }, [maxAttachmentsByType, maxAttachmentsFromModel])

  const handleVideoGenerationModeChange = useCallback(
    (modeId: string) => {
      const mode = videoGenerationModes.find(item => item.id === modeId)
      if (!mode) return
      const counts = chatState.attachmentState.attachments.reduce(
        (result, attachment) => {
          if (isImageExtension(attachment.file_extension)) result.image += 1
          if (isVideoExtension(attachment.file_extension)) result.video += 1
          if (isAudioExtension(attachment.file_extension)) result.audio += 1
          return result
        },
        { image: 0, video: 0, audio: 0 }
      )
      const limits = resolveReferenceMaterialLimits({
        capabilities: videoCapabilities,
        mode,
        legacyImageLimit: videoConfig?.max_reference_images,
        hasReferenceVideo: counts.video > 0,
      })
      const incompatible =
        (mode.video_allowed === false && counts.video > 0) ||
        (mode.audio_allowed === false && counts.audio > 0) ||
        exceedsReferenceMaterialLimits(counts, limits)
      if (incompatible) {
        toast({
          variant: 'destructive',
          title: t('generate.material_errors.mode_switch'),
        })
        return
      }
      setSelectedVideoGenerationMode(modeId)
    },
    [
      chatState.attachmentState.attachments,
      t,
      toast,
      videoCapabilities,
      videoConfig?.max_reference_images,
      videoGenerationModes,
    ]
  )

  const handleVideoModelChange = useCallback(
    (model: Model) => {
      const nextConfig = model.config?.videoConfig as
        | {
            max_reference_images?: number
            capabilities?: VideoCapabilities
          }
        | undefined
      const capabilities = nextConfig?.capabilities
      const mode = capabilities?.generation_modes?.[0]
      const counts = chatState.attachmentState.attachments.reduce(
        (result, attachment) => {
          if (isImageExtension(attachment.file_extension)) result.image += 1
          if (isVideoExtension(attachment.file_extension)) result.video += 1
          if (isAudioExtension(attachment.file_extension)) result.audio += 1
          return result
        },
        { image: 0, video: 0, audio: 0 }
      )
      const limits = resolveReferenceMaterialLimits({
        capabilities,
        mode,
        legacyImageLimit: nextConfig?.max_reference_images ?? 2,
        hasReferenceVideo: counts.video > 0,
      })
      const hasInvalidFile = chatState.attachmentState.attachments.some(attachment => {
        const extension = attachment.file_extension.replace(/^\./, '').toLowerCase()
        const isImage = isImageExtension(attachment.file_extension)
        const isVideo = isVideoExtension(attachment.file_extension)
        const isAudio = isAudioExtension(attachment.file_extension)
        const formats = isImage
          ? capabilities?.image_formats
          : isVideo
            ? capabilities?.video_formats
            : capabilities?.audio_formats
        if (formats?.length && !formats.map(value => value.toLowerCase()).includes(extension)) {
          return true
        }
        const maxSizeMb = isImage
          ? capabilities?.image_max_size_mb
          : isVideo
            ? capabilities?.video_max_size_mb
            : isAudio
              ? capabilities?.audio_max_size_mb
              : undefined
        return maxSizeMb != null && attachment.file_size > maxSizeMb * 1024 * 1024
      })
      const incompatible =
        hasInvalidFile ||
        (capabilities?.supports_image_input === false && counts.image > 0) ||
        ((!capabilities || capabilities.supports_video_input !== true) && counts.video > 0) ||
        ((!capabilities || capabilities.supports_audio_input !== true) && counts.audio > 0) ||
        (mode?.video_allowed === false && counts.video > 0) ||
        (mode?.audio_allowed === false && counts.audio > 0) ||
        exceedsReferenceMaterialLimits(counts, limits)
      if (incompatible) {
        toast({
          variant: 'destructive',
          title: t('generate.material_errors.model_switch'),
        })
        return
      }
      selectVideoModelByKey(`${model.name}:${model.type || ''}`)
    },
    [chatState.attachmentState.attachments, selectVideoModelByKey, t, toast]
  )

  const hasChatModelVideoAttachment = useMemo(() => {
    if (usesVideoModel) {
      return false
    }
    return chatState.attachmentState.attachments.some(hasVideoInputAttachment)
  }, [usesVideoModel, chatState.attachmentState.attachments])

  const selectedModelVideoInputSupport = useMemo(
    () => getVideoInputSupport(chatState.selectedModel),
    [chatState.selectedModel]
  )

  const effectiveTaskType = useMemo<TaskType>(() => {
    if (
      taskType === 'chat' &&
      teamModeFilter === 'all' &&
      chatState.selectedTeam?.bind_mode?.includes('code') &&
      !chatState.selectedTeam.bind_mode.includes('chat')
    ) {
      return 'code'
    }

    return taskType
  }, [chatState.selectedTeam?.bind_mode, taskType, teamModeFilter])

  const effectiveShowRepositorySelector = showRepositorySelector && effectiveTaskType === 'code'

  const initialSelectedSkills =
    selectedTaskDetail?.id === effectiveTaskId
      ? (selectedTaskDetail?.requested_skills ?? undefined)
      : undefined

  // Skill selector state - fetches available skills and manages selection
  const skillSelector = useSkillSelector({
    team: chatState.selectedTeam,
    enabled: true,
    taskId: effectiveTaskId,
    initialSelectedSkills,
  })

  const previousVideoMetadataOnlyRef = useRef(false)
  useEffect(() => {
    const active = hasChatModelVideoAttachment && selectedModelVideoInputSupport === false

    if (active && !previousVideoMetadataOnlyRef.current) {
      toast({
        title: t('chat:externalWebContent.videoMetadataOnlyTitle'),
        description: t('chat:externalWebContent.videoMetadataOnlyDescription'),
      })
    }

    previousVideoMetadataOnlyRef.current = active
  }, [hasChatModelVideoAttachment, selectedModelVideoInputSupport, toast, t])

  // Video mode specific state - resolution, aspect ratio, and duration
  // These are kept separate from useModelSelection as they are video-specific parameters
  const [selectedResolution, setSelectedResolution] = useState('1080p')
  const [selectedRatio, setSelectedRatio] = useState('16:9')
  const [selectedDuration, setSelectedDuration] = useState(5)

  // Derive available options and defaults from selected video model's config
  const availableResolutions = useMemo(() => {
    if (videoCapabilities?.resolutions?.length) {
      return videoCapabilities.resolutions.map(r => r.value ?? r.label)
    }
    return ['480p', '720p', '1080p']
  }, [videoCapabilities?.resolutions])

  const availableRatios = useMemo(() => {
    if (videoCapabilities?.aspect_ratios?.length) {
      return videoCapabilities.aspect_ratios.map(r => r.value)
    }
    return ['16:9', '9:16', '1:1', '4:3', '3:4']
  }, [videoCapabilities?.aspect_ratios])

  const availableDurations = useMemo(() => {
    if (videoCapabilities?.durations_sec?.length) {
      return videoCapabilities.durations_sec
    }
    return [5, 10]
  }, [videoCapabilities?.durations_sec])

  // When video model changes, apply model's recommended defaults
  const videoModelName = videoModelSelection.selectedModel?.name
  useEffect(() => {
    if (!videoConfig) return
    const configuredResolution = videoCapabilities?.resolutions?.find(
      option => option.value === videoConfig.resolution || option.label === videoConfig.resolution
    )
    if (configuredResolution) {
      setSelectedResolution(configuredResolution.value ?? configuredResolution.label)
    } else if (videoConfig.resolution && availableResolutions.includes(videoConfig.resolution)) {
      setSelectedResolution(videoConfig.resolution)
    } else if (availableResolutions.length) {
      setSelectedResolution(availableResolutions[0])
    }
    const configuredRatio = videoCapabilities?.aspect_ratios?.find(
      option => option.value === videoConfig.ratio || option.label === videoConfig.ratio
    )
    if (configuredRatio) {
      setSelectedRatio(configuredRatio.value)
    } else if (videoConfig.ratio && availableRatios.includes(videoConfig.ratio)) {
      setSelectedRatio(videoConfig.ratio)
    } else if (availableRatios.length) {
      setSelectedRatio(availableRatios[0])
    }
    if (videoConfig.duration && availableDurations.includes(videoConfig.duration)) {
      setSelectedDuration(videoConfig.duration)
    } else if (availableDurations.length) {
      setSelectedDuration(availableDurations[0])
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [videoModelName])

  // Image mode specific state - image size
  const [selectedImageSize, setSelectedImageSize] = useState('2048x2048')

  // Compute subtask info for scroll management
  // Note: Now using taskState from state machine instead of selectedTaskDetail.subtasks
  // The state machine messages are the single source of truth
  const lastSubtaskId = useMemo(() => {
    if (!taskState?.messages || taskState.messages.size === 0) return null
    let maxSubtaskId: number | null = null
    for (const msg of taskState.messages.values()) {
      if (msg.subtaskId && (maxSubtaskId === null || msg.subtaskId > maxSubtaskId)) {
        maxSubtaskId = msg.subtaskId
      }
    }
    return maxSubtaskId
  }, [taskState?.messages])
  const lastSubtaskUpdatedAt = null // No longer needed from subtasks, scroll management uses other signals
  // Determine if there are messages to display (computed early for hooks)
  // Uses state machine messages as the single source of truth, not selectedTaskDetail.subtasks
  const hasMessagesForHooks = useMemo(() => {
    const hasSelectedTask = Boolean(effectiveTaskId)
    // Check messages from state machine (single source of truth)
    const hasContextMessages = taskState?.messages && taskState.messages.size > 0
    return Boolean(hasSelectedTask || hasContextMessages)
  }, [effectiveTaskId, taskState?.messages])

  // Get project info when in project context
  const projectIdFromUrl = getSearchParam(searchParams, 'projectId')
  const { projects, loadAllProjectTasks } = useProjectContext()
  const enableTaskMentions =
    effectiveTaskType === 'chat' || effectiveTaskType === 'code' || effectiveTaskType === 'task'
  const mentionTasks = useMemo(
    () =>
      mergeTaskMentionTasks(
        tasks,
        projects.map(project => project.tasks)
      ),
    [projects, tasks]
  )
  const loadMentionProjectTasks = useCallback(() => {
    projects.forEach(project => {
      if (project.task_count !== 0) void loadAllProjectTasks(project.id)
    })
  }, [loadAllProjectTasks, projects])

  const activeProject = useMemo(() => {
    if (!projectIdFromUrl) return null
    const project = projects.find(p => p.id === Number(projectIdFromUrl))
    if (!project) return null
    const explicitPath = project.config?.workspace?.localPath
    const defaultPath = `~/.wegent-executor/workspace/project${project.id}`
    return {
      name: project.name,
      path: explicitPath || defaultPath,
    }
  }, [projectIdFromUrl, projects])

  useEffect(() => {
    const intent = parseQuickLaunchIntent(new URLSearchParams(searchParamsString))
    if (!intent) {
      setQuickLaunchIntent(current => (current?.teamId === Number(teamIdFromUrl) ? current : null))
      return
    }

    setQuickLaunchIntent(intent)
    const nextParams = removeQuickLaunchQueryParams(new URLSearchParams(searchParamsString))
    const nextSearch = nextParams.toString()
    router.replace(nextSearch ? `${pathname}?${nextSearch}` : pathname)
  }, [pathname, router, searchParamsString, teamIdFromUrl])

  // Track initialization and last synced task for team selection
  const hasInitializedTeamRef = useRef(false)
  const teamSelectionScope = `${user?.id}:${taskType}`
  const teamSelectionScopeRef = useRef(teamSelectionScope)
  const [initializedTeamSelection, setInitializedTeamSelection] = useState<{
    scope: string
    teamId: number | null
  } | null>(null)
  const markTeamSelectionInitialized = useCallback(
    (team: Team | null, scope = teamSelectionScope) => {
      hasInitializedTeamRef.current = true
      const teamId = team?.id ?? null
      setInitializedTeamSelection(current =>
        current?.scope === scope && current.teamId === teamId ? current : { scope, teamId }
      )
    },
    [teamSelectionScope]
  )
  const lastSyncedTaskIdRef = useRef<number | null>(null)
  const urlTeamSelectionKey = buildUrlTeamSelectionKey(teamSelectionScope, teamIdFromUrl)
  const [ignoredUrlTeam, setIgnoredUrlTeam] = useState<string | null>(null)
  const isExitingGenerationRef = useRef(false)
  const restoreConfiguredDefaultRef = useRef(false)

  // Filter teams by bind_mode based on current visible agent mode.
  const filteredTeams = useMemo(
    () => filterTeamsByMode(teams, teamModeFilter),
    [teams, teamModeFilter]
  )

  // Extract values for dependency array
  const selectedTeam = chatState.selectedTeam
  const isUrlTeamRequired =
    isNewChat && urlTeamSelectionKey !== null && ignoredUrlTeam !== urlTeamSelectionKey
  const linkedAgentError =
    isUrlTeamRequired && urlTeamFailed ? t('input.linked_agent_unavailable') : null
  const isTeamSelectionReady =
    (!isUrlTeamRequired || (urlTeam !== null && selectedTeam?.id === urlTeam.id)) &&
    initializedTeamSelection?.scope === teamSelectionScope &&
    initializedTeamSelection.teamId != null &&
    initializedTeamSelection.teamId === selectedTeam?.id
  const urlTeamBlockedReason =
    isUrlTeamRequired && !isTeamSelectionReady
      ? (linkedAgentError ?? t('input.loading_teams_placeholder'))
      : null
  const linkedAgentErrorContent = linkedAgentError && (
    <div className="mt-2 flex items-center gap-2 text-sm text-text-secondary">
      <p role="status">{linkedAgentError}</p>
      {retryUrlTeam && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="min-h-11"
          onClick={retryUrlTeam}
          data-testid="retry-linked-agent"
        >
          {t('actions.retry')}
        </Button>
      )}
    </div>
  )
  const handleTeamChange = chatState.handleTeamChange
  const findDefaultTeamForMode = chatState.findDefaultTeamForMode
  const showGenerateModeSelector =
    isGenerateMode(taskType) && teamSupportsBothGenerationModes(selectedTeam)

  const handleUserTeamChange = useCallback(
    (team: Team | null) => {
      restoreConfiguredDefaultRef.current = false
      handleTeamChange(team)
      const routeTaskId =
        typeof window === 'undefined'
          ? null
          : getTaskQueryParam(new URLSearchParams(window.location.search))
      const nextMode =
        !effectiveTaskId && !routeTaskId && onGenerateModeChange && isGenerateMode(taskType)
          ? getTeamGenerateMode(team, taskType)
          : null
      const nextScope = nextMode ? `${user?.id}:${nextMode}` : teamSelectionScope
      setIgnoredUrlTeam(buildUrlTeamSelectionKey(nextScope, teamIdFromUrl))
      markTeamSelectionInitialized(team, nextScope)
      if (nextMode && nextMode !== taskType && onGenerateModeChange) {
        teamSelectionScopeRef.current = nextScope
        onGenerateModeChange(nextMode)
      }
    },
    [
      effectiveTaskId,
      handleTeamChange,
      markTeamSelectionInitialized,
      onGenerateModeChange,
      taskType,
      teamIdFromUrl,
      teamSelectionScope,
      user?.id,
    ]
  )

  useEffect(() => {
    if (teamSelectionScopeRef.current === teamSelectionScope) return
    teamSelectionScopeRef.current = teamSelectionScope
    hasInitializedTeamRef.current = false
  }, [teamSelectionScope])

  useEffect(() => {
    if (!isExitingGenerationRef.current || isGenerateMode(taskType)) return
    isExitingGenerationRef.current = false
    hasInitializedTeamRef.current = false
  }, [taskType])

  useEffect(() => {
    setIgnoredUrlTeam(current => (current === urlTeamSelectionKey ? current : null))
  }, [urlTeamSelectionKey])

  // Explicit selections take priority over recent history and configured defaults.
  useEffect(() => {
    // A manual generation-mode switch can update the agent before the route commits.
    if (isExitingGenerationRef.current || teamSelectionScopeRef.current !== teamSelectionScope)
      return

    // Extract team ID from task detail
    const detailTeamId = selectedTaskDetail?.team
      ? typeof selectedTaskDetail.team === 'number'
        ? selectedTaskDetail.team
        : (selectedTaskDetail.team as Team).id
      : null

    // Case 1: Sync from task detail (HIGHEST PRIORITY)
    // Only sync when URL taskId matches taskDetail.id to prevent race conditions
    if (taskIdFromUrl && selectedTaskDetail?.id && detailTeamId) {
      if (selectedTaskDetail.id.toString() === taskIdFromUrl) {
        // Only update if we haven't synced this task yet or team is different
        if (
          lastSyncedTaskIdRef.current !== selectedTaskDetail.id ||
          selectedTeam?.id !== detailTeamId
        ) {
          const teamFromDetail = filteredTeams.find(t => t.id === detailTeamId)
          if (teamFromDetail) {
            handleTeamChange(teamFromDetail)
            lastSyncedTaskIdRef.current = selectedTaskDetail.id
            markTeamSelectionInitialized(teamFromDetail)
            return
          } else {
            // Team not in filtered list, try to use the team object from detail
            const teamObject =
              typeof selectedTaskDetail.team === 'object' ? (selectedTaskDetail.team as Team) : null
            if (teamObject) {
              handleTeamChange(teamObject)
              lastSyncedTaskIdRef.current = selectedTaskDetail.id
              markTeamSelectionInitialized(teamObject)
              return
            }
          }
        } else {
          // Already synced this task, skip
          return
        }
      } else {
        // URL and taskDetail don't match - wait for correct taskDetail to load
        return
      }
    }

    if (taskIdFromUrl || effectiveTaskId) return

    // Case 2a: teamId URL param present - select specific team regardless of initialization state
    // This handles navigation after accepting a share invite (/chat?teamId=xxx)
    if (isUrlTeamRequired) {
      if (urlTeam) {
        handleTeamChange(urlTeam)
        markTeamSelectionInitialized(urlTeam)
        lastSyncedTaskIdRef.current = null
      }
      // Never silently substitute a default while resolving an explicit agent.
      return
    }

    if (filteredTeams.length === 0 && (!selectedTeam || isTeamsLoading || loadError)) return

    if (!taskIdFromUrl && selectedTeamForNewTask) {
      markTeamSelectionInitialized(selectedTeamForNewTask)
      return
    }

    // A partial or failed catalog cannot invalidate an already selected agent.
    if (selectedTeam && (isTeamsLoading || loadError)) return

    // Case 2: Restore same-mode task history once both sources have settled.
    if (!taskIdFromUrl && !effectiveTaskId && !hasInitializedTeamRef.current) {
      const defaultTeamForMode = findDefaultTeamForMode(filteredTeams)
      if (
        isTeamsLoading ||
        loadError ||
        (isRecentTeamsLoading && !restoreConfiguredDefaultRef.current)
      ) {
        // A provisional default keeps the input usable without locking out history.
        if (!selectedTeam && defaultTeamForMode) handleTeamChange(defaultTeamForMode)
        return
      }
      const modeTeams = filterTeamsByMode(filteredTeams, taskType)
      const recentTeam = restoreConfiguredDefaultRef.current
        ? undefined
        : recentTeamIds
            .map(id => modeTeams.find(team => team.id === id))
            .find(team => team !== undefined)
      const initialTeam = recentTeam || defaultTeamForMode || filteredTeams[0]
      if (initialTeam && selectedTeam?.id !== initialTeam.id) {
        handleTeamChange(initialTeam)
      }
      markTeamSelectionInitialized(initialTeam ?? null)
      restoreConfiguredDefaultRef.current = false
      lastSyncedTaskIdRef.current = null
      return
    }

    // Case 3: Validate current selection exists in filtered list
    if (selectedTeam) {
      const exists = filteredTeams.some(t => t.id === selectedTeam.id)
      if (!exists) {
        const defaultTeamForMode = findDefaultTeamForMode(filteredTeams)
        const nextTeam = defaultTeamForMode || filteredTeams[0] || null
        handleTeamChange(nextTeam)
        markTeamSelectionInitialized(nextTeam)
      }
    }
  }, [
    filteredTeams,
    teams,
    selectedTaskDetail,
    taskIdFromUrl,
    isUrlTeamRequired,
    urlTeam,
    selectedTeam,
    handleTeamChange,
    markTeamSelectionInitialized,
    findDefaultTeamForMode,
    isTeamsLoading,
    loadError,
    effectiveTaskId,
    selectedTeamForNewTask,
    recentTeamIds,
    isRecentTeamsLoading,
    taskType,
    teamSelectionScope,
  ])

  // Reset initialization when switching from task to new chat
  useEffect(() => {
    if (!taskIdFromUrl) {
      lastSyncedTaskIdRef.current = null
    }
  }, [taskIdFromUrl])

  // Handle team selection from QuickAccessCards
  const handleTeamSelect = useCallback(
    (team: Team) => {
      if (effectiveTaskType === 'task' && shouldClearDeviceSelectionForQuickLauncher(team)) {
        setSelectedDeviceId(null)
      }
      handleUserTeamChange(team)
    },
    [effectiveTaskType, handleUserTeamChange, setSelectedDeviceId]
  )

  // Use scroll management hook - consolidates 4 useEffect calls
  const {
    scrollContainerRef,
    isUserNearBottomRef,
    showScrollIndicator,
    scrollToBottom,
    handleMessagesContentChange: _baseHandleMessagesContentChange,
  } = useScrollManagement({
    hasMessages: hasMessagesForHooks,
    isStreaming: false, // Will be updated after streamHandlers is created
    selectedTaskId: selectedTaskDetail?.id,
    lastSubtaskId,
    lastSubtaskUpdatedAt,
  })

  // Use floating input hook - consolidates 3 useEffect calls
  const {
    chatAreaRef,
    floatingInputRef,
    inputControlsRef,
    floatingMetrics,
    inputHeight,
    controlsContainerWidth,
  } = useFloatingInput({
    hasMessages: hasMessagesForHooks,
    inputAlwaysAtBottom,
  })

  // For video/image mode, use respective model selection; otherwise use regular model selection
  // This ensures the correct model is passed to the backend for routing
  const effectiveSelectedModel = useMemo(() => {
    if (effectiveTaskType === 'video' || isModeSpecVideo) {
      return videoModelSelection.selectedModel
    }
    if (effectiveTaskType === 'image') return imageModelSelection.selectedModel
    return chatState.selectedModel
  }, [
    effectiveTaskType,
    isModeSpecVideo,
    videoModelSelection.selectedModel,
    imageModelSelection.selectedModel,
    chatState.selectedModel,
  ])

  // Build generate params for video/image generation tasks
  // Include model name for display in user message bubble
  const generateParams = useMemo(() => {
    if (isModeSpecVideo) {
      return {
        resolution: selectedResolution,
        ratio: selectedRatio,
        model: videoModelSelection.selectedModel?.name,
        model_display_name: videoModelSelection.selectedModel?.displayName,
        generation_mode_id: selectedVideoGenerationMode,
      }
    }
    if (effectiveTaskType === 'video') {
      return {
        resolution: selectedResolution,
        ratio: selectedRatio,
        duration: selectedDuration,
        model: videoModelSelection.selectedModel?.name,
        model_display_name: videoModelSelection.selectedModel?.displayName,
        generation_mode_id: selectedVideoGenerationMode,
      }
    }
    if (effectiveTaskType === 'image') {
      return {
        size: selectedImageSize,
        model: imageModelSelection.selectedModel?.name,
      }
    }
    return undefined
  }, [
    effectiveTaskType,
    isModeSpecVideo,
    selectedResolution,
    selectedRatio,
    selectedDuration,
    selectedVideoGenerationMode,
    selectedImageSize,
    videoModelSelection.selectedModel?.name,
    videoModelSelection.selectedModel?.displayName,
    imageModelSelection.selectedModel?.name,
  ])

  // Stream handlers (send message, retry, cancel, stop)
  const streamHandlers = useChatStreamHandlers({
    selectedTeam: chatState.selectedTeam,
    selectedModel: effectiveSelectedModel,
    forceOverride: chatState.forceOverride,
    setSelectedModel: chatState.setSelectedModel,
    setForceOverride: chatState.setForceOverride,
    selectedRepo: chatState.selectedRepo,
    selectedBranch: chatState.selectedBranch,
    showRepositorySelector: effectiveShowRepositorySelector,
    effectiveRequiresWorkspace: chatState.effectiveRequiresWorkspace,
    taskInputMessage: chatState.taskInputMessage,
    setTaskInputMessage: chatState.setTaskInputMessage,
    enableDeepThinking: chatState.enableDeepThinking,
    enableClarification: chatState.enableClarification,
    externalApiParams: chatState.externalApiParams,
    attachments: chatState.attachmentState.attachments,
    resetAttachment: chatState.resetAttachment,
    isAttachmentReadyToSend: chatState.isAttachmentReadyToSend,
    taskType: effectiveTaskType,
    knowledgeBaseId,
    shouldHideChatInput: chatState.shouldHideChatInput,
    scrollToBottom,
    selectedContexts: chatState.selectedContexts,
    resetContexts: chatState.resetContexts,
    onTaskCreated,
    selectedDocumentIds,
    // Skill selection - pass user-selected skills to backend
    // Uses full skill info (name, namespace, is_public) for backend to determine preload vs download
    additionalSkills: skillSelector.selectedSkills,
    // Generation parameters for video/image generation tasks
    generateParams,
  })

  // Scheme URL action bridge - handles wegent://action/send-message and wegent://action/prefill-message
  useSchemeMessageActions({
    onSendMessage: streamHandlers.handleSendMessage,
    sendBlockedReason: urlTeamBlockedReason,
    onSendRejected: reason => {
      toast({ variant: 'destructive', title: reason ?? t('input.linked_agent_unavailable') })
    },
    onPrefillMessage: chatState.setTaskInputMessage,
    onTeamChange: teamId => {
      const targetTeam =
        filteredTeams.find(t => t.id === teamId) || teams.find(t => t.id === teamId)
      if (targetTeam) {
        handleUserTeamChange(targetTeam)
      }
    },
    currentTeamId: chatState.selectedTeam?.id,
    teams: [...filteredTeams, ...teams],
  })

  // Determine if there are messages to display (full computation)
  // Note: Now using taskState.messages from state machine instead of selectedTaskDetail.subtasks
  const hasMessages = useMemo(() => {
    const hasSelectedTask = Boolean(effectiveTaskId)
    const hasNewTaskStream =
      !effectiveTaskId && streamHandlers.pendingTaskId && streamHandlers.isStreaming
    // Use taskState from state machine (single source of truth)
    const hasUnifiedMessages = taskState?.messages && taskState.messages.size > 0

    // If we have a selected task with messages in state machine, show messages
    if (hasSelectedTask && hasUnifiedMessages) {
      return true
    }

    // Fallback: consider task selected (hasSelectedTask) as having messages to avoid
    // brief hasMessages=false gap between task creation and state machine message population,
    // which would cause empty-state content (e.g. SummaryCard) to flash.
    return Boolean(
      hasSelectedTask ||
      streamHandlers.hasPendingUserMessage ||
      streamHandlers.isStreaming ||
      hasNewTaskStream ||
      hasUnifiedMessages
    )
  }, [
    effectiveTaskId,
    streamHandlers.hasPendingUserMessage,
    streamHandlers.isStreaming,
    streamHandlers.pendingTaskId,
    taskState?.messages,
  ])

  const pipelineNextStepMessages = useMemo<PipelineNextStepMessage[]>(() => {
    if (!taskState?.messages) return []

    const messages: UnifiedMessage[] = Array.from(taskState.messages.values())
    return messages.map(message => ({
      id: message.id,
      type: message.type,
      status: message.status,
      content: message.content,
      timestamp: message.timestamp,
      messageId: message.messageId,
      contexts: getPipelineNextStepContexts(message.contexts),
    }))
  }, [taskState?.messages])

  const pipelineContextPassing = useMemo(
    () =>
      getPipelineContextPassingForStage(
        chatState.selectedTeam ?? selectedTaskDetail?.team,
        pipelineStageInfo
      ),
    [chatState.selectedTeam, pipelineStageInfo, selectedTaskDetail?.team]
  )

  const pipelineNextStepDraft = useMemo(
    () => buildPipelineNextStepDraft(pipelineNextStepMessages, pipelineContextPassing),
    [pipelineContextPassing, pipelineNextStepMessages]
  )

  useEffect(() => {
    if (!pipelineStageInfo?.is_pending_confirmation) {
      setIsPipelineNextStepOpen(false)
    }
  }, [pipelineStageInfo?.is_pending_confirmation])

  // Model selection is handled by useModelSelection hook in ModelSelector component

  // Check if model selection is required
  const isModelSelectionRequired = useMemo(() => {
    // OpenClaw devices handle model on device side, no model selection required
    if (hideSelectors) return false
    // Video mode uses video model selection, not regular model selection
    if (effectiveTaskType === 'video' || isModeSpecVideo) {
      return !videoModelSelection.selectedModel
    }
    // Image mode uses image model selection
    if (effectiveTaskType === 'image') {
      // In image mode, we need an image model selected
      return !imageModelSelection.selectedModel
    }
    if (!chatState.selectedTeam || chatState.selectedTeam.agent_type === 'dify') return false
    const hasDefaultOption = allBotsHavePredefinedModel(chatState.selectedTeam)
    if (hasDefaultOption) return false
    return !chatState.selectedModel
  }, [
    chatState.selectedTeam,
    chatState.selectedModel,
    effectiveTaskType,
    isModeSpecVideo,
    hideSelectors,
    videoModelSelection.selectedModel,
    imageModelSelection.selectedModel,
  ])

  const generationAttachmentCounts = useMemo(() => {
    const material = chatState.attachmentState.attachments.filter(
      attachment =>
        isImageExtension(attachment.file_extension) ||
        isVideoExtension(attachment.file_extension) ||
        isAudioExtension(attachment.file_extension)
    ).length
    const image = chatState.attachmentState.attachments.filter(attachment =>
      isImageExtension(attachment.file_extension)
    ).length
    return { image, material }
  }, [chatState.attachmentState.attachments])

  const submitBlockedReason = useMemo(() => {
    if (disabledReason) return disabledReason
    if (urlTeamBlockedReason) return urlTeamBlockedReason
    if (isModelSelectionRequired) {
      return t('generate.material_errors.model_required')
    }
    if (!chatState.isAttachmentReadyToSend) {
      return t('generate.material_errors.attachment_uploading')
    }
    if (effectiveTaskType !== 'video' && !isModeSpecVideo) return null

    if (
      (activeVideoGenerationMode?.id === 'first_last_frame' ||
        activeVideoGenerationMode?.first_frame_required) &&
      generationAttachmentCounts.image === 0
    ) {
      return t('generate.material_errors.first_frame_required')
    }
    if (
      (activeVideoGenerationMode?.image_required || videoCapabilities?.image_input_required) &&
      generationAttachmentCounts.image === 0
    ) {
      return t('generate.material_errors.reference_image_required')
    }
    if (
      videoCapabilities?.reference_material_required &&
      generationAttachmentCounts.material === 0
    ) {
      return t('generate.material_errors.reference_material_required')
    }
    return null
  }, [
    activeVideoGenerationMode?.first_frame_required,
    activeVideoGenerationMode?.id,
    activeVideoGenerationMode?.image_required,
    chatState.isAttachmentReadyToSend,
    disabledReason,
    effectiveTaskType,
    generationAttachmentCounts.image,
    generationAttachmentCounts.material,
    isModeSpecVideo,
    isModelSelectionRequired,
    t,
    urlTeamBlockedReason,
    videoCapabilities?.image_input_required,
    videoCapabilities?.reference_material_required,
  ])

  // Unified canSubmit flag
  const canSubmit = useMemo(() => {
    return (
      chatState.selectedTeam !== null &&
      !submitBlockedReason &&
      (!streamHandlers.isStreaming || streamHandlers.canQueueMessage) &&
      chatState.isAttachmentReadyToSend
    )
  }, [
    chatState.selectedTeam,
    chatState.isAttachmentReadyToSend,
    streamHandlers.isStreaming,
    streamHandlers.canQueueMessage,
    submitBlockedReason,
  ])

  // Collapse selectors when space is limited
  const shouldCollapseSelectors =
    isSplitViewOpen ||
    (controlsContainerWidth > 0 && controlsContainerWidth < COLLAPSE_SELECTORS_THRESHOLD)

  // Keep latest mutable values in refs so callbacks passed to MessagesArea remain stable.
  const taskInputMessageRef = useRef(chatState.taskInputMessage)
  taskInputMessageRef.current = chatState.taskInputMessage

  const stateMessagesRef = useRef(taskState?.messages)
  stateMessagesRef.current = taskState?.messages

  const handleSendMessageRef = useRef(streamHandlers.handleSendMessage)
  handleSendMessageRef.current = streamHandlers.handleSendMessage

  const handleSendMessageWithModelRef = useRef(streamHandlers.handleSendMessageWithModel)
  handleSendMessageWithModelRef.current = streamHandlers.handleSendMessageWithModel

  const handleRetryRef = useRef(streamHandlers.handleRetry)
  handleRetryRef.current = streamHandlers.handleRetry

  const handleRetryWithModelRef = useRef(streamHandlers.handleRetryWithModel)
  handleRetryWithModelRef.current = streamHandlers.handleRetryWithModel

  const setTaskInputMessage = chatState.setTaskInputMessage
  const setSelectedContexts = chatState.setSelectedContexts
  const resetAttachment = chatState.resetAttachment
  const resetContexts = chatState.resetContexts
  const restoreDefaultTeam = chatState.restoreDefaultTeam
  const resetSelectedSkills = skillSelector.resetSkills
  const addExistingAttachment = chatState.addExistingAttachment
  const handleFileSelect = chatState.handleFileSelect
  const handleAttachmentRemove = chatState.handleAttachmentRemove
  const quickPresetAttachmentIdsRef = useRef<Set<number>>(new Set())
  const selectedContextsRef = useRef(chatState.selectedContexts)
  selectedContextsRef.current = chatState.selectedContexts

  const handleSelectConversation = useCallback(
    (task: Task) => {
      setSelectedContexts(previous => {
        if (
          previous.some(context => context.type === 'conversation' && context.task_id === task.id)
        ) {
          return previous
        }
        return [
          ...previous,
          {
            id: `conversation:${task.id}`,
            name: taskMentionName(task),
            type: 'conversation',
            task_id: task.id,
            task_updated_at: task.updated_at,
          },
        ]
      })
    },
    [setSelectedContexts]
  )

  const handleRestoreDefaultTeam = useCallback(() => {
    hasInitializedTeamRef.current = true
    const url = new URL(window.location.href)
    setIgnoredUrlTeam(urlTeamSelectionKey)
    setQuickLaunchIntent(null)
    const removedTeam = removeTeamQueryParam(url.searchParams)
    const removedRecommendation = url.searchParams.has('recommend')
    url.searchParams.delete('recommend')

    if (isGenerateMode(effectiveTaskType)) {
      isExitingGenerationRef.current = true
      restoreConfiguredDefaultRef.current = true
      removeGenerationModeQueryParam(url.searchParams)
      handleTeamChange(null)
      router.replace(`${url.pathname}${url.search}${url.hash}`)
      return
    }

    if (removedTeam || removedRecommendation) {
      window.history.replaceState(
        window.history.state,
        '',
        `${url.pathname}${url.search}${url.hash}`
      )
    }
    restoreDefaultTeam()
    markTeamSelectionInitialized(chatState.defaultTeam || selectedTeam)
  }, [
    chatState.defaultTeam,
    effectiveTaskType,
    handleTeamChange,
    markTeamSelectionInitialized,
    restoreDefaultTeam,
    router,
    selectedTeam,
    urlTeamSelectionKey,
  ])

  const shouldConfirmPendingReplacement =
    runtimeTaskStatus === 'PENDING' &&
    !streamHandlers.canQueueMessage &&
    !selectedTaskDetail?.is_group_chat

  const applyQuickPhraseToInput = useCallback(
    (phrase: string) => {
      setTaskInputMessage(phrase)
      setFocusInputAtEndSignal(signal => signal + 1)
    },
    [setTaskInputMessage]
  )

  const handleQuickPhraseSelect = useCallback(
    (phrase: string) => {
      if (chatState.taskInputMessage.trim()) {
        setPendingQuickPhrase(phrase)
        setIsQuickPhraseOverwriteOpen(true)
        return
      }

      applyQuickPhraseToInput(phrase)
    },
    [applyQuickPhraseToInput, chatState.taskInputMessage]
  )

  const clearQuickPresetAttachments = useCallback(async () => {
    const attachmentIds = Array.from(quickPresetAttachmentIdsRef.current)
    if (attachmentIds.length === 0) {
      return
    }

    quickPresetAttachmentIdsRef.current = new Set()
    await Promise.all(attachmentIds.map(attachmentId => handleAttachmentRemove(attachmentId)))
  }, [handleAttachmentRemove])

  const handleUserFileSelect = useCallback(
    async (files: File | File[]) => {
      await handleFileSelect(files)
    },
    [handleFileSelect]
  )

  const handleInputAttachmentRemove = useCallback(
    async (attachmentId: number) => {
      await handleAttachmentRemove(attachmentId)
      if (quickPresetAttachmentIdsRef.current.has(attachmentId)) {
        const nextIds = new Set(quickPresetAttachmentIdsRef.current)
        nextIds.delete(attachmentId)
        quickPresetAttachmentIdsRef.current = nextIds
      }
    },
    [handleAttachmentRemove]
  )

  const handleQuickPresetSelect = useCallback(
    async (selection: QuickPresetSelection) => {
      const { preset } = selection
      const options = preset.options
      if (options?.enable_deep_thinking !== undefined && options.enable_deep_thinking !== null) {
        chatState.setEnableDeepThinking(options.enable_deep_thinking)
      }
      if (options?.enable_clarification !== undefined && options.enable_clarification !== null) {
        chatState.setEnableClarification(options.enable_clarification)
      }
      if (options?.force_override !== undefined && options.force_override !== null) {
        chatState.setForceOverride(options.force_override)
      }
      if (options?.selected_skill_names && options.selected_skill_names.length > 0) {
        skillSelector.setSelectedSkillNames(options.selected_skill_names)
      }

      const prompt = preset.prompt?.trim() || preset.title.trim()
      if (prompt) {
        handleQuickPhraseSelect(prompt)
      }

      const sourceAttachmentIds = preset.source_attachment_ids ?? []
      if (sourceAttachmentIds.length === 0) {
        await clearQuickPresetAttachments()
        return
      }

      const functionId = getSystemQuickLaunchFunctionId(selection)
      if (!functionId) {
        return
      }

      await clearQuickPresetAttachments()
      try {
        const response = await userApis.prepareQuickLaunchPreset({
          function_id: functionId,
          preset_id: preset.id,
        })
        response.attachments.forEach(attachment => {
          addExistingAttachment(attachment)
        })
        quickPresetAttachmentIdsRef.current = new Set(
          response.attachments.map(attachment => attachment.id)
        )
      } catch (error) {
        console.error('Failed to prepare quick launch preset attachments:', error)
      }
    },
    [
      addExistingAttachment,
      chatState,
      clearQuickPresetAttachments,
      handleQuickPhraseSelect,
      skillSelector,
    ]
  )

  const handleConfirmQuickPhraseOverwrite = useCallback(() => {
    if (!pendingQuickPhrase) return

    applyQuickPhraseToInput(pendingQuickPhrase)
    setPendingQuickPhrase(null)
    setIsQuickPhraseOverwriteOpen(false)
  }, [applyQuickPhraseToInput, pendingQuickPhrase])

  const sendOrConfirmPendingReplacement = useCallback(
    async (message: string, options?: SendMessageOptions) => {
      if (submitBlockedReason) {
        toast({
          variant: 'destructive',
          title: submitBlockedReason,
        })
        return
      }
      const trimmedMessage = message.trim()
      const hasAttachments = chatState.attachmentState.attachments.length > 0
      if (!trimmedMessage && !hasAttachments && !chatState.shouldHideChatInput) return
      markTeamSelectionInitialized(selectedTeam)

      if (
        pendingInteractiveForm &&
        !isInteractiveFormExpired(pendingInteractiveForm) &&
        !options?.interactiveFormAnswer
      ) {
        setPendingFormReplacementMessage(trimmedMessage)
        setPendingFormReplacementOptions(options ?? null)
        setIsPendingFormReplacementOpen(true)
        return
      }

      if (shouldConfirmPendingReplacement) {
        setPendingReplacementMessage(trimmedMessage)
        setPendingReplacementOptions(options ?? null)
        setIsPendingReplacementOpen(true)
        return
      }

      await streamHandlers.handleSendMessage(trimmedMessage, options)
    },
    [
      chatState.attachmentState.attachments.length,
      chatState.shouldHideChatInput,
      markTeamSelectionInitialized,
      pendingInteractiveForm,
      selectedTeam,
      shouldConfirmPendingReplacement,
      streamHandlers,
      submitBlockedReason,
      toast,
    ]
  )

  const consumedExternalPromptRef = useRef<string | null>(null)
  useEffect(() => {
    if (
      !externalPromptRequest ||
      submitBlockedReason ||
      consumedExternalPromptRef.current === externalPromptRequest.requestId
    ) {
      return
    }
    consumedExternalPromptRef.current = externalPromptRequest.requestId
    onExternalPromptConsumed?.(externalPromptRequest.requestId)
    void sendOrConfirmPendingReplacement(externalPromptRequest.message, {
      artifactContext: externalPromptRequest.artifactContext,
    })
  }, [
    externalPromptRequest,
    onExternalPromptConsumed,
    sendOrConfirmPendingReplacement,
    submitBlockedReason,
  ])

  const consumedExternalDraftRef = useRef<string | null>(null)
  const applyExternalDraft = useCallback(
    (request: KnowledgeCapabilityDraftRequest) => {
      const url = new URL(window.location.href)
      if (removeTaskQueryParams(url.searchParams)) {
        window.history.replaceState(
          window.history.state,
          '',
          `${url.pathname}${url.search}${url.hash}`
        )
      }
      selectTask(null)
      hasInitializedTeamRef.current = false
      setInitializedTeamSelection(null)
      lastSyncedTaskIdRef.current = null

      quickPresetAttachmentIdsRef.current = new Set()
      resetAttachment()
      resetContexts()
      resetSelectedSkills()
      restoreDefaultTeam()
      applyQuickPhraseToInput(request.message)
    },
    [
      applyQuickPhraseToInput,
      resetAttachment,
      resetContexts,
      resetSelectedSkills,
      restoreDefaultTeam,
      selectTask,
    ]
  )

  useEffect(() => {
    if (
      !externalDraftRequest ||
      consumedExternalDraftRef.current === externalDraftRequest.requestId
    ) {
      return
    }
    consumedExternalDraftRef.current = externalDraftRequest.requestId
    onExternalDraftConsumed?.(externalDraftRequest.requestId)

    const hasDirtyDraft =
      chatState.taskInputMessage.trim().length > 0 ||
      chatState.attachmentState.attachments.length > 0 ||
      chatState.selectedContexts.length > 0 ||
      skillSelector.selectedSkills.length > 0

    if (hasDirtyDraft) {
      setPendingExternalDraft(externalDraftRequest)
      return
    }

    void applyExternalDraft(externalDraftRequest)
  }, [
    applyExternalDraft,
    chatState.attachmentState.attachments.length,
    chatState.selectedContexts.length,
    chatState.taskInputMessage,
    externalDraftRequest,
    onExternalDraftConsumed,
    skillSelector.selectedSkills.length,
  ])

  const handleConfirmExternalDraft = useCallback(() => {
    if (!pendingExternalDraft) return

    const request = pendingExternalDraft
    setPendingExternalDraft(null)
    void applyExternalDraft(request)
  }, [applyExternalDraft, pendingExternalDraft])

  const handleConfirmPendingFormReplacement = useCallback(async () => {
    if (
      !pendingFormReplacementMessage ||
      !pendingInteractiveForm ||
      isPendingFormReplacementConfirming
    ) {
      return
    }

    setIsPendingFormReplacementConfirming(true)
    try {
      const cancellation = isInteractiveFormExpired(pendingInteractiveForm)
        ? null
        : buildInteractiveFormCancellation(pendingInteractiveForm, pendingFormReplacementMessage)
      const options = pendingFormReplacementOptions
      setPendingFormReplacementMessage(null)
      setPendingFormReplacementOptions(null)
      setIsPendingFormReplacementOpen(false)
      await streamHandlers.handleSendMessage(
        cancellation?.message ?? pendingFormReplacementMessage,
        cancellation
          ? { ...options, interactiveFormAnswer: cancellation.answer }
          : (options ?? undefined)
      )
    } finally {
      setIsPendingFormReplacementConfirming(false)
    }
  }, [
    isPendingFormReplacementConfirming,
    pendingFormReplacementMessage,
    pendingFormReplacementOptions,
    pendingInteractiveForm,
    streamHandlers,
  ])

  const handleConfirmPendingReplacement = useCallback(async () => {
    if (pendingReplacementMessage === null || isPendingReplacementConfirming) return

    setIsPendingReplacementConfirming(true)
    try {
      const cancelled = await streamHandlers.handleCancelTask()
      if (!cancelled) return

      const message = pendingReplacementMessage
      const options = pendingReplacementOptions ?? undefined
      setPendingReplacementMessage(null)
      setPendingReplacementOptions(null)
      setIsPendingReplacementOpen(false)
      await streamHandlers.handleSendMessage(message, options)
    } finally {
      setIsPendingReplacementConfirming(false)
    }
  }, [
    pendingReplacementMessage,
    pendingReplacementOptions,
    isPendingReplacementConfirming,
    streamHandlers,
  ])

  // Handle queue message loaded from inbox - adds the message(s) as context(s)
  // Supports both single message and batch processing
  const handleQueueMessageLoaded = useCallback(
    (queueMessageContexts: QueueMessageContext[]) => {
      // Add the queue message contexts to selectedContexts
      const currentContexts = selectedContextsRef.current
      // Filter out duplicates
      const newContexts = queueMessageContexts.filter(
        ctx => !currentContexts.some(c => c.type === 'queue_message' && c.id === ctx.id)
      )
      if (newContexts.length > 0) {
        setSelectedContexts([...currentContexts, ...newContexts])
      }
    },
    [setSelectedContexts]
  )

  // Load prompt from sessionStorage - single remaining useEffect
  useEffect(() => {
    if (hasMessages) return

    const pendingPromptData = sessionStorage.getItem('pendingTaskPrompt')
    if (pendingPromptData) {
      try {
        const data = JSON.parse(pendingPromptData)
        const isRecent = Date.now() - data.timestamp < 5 * 60 * 1000

        if (isRecent && data.prompt) {
          setTaskInputMessage(data.prompt)
          sessionStorage.removeItem('pendingTaskPrompt')
        }
      } catch (error) {
        console.error('Failed to parse pending prompt data:', error)
        sessionStorage.removeItem('pendingTaskPrompt')
      }
    }
  }, [hasMessages, setTaskInputMessage])

  // Use attachment upload hook - centralizes all attachment upload logic
  const { handleDragEnter, handleDragLeave, handleDragOver, handleDrop, handlePasteFile } =
    useAttachmentUpload({
      team: chatState.selectedTeam,
      isSendPending: streamHandlers.hasPendingUserMessage,
      isStreaming: streamHandlers.isStreaming,
      attachmentState: chatState.attachmentState,
      onFileSelect: handleUserFileSelect,
      setIsDragging: chatState.setIsDragging,
    })

  // Callback for MessagesArea content changes - enhanced with streaming check
  const handleMessagesContentChange = useCallback(() => {
    if (streamHandlers.isStreaming || isUserNearBottomRef.current) {
      scrollToBottom()
    }
  }, [streamHandlers.isStreaming, scrollToBottom, isUserNearBottomRef])

  // Callback for child components to send messages
  const handleSendMessageFromChild = useCallback(
    async (content: string, options?: SendMessageOptions) => {
      const existingInput = taskInputMessageRef.current.trim()
      const combinedMessage = existingInput ? `${content}\n\n---\n\n${existingInput}` : content
      setTaskInputMessage('')
      await sendOrConfirmPendingReplacement(
        combinedMessage,
        options?.interactiveFormAnswer
          ? {
              interactiveFormAnswer: {
                ...options.interactiveFormAnswer,
                message: combinedMessage,
              },
            }
          : options
      )
    },
    [sendOrConfirmPendingReplacement, setTaskInputMessage]
  )

  // Callback for child components to send messages with a specific model (for regeneration)
  // Accepts optional existingContexts to preserve attachments/knowledge bases from the original message
  const handleSendMessageWithModelFromChild = useCallback(
    async (
      content: string,
      model: Model,
      existingContexts?: SubtaskContextBrief[],
      options?: SendWithModelOptions
    ) => {
      await handleSendMessageWithModelRef.current(content, model, existingContexts, options)
    },
    []
  )

  // Keep retry callback stable so MessagesArea can skip re-render on input typing.
  const handleRetryFromMessagesArea = useCallback(
    (message: import('../message/MessageBubble').Message) => {
      void handleRetryRef.current(message)
    },
    []
  )

  const handleRetryWithModelFromMessagesArea = useCallback(
    (
      message: import('../message/MessageBubble').Message,
      model: import('@/apis/models').UnifiedModel
    ) => {
      void handleRetryWithModelRef.current(message, model)
    },
    []
  )

  const handlePipelineNextStepClick = useCallback(() => {
    setIsPipelineNextStepOpen(true)
  }, [])

  const handlePipelineNextStepConfirm = useCallback(
    async (payload: PipelineNextStepPayload) => {
      const taskId = selectedTaskDetail?.id
      const teamId = chatState.selectedTeam?.id ?? selectedTaskDetail?.team?.id

      if (!taskId || !teamId) {
        toast({
          variant: 'destructive',
          title: t('pipeline.next_step_dialog.missing_task'),
        })
        return
      }

      if (!chatStreamContext) {
        toast({
          variant: 'destructive',
          title: t('pipeline.confirm_failed'),
        })
        return
      }

      setIsPipelineNextStepConfirming(true)
      try {
        await chatStreamContext.sendMessage(
          {
            task_id: taskId,
            team_id: teamId,
            message: payload.message,
            action: 'pipeline:confirm',
            attachment_ids: payload.attachmentIds.length > 0 ? payload.attachmentIds : undefined,
            contexts: payload.contexts.length > 0 ? payload.contexts : undefined,
          },
          {
            pendingUserMessage: payload.message,
            pendingContexts: payload.pendingContexts,
            immediateTaskId: taskId,
            onError: error => {
              throw error
            },
          }
        )

        setIsPipelineNextStepOpen(false)
        toast({
          title: t('pipeline.stage_confirmed'),
        })
      } catch (error) {
        console.error('Failed to confirm pipeline next step:', error)
        toast({
          variant: 'destructive',
          title: t('pipeline.confirm_failed'),
        })
      } finally {
        setIsPipelineNextStepConfirming(false)
      }
    },
    [
      chatState.selectedTeam?.id,
      chatStreamContext,
      selectedTaskDetail?.id,
      selectedTaskDetail?.team?.id,
      t,
      toast,
    ]
  )

  // Callback when user wants to use a previously generated image as reference
  // Fetches the attachment metadata and adds it to the current input attachments
  const handleUseAsReference = useCallback(
    async (item: import('../message/ImageGallery').ImageItem) => {
      if (!item.attachmentId) return
      try {
        const detail = await getAttachment(item.attachmentId)
        addExistingAttachment({
          id: detail.id,
          filename: detail.filename,
          file_size: detail.file_size,
          mime_type: detail.mime_type,
          status: detail.status,
          text_length: detail.text_length ?? null,
          error_message: detail.error_message ?? null,
          error_code: detail.error_code ?? null,
          subtask_id: detail.subtask_id ?? null,
          file_extension: detail.file_extension,
          created_at: detail.created_at,
        })
      } catch (error) {
        // Log error; system will fall back to auto intent analysis
        console.error('Failed to use image as reference:', error)
      }
    },
    [addExistingAttachment]
  )

  // Callback when user clicks re-edit on an AI message
  // Finds the corresponding user message from the state machine messages and restores its prompt + attachments to the input
  const handleReEdit = useCallback(
    async (aiMsg: import('../message/MessageBubble').Message) => {
      if (!aiMsg.subtaskId) return

      // Locate the AI message in the state machine to get its messageId (shared with the user message)
      const stateMessages = stateMessagesRef.current
      if (!stateMessages) return

      const aiStateMsg = stateMessages.get(`ai-${aiMsg.subtaskId}`)
      if (!aiStateMsg) return

      // Find the corresponding user message using the following strategy:
      // 1. Primary: match by shared messageId (works for messages loaded from backend)
      // 2. Fallback: use Map insertion order - find the last user message that appears
      //    before the AI message in the Map (works for live-session messages that have no messageId yet)
      let userStateMsg: import('@wegent/chat-core').UnifiedMessage | undefined

      if (aiStateMsg.messageId != null) {
        // Primary lookup: match by shared messageId
        for (const msg of stateMessages.values()) {
          if (msg.type === 'user' && msg.messageId === aiStateMsg.messageId) {
            userStateMsg = msg
            break
          }
        }
      }

      if (!userStateMsg) {
        // Fallback: iterate the Map in insertion order; track the last user message seen
        // before we reach the target AI message entry
        let lastUserMsg: import('@wegent/chat-core').UnifiedMessage | undefined
        for (const [key, msg] of stateMessages.entries()) {
          if (key === `ai-${aiMsg.subtaskId}`) {
            // Reached the AI message - the previous user message is the one we want
            if (lastUserMsg) {
              userStateMsg = lastUserMsg
            }
            break
          }
          if (msg.type === 'user') {
            lastUserMsg = msg
          }
        }
      }

      if (!userStateMsg) return

      // Restore text prompt to input
      if (userStateMsg.content) {
        setTaskInputMessage(userStateMsg.content)
      }

      // Clear any existing draft attachments and contexts before restoring the original ones
      // so the restored set exactly matches the original user message
      resetAttachment()
      setSelectedContexts([])

      // Restore all contexts (attachments and knowledge bases) from the user message
      const rawContexts = (userStateMsg.contexts || []) as SubtaskContextBrief[]

      // Restore attachment contexts
      const attachmentContexts = rawContexts.filter(c => c.context_type === 'attachment')
      for (const ctx of attachmentContexts) {
        try {
          const detail = await getAttachment(ctx.id)
          addExistingAttachment({
            id: detail.id,
            filename: detail.filename,
            file_size: detail.file_size,
            mime_type: detail.mime_type,
            status: detail.status,
            text_length: detail.text_length ?? null,
            error_message: detail.error_message ?? null,
            error_code: detail.error_code ?? null,
            subtask_id: detail.subtask_id ?? null,
            file_extension: detail.file_extension,
            created_at: detail.created_at,
          })
        } catch (error) {
          console.error('Failed to restore attachment for re-edit:', error)
        }
      }

      // Restore knowledge base contexts
      const restoredContextItems: ContextItem[] = []
      for (const ctx of rawContexts) {
        if (ctx.context_type === 'knowledge_base') {
          if (!ctx.knowledge_id) continue
          restoredContextItems.push({
            id: ctx.knowledge_id,
            name: ctx.name,
            type: 'knowledge_base',
            document_count: ctx.document_count ?? undefined,
            document_ids: ctx.document_ids ?? undefined,
            folder_ids: ctx.folder_ids ?? undefined,
            folder_names: ctx.folder_names ?? undefined,
            include_subfolders: ctx.include_subfolders ?? undefined,
            scope_restricted: ctx.scope_restricted ?? undefined,
          })
        } else if (ctx.context_type === 'external_knowledge') {
          const ref = buildExternalRefFromContext(ctx)
          if (!ref) continue
          restoredContextItems.push({
            id: buildExternalContextId(ref),
            name: ctx.name,
            type: 'external_knowledge',
            ref,
          })
        } else if (ctx.context_type === 'conversation' && ctx.task_id) {
          restoredContextItems.push({
            id: `conversation:${ctx.task_id}`,
            name: ctx.name,
            type: 'conversation',
            task_id: ctx.task_id,
            task_updated_at: ctx.task_updated_at ?? undefined,
          })
        }
      }
      if (restoredContextItems.length > 0) {
        setSelectedContexts(restoredContextItems)
      }
    },
    [setTaskInputMessage, resetAttachment, setSelectedContexts, addExistingAttachment]
  )

  // Handle access denied state
  if (accessDenied) {
    const handleGoHome = () => {
      selectTask(null)
      router.push('/chat')
    }

    return (
      <div
        ref={chatAreaRef}
        className="flex-1 flex flex-col min-h-0 w-full relative"
        style={{ height: '100%', boxSizing: 'border-box' }}
      >
        <div className="flex-1 flex items-center justify-center p-6">
          <div className="max-w-lg w-full">
            <div className="flex justify-center mb-6">
              <div className="w-20 h-20 rounded-full bg-destructive/10 flex items-center justify-center">
                <ShieldX className="h-10 w-10 text-destructive" />
              </div>
            </div>
            <h1 className="text-2xl font-semibold text-center mb-3 text-text-primary">
              {t('tasks:access_denied_title')}
            </h1>
            <p className="text-center text-text-muted mb-8 leading-relaxed">
              {t('tasks:access_denied_description')}
            </p>
            <div className="flex justify-center">
              <Button
                onClick={handleGoHome}
                variant="default"
                size="default"
                className="min-w-[160px]"
              >
                {t('tasks:access_denied_go_home')}
              </Button>
            </div>
          </div>
        </div>
      </div>
    )
  }

  // Common input card props
  const inputCardProps = {
    taskInputMessage: chatState.taskInputMessage,
    setTaskInputMessage: chatState.setTaskInputMessage,
    focusInputAtEndSignal,
    selectedTeam: chatState.selectedTeam,
    teams: teams,
    externalApiParams: chatState.externalApiParams,
    onTeamChange: handleUserTeamChange,
    onTeamsRefresh: async () => {
      if (onRefreshTeams) {
        await onRefreshTeams()
      }
    },
    onExternalApiParamsChange: chatState.handleExternalApiParamsChange,
    onAppModeChange: chatState.handleAppModeChange,
    onRestoreDefaultTeam:
      isGenerateMode(effectiveTaskType) || chatState.defaultTeam
        ? handleRestoreDefaultTeam
        : undefined,
    isUsingDefaultTeam: chatState.isUsingDefaultTeam,
    taskType: effectiveTaskType,
    teamModeFilter,
    tipText: chatState.randomTip,
    isGroupChat: selectedTaskDetail?.is_group_chat || false,
    mentionTasks,
    currentTaskId: selectedTaskDetail?.id ?? selectedTask?.id,
    enableTaskMentions,
    onMentionMenuOpen: loadMentionProjectTasks,
    onSelectConversation: handleSelectConversation,
    isDragging: chatState.isDragging,
    onDragEnter: handleDragEnter,
    onDragLeave: handleDragLeave,
    onDragOver: handleDragOver,
    onDrop: handleDrop,
    canSubmit,
    submitBlockedReason,
    canQueueMessage: streamHandlers.canQueueMessage,
    canCancelTask: streamHandlers.canCancelTask,
    queuedMessages: streamHandlers.queuedMessages,
    onCancelQueuedMessage: streamHandlers.cancelQueuedMessage,
    onEditQueuedMessage: streamHandlers.editQueuedMessage,
    onSendQueuedAsGuidance: streamHandlers.sendQueuedAsGuidance,
    canSendGuidance: streamHandlers.canSendGuidance,
    guidanceMessages: streamHandlers.guidanceMessages,
    expiredGuidanceMessages: streamHandlers.expiredGuidanceMessages,
    onCancelGuidance: streamHandlers.cancelGuidance,
    onEditGuidanceMessage: streamHandlers.editGuidanceMessage,
    onSendExpiredGuidanceAsMessage: streamHandlers.sendExpiredGuidanceAsMessage,
    handleSendMessage: async (overrideMessage?: string) => {
      // Format message with quote if present, then clear quote
      const baseMessage = overrideMessage?.trim() || chatState.taskInputMessage.trim()
      const message = formatQuoteForMessage(baseMessage)
      if (quote) {
        clearQuote()
      }
      await sendOrConfirmPendingReplacement(message)
    },
    onSendGuidance: async () => {
      const baseMessage = chatState.taskInputMessage.trim()
      const message = formatQuoteForMessage(baseMessage)
      if (quote) {
        clearQuote()
      }
      await streamHandlers.handleSendGuidance(message)
    },
    onPasteFile: handlePasteFile,
    // ChatInputControls props
    selectedModel: chatState.selectedModel,
    setSelectedModel: chatState.setSelectedModel,
    forceOverride: chatState.forceOverride,
    setForceOverride: chatState.setForceOverride,
    teamId: chatState.selectedTeam?.id,
    taskId: selectedTaskDetail?.id,
    showRepositorySelector: effectiveShowRepositorySelector,
    selectedRepo: chatState.selectedRepo,
    setSelectedRepo: chatState.setSelectedRepo,
    selectedBranch: chatState.selectedBranch,
    setSelectedBranch: chatState.setSelectedBranch,
    selectedTaskDetail,
    effectiveRequiresWorkspace: chatState.effectiveRequiresWorkspace,
    onRequiresWorkspaceChange: (value: boolean) => {
      chatState.setRequiresWorkspaceOverride(value)
    },
    enableDeepThinking: chatState.enableDeepThinking,
    setEnableDeepThinking: chatState.setEnableDeepThinking,
    enableClarification: chatState.enableClarification,
    setEnableClarification: chatState.setEnableClarification,
    enableCorrectionMode: chatState.enableCorrectionMode,
    correctionModelName: chatState.correctionModelName,
    onCorrectionModeToggle: chatState.handleCorrectionModeToggle,
    selectedContexts: chatState.selectedContexts,
    setSelectedContexts: chatState.setSelectedContexts,
    attachmentState: chatState.attachmentState,
    onFileSelect: handleUserFileSelect,
    onAttachmentRemove: handleInputAttachmentRemove,
    onSwapAttachments: chatState.swapAttachments,
    isStreaming: streamHandlers.isStreaming,
    isStopping: streamHandlers.isStopping,
    hasMessages,
    shouldCollapseSelectors,
    shouldHideToolbarStatus: chatState.shouldHideToolbarStatus,
    shouldHideChatInput: chatState.shouldHideChatInput,
    isModelSelectionRequired,
    isAttachmentReadyToSend: chatState.isAttachmentReadyToSend,
    onStopStream: streamHandlers.stopStream,
    onCancelTask: streamHandlers.handleCancelTask,
    onSendMessage: () => {
      // Format message with quote if present, then clear quote
      const message = formatQuoteForMessage(chatState.taskInputMessage.trim())
      if (quote) {
        clearQuote()
      }
      void sendOrConfirmPendingReplacement(message)
    },
    // Whether there are no available teams for current mode
    hasNoTeams: filteredTeams.length === 0,
    // Knowledge base ID to exclude from context selector (used in notebook mode)
    knowledgeBaseId,
    // Reason why input is disabled (shown as placeholder). While the team list is
    // still loading, tell the user instead of asking them to create an agent.
    disabledReason:
      isTeamsLoading && !chatState.selectedTeam
        ? t('chat:input.loading_teams_placeholder')
        : disabledReason,
    // Project context
    projectId: projectIdFromUrl ? Number(projectIdFromUrl) : null,
    // Skill selector props
    availableSkills: skillSelector.availableSkills,
    teamSkillNames: skillSelector.teamSkillNames,
    preloadedSkillNames: skillSelector.preloadedSkillNames,
    selectedSkillIds: skillSelector.selectedSkills.flatMap(skill =>
      skill.skill_id == null ? [] : [skill.skill_id]
    ),
    selectedSkillNames: skillSelector.selectedSkillNames,
    onToggleSkill: skillSelector.toggleSkill,
    // Video mode props - only passed when taskType is 'video'
    // Note: videoModels is no longer passed - ModelSelector fetches models internally via useModelSelection
    selectedVideoModel: videoModelSelection.selectedModel,
    onVideoModelChange: handleVideoModelChange,
    isVideoModelsLoading: videoModelSelection.isLoading,
    showVideoControlsInChat: isModeSpecVideo,
    hideDurationSelector: hideVideoDuration,
    selectedResolution,
    onResolutionChange: setSelectedResolution,
    availableResolutions,
    resolutionOptions: videoCapabilities?.resolutions,
    selectedRatio,
    onRatioChange: setSelectedRatio,
    availableRatios,
    ratioOptions: videoCapabilities?.aspect_ratios,
    selectedDuration,
    onDurationChange: setSelectedDuration,
    availableDurations,
    videoGenerationModes,
    selectedVideoGenerationMode,
    onVideoGenerationModeChange: handleVideoGenerationModeChange,
    materialAccept,
    // Image mode props - only passed when taskType is 'image'
    // Note: imageModels is no longer passed - ModelSelector fetches models internally via useModelSelection
    selectedImageModel: imageModelSelection.selectedModel,
    onImageModelChange: (model: Model) =>
      imageModelSelection.selectModelByKey(`${model.name}:${model.type || ''}`),
    isImageModelsLoading: imageModelSelection.isLoading,
    selectedImageSize,
    onImageSizeChange: setSelectedImageSize,
    // Generate mode switch props - only passed when in generate page
    onGenerateModeChange: showGenerateModeSelector ? onGenerateModeChange : undefined,
    // Hide all selectors (for OpenClaw devices)
    hideSelectors,
    // Team edit callback - only provided when team is editable
    onEditTeam: extension?.teamEdit?.canEdit ? extension.teamEdit.onEdit : undefined,
  }

  const shouldMountQueueMessageHandler =
    effectiveTaskType === 'chat' || effectiveTaskType === 'task' || effectiveTaskType === 'code'
  const compactingWaitMessage = chatStatus.isCompacting
    ? t('common:chat_status.compacting')
    : undefined

  return (
    <div
      ref={chatAreaRef}
      className={`flex-1 flex flex-col min-h-0 w-full relative ${
        isSplitViewOpen ? 'overflow-hidden' : ''
      }`}
      style={{ height: '100%', boxSizing: 'border-box' }}
    >
      {/* Queue Message Handler - processes process_message URL parameter from inbox */}
      {shouldMountQueueMessageHandler && (
        <QueueMessageHandler onQueueMessageLoaded={handleQueueMessageLoaded} />
      )}

      {/* Auto-send message from URL query parameter ?q=xxx&teamId=xxx */}
      <QueryParamAutoSend
        teams={teams}
        isTeamsLoading={isTeamsLoading}
        isTeamSelectionReady={isNewChat && isTeamSelectionReady}
        selectedTeam={chatState.selectedTeam}
        onTeamChange={handleUserTeamChange}
        onSendMessage={(message, onFailure) =>
          streamHandlers.handleSendMessage(message, { urlAutoSend: { onFailure } })
        }
        hasTaskId={!!taskIdFromUrl}
        onPrefillMessage={chatState.setTaskInputMessage}
      />

      {selectedTaskDetail?.is_group_owner &&
        selectedTaskDetail.device_id?.trim() &&
        user?.id &&
        selectedTaskDetail.user?.id === user.id &&
        selectedTaskDetail.id === effectiveTaskId &&
        selectedTaskDetail.id > 0 &&
        Number.isSafeInteger(selectedTaskDetail.id) && (
          <div className="flex items-center self-end">
            <CopyWebLink
              testId="task-copy-web-link"
              url={'/devices/chat?taskId=' + selectedTaskDetail.id}
              translate={createCollaborationTranslator(
                getCurrentLanguage().startsWith('zh') ? 'zh-CN' : 'en'
              )}
            />
          </div>
        )}

      {/* Pipeline Stage Indicator - shows current stage progress for pipeline mode */}
      {hasMessages && selectedTaskDetail?.id && (
        <PipelineStageIndicator
          taskId={selectedTaskDetail.id}
          taskStatus={selectedTaskDetail.status || null}
          collaborationModel={
            selectedTaskDetail.team?.workflow?.mode || chatState.selectedTeam?.workflow?.mode
          }
          onStageInfoChange={setPipelineStageInfo}
          canContinueToNextStage={pipelineNextStepDraft.hasSelectableContext}
          onNextStepClick={handlePipelineNextStepClick}
        />
      )}

      {/* Messages Area: always mounted to keep scroll container stable */}
      <div className={hasMessages ? 'relative flex-1 min-h-0' : 'relative'}>
        {/* Top gradient fade effect - limited width to avoid overlapping scrollbar */}
        {hasMessages && (
          <div
            className="absolute top-0 left-0 h-8 z-10 pointer-events-none"
            style={{
              width: 'calc(100% - 12px)',
              background:
                'linear-gradient(to bottom, rgb(var(--color-bg-base)) 0%, rgb(var(--color-bg-base) / 0.6) 50%, rgb(var(--color-bg-base) / 0) 100%)',
            }}
          />
        )}
        {/* Scrollbar markers - shows user message positions on the scrollbar track */}
        <ScrollbarMarkers scrollContainerRef={scrollContainerRef} visible={hasMessages} />
        <div
          ref={scrollContainerRef}
          className={
            (hasMessages
              ? `h-full overflow-x-hidden overflow-y-auto ${
                  isSplitViewOpen ? 'scrollbar-hide' : 'custom-scrollbar'
                }`
              : 'overflow-y-hidden') +
            ' transition-opacity duration-200 ' +
            (hasMessages ? 'opacity-100' : 'opacity-0 pointer-events-none h-0')
          }
          aria-hidden={!hasMessages}
          style={{
            paddingBottom: hasMessages && !isSplitViewOpen ? `${inputHeight + 16}px` : '0',
          }}
        >
          <div
            className={
              isSplitViewOpen
                ? 'w-full px-[18px] pt-12'
                : 'w-full max-w-5xl mx-auto px-4 sm:px-6 pt-12'
            }
          >
            {taskState && !accessDenied && (
              <OlderTaskHistoryButton
                key={taskState.taskId}
                before={taskState.historyBefore}
                containerRef={scrollContainerRef}
                load={(before, onBeforeMerge) =>
                  loadOlderHistory(taskState.taskId, before, onBeforeMerge)
                }
              />
            )}
            <MessagesArea
              selectedTeam={chatState.selectedTeam}
              selectedRepo={chatState.selectedRepo}
              selectedBranch={chatState.selectedBranch}
              onContentChange={handleMessagesContentChange}
              onShareButtonRender={onShareButtonRender}
              onSendMessage={handleSendMessageFromChild}
              onSendMessageWithModel={handleSendMessageWithModelFromChild}
              selectedModel={chatState.selectedModel}
              isGroupChat={selectedTaskDetail?.is_group_chat || false}
              onRetry={handleRetryFromMessagesArea}
              onRetryWithModel={handleRetryWithModelFromMessagesArea}
              enableCorrectionMode={chatState.enableCorrectionMode}
              correctionModelId={chatState.correctionModelId}
              enableCorrectionWebSearch={chatState.enableCorrectionWebSearch}
              hasMessages={hasMessages}
              pendingTaskId={streamHandlers.pendingTaskId}
              isPendingConfirmation={pipelineStageInfo?.is_pending_confirmation}
              hideGroupChatOptions={taskType === 'knowledge'}
              onUseAsReference={handleUseAsReference}
              onReEdit={handleReEdit}
              waitingMessage={compactingWaitMessage}
              defaultSaveKnowledgeBaseId={taskType === 'knowledge' ? knowledgeBaseId : undefined}
              mentionTasks={mentionTasks}
              currentTaskId={selectedTaskDetail?.id ?? selectedTask?.id}
              enableTaskMentions={enableTaskMentions}
            />
          </div>
        </div>
      </div>

      {/* Main Content Area */}
      <div
        className={
          hasMessages
            ? 'w-full'
            : inputAlwaysAtBottom
              ? 'w-full flex-1 relative'
              : 'flex-1 flex flex-col w-full'
        }
      >
        {/* Center area for input when no messages (and not in inputAlwaysAtBottom mode) */}
        {!hasMessages && !inputAlwaysAtBottom && (
          <div className="flex w-full flex-1 items-start justify-center pt-[8dvh] md:items-center md:pt-0 md:[margin-bottom:12vh]">
            <div ref={floatingInputRef} className="mx-auto w-full max-w-4xl px-3 sm:px-6">
              {taskType !== 'knowledge' && (
                <SloganDisplay slogan={chatState.randomSlogan} project={activeProject} />
              )}
              {taskType === 'knowledge' && guidedQuestions && guidedQuestions.length > 0 && (
                <GuidedQuestions
                  questions={guidedQuestions}
                  onQuestionClick={question => chatState.setTaskInputMessage(question)}
                />
              )}
              <ChatInputCard
                {...inputCardProps}
                autoFocus={!hasMessages}
                inputControlsRef={inputControlsRef}
              />
              {linkedAgentErrorContent}
              {taskType !== 'knowledge' && !hideSelectors && !activeProject && (
                <QuickAccessCards
                  teams={teams}
                  selectedTeam={chatState.selectedTeam}
                  onTeamSelect={handleTeamSelect}
                  onPhraseSelect={handleQuickPhraseSelect}
                  onPresetSelect={handleQuickPresetSelect}
                  currentMode={teamModeFilter}
                  isTeamsLoading={isTeamsLoading}
                  loadError={loadError}
                  rawTeamsEmpty={rawTeamsEmpty}
                  hideSelected={true}
                  onRefreshTeams={onRefreshTeams}
                  showWizardButton={effectiveTaskType === 'chat'}
                  defaultTeam={chatState.defaultTeam}
                  recommendedTeam={recommendedTeam}
                  launchIntent={activeQuickLaunchIntent}
                  onLaunchIntentConsumed={() => setQuickLaunchIntent(null)}
                />
              )}
            </div>
          </div>
        )}
        {/* Empty state content for inputAlwaysAtBottom mode (e.g., KnowledgeBaseSummaryCard in notebook mode) */}
        {/* Uses absolute positioning with inset to create a scrollable area that respects the floating input */}
        {!hasMessages && inputAlwaysAtBottom && (
          <div
            className="absolute inset-0 flex flex-col items-center w-full px-4 sm:px-6 overflow-y-auto pt-4"
            style={{
              // Keep the empty-state scroller clear of the actual floating input,
              // whose height varies with the selected controls. The extra space is
              // for the fade above the input; the floor avoids a first-render jump
              // before the input has been measured.
              paddingBottom: `${Math.max(inputHeight + 32, 152)}px`,
            }}
          >
            {emptyStateContent}
          </div>
        )}

        {/* Floating Input Area for messages view or inputAlwaysAtBottom mode */}
        {/* Width is reduced by 12px to avoid overlapping the scrollbar */}
        {(hasMessages || inputAlwaysAtBottom) && !isSplitViewOpen && (
          <div
            ref={floatingInputRef}
            className="fixed bottom-0 z-50 bg-base"
            data-testid="chat-floating-input"
            style={{
              left: floatingMetrics.left,
              width:
                floatingMetrics.width > 14 ? floatingMetrics.width - 14 : floatingMetrics.width,
            }}
          >
            {/* Top gradient fade effect - creates smooth transition from content to floating input area */}
            {/* For inputAlwaysAtBottom mode without messages, this prevents hard edge with summary card */}
            {/* Width is limited to avoid overlapping the scrollbar (12px reserved for scrollbar) */}
            <div
              className="absolute top-0 h-8 -translate-y-full pointer-events-none"
              style={{
                left: 0,
                width: 'calc(100% - 12px)',
                background:
                  'linear-gradient(to top, rgb(var(--color-bg-base)) 0%, rgb(var(--color-bg-base) / 0.6) 50%, rgb(var(--color-bg-base) / 0) 100%)',
              }}
            />
            {/* Scroll to bottom indicator */}
            {hasMessages && (
              <div className="absolute -top-2 left-1/2 -translate-x-1/2 -translate-y-full pointer-events-auto">
                <ScrollToBottomIndicator
                  visible={showScrollIndicator}
                  onClick={() => scrollToBottom(true)}
                />
              </div>
            )}
            {/* Guided questions for knowledge notebook mode - displayed above input card */}
            {!hasMessages &&
              inputAlwaysAtBottom &&
              taskType === 'knowledge' &&
              guidedQuestions &&
              guidedQuestions.length > 0 && (
                <div className="w-full max-w-[820px] mx-auto px-4 sm:px-6 pt-4 pb-6">
                  <GuidedQuestions
                    questions={guidedQuestions}
                    onQuestionClick={question => chatState.setTaskInputMessage(question)}
                  />
                </div>
              )}
            <div className="relative w-full max-w-[820px] mx-auto px-4 sm:px-6">
              {linkedAgentErrorContent}
              <div className="py-4">
                <ChatInputCard
                  {...inputCardProps}
                  autoFocus={!hasMessages && inputAlwaysAtBottom}
                />
              </div>
            </div>
          </div>
        )}
      </div>

      {hasMessages && isSplitViewOpen && (
        <div
          ref={floatingInputRef}
          className="w-full shrink-0 overflow-hidden bg-base"
          data-testid="chat-split-input"
        >
          <div className="relative w-full px-[18px]">
            <div className="pb-3 pt-[41px]">
              <ChatInputCard {...inputCardProps} />
            </div>
          </div>
        </div>
      )}

      {/* Team Edit Dialog - rendered via extension if provided */}
      {selectedTaskDetail?.id && (
        <PipelineNextStepDialog
          open={isPipelineNextStepOpen}
          messages={pipelineNextStepMessages}
          contextPassing={pipelineContextPassing}
          isConfirming={isPipelineNextStepConfirming}
          onOpenChange={setIsPipelineNextStepOpen}
          onConfirm={handlePipelineNextStepConfirm}
        />
      )}
      <AlertDialog
        open={isQuickPhraseOverwriteOpen}
        onOpenChange={open => {
          setIsQuickPhraseOverwriteOpen(open)
          if (!open) {
            setPendingQuickPhrase(null)
          }
        }}
      >
        <AlertDialogContent className="w-[420px] max-w-[calc(100vw-32px)] rounded-2xl border-border bg-base">
          <AlertDialogHeader>
            <AlertDialogTitle>{t('quick_launch.overwrite_confirm_title')}</AlertDialogTitle>
            <AlertDialogDescription>
              {t('quick_launch.overwrite_confirm_description')}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel data-testid="quick-phrase-overwrite-cancel">
              {t('quick_launch.overwrite_confirm_cancel')}
            </AlertDialogCancel>
            <AlertDialogAction
              data-testid="quick-phrase-overwrite-confirm"
              onClick={handleConfirmQuickPhraseOverwrite}
              variant="primary"
            >
              {t('quick_launch.overwrite_confirm_action')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <AlertDialog
        open={pendingExternalDraft !== null}
        onOpenChange={open => {
          if (!open) {
            setPendingExternalDraft(null)
          }
        }}
      >
        <AlertDialogContent className="w-[420px] max-w-[calc(100vw-32px)] rounded-2xl border-border bg-base">
          <AlertDialogHeader>
            <AlertDialogTitle>{t('knowledge_draft.confirm_title')}</AlertDialogTitle>
            <AlertDialogDescription>
              {t('knowledge_draft.confirm_description')}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel data-testid="knowledge-draft-cancel">
              {t('knowledge_draft.confirm_cancel')}
            </AlertDialogCancel>
            <AlertDialogAction
              data-testid="knowledge-draft-confirm"
              onClick={handleConfirmExternalDraft}
              variant="primary"
            >
              {t('knowledge_draft.confirm_action')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <AlertDialog
        open={isPendingFormReplacementOpen}
        onOpenChange={open => {
          if (isPendingFormReplacementConfirming) return
          setIsPendingFormReplacementOpen(open)
          if (!open) {
            setPendingFormReplacementMessage(null)
            setPendingFormReplacementOptions(null)
          }
        }}
      >
        <AlertDialogContent className="w-[520px] max-w-[calc(100vw-32px)] gap-0 overflow-hidden rounded-2xl border-border bg-base p-0 shadow-2xl">
          <div className="flex items-center gap-3 border-b border-border px-4 py-3">
            <Command className="h-4 w-4 text-text-secondary" />
            <span className="text-sm text-text-secondary">{t('pending_form_confirm.eyebrow')}</span>
            <AlertDialogCancel
              disabled={isPendingFormReplacementConfirming}
              className="ml-auto mt-0 h-8 w-8 rounded-full border-0 bg-transparent p-0 text-text-muted hover:bg-surface hover:text-text-primary"
            >
              <X className="h-4 w-4" />
              <span className="sr-only">{t('pending_form_confirm.keep')}</span>
            </AlertDialogCancel>
          </div>
          <AlertDialogHeader className="space-y-0 px-5 py-5 text-left">
            <div className="flex items-start gap-3 rounded-xl bg-surface p-4">
              <MessageSquareText className="mt-0.5 h-5 w-5 shrink-0 text-primary" />
              <div>
                <AlertDialogTitle className="text-sm font-semibold text-text-primary">
                  {t('pending_form_confirm.title')}
                </AlertDialogTitle>
                <AlertDialogDescription className="mt-1 text-sm leading-6 text-text-secondary">
                  {t('pending_form_confirm.description')}
                </AlertDialogDescription>
              </div>
            </div>
          </AlertDialogHeader>
          <AlertDialogFooter className="grid grid-cols-2 gap-2 px-5 pb-5 pt-0 sm:space-x-0">
            <AlertDialogCancel
              disabled={isPendingFormReplacementConfirming}
              className="mt-0 flex h-auto flex-col items-start justify-start gap-0 rounded-xl border-border bg-base px-4 py-3 text-left hover:bg-surface"
            >
              <span className="block text-sm font-medium text-text-primary">
                {t('pending_form_confirm.keep')}
              </span>
              <span className="mt-1 block text-xs font-normal text-text-secondary">
                {t('pending_form_confirm.keep_hint')}
              </span>
            </AlertDialogCancel>
            <AlertDialogAction
              onClick={event => {
                event.preventDefault()
                void handleConfirmPendingFormReplacement()
              }}
              disabled={isPendingFormReplacementConfirming}
              className="flex h-auto flex-col items-start justify-start gap-0 rounded-xl border border-primary bg-primary/8 px-4 py-3 text-left hover:bg-primary/12"
            >
              <span className="block text-sm font-medium text-primary">
                {isPendingFormReplacementConfirming
                  ? t('pending_form_confirm.confirming')
                  : t('pending_form_confirm.confirm')}
              </span>
              <span className="mt-1 block text-xs font-normal text-text-secondary">
                {t('pending_form_confirm.confirm_hint')}
              </span>
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <AlertDialog
        open={isPendingReplacementOpen}
        onOpenChange={open => {
          if (isPendingReplacementConfirming) return
          setIsPendingReplacementOpen(open)
          if (!open) {
            setPendingReplacementMessage(null)
            setPendingReplacementOptions(null)
          }
        }}
      >
        <AlertDialogContent className="w-[520px] max-w-[calc(100vw-32px)] gap-0 overflow-hidden rounded-2xl border-border bg-base p-0 shadow-2xl">
          <div className="flex items-center gap-3 border-b border-border px-4 py-3">
            <Command className="h-4 w-4 text-text-secondary" />
            <span className="text-sm text-text-secondary">{t('pending_task_confirm.eyebrow')}</span>
            <AlertDialogCancel
              disabled={isPendingReplacementConfirming}
              className="ml-auto mt-0 h-8 w-8 rounded-full border-0 bg-transparent p-0 text-text-muted hover:bg-surface hover:text-text-primary"
            >
              <X className="h-4 w-4" />
              <span className="sr-only">{t('pending_task_confirm.wait')}</span>
            </AlertDialogCancel>
          </div>
          <AlertDialogHeader className="space-y-0 px-5 py-5 text-left">
            <div className="flex items-start gap-3 rounded-xl bg-surface p-4">
              <MessageSquareText className="mt-0.5 h-5 w-5 shrink-0 text-primary" />
              <div>
                <AlertDialogTitle className="text-sm font-semibold text-text-primary">
                  {t('pending_task_confirm.title')}
                </AlertDialogTitle>
                <AlertDialogDescription className="mt-1 text-sm leading-6 text-text-secondary">
                  {t('pending_task_confirm.description')}
                </AlertDialogDescription>
              </div>
            </div>
          </AlertDialogHeader>
          <AlertDialogFooter className="grid grid-cols-2 gap-2 px-5 pb-5 pt-0 sm:space-x-0">
            <AlertDialogCancel
              disabled={isPendingReplacementConfirming}
              className="mt-0 flex h-auto flex-col items-start justify-start gap-0 rounded-xl border-border bg-base px-4 py-3 text-left hover:bg-surface"
            >
              <span className="block text-sm font-medium text-text-primary">
                {t('pending_task_confirm.wait')}
              </span>
              <span className="mt-1 block text-xs font-normal text-text-secondary">
                {t('pending_task_confirm.wait_hint')}
              </span>
            </AlertDialogCancel>
            <AlertDialogAction
              onClick={event => {
                event.preventDefault()
                void handleConfirmPendingReplacement()
              }}
              disabled={isPendingReplacementConfirming}
              className="flex h-auto flex-col items-start justify-start gap-0 rounded-xl border border-primary bg-primary/8 px-4 py-3 text-left hover:bg-primary/12"
            >
              <span className="block text-sm font-medium text-primary">
                {isPendingReplacementConfirming
                  ? t('pending_task_confirm.confirming')
                  : t('pending_task_confirm.confirm')}
              </span>
              <span className="mt-1 block text-xs font-normal text-text-secondary">
                {t('pending_task_confirm.confirm_hint')}
              </span>
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      {extension?.teamEdit?.renderDialog()}
    </div>
  )
}

/**
 * ChatArea Component
 *
 * Main chat interface component that wraps ChatAreaContent with QuoteProvider
 * to enable text selection quoting functionality.
 */
export default function ChatArea(props: ChatAreaProps) {
  return (
    <QuoteProvider>
      <SelectionTooltip />
      <ChatAreaContent {...props} />
    </QuoteProvider>
  )
}
