// SPDX-FileCopyrightText: 2025 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

'use client'

import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTaskSession } from '@/features/tasks/session/TaskSession'
import type {
  TaskDetail,
  Team,
  GitRepoInfo,
  GitBranch,
  InteractiveFormAnswerPayload,
} from '@/types/api'
import {
  Share2,
  FileText,
  ChevronDown,
  Download,
  MessageSquare,
  Timer,
  Users,
  MoreHorizontal,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown'
import { useTranslation } from '@/hooks/useTranslation'
import { useToast } from '@/hooks/use-toast'
import { useTheme } from '@/features/theme/ThemeProvider'
import { useTypewriter } from '@/hooks/useTypewriter'
import MessageBubble, { type Message } from './MessageBubble'
import { PreserveExecutorToggle } from '../PreserveExecutorToggle'
import TaskShareModal from '../share/TaskShareModal'
import ExportSelectModal, {
  type SelectableMessage,
  type SelectableAttachment,
  type ExportFormat,
} from '../share/ExportSelectModal'
import { taskApis } from '@/apis/tasks'
import { subtaskApis } from '@/apis/subtasks'
import { adminApis } from '@/apis/admin'
import { CONNECTOR_AUTH_REQUIRED, connectorAuthSlugs } from '@/lib/connectorAuthMarkers'
import { TaskMembersPanel } from '../group-chat'
import { useUser } from '@/features/common/UserContext'
import { SendToCollaborationDialog } from '@/features/collaboration/SendToCollaborationDialog'
import { useMessagePresenter, type DisplayMessage } from '../../presentation/useMessagePresenter'
import { useTraceAction } from '@/hooks/useTraceAction'
import { getRuntimeConfigSync } from '@/lib/runtime-config'
import { useIsMobile } from '@/features/layout/hooks/useMediaQuery'
import { openTaskTimingPanel } from '@/features/tasks/components/timing/TaskTimingPanel'
import {
  correctionApis,
  CorrectionResponse,
  extractCorrectionFromResult,
  correctionDataToResponse,
} from '@/apis/correction'
import CorrectionResultPanel from '../CorrectionResultPanel'
import CorrectionProgressIndicator, {
  type CorrectionStreamingContent,
} from '../CorrectionProgressIndicator'
import { useSocket } from '@/contexts/SocketContext'
import type { CorrectionStage, CorrectionField } from '@/types/socket'
import type { Model } from '../../hooks/useModelSelection'
import type { UnifiedModel } from '@/apis/models'
import { TaskRuntimeGlyph } from './TaskRuntimeGlyph'
import { MessageLoadingStage } from './MessageLoadingStage'
import { SaveToKnowledgeDialog } from './SaveToKnowledgeDialog'
import { DocumentDetailDialog } from '@/features/knowledge/document/components/DocumentDetailDialog'
import { ToastAction } from '@/components/ui/toast'
import { documentViewOf } from '@/types/knowledge'
import type {
  DocumentProtection,
  KnowledgeBaseWithGroupInfo,
  KnowledgeDocument,
} from '@/types/knowledge'
import { getDocumentProtection } from '@/apis/knowledge'
import type { SendWithModelOptions } from '../chat/useChatStreamHandlers'

type SendMessageOptions = {
  interactiveFormAnswer?: InteractiveFormAnswerPayload
  conversationRefs?: Array<{
    task_id: number
    name: string
    task_updated_at?: string
  }>
}

interface KnowledgeDocumentViewTarget {
  document: KnowledgeDocument
  knowledgeBase: KnowledgeBaseWithGroupInfo
}

const failClosedDocumentProtection: DocumentProtection = {
  original_download_allowed: false,
  watermark_text: '',
}

interface DocumentProtectionState {
  knowledgeBaseId: number | null
  protection: DocumentProtection
}

export function deriveSaveToKnowledgeTitle(
  messages: DisplayMessage[],
  aiMessageIndex: number,
  fallbackTitle: string
): string {
  for (let index = aiMessageIndex - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message.type !== 'user') continue
    const firstLine = message.content
      .split('\n')
      .map(line => line.trim())
      .find(Boolean)
    if (firstLine) return firstLine.slice(0, 255)
  }
  return fallbackTitle
}

/**
 * Component to render a streaming message with typewriter effect.
 */
interface StreamingMessageBubbleProps {
  message: DisplayMessage
  selectedTaskDetail: TaskDetail | null
  selectedTeam?: Team | null
  selectedRepo?: GitRepoInfo | null
  selectedBranch?: GitBranch | null
  theme: 'light' | 'dark'
  t: (key: string) => string
  onSendMessage?: (content: string, options?: SendMessageOptions) => void
  onAskUserSubmit?: (
    toolUseId: string,
    formattedMessage: string,
    answer: InteractiveFormAnswerPayload
  ) => void
  index: number
  isGroupChat?: boolean
  isPendingConfirmation?: boolean
  onUseAsReference?: (item: import('./ImageGallery').ImageItem) => void
  waitingMessage?: string
}

function StreamingMessageBubble({
  message,
  selectedTaskDetail,
  selectedTeam,
  selectedRepo,
  selectedBranch,
  theme,
  t,
  onSendMessage,
  onAskUserSubmit,
  index,
  isGroupChat,
  isPendingConfirmation,
  onUseAsReference,
  waitingMessage,
}: StreamingMessageBubbleProps) {
  // Use typewriter effect for streaming content
  const displayContent = useTypewriter(message.content || '')

  const hasContent = Boolean((message.content && message.content.trim()) || message.result?.blocks)
  const isStreaming = message.status === 'streaming'
  // Check if we have thinking data (for executor tasks like Claude Code)
  const hasThinking = Boolean(
    message.thinking && Array.isArray(message.thinking) && message.thinking.length > 0
  )

  // CRITICAL FIX: For page refresh recovery, we need to show content immediately
  // When page refreshes during streaming:
  // 1. cached_content is returned from backend and set to message.content
  // 2. useTypewriter starts from empty string and gradually types out
  // 3. If we use displayContent (empty initially), nothing is shown
  // Solution: Use the longer of displayContent or message.content
  // This ensures cached_content is shown immediately, then typewriter continues from there
  const effectiveContent =
    displayContent.length >= (message.content?.length || 0) ? displayContent : message.content || ''

  // Create msg object with thinking data
  // IMPORTANT: Create a new object each time to ensure memo comparison detects changes
  const msgForBubble = {
    type: 'ai' as const,
    content: '${$$}$' + (message.content || ''),
    timestamp: message.timestamp,
    botName: message.botName || selectedTeam?.name || t('common:messages.bot') || 'Bot',
    subtaskStatus: 'RUNNING',
    // Use effectiveContent instead of displayContent to handle page refresh recovery
    recoveredContent: isStreaming ? effectiveContent : hasContent ? message.content : undefined,
    isRecovered: false,
    isIncomplete: false,
    subtaskId: message.subtaskId,
    // Pass thinking data for executor tasks (Claude Code, etc.)
    thinking: message.thinking as Message['thinking'],
    // Pass result with shell_type for component selection
    result: message.result,
    // Pass sources for RAG knowledge base citations
    sources: message.sources,
    // Pass reasoning content and streaming state
    reasoningContent: message.reasoningContent,
    isReasoningStreaming: message.isReasoningStreaming,
  }

  return (
    <MessageBubble
      key={message.id}
      msg={msgForBubble}
      index={index}
      selectedTaskDetail={selectedTaskDetail}
      selectedTeam={selectedTeam}
      selectedRepo={selectedRepo}
      selectedBranch={selectedBranch}
      theme={theme}
      t={t}
      isWaiting={Boolean(isStreaming && !hasContent && !hasThinking)}
      waitingMessage={waitingMessage}
      onSendMessage={onSendMessage}
      onAskUserSubmit={onAskUserSubmit}
      isGroupChat={isGroupChat}
      isPendingConfirmation={isPendingConfirmation}
      onUseAsReference={onUseAsReference}
      taskType={selectedTaskDetail?.task_type}
    />
  )
}

interface MessagesAreaProps {
  selectedTeam?: Team | null
  selectedModel?: Model | null
  selectedRepo?: GitRepoInfo | null
  selectedBranch?: GitBranch | null
  onShareButtonRender?: (button: React.ReactNode) => void
  onContentChange?: () => void
  onSendMessage?: (content: string, options?: SendMessageOptions) => void
  /** Callback for sending message with a specific model override (used for regenerate) */
  onSendMessageWithModel?: (
    content: string,
    model: Model,
    existingContexts?: import('@/types/api').SubtaskContextBrief[],
    options?: SendWithModelOptions
  ) => void | Promise<void>
  isGroupChat?: boolean
  onRetry?: (message: Message) => boolean | void | Promise<boolean | void>
  onRetryWithModel?: (
    message: Message,
    model: UnifiedModel
  ) => boolean | void | Promise<boolean | void>
  // Correction mode props
  enableCorrectionMode?: boolean
  correctionModelId?: string | null
  enableCorrectionWebSearch?: boolean
  // Whether there are messages to display (from parent ChatArea)
  // This ensures MessagesArea shows content when ChatArea's hasMessages is true
  hasMessages?: boolean
  /**
   * Pending task ID - used when selectedTaskDetail.id is not yet available.
   * Can be either tempTaskId (negative) or taskId (positive) before selectedTaskDetail updates.
   */
  pendingTaskId?: number | null
  /**
   * Whether the current pipeline stage is pending confirmation.
   * This is the single source of truth from pipeline_stage_info.is_pending_confirmation.
   */
  isPendingConfirmation?: boolean
  /** Hide group chat management button (e.g., in notebook mode) */
  hideGroupChatOptions?: boolean
  /** Callback when user wants to use a generated image as reference for follow-up generation */
  onUseAsReference?: (item: import('./ImageGallery').ImageItem) => void
  /** Callback when user clicks re-edit button on an AI message */
  onReEdit?: (msg: Message) => void
  /** Optional override for the in-message waiting indicator text */
  waitingMessage?: string
  /** Writable current knowledge base to preselect in notebook mode. */
  defaultSaveKnowledgeBaseId?: number
  /** Previous tasks available from the @ menu for context handoff while editing. */
  mentionTasks?: import('@/types/api').Task[]
  /** Current task ID, excluded from the @ menu. */
  currentTaskId?: number | null
  /** Whether message editing supports @ references to previous tasks. */
  enableTaskMentions?: boolean
}

function MessagesArea({
  selectedTeam,
  selectedModel,
  selectedRepo,
  selectedBranch,
  onContentChange,
  onShareButtonRender,
  onSendMessage,
  onSendMessageWithModel,
  isGroupChat = false,
  onRetry,
  onRetryWithModel,
  enableCorrectionMode = false,
  correctionModelId = null,
  enableCorrectionWebSearch = false,
  hasMessages: hasMessagesFromParent,
  pendingTaskId,
  isPendingConfirmation,
  hideGroupChatOptions = false,
  onUseAsReference,
  onReEdit,
  waitingMessage,
  defaultSaveKnowledgeBaseId,
  mentionTasks,
  currentTaskId,
  enableTaskMentions = false,
}: MessagesAreaProps) {
  const { t } = useTranslation()
  const { toast } = useToast()
  const {
    selectedTaskDetail,
    refreshSelectedTaskDetail,
    refreshTasks,
    selectTask,
    cleanupMessagesAfterEdit,
    taskState,
  } = useTaskSession()
  const { theme } = useTheme()
  const { user } = useUser()
  const { traceAction } = useTraceAction()
  const { registerCorrectionHandlers } = useSocket()
  const isMobile = useIsMobile()

  // Use unified messages hook - SINGLE SOURCE OF TRUTH
  // Pass pendingTaskId to query messages when selectedTaskDetail.id is not yet available
  // State machine handles recovery automatically (page refresh, reconnect, visibility)
  const { messages, streamingSubtaskIds, isStreaming } = useMessagePresenter({
    team: selectedTeam || null,
    isGroupChat,
    pendingTaskId,
  })
  const continuationTarget = useRef<{ subtaskId: number } | null>(null)
  const taskId = selectedTaskDetail?.id
  const lastMessage = messages.at(-1)
  const blockedSubtaskId =
    !isGroupChat &&
    !isStreaming &&
    lastMessage?.type === 'ai' &&
    lastMessage.status === 'completed' &&
    lastMessage.result?.termination_reason === CONNECTOR_AUTH_REQUIRED &&
    messages.at(-2)?.type === 'user'
      ? lastMessage.subtaskId
      : undefined
  useLayoutEffect(() => {
    continuationTarget.current = taskId && blockedSubtaskId ? { subtaskId: blockedSubtaskId } : null
    return () => {
      continuationTarget.current = null
    }
  }, [blockedSubtaskId, taskId, user?.id])

  // Task share modal state
  const [showShareModal, setShowShareModal] = useState(false)
  const [shareUrl, setShareUrl] = useState('')
  const [isSharing, setIsSharing] = useState(false)

  // Export modal state
  const [preparedExport, setPreparedExport] = useState<{
    taskId: number
    format: ExportFormat
    messages: SelectableMessage[]
    hasOlderHistory: boolean
  } | null>(null)
  useEffect(() => setPreparedExport(null), [selectedTaskDetail?.id])

  // Group chat members panel state
  const [showMembersPanel, setShowMembersPanel] = useState(false)

  // Message edit state
  const [editingMessageId, setEditingMessageId] = useState<string | null>(null)

  // Regenerate state
  const [isRegenerating, setIsRegenerating] = useState(false)

  // Forward message dialog state
  const [isForwardDialogOpen, setIsForwardDialogOpen] = useState(false)
  const [forwardInitialSubtaskId, setForwardInitialSubtaskId] = useState<number | undefined>(
    undefined
  )

  const [saveKnowledgeDraft, setSaveKnowledgeDraft] = useState<{
    title: string
    content: string
  } | null>(null)
  const [knowledgeDocumentToView, setKnowledgeDocumentToView] =
    useState<KnowledgeDocumentViewTarget | null>(null)
  const viewedKnowledgeBaseId = knowledgeDocumentToView?.knowledgeBase.id ?? null
  const [documentProtectionState, setDocumentProtectionState] = useState<DocumentProtectionState>({
    knowledgeBaseId: null,
    protection: failClosedDocumentProtection,
  })
  const documentProtection =
    documentProtectionState.knowledgeBaseId === viewedKnowledgeBaseId
      ? documentProtectionState.protection
      : failClosedDocumentProtection

  useEffect(() => {
    setDocumentProtectionState({
      knowledgeBaseId: null,
      protection: failClosedDocumentProtection,
    })
    if (!viewedKnowledgeBaseId) return

    let cancelled = false
    void getDocumentProtection(viewedKnowledgeBaseId)
      .then(protection => {
        if (!cancelled) {
          setDocumentProtectionState({ knowledgeBaseId: viewedKnowledgeBaseId, protection })
        }
      })
      .catch(() => {
        if (!cancelled) {
          setDocumentProtectionState({
            knowledgeBaseId: null,
            protection: failClosedDocumentProtection,
          })
        }
      })
    return () => {
      cancelled = true
    }
  }, [viewedKnowledgeBaseId])

  // Correction mode state
  const [correctionResults, setCorrectionResults] = useState<Map<number, CorrectionResponse>>(
    new Map()
  )
  const [correctionLoading, setCorrectionLoading] = useState<Set<number>>(new Set())
  // Track which messages have been attempted for correction to avoid infinite retry loops
  const [correctionAttempted, setCorrectionAttempted] = useState<Set<number>>(new Set())
  // Track applied corrections - maps subtaskId to the improved answer content
  const [appliedCorrections, setAppliedCorrections] = useState<Map<number, string>>(new Map())
  // Track correction progress for real-time UI updates
  const [correctionProgress, setCorrectionProgress] = useState<
    Map<number, { stage: CorrectionStage | 'starting'; toolName?: string }>
  >(new Map())
  // Track streaming content for correction fields
  const [correctionStreamingContent, setCorrectionStreamingContent] = useState<
    Map<number, CorrectionStreamingContent>
  >(new Map())

  // Handle retry correction for a specific message
  const handleRetryCorrection = useCallback(
    async (subtaskId: number, originalQuestion: string, originalAnswer: string) => {
      if (!selectedTaskDetail?.id || !correctionModelId) return

      // Remove from attempted set to allow retry
      setCorrectionAttempted(prev => {
        const next = new Set(prev)
        next.delete(subtaskId)
        return next
      })

      // Remove old correction result
      setCorrectionResults(prev => {
        const next = new Map(prev)
        next.delete(subtaskId)
        return next
      })

      // Set loading state
      setCorrectionLoading(prev => new Set(prev).add(subtaskId))

      try {
        const result = await correctionApis.correctResponse({
          task_id: selectedTaskDetail.id,
          message_id: subtaskId,
          original_question: originalQuestion,
          original_answer: originalAnswer,
          correction_model_id: correctionModelId,
          force_retry: true, // Force re-evaluation even if correction exists
          enable_web_search: enableCorrectionWebSearch,
        })

        setCorrectionResults(prev => new Map(prev).set(subtaskId, result))
      } catch (error) {
        console.error('Retry correction failed:', error)
        toast({
          variant: 'destructive',
          title: 'Correction failed',
          description: (error as Error)?.message || 'Unknown error',
        })
      } finally {
        setCorrectionLoading(prev => {
          const next = new Set(prev)
          next.delete(subtaskId)
          return next
        })
      }
    },
    [selectedTaskDetail?.id, correctionModelId, enableCorrectionWebSearch, toast]
  )

  // Load persisted correction data from subtask.result when task detail changes
  // Load persisted correction data from messages when they change
  // Note: Now using presented TaskSession messages instead of selectedTaskDetail.subtasks
  useEffect(() => {
    if (messages.length === 0) return

    const savedResults = new Map<number, CorrectionResponse>()

    messages.forEach(msg => {
      // Only check AI messages with subtaskId
      if (msg.type !== 'ai' || !msg.subtaskId) return

      // Extract correction data from message result.correction
      const correction = extractCorrectionFromResult(msg.result)
      if (correction) {
        savedResults.set(msg.subtaskId, correctionDataToResponse(correction, msg.subtaskId))
      }
    })

    // Only update if we found saved corrections
    if (savedResults.size > 0) {
      setCorrectionResults(prev => {
        // Merge with existing results (API results take precedence)
        const merged = new Map(savedResults)
        prev.forEach((value, key) => {
          merged.set(key, value)
        })
        return merged
      })
    }
  }, [messages])
  // Trigger correction when AI message completes
  useEffect(() => {
    if (!enableCorrectionMode || !correctionModelId || !selectedTaskDetail?.id) return

    // Find completed AI messages that haven't been corrected yet
    messages.forEach((msg, index) => {
      // Skip if not AI message, still streaming, or already corrected/loading
      if (msg.type !== 'ai' || msg.status === 'streaming') return
      if (!msg.subtaskId) return
      // Skip failed messages (status === 'error') - no need to correct failed responses
      if (msg.status === 'error') return
      if (msg.result?.termination_reason === CONNECTOR_AUTH_REQUIRED) return
      // Skip empty AI messages - nothing to correct
      if (!msg.content || !msg.content.trim()) return
      // Skip if already has result, is loading, or has been attempted (to avoid infinite retry loops)
      if (
        correctionResults.has(msg.subtaskId) ||
        correctionLoading.has(msg.subtaskId) ||
        correctionAttempted.has(msg.subtaskId)
      )
        return

      // Find the corresponding user message (previous message)
      const userMsg = index > 0 ? messages[index - 1] : null
      if (!userMsg || userMsg.type !== 'user' || !userMsg.content) return

      // Mark as attempted to prevent infinite retry loops
      const subtaskId = msg.subtaskId
      setCorrectionAttempted(prev => new Set(prev).add(subtaskId))
      setCorrectionLoading(prev => new Set(prev).add(subtaskId))

      correctionApis
        .correctResponse({
          task_id: selectedTaskDetail.id,
          message_id: subtaskId,
          original_question: userMsg.content,
          original_answer: msg.content || '',
          correction_model_id: correctionModelId,
          enable_web_search: enableCorrectionWebSearch,
        })
        .then(result => {
          setCorrectionResults(prev => new Map(prev).set(subtaskId, result))
        })
        .catch(error => {
          console.error('Correction failed:', error)
          toast({
            variant: 'destructive',
            title: 'Correction failed',
            description: (error as Error)?.message || 'Unknown error',
          })
        })
        .finally(() => {
          setCorrectionLoading(prev => {
            const next = new Set(prev)
            next.delete(subtaskId)
            return next
          })
        })
    })
  }, [
    enableCorrectionMode,
    correctionModelId,
    enableCorrectionWebSearch,
    messages,
    selectedTaskDetail?.id,
    toast,
    correctionAttempted, // Add this dependency so useEffect re-runs when retry button is clicked
    correctionLoading,
    correctionResults,
  ])

  // Register correction WebSocket event handlers for real-time progress updates
  useEffect(() => {
    if (!enableCorrectionMode || !selectedTaskDetail?.id) return

    const cleanup = registerCorrectionHandlers({
      onCorrectionStart: data => {
        // Only handle events for the current task
        if (data.task_id !== selectedTaskDetail.id) return

        // Set initial progress state and clear any previous streaming content
        setCorrectionProgress(prev => new Map(prev).set(data.subtask_id, { stage: 'starting' }))
        setCorrectionStreamingContent(prev => {
          const next = new Map(prev)
          next.set(data.subtask_id, { summary: '', improved_answer: '' })
          return next
        })
      },
      onCorrectionProgress: data => {
        // Only handle events for the current task
        if (data.task_id !== selectedTaskDetail.id) return

        // Update progress state with current stage
        setCorrectionProgress(prev =>
          new Map(prev).set(data.subtask_id, {
            stage: data.stage as CorrectionStage,
            toolName: data.tool_name,
          })
        )
      },
      onCorrectionChunk: data => {
        // Only handle events for the current task
        if (data.task_id !== selectedTaskDetail.id) return

        // Append streaming content to the appropriate field
        setCorrectionStreamingContent(prev => {
          const current = prev.get(data.subtask_id) || { summary: '', improved_answer: '' }
          const field = data.field as CorrectionField

          // Build the new content by appending the chunk at the correct offset
          let newFieldContent = current[field]
          if (data.offset === newFieldContent.length) {
            // Append at the end (normal case)
            newFieldContent += data.content
          } else if (data.offset < newFieldContent.length) {
            // Replace from offset (retry/resend case)
            newFieldContent = newFieldContent.slice(0, data.offset) + data.content
          } else {
            // Gap in content, just append (shouldn't happen normally)
            newFieldContent += data.content
          }

          return new Map(prev).set(data.subtask_id, {
            ...current,
            [field]: newFieldContent,
          })
        })
      },
      onCorrectionDone: data => {
        // Only handle events for the current task
        if (data.task_id !== selectedTaskDetail.id) return

        // Clear progress state and streaming content when done
        setCorrectionProgress(prev => {
          const next = new Map(prev)
          next.delete(data.subtask_id)
          return next
        })
        setCorrectionStreamingContent(prev => {
          const next = new Map(prev)
          next.delete(data.subtask_id)
          return next
        })
      },
      onCorrectionError: data => {
        // Only handle events for the current task
        if (data.task_id !== selectedTaskDetail.id) return

        // Clear progress state and streaming content on error
        setCorrectionProgress(prev => {
          const next = new Map(prev)
          next.delete(data.subtask_id)
          return next
        })
        setCorrectionStreamingContent(prev => {
          const next = new Map(prev)
          next.delete(data.subtask_id)
          return next
        })
      },
    })

    return cleanup
  }, [enableCorrectionMode, selectedTaskDetail?.id, registerCorrectionHandlers])

  // Handle task share
  const handleShareTask = useCallback(async () => {
    if (!selectedTaskDetail?.id) {
      toast({
        variant: 'destructive',
        title: t('shared-task:no_task_selected'),
        description: t('shared-task:no_task_selected_desc'),
      })
      return
    }

    setIsSharing(true)
    await traceAction(
      'share-task',
      {
        'action.type': 'share',
        'task.title': selectedTaskDetail?.title || '',
        'task.status': selectedTaskDetail?.status || '',
      },
      async () => {
        try {
          const response = await taskApis.shareTask(selectedTaskDetail.id)
          setShareUrl(response.share_url)
          setShowShareModal(true)
        } catch (err) {
          console.error('Failed to share task:', err)
          toast({
            variant: 'destructive',
            title: t('shared-task:share_failed'),
            description: (err as Error)?.message || t('shared-task:share_failed_desc'),
          })
          throw err
        } finally {
          setIsSharing(false)
        }
      }
    )
  }, [
    selectedTaskDetail?.id,
    selectedTaskDetail?.title,
    selectedTaskDetail?.status,
    toast,
    t,
    traceAction,
  ])

  // Prepare exportable messages and open export modal
  const prepareExport = useCallback(
    (format: ExportFormat) => {
      if (!selectedTaskDetail?.id) {
        toast({
          variant: 'destructive',
          title: t('shared-task:no_task_selected'),
          description: t('shared-task:no_task_selected_desc'),
        })
        return
      }

      // Use the messages from TaskSession which includes WebSocket updates
      // This is the SAME data that's displayed in the UI
      const exportableMessages: SelectableMessage[] = messages
        .filter(msg => msg.status === 'completed') // Only export completed messages
        .map(msg => {
          // Remove markdown prefix from AI messages if present
          let content = msg.content || ''
          if (msg.type === 'ai' && content.startsWith('${$$}$')) {
            content = content.substring(6)
          }

          // Only attachments are exportable. Knowledge base contexts are runtime metadata.
          let attachments: SelectableAttachment[] | undefined

          if (msg.contexts && msg.contexts.length > 0) {
            // Filter attachment type contexts and convert to SelectableAttachment format
            const attachmentContexts = msg.contexts.filter(ctx => ctx.context_type === 'attachment')
            if (attachmentContexts.length > 0) {
              attachments = attachmentContexts.map(ctx => ({
                id: ctx.id,
                filename: ctx.name,
                file_size: ctx.file_size || 0,
                file_extension: ctx.file_extension || '',
              }))
            }
          } else if (msg.attachments && msg.attachments.length > 0) {
            // Legacy attachments field fallback
            attachments = msg.attachments.map(att => ({
              id: att.id,
              filename: att.filename,
              file_size: att.file_size,
              file_extension: att.file_extension,
            }))
          }

          return {
            id: msg.subtaskId?.toString() || msg.id,
            messageId: msg.messageId,
            type: msg.type,
            content,
            timestamp: msg.timestamp,
            botName: msg.botName || selectedTaskDetail?.team?.name || 'Bot',
            userName: msg.senderUserName || selectedTaskDetail?.user?.user_name,
            teamName: selectedTaskDetail?.team?.name,
            attachments: attachments && attachments.length > 0 ? attachments : undefined,
          }
        })

      const validMessages = exportableMessages.filter(msg => msg.content.trim() !== '')

      if (validMessages.length === 0) {
        toast({
          variant: 'destructive',
          title: t('chat:export.no_messages') || 'No messages to export',
        })
        return
      }

      setPreparedExport({
        taskId: selectedTaskDetail.id,
        format,
        messages: validMessages,
        hasOlderHistory:
          taskState?.taskId === selectedTaskDetail.id && Boolean(taskState.historyBefore),
      })
    },
    [selectedTaskDetail, messages, taskState?.taskId, taskState?.historyBefore, toast, t]
  )

  // Handle PDF export - open modal
  const handleExportPdf = useCallback(() => {
    prepareExport('pdf')
  }, [prepareExport])

  // Handle DOCX export - open modal
  const handleExportDocx = useCallback(() => {
    prepareExport('docx')
  }, [prepareExport])

  // Message content is driven by the socket-backed TaskStateMachine state.

  // Notify parent component when content changes (for scroll management)
  useLayoutEffect(() => {
    if (onContentChange) {
      onContentChange()
    }
  }, [messages, onContentChange])

  // Handle user leaving group chat
  const handleLeaveGroupChat = useCallback(() => {
    selectTask(null)
  }, [selectTask])

  // Handle members changed in group chat panel
  const handleMembersChanged = useCallback(() => {
    // Refresh both task list (to move task to correct category)
    // and task detail (to update is_group_chat flag and enable @ feature)
    refreshTasks()
    void refreshSelectedTaskDetail()
  }, [refreshTasks, refreshSelectedTaskDetail])

  // Handle edit button click - enter edit mode for a message
  const handleEditMessage = useCallback((msg: Message) => {
    if (msg.subtaskId) {
      setEditingMessageId(String(msg.subtaskId))
    }
  }, [])

  // Handle cancel edit - exit edit mode
  const handleEditCancel = useCallback(() => {
    setEditingMessageId(null)
  }, [])

  // Handle save edit - call API to edit message, then resend to trigger AI response
  const handleEditSave = useCallback(
    async (
      newContent: string,
      conversationRefs?: import('./InlineMessageEdit').InlineConversationRef[]
    ) => {
      if (!editingMessageId) return

      const subtaskId = parseInt(editingMessageId, 10)
      if (isNaN(subtaskId)) return

      try {
        const response = await subtaskApis.editMessage(subtaskId, newContent)

        if (response.success) {
          // Exit edit mode first
          setEditingMessageId(null)

          // Immediately clean up messages from the edited position in local state
          // This removes the edited message and all subsequent messages before refreshing
          // to ensure UI consistency (no stale messages visible)
          if (selectedTaskDetail?.id) {
            cleanupMessagesAfterEdit(selectedTaskDetail.id, subtaskId)
          }

          // Refresh task detail to reload messages from backend
          await refreshSelectedTaskDetail()

          // Automatically resend the edited message to trigger AI response
          // This is the ChatGPT-style behavior: edit message -> delete all from edited -> resend as new
          if (onSendMessage) {
            onSendMessage(newContent, { conversationRefs })
          }
        }
      } catch (error) {
        console.error('Failed to edit message:', error)
        toast({
          variant: 'destructive',
          title: t('chat:edit.failed') || 'Failed to edit message',
          description: (error as Error)?.message || 'Unknown error',
        })
        throw error // Re-throw to let InlineMessageEdit know it failed
      }
    },
    [
      editingMessageId,
      selectedTaskDetail?.id,
      cleanupMessagesAfterEdit,
      refreshSelectedTaskDetail,
      onSendMessage,
      toast,
      t,
    ]
  )

  // Handle regenerate - find the user message before the AI message and resend it with selected model
  const handleRegenerate = useCallback(
    async (aiMessage: Message, selectedModel: Model) => {
      // 0. Check if currently streaming - prevent regenerate during active streaming
      if (isStreaming) {
        toast({
          variant: 'destructive',
          title: t('chat:regenerate.failed') || 'Failed to regenerate response',
          description:
            t('chat:edit.wait_for_completion') ||
            'Please wait for the current response to complete',
        })
        return
      }

      // 0.5. Validate aiMessage has subtaskId
      if (!aiMessage.subtaskId) {
        console.error('AI message has no subtaskId, cannot regenerate')
        return
      }

      // 1. Find the index of this AI message by subtaskId
      const aiIndex = messages.findIndex(
        m => m.subtaskId !== undefined && m.subtaskId === aiMessage.subtaskId
      )
      if (aiIndex < 0) {
        console.error('AI message not found in messages list')
        return
      }

      // 2. Find the preceding user message
      const userMessage = messages[aiIndex - 1]
      if (!userMessage || userMessage.type !== 'user') {
        console.error('No user message found before AI message')
        return
      }
      if (userMessage.inherited) return

      // 3. Get the subtask ID of the user message for API call
      const userSubtaskId = userMessage.subtaskId
      if (!userSubtaskId) {
        console.error('User message has no subtaskId')
        return
      }

      // 4. Save original content and contexts for potential recovery
      const originalUserContent = userMessage.content
      // Extract contexts from the original user message (attachments, knowledge bases, tables)
      const originalContexts = userMessage.contexts || []

      setIsRegenerating(true)
      try {
        // 4.5. Refresh task detail first to ensure we have latest state from backend
        // This helps detect any running subtasks that frontend might have missed
        await refreshSelectedTaskDetail()

        // 5. Call the edit message API with the SAME content (this will delete the AI response)
        const response = await subtaskApis.editMessage(userSubtaskId, originalUserContent)

        if (response.success) {
          // 6. Clean up local messages from the edited position
          if (selectedTaskDetail?.id) {
            cleanupMessagesAfterEdit(selectedTaskDetail.id, userSubtaskId)
          }

          // 7. Refresh task detail to sync with backend
          await refreshSelectedTaskDetail()

          // 8. Resend the same user message with the selected model to trigger new AI response
          // Pass the original contexts (attachments, knowledge bases, etc.) to preserve them
          if (onSendMessageWithModel) {
            onSendMessageWithModel(originalUserContent, selectedModel, originalContexts)
          } else if (onSendMessage) {
            // Fallback to regular send if model override is not supported
            onSendMessage(originalUserContent)
          }
        }
      } catch (error) {
        console.error('Failed to regenerate:', error)
        const errorMessage = (error as Error)?.message || 'Unknown error'

        // If backend says AI is generating, refresh task detail to sync frontend state
        if (errorMessage.includes('AI is generating')) {
          // Refresh to get latest state from backend
          await refreshSelectedTaskDetail()
        }

        toast({
          variant: 'destructive',
          title: t('chat:regenerate.failed') || 'Failed to regenerate response',
          description: errorMessage,
        })
      } finally {
        setIsRegenerating(false)
      }
    },
    [
      messages,
      selectedTaskDetail?.id,
      cleanupMessagesAfterEdit,
      refreshSelectedTaskDetail,
      onSendMessage,
      onSendMessageWithModel,
      toast,
      t,
      isStreaming,
    ]
  )

  const continueConnectorRequest = useCallback(
    async (index: number) => {
      const original = messages[index - 1]
      const blocked = messages[index]
      const target = continuationTarget.current
      if (
        !selectedModel ||
        original?.type !== 'user' ||
        !target ||
        target.subtaskId !== blocked?.subtaskId
      )
        return
      const slugs = connectorAuthSlugs(blocked.content)
      if (!slugs.length) return

      try {
        const apps = await adminApis.getUserConnectorApps()
        if (continuationTarget.current !== target) return
        const ready = new Set(
          apps
            .filter(
              app =>
                app.connection.status === 'connected' ||
                (app.connection.status === 'expired' && app.can_refresh)
            )
            .map(app => app.slug)
        )
        if (slugs.some(slug => !ready.has(slug))) {
          toast({ title: t('chat:actions.connector_authorization_pending') })
          return
        }
      } catch {
        if (continuationTarget.current === target) {
          toast({
            variant: 'destructive',
            title: t('common:integrations.connector_apps.load_failed'),
          })
        }
        return
      }
      let contexts = original.contexts
      if (original.attachments?.length) {
        const attachmentIds = new Set(
          contexts?.filter(context => context.context_type === 'attachment').map(({ id }) => id)
        )
        contexts = [...(contexts ?? [])]
        for (const attachment of original.attachments) {
          if (attachmentIds.has(attachment.id)) continue
          attachmentIds.add(attachment.id)
          contexts.push({
            id: attachment.id,
            context_type: 'attachment',
            name: attachment.filename,
            status: attachment.status,
            file_extension: attachment.file_extension,
            file_size: attachment.file_size,
            mime_type: attachment.mime_type,
          })
        }
      }
      await onSendMessageWithModel?.(original.content, selectedModel, contexts, {
        preserveDraft: true,
      })
    },
    [messages, onSendMessageWithModel, selectedModel, t, toast]
  )

  // Memoize share and export buttons
  const shareButton = useMemo(() => {
    if (!selectedTaskDetail?.id || messages.length === 0) {
      return null
    }

    const isGroupChatTask = selectedTaskDetail?.is_group_chat || false
    const isChatAgentType = selectedTaskDetail?.team?.agent_type === 'chat'
    // Hide members button in notebook mode (hideGroupChatOptions)
    const showMembersButton = !hideGroupChatOptions && (isGroupChatTask || isChatAgentType)

    // Mobile: Use a single "More" dropdown menu (like Gemini)
    if (isMobile) {
      return (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="outline"
              size="sm"
              className="flex items-center justify-center h-8 w-8 p-0 rounded-[7px]"
              aria-label={t('common:actions.more_actions')}
            >
              <MoreHorizontal className="h-4 w-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-44">
            {showMembersButton && (
              <DropdownMenuItem
                onClick={() => setShowMembersPanel(true)}
                className="flex items-center gap-2 cursor-pointer"
              >
                <Users className="h-4 w-4" />
                <span>{t('common:groupChat.members.title') || 'Members'}</span>
              </DropdownMenuItem>
            )}
            {!isGroupChatTask && (
              <DropdownMenuItem
                onClick={handleShareTask}
                disabled={isSharing}
                className="flex items-center gap-2 cursor-pointer"
              >
                <Share2 className="h-4 w-4" />
                <span>{isSharing ? t('shared-task:sharing') : t('shared-task:share_link')}</span>
              </DropdownMenuItem>
            )}
            <DropdownMenuItem
              onClick={handleExportPdf}
              className="flex items-center gap-2 cursor-pointer"
            >
              <FileText className="h-4 w-4" />
              <span>{t('chat:export.export_pdf')}</span>
            </DropdownMenuItem>
            <DropdownMenuItem
              onClick={handleExportDocx}
              className="flex items-center gap-2 cursor-pointer"
            >
              <FileText className="h-4 w-4" />
              <span>{t('chat:export.export_docx') || 'Export DOCX'}</span>
            </DropdownMenuItem>
            <DropdownMenuItem
              onClick={() => openTaskTimingPanel(selectedTaskDetail.id)}
              className="flex items-center gap-2 cursor-pointer"
            >
              <Timer className="h-4 w-4" />
              <span>{t('tasks:timing.action')}</span>
            </DropdownMenuItem>
            <DropdownMenuItem
              onClick={() => {
                const feedbackUrl = getRuntimeConfigSync().feedbackUrl
                window.open(feedbackUrl, '_blank')
              }}
              className="flex items-center gap-2 cursor-pointer"
            >
              <MessageSquare className="h-4 w-4" />
              <span>{t('common:navigation.feedback')}</span>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )
    }

    // Desktop: Show all buttons inline
    return (
      <div className="flex items-center gap-2">
        {/* Preserve Executor Indicator - only show for code tasks when preserved */}
        {selectedTaskDetail?.task_type === 'code' && (
          <PreserveExecutorToggle
            preserveExecutor={selectedTaskDetail.preserve_executor || false}
          />
        )}

        {showMembersButton && (
          <Button
            variant="outline"
            size="sm"
            onClick={() => setShowMembersPanel(true)}
            className="flex items-center gap-1 h-8 pl-2 pr-3 rounded-[7px] text-sm"
          >
            <Users className="h-3.5 w-3.5" />
            {t('common:groupChat.members.title') || 'Members'}
          </Button>
        )}

        {/* Hide share link button for group chat tasks */}
        {!isGroupChatTask && (
          <Button
            variant="outline"
            size="sm"
            onClick={handleShareTask}
            disabled={isSharing}
            className="flex items-center gap-1 h-8 pl-2 pr-3 rounded-[7px] text-sm"
          >
            <Share2 className="h-3.5 w-3.5" />
            {isSharing ? t('shared-task:sharing') : t('shared-task:share_link')}
          </Button>
        )}

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="outline"
              size="sm"
              data-testid="message-export-menu"
              className="flex items-center gap-1 h-8 pl-2 pr-3 rounded-[7px] text-sm"
            >
              <Download className="h-3.5 w-3.5" />
              {t('chat:export.export')}
              <ChevronDown className="h-3 w-3 ml-0.5" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-30">
            <DropdownMenuItem
              onClick={handleExportPdf}
              className="flex items-center gap-2 cursor-pointer"
            >
              <FileText className="h-4 w-4" />
              <span>{t('chat:export.export_pdf')}</span>
            </DropdownMenuItem>
            <DropdownMenuItem
              onClick={handleExportDocx}
              className="flex items-center gap-2 cursor-pointer"
            >
              <FileText className="h-4 w-4" />
              <span>{t('chat:export.export_docx') || 'Export DOCX'}</span>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>

        <Button
          variant="outline"
          size="sm"
          onClick={() => openTaskTimingPanel(selectedTaskDetail.id)}
          data-testid="task-timing-menu-action"
          className="flex items-center gap-1 h-8 pl-2 pr-3 rounded-[7px] text-sm"
        >
          <Timer className="h-3.5 w-3.5" />
          {t('tasks:timing.action')}
        </Button>

        <Button
          variant="outline"
          size="sm"
          onClick={() => {
            const feedbackUrl = getRuntimeConfigSync().feedbackUrl
            window.open(feedbackUrl, '_blank')
          }}
          className="flex items-center gap-1 h-8 pl-2 pr-3 rounded-[7px] text-sm"
        >
          <MessageSquare className="h-3.5 w-3.5" />
          {t('common:navigation.feedback')}
        </Button>
      </div>
    )
  }, [
    selectedTaskDetail?.id,
    selectedTaskDetail?.is_group_chat,
    selectedTaskDetail?.team?.agent_type,
    selectedTaskDetail?.preserve_executor,
    selectedTaskDetail?.task_type,
    messages.length,
    isSharing,
    isMobile,
    handleShareTask,
    handleExportPdf,
    handleExportDocx,
    t,
    hideGroupChatOptions,
  ])

  // Pass share button to parent for rendering in TopNavigation
  useEffect(() => {
    if (onShareButtonRender) {
      onShareButtonRender(shareButton)
    }
    return () => onShareButtonRender?.(null)
  }, [onShareButtonRender, shareButton])

  // Convert DisplayMessage to Message format for MessageBubble
  const convertToMessage = useCallback(
    (msg: DisplayMessage): Message => {
      // For AI messages, check if there's an applied correction to use instead
      const appliedContent =
        msg.subtaskId && msg.result?.termination_reason !== CONNECTOR_AUTH_REQUIRED
          ? appliedCorrections.get(msg.subtaskId)
          : undefined
      const content = msg.type === 'ai' ? '${$$}$' + (appliedContent || msg.content) : msg.content

      return {
        type: msg.type,
        content,
        timestamp: msg.timestamp,
        botName: msg.botName,
        subtaskStatus: msg.subtaskStatus,
        subtaskId: msg.subtaskId,
        attachments: msg.attachments,
        contexts: msg.contexts, // Add contexts for unified context system
        senderUserName: msg.senderUserName,
        senderUserId: msg.senderUserId,
        shouldShowSender: msg.shouldShowSender,
        thinking: msg.thinking as Message['thinking'],
        result: msg.result, // Include result with shell_type for component selection
        sources: msg.sources, // Include sources for RAG knowledge base citations
        recoveredContent: msg.recoveredContent,
        isRecovered: msg.isRecovered,
        isIncomplete: msg.isIncomplete,
        status: msg.status,
        error: msg.error,
        reasoningContent: msg.reasoningContent, // DeepSeek R1 reasoning content
        isReasoningStreaming: msg.isReasoningStreaming,
      }
    },
    [appliedCorrections]
  )

  // Convert messages to ForwardableMessage format for the forward dialog
  // Handle forward button click from MessageBubble
  const handleForwardClick = useCallback((subtaskId: number) => {
    setForwardInitialSubtaskId(subtaskId)
    setIsForwardDialogOpen(true)
  }, [])

  const handleSaveToKnowledge = useCallback(
    (messageIndex: number, content: string) => {
      setSaveKnowledgeDraft({
        title: deriveSaveToKnowledgeTitle(
          messages,
          messageIndex,
          t('chat:saveToKnowledge.fallbackTitle')
        ),
        content,
      })
    },
    [messages, t]
  )

  const handleKnowledgeDocumentCreated = useCallback(
    (document: KnowledgeDocument, knowledgeBase: KnowledgeBaseWithGroupInfo) => {
      const viewTarget = { document, knowledgeBase }
      toast({
        title: t('chat:saveToKnowledge.successTitle'),
        description: t('chat:saveToKnowledge.successDescription', {
          name: knowledgeBase.name,
        }),
        action: (
          <ToastAction
            altText={t('chat:saveToKnowledge.viewDocument')}
            onClick={() => setKnowledgeDocumentToView(viewTarget)}
            data-testid="save-to-knowledge-view-document-button"
          >
            {t('chat:saveToKnowledge.viewDocument')}
          </ToastAction>
        ),
      })
    },
    [t, toast]
  )

  // Handle ask_user_question form submission - send the pre-formatted message as a new conversation
  // AskUserForm already formats the message with question text and option labels
  const handleAskUserSubmit = useCallback(
    (_toolUseId: string, formattedMessage: string, answer: InteractiveFormAnswerPayload) => {
      if (!onSendMessage) return
      onSendMessage(formattedMessage, {
        interactiveFormAnswer: {
          ...answer,
          message: formattedMessage,
        },
      })
    },
    [onSendMessage]
  )

  // Pre-compute the last AI message subtaskId to avoid O(n²) complexity in render loop
  const lastAiMessageSubtaskId = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].type === 'ai') {
        return messages[i].subtaskId
      }
    }
    return null
  }, [messages])

  const isSyncingMessages =
    messages.length === 0 &&
    (taskState?.phase === 'waiting_socket' ||
      taskState?.phase === 'joining' ||
      taskState?.phase === 'syncing')

  const showRuntimeWatermark =
    taskState !== null &&
    !isSyncingMessages &&
    (messages.length === 0 || taskState.phase === 'error')

  return (
    <div
      className="relative min-h-0 flex-1 w-full max-w-3xl mx-auto flex flex-col"
      data-chat-container="true"
      translate="no"
    >
      <TaskRuntimeGlyph taskState={taskState} visible={showRuntimeWatermark} />

      {/* Messages Area */}
      {(messages.length > 0 ||
        streamingSubtaskIds.length > 0 ||
        selectedTaskDetail?.id ||
        hasMessagesFromParent) && (
        <div
          className="relative z-10 flex-1 space-y-8 messages-container"
          data-testid="messages-container"
        >
          {isSyncingMessages && <MessageLoadingStage />}
          {messages.map((msg, index) => {
            const messageKey = msg.subtaskId
              ? `${msg.type}-${msg.subtaskId}`
              : `msg-${index}-${msg.timestamp}`

            // Data attribute for scrollbar markers to identify user messages
            const messageDataAttrs = {
              'data-message-type': msg.type,
              'data-message-index': index,
            }

            // Determine if this is the current user's message (for group chat alignment)
            const isCurrentUserMessage =
              msg.type === 'user' ? (isGroupChat ? msg.senderUserId === user?.id : true) : false

            // Calculate if this is the last AI message (for regenerate button)
            const isLastAiMessage = msg.type === 'ai' && msg.subtaskId === lastAiMessageSubtaskId

            // Check if this AI message has a correction result
            const hasCorrectionResult =
              msg.type === 'ai' &&
              msg.subtaskId !== undefined &&
              correctionResults.has(msg.subtaskId)
            const isCorrecting =
              msg.type === 'ai' &&
              msg.subtaskId !== undefined &&
              correctionLoading.has(msg.subtaskId)
            const correctionResult = msg.subtaskId
              ? correctionResults.get(msg.subtaskId)
              : undefined

            // Use StreamingMessageBubble for streaming AI messages
            if (msg.type === 'ai' && msg.status === 'streaming') {
              return (
                <div key={messageKey} {...messageDataAttrs}>
                  <StreamingMessageBubble
                    message={msg}
                    selectedTaskDetail={selectedTaskDetail}
                    selectedTeam={selectedTeam}
                    selectedRepo={selectedRepo}
                    selectedBranch={selectedBranch}
                    theme={theme as 'light' | 'dark'}
                    t={t}
                    onSendMessage={onSendMessage}
                    onAskUserSubmit={handleAskUserSubmit}
                    index={index}
                    isGroupChat={isGroupChat}
                    isPendingConfirmation={isPendingConfirmation}
                    onUseAsReference={onUseAsReference}
                    waitingMessage={waitingMessage}
                  />
                </div>
              )
            }

            // For AI messages with correction mode enabled, render side by side
            if (
              msg.type === 'ai' &&
              enableCorrectionMode &&
              msg.result?.termination_reason !== CONNECTOR_AUTH_REQUIRED &&
              (hasCorrectionResult || isCorrecting)
            ) {
              // Find the corresponding user message (previous message)
              const userMsg = index > 0 ? messages[index - 1] : null
              const originalQuestion = userMsg?.content || ''

              return (
                <div
                  key={messageKey}
                  {...messageDataAttrs}
                  className="grid grid-cols-1 lg:grid-cols-2 gap-4"
                >
                  <MessageBubble
                    msg={convertToMessage(msg)}
                    index={index}
                    selectedTaskDetail={selectedTaskDetail}
                    selectedTeam={selectedTeam}
                    selectedRepo={selectedRepo}
                    selectedBranch={selectedBranch}
                    theme={theme as 'light' | 'dark'}
                    t={t}
                    onSendMessage={onSendMessage}
                    onAskUserSubmit={handleAskUserSubmit}
                    isCurrentUserMessage={isCurrentUserMessage}
                    isGroupChat={isGroupChat}
                    isPendingConfirmation={isPendingConfirmation}
                    onUseAsReference={onUseAsReference}
                    onReEdit={onReEdit}
                    waitingMessage={waitingMessage}
                    taskType={selectedTaskDetail?.task_type}
                    onSaveToKnowledge={
                      user ? content => handleSaveToKnowledge(index, content) : undefined
                    }
                  />
                  <div className="flex flex-col gap-2">
                    {/* Show progress indicator when correction is in progress */}
                    {isCorrecting && msg.subtaskId && correctionProgress.has(msg.subtaskId) && (
                      <CorrectionProgressIndicator
                        stage={correctionProgress.get(msg.subtaskId)!.stage}
                        toolName={correctionProgress.get(msg.subtaskId)!.toolName}
                        streamingContent={correctionStreamingContent.get(msg.subtaskId)}
                      />
                    )}
                    <CorrectionResultPanel
                      result={
                        correctionResult || {
                          message_id: 0,
                          scores: { accuracy: 0, logic: 0, completeness: 0 },
                          corrections: [],
                          summary: '',
                          improved_answer: '',
                          is_correct: false,
                        }
                      }
                      isLoading={isCorrecting}
                      onRetry={
                        msg.subtaskId && originalQuestion && msg.content
                          ? () =>
                              handleRetryCorrection(msg.subtaskId!, originalQuestion, msg.content)
                          : undefined
                      }
                      subtaskId={msg.subtaskId}
                      onApply={(improvedAnswer: string) => {
                        // Update the local state to immediately show the improved answer
                        if (msg.subtaskId) {
                          setAppliedCorrections(prev =>
                            new Map(prev).set(msg.subtaskId!, improvedAnswer)
                          )
                        }
                      }}
                    />
                  </div>
                </div>
              )
            }

            // Use regular MessageBubble for other messages
            return (
              <div key={messageKey} {...messageDataAttrs}>
                <MessageBubble
                  msg={convertToMessage(msg)}
                  index={index}
                  selectedTaskDetail={selectedTaskDetail}
                  selectedTeam={selectedTeam}
                  selectedRepo={selectedRepo}
                  selectedBranch={selectedBranch}
                  theme={theme as 'light' | 'dark'}
                  t={t}
                  onSendMessage={onSendMessage}
                  onAskUserSubmit={handleAskUserSubmit}
                  isCurrentUserMessage={isCurrentUserMessage}
                  onRetry={onRetry}
                  onRetryWithModel={onRetryWithModel}
                  isGroupChat={isGroupChat}
                  isPendingConfirmation={isPendingConfirmation}
                  isEditing={msg.subtaskId ? editingMessageId === String(msg.subtaskId) : false}
                  onEdit={msg.inherited ? undefined : handleEditMessage}
                  onEditSave={handleEditSave}
                  onEditCancel={handleEditCancel}
                  mentionTasks={mentionTasks}
                  currentTaskId={currentTaskId}
                  enableTaskMentions={enableTaskMentions}
                  isLastAiMessage={isLastAiMessage}
                  onRegenerate={!isGroupChat && !msg.inherited ? handleRegenerate : undefined}
                  onContinueConnectorRequest={
                    msg === lastMessage &&
                    taskId &&
                    blockedSubtaskId &&
                    selectedModel &&
                    onSendMessageWithModel
                      ? continueConnectorRequest
                      : undefined
                  }
                  isRegenerating={isRegenerating}
                  onUseAsReference={onUseAsReference}
                  onReEdit={onReEdit}
                  waitingMessage={waitingMessage}
                  taskType={selectedTaskDetail?.task_type}
                  onForwardClick={handleForwardClick}
                  onSaveToKnowledge={
                    user ? content => handleSaveToKnowledge(index, content) : undefined
                  }
                />
              </div>
            )
          })}
        </div>
      )}

      {/* Task Share Modal */}
      <TaskShareModal
        visible={showShareModal}
        onClose={() => setShowShareModal(false)}
        taskTitle={selectedTaskDetail?.title || 'Untitled Task'}
        shareUrl={shareUrl}
      />

      {/* Export Select Modal */}
      {preparedExport && selectedTaskDetail?.id === preparedExport.taskId && (
        <ExportSelectModal
          open
          onClose={() => setPreparedExport(null)}
          messages={preparedExport.messages}
          hasOlderHistory={preparedExport.hasOlderHistory}
          taskId={preparedExport.taskId}
          taskName={
            selectedTaskDetail?.title || selectedTaskDetail?.prompt?.slice(0, 50) || 'Chat Export'
          }
          exportFormat={preparedExport.format}
        />
      )}

      {saveKnowledgeDraft && (
        <SaveToKnowledgeDialog
          open={true}
          onOpenChange={open => {
            if (!open) setSaveKnowledgeDraft(null)
          }}
          initialTitle={saveKnowledgeDraft.title}
          initialContent={saveKnowledgeDraft.content}
          defaultKnowledgeBaseId={defaultSaveKnowledgeBaseId}
          onCreated={handleKnowledgeDocumentCreated}
        />
      )}

      {knowledgeDocumentToView && (
        <DocumentDetailDialog
          open={true}
          onOpenChange={open => {
            if (!open) setKnowledgeDocumentToView(null)
          }}
          document={knowledgeDocumentToView.document}
          knowledgeBaseId={knowledgeDocumentToView.knowledgeBase.id}
          kbType={documentViewOf(knowledgeDocumentToView.knowledgeBase.kb_type) ?? undefined}
          canEdit={true}
          knowledgeBaseName={knowledgeDocumentToView.knowledgeBase.name}
          knowledgeBaseNamespace={knowledgeDocumentToView.knowledgeBase.namespace}
          isOrganization={knowledgeDocumentToView.knowledgeBase.group_type === 'organization'}
          allowDownload={documentProtection.original_download_allowed}
          watermarkText={documentProtection.watermark_text}
        />
      )}

      {/* Group Chat Members Panel */}
      {selectedTaskDetail?.id && user?.id && (
        <TaskMembersPanel
          open={showMembersPanel}
          onClose={() => setShowMembersPanel(false)}
          taskId={selectedTaskDetail.id}
          taskTitle={selectedTaskDetail.title || selectedTaskDetail.prompt || 'Untitled Task'}
          currentUserId={user.id}
          onLeave={handleLeaveGroupChat}
          onMembersChanged={handleMembersChanged}
        />
      )}

      {/* Send Message to Collaboration */}
      {selectedTaskDetail?.id && (
        <SendToCollaborationDialog
          taskId={selectedTaskDetail.id}
          subtaskIds={forwardInitialSubtaskId ? [forwardInitialSubtaskId] : undefined}
          open={isForwardDialogOpen}
          onOpenChange={setIsForwardDialogOpen}
        />
      )}
    </div>
  )
}

export default React.memo(MessagesArea)
