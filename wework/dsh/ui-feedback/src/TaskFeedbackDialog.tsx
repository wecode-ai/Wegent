import { FeedbackChannelStatus } from './FeedbackChannelStatus'
import {
  feedbackApi,
  type FeedbackDestination,
  type FeedbackReceipt,
  type FeedbackResult,
} from './feedbackApi'
import { openFeedbackRepairChat } from './openFeedbackRepairChat'
import { invokeDesktopHost } from '@/api/dsh/desktopHost'
import { getComposerDiagnosticsSnapshot } from '@/components/chat/composer/composerDiagnostics'
import { useTranslation } from '@/hooks/useTranslation'
import { cn } from '@/lib/utils'
import { track } from '@/telemetry/client'
import {
  getNetworkDiagnosticsSnapshot,
  getRuntimeErrorDiagnosticsSnapshot,
} from '@/lib/feedbackDiagnostics'
import type {
  FeedbackRemoteDevice,
  FeedbackRemoteRuntimeProvider,
} from '@/components/layout/activePaneDiagnostics'
import { Checkbox } from '@wegent/collaboration/controls/Checkbox'
import { DialogSurface } from '@wegent/collaboration/controls/DialogSurface'
import { SelectField } from '@wegent/collaboration/controls/SelectField'
import { Textarea as ControlTextarea } from '@wegent/collaboration/controls/Textarea'
import { TextField as ControlInput } from '@wegent/collaboration/controls/TextField'
import { getConversationDiagnosticsSnapshot } from '@wegent/collaboration/conversation/conversationDiagnostics'
import { useFocusRequest } from '@wegent/collaboration/dom-events'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import {
  Check,
  ChevronRight,
  Cloud,
  Eye,
  FileArchive,
  FileText,
  Image as ImageIcon,
  ListChecks,
  Loader2,
  Monitor,
  Paperclip,
  ScrollText,
  Send,
  ShieldAlert,
  X,
} from 'lucide-react'
import type { ClipboardEvent } from 'react'
import { useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  FeedbackPreviewList,
  type FeedbackCategory,
  type FeedbackPreviewResult,
  type FeedbackPreviewSection,
} from './FeedbackPreviewList'

interface FeedbackSelection {
  runtimeLogs: boolean
  taskInfo: boolean
  screenshot: boolean
  systemInfo: boolean
}

interface FeedbackExportResult {
  reportId: string
  path: string
}

interface FeedbackAttachment {
  name: string
  mimeType: string
  dataBase64: string
}

interface TaskFeedbackDialogProps {
  open: boolean
  hasActiveTask: boolean
  activeDeviceId?: string | null
  remoteDevices?: FeedbackRemoteDevice[]
  tailRemoteDeviceLogs?: FeedbackRemoteRuntimeProvider['tailDeviceLogs']
  getTaskContext: () => Promise<Record<string, unknown>>
  conversationReference?: string
  onClose: () => void
}

type DialogPhase = 'choose' | 'configure' | 'preview' | 'done'

interface FeedbackOptionGroup {
  label: string
  description: string
  sensitive: boolean
  icon: typeof FileText
  options: readonly {
    key: keyof FeedbackSelection
    label: string
    description: string
    taskScoped: boolean
  }[]
}

const noSelection: FeedbackSelection = {
  runtimeLogs: false,
  taskInfo: false,
  screenshot: false,
  systemInfo: false,
}

const defaultSelection: FeedbackSelection = {
  ...noSelection,
  runtimeLogs: true,
  systemInfo: true,
}

const actionClassName =
  'min-w-0 gap-1 whitespace-normal rounded-lg px-2 leading-tight [overflow-wrap:anywhere] max-[480px]:min-h-12 max-[480px]:px-1 md:min-h-9'
const MAX_ATTACHMENT_COUNT = 20
const MAX_ATTACHMENT_TOTAL_BYTES = 100 * 1024 * 1024

export function TaskFeedbackDialog({
  open,
  hasActiveTask,
  activeDeviceId,
  remoteDevices,
  tailRemoteDeviceLogs,
  getTaskContext,
  conversationReference,
  onClose,
}: TaskFeedbackDialogProps) {
  if (!open) return null
  return (
    <TaskFeedbackDialogContent
      hasActiveTask={hasActiveTask}
      activeDeviceId={activeDeviceId}
      remoteDevices={remoteDevices}
      tailRemoteDeviceLogs={tailRemoteDeviceLogs}
      getTaskContext={getTaskContext}
      conversationReference={conversationReference}
      onClose={onClose}
    />
  )
}

const LOCAL_ONLY_REMOTE_DEVICE = '__local_only__'
const REMOTE_LOG_TAIL_MAX_BYTES = 512 * 1024
const REMOTE_LOG_TAIL_TIMEOUT_MS = 6000
const MAX_REMOTE_METADATA_CHARS = 256
const MAX_REMOTE_WARNING_CHARS = 1024

function truncateFeedbackMeta(value: string | null | undefined, maxChars: number): string | null {
  if (value == null) return null
  return value.length > maxChars ? `${value.slice(0, Math.max(0, maxChars - 1))}…` : value
}

function matchRemoteDevice(
  remoteDevices: FeedbackRemoteDevice[],
  candidateId: string | null | undefined
): FeedbackRemoteDevice | undefined {
  if (!candidateId) return undefined
  return remoteDevices.find(
    device => device.deviceId === candidateId || device.aliases?.includes(candidateId)
  )
}

function TaskFeedbackDialogContent({
  hasActiveTask,
  activeDeviceId = null,
  remoteDevices = [],
  tailRemoteDeviceLogs,
  getTaskContext,
  conversationReference,
  onClose,
}: Omit<TaskFeedbackDialogProps, 'open'>) {
  const { t, i18n } = useTranslation('common')
  const [selection, setSelection] = useState<FeedbackSelection>(defaultSelection)
  const [selectedRemoteDeviceId, setSelectedRemoteDeviceId] = useState<string>(
    () => matchRemoteDevice(remoteDevices, activeDeviceId)?.deviceId ?? LOCAL_ONLY_REMOTE_DEVICE
  )
  const [note, setNote] = useState('')
  const [attachments, setAttachments] = useState<File[]>([])
  const [pendingAction, setPendingAction] = useState<'preview' | 'export' | 'submit' | null>(null)
  const busy = pendingAction !== null
  const [openingRepairChat, setOpeningRepairChat] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [phase, setPhase] = useState<DialogPhase>('choose')
  const [preview, setPreview] = useState<FeedbackPreviewResult | null>(null)
  const [result, setResult] = useState<FeedbackExportResult | null>(null)
  const [submitted, setSubmitted] = useState<FeedbackReceipt | null>(null)
  const [destination, setDestination] = useState<FeedbackDestination | null>(null)
  const [outcome, setOutcome] = useState<FeedbackResult | null>(null)
  const isManual = phase === 'configure' || phase === 'preview'
  const canSubmit =
    destination?.state === 'configured' &&
    !(outcome?.state === 'partial' && outcome.attachment_error !== 'failed')
  const exportOnly = destination !== null && !canSubmit
  const checkVersion = useRef(0)
  const checkDestination = async () => {
    const version = ++checkVersion.current
    setDestination(null)
    setError(null)
    const next = await feedbackApi
      .destination()
      .catch((): FeedbackDestination => ({ state: 'failed', reason: 'unavailable' }))
    if (version === checkVersion.current) setDestination(next)
  }
  const [expandedCategory, setExpandedCategory] = useState<FeedbackCategory | null>(null)
  const [expandedEntry, setExpandedEntry] = useState<string | null>(null)
  const attachmentInputRef = useRef<HTMLInputElement>(null)
  const noteRef = useRef<HTMLTextAreaElement>(null)
  const titleRef = useRef<HTMLHeadingElement>(null)
  const repairButtonRef = useRef<HTMLButtonElement>(null)
  const hasProblem = note.trim() !== ''

  useFocusRequest(titleRef, phase, { enabled: phase === 'preview' })
  useFocusRequest(noteRef, phase, { enabled: phase === 'configure' })
  useFocusRequest(repairButtonRef, phase, { enabled: phase === 'choose' })

  const addAttachments = (incoming: File[]) => {
    setError(null)
    const existing = new Set(
      attachments.map(file => `${file.name}:${file.size}:${file.lastModified}`)
    )
    const unique = incoming.filter(
      file => !existing.has(`${file.name}:${file.size}:${file.lastModified}`)
    )
    const next = [...attachments, ...unique]
    if (next.length > MAX_ATTACHMENT_COUNT) {
      setError(
        t('workbench.feedback_attachment_count_limit', {
          count: MAX_ATTACHMENT_COUNT,
        })
      )
      return
    }
    const totalBytes = next.reduce((sum, file) => sum + file.size, 0)
    if (totalBytes > MAX_ATTACHMENT_TOTAL_BYTES) {
      setError(t('workbench.feedback_attachment_size_limit'))
      return
    }
    setAttachments(next)
  }

  const handleNotePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(event.clipboardData.files)
    if (files.length === 0) return
    event.preventDefault()
    addAttachments(files)
  }

  const discardPreview = async () => {
    if (!preview) return
    try {
      await invokeDesktopHost('feedback.discardBundle', {
        decision: { stagingId: preview.stagingId },
      })
    } catch {
      // Staging cleanup is best-effort; the OS cache eventually reclaims it.
    }
  }

  const handleClose = () => {
    if (openingRepairChat) return
    if (phase === 'preview') void discardPreview()
    onClose()
  }

  const openRepairChat = async () => {
    setOpeningRepairChat(true)
    setError(null)
    try {
      if (
        await openFeedbackRepairChat(t('workbench.feedback_repair_prompt'), conversationReference)
      ) {
        onClose()
        return
      }
      setError(t('workbench.feedback_repair_unavailable'))
    } catch {
      setError(t('workbench.feedback_repair_unavailable'))
    } finally {
      setOpeningRepairChat(false)
    }
  }

  const buildPreview = async () => {
    setPendingAction('preview')
    setError(null)
    try {
      // A checked category whose content turns out to be missing is skipped
      // by the backend instead of failing the whole export.
      const fetchRemoteLogs = async () => {
        if (
          !selection.runtimeLogs ||
          selectedRemoteDeviceId === LOCAL_ONLY_REMOTE_DEVICE ||
          !tailRemoteDeviceLogs
        ) {
          return []
        }
        const selectedDevice = matchRemoteDevice(remoteDevices, selectedRemoteDeviceId)
        const targetDeviceId = selectedDevice?.deviceId ?? selectedRemoteDeviceId
        const deadlineAt = Date.now() + REMOTE_LOG_TAIL_TIMEOUT_MS
        let timeoutHandle: ReturnType<typeof setTimeout> | null = null
        try {
          const remainingTimeoutMs = Math.max(1000, deadlineAt - Date.now())
          const remoteResult = await Promise.race([
            tailRemoteDeviceLogs(targetDeviceId, {
              maxBytes: REMOTE_LOG_TAIL_MAX_BYTES,
              timeoutMs: remainingTimeoutMs,
            }),
            new Promise<never>((_resolve, reject) => {
              timeoutHandle = setTimeout(
                () => reject(new Error('Timed out waiting for remote device logs')),
                remainingTimeoutMs
              )
            }),
          ])
          return [
            {
              deviceId:
                truncateFeedbackMeta(
                  remoteResult.deviceId || targetDeviceId,
                  MAX_REMOTE_METADATA_CHARS
                ) ?? targetDeviceId,
              deviceName: truncateFeedbackMeta(selectedDevice?.name, MAX_REMOTE_METADATA_CHARS),
              executorVersion: truncateFeedbackMeta(
                remoteResult.executorVersion ?? selectedDevice?.executorVersion,
                MAX_REMOTE_METADATA_CHARS
              ),
              os: truncateFeedbackMeta(remoteResult.os, MAX_REMOTE_METADATA_CHARS),
              arch: truncateFeedbackMeta(remoteResult.arch, MAX_REMOTE_METADATA_CHARS),
              logs: remoteResult.logs,
              warning: null,
            },
          ]
        } catch (remoteError) {
          const rawWarning =
            remoteError instanceof Error
              ? remoteError.message
              : String(remoteError || 'Remote device logs unavailable')
          return [
            {
              deviceId:
                truncateFeedbackMeta(targetDeviceId, MAX_REMOTE_METADATA_CHARS) ?? targetDeviceId,
              deviceName: truncateFeedbackMeta(selectedDevice?.name, MAX_REMOTE_METADATA_CHARS),
              executorVersion: truncateFeedbackMeta(
                selectedDevice?.executorVersion,
                MAX_REMOTE_METADATA_CHARS
              ),
              os: null,
              arch: null,
              logs: [],
              warning: truncateFeedbackMeta(rawWarning, MAX_REMOTE_WARNING_CHARS),
            },
          ]
        } finally {
          if (timeoutHandle !== null) clearTimeout(timeoutHandle)
        }
      }
      const [taskContext, remoteDeviceLogs, preparedAttachments] = await Promise.all([
        selection.taskInfo ? getTaskContext().catch(() => null) : null,
        fetchRemoteLogs(),
        Promise.all(
          attachments.map(async attachment => {
            try {
              return await serializeAttachment(attachment)
            } catch {
              throw new Error(
                t('workbench.feedback_attachment_read_failed', { name: attachment.name })
              )
            }
          })
        ),
      ])
      const prepared = await invokeDesktopHost<FeedbackPreviewResult>('feedback.previewBundle', {
        request: {
          includeRuntimeLogs: selection.runtimeLogs,
          includeTaskInfo: selection.taskInfo,
          includeScreenshot: selection.screenshot,
          includeSystemInfo: selection.systemInfo,
          note,
          taskContext,
          composerDiagnostics: selection.runtimeLogs ? getComposerDiagnosticsSnapshot() : null,
          conversationDiagnostics: selection.runtimeLogs
            ? getConversationDiagnosticsSnapshot()
            : null,
          networkDiagnostics: selection.runtimeLogs ? getNetworkDiagnosticsSnapshot() : null,
          runtimeErrorDiagnostics: selection.runtimeLogs
            ? getRuntimeErrorDiagnosticsSnapshot()
            : null,
          ...(remoteDeviceLogs.length > 0 ? { remoteDeviceLogs } : {}),
          attachments: preparedAttachments,
        },
      })
      setPreview(prepared)
      setPhase('preview')
    } catch (caughtError) {
      setError(
        caughtError instanceof Error
          ? caughtError.message
          : String(caughtError || t('workbench.feedback_export_failed'))
      )
    } finally {
      setPendingAction(null)
    }
  }

  const confirmExport = async () => {
    if (!preview) return
    setPendingAction('export')
    setError(null)
    try {
      const exported = await invokeDesktopHost<FeedbackExportResult>('feedback.confirmBundle', {
        decision: { stagingId: preview.stagingId },
      })
      setResult(exported)
      setPhase('done')
    } catch (caughtError) {
      setError(
        caughtError instanceof Error
          ? caughtError.message
          : String(caughtError || t('workbench.feedback_export_failed'))
      )
    } finally {
      setPendingAction(null)
    }
  }

  const submitFeedback = async () => {
    if (!preview || destination?.state !== 'configured') return
    const target = { projectId: destination.project_id, destinationId: destination.destination_id }
    const checking = outcome?.state === 'unknown'
    setPendingAction('submit')
    setError(null)
    try {
      const response = checking
        ? await feedbackApi.lookup(target, preview.reportId)
        : await feedbackApi.submit(target, preview.stagingId, note)
      if (response.state === 'failed') {
        track('operation_failed', { operation: 'feedback' })
        const { reason } = response
        if (!outcome && ['changed', 'login', 'forbidden', 'unavailable'].includes(reason)) {
          setDestination(response)
        } else {
          setError(t('workbench.feedback_error_' + reason))
        }
        return
      }
      if (response.state !== 'submitted') {
        setOutcome(response)
        return
      }
      if (checking) void discardPreview()
      setSubmitted(response)
      setPhase('done')
      const attachmentCount = attachments.length
      track('feedback_submitted', {
        attachment_count:
          attachmentCount === 0
            ? '0'
            : attachmentCount === 1
              ? '1'
              : attachmentCount <= 5
                ? '2-5'
                : '6+',
      })
    } catch {
      track('operation_failed', { operation: 'feedback' })
      setOutcome({ state: 'unknown', report_id: preview.reportId })
    } finally {
      setPendingAction(null)
    }
  }

  const backToConfigure = () => {
    void discardPreview()
    setPreview(null)
    setOutcome(null)
    setError(null)
    setExpandedCategory(null)
    setExpandedEntry(null)
    setPhase('configure')
  }

  const optionGroups: FeedbackOptionGroup[] = [
    {
      label: t('workbench.feedback_group_standard'),
      description: t('workbench.feedback_group_standard_description'),
      sensitive: false,
      icon: ListChecks,
      options: [
        {
          key: 'runtimeLogs',
          label: t('workbench.feedback_runtime_logs'),
          description: t('workbench.feedback_runtime_logs_description'),
          taskScoped: false,
        },
        {
          key: 'systemInfo',
          label: t('workbench.feedback_system_info'),
          description: t('workbench.feedback_system_info_description'),
          taskScoped: false,
        },
      ],
    },
    {
      label: t('workbench.feedback_group_full_task'),
      description: t('workbench.feedback_group_full_task_description'),
      sensitive: true,
      icon: ShieldAlert,
      options: [
        {
          key: 'taskInfo',
          label: t('workbench.feedback_task_info'),
          description: t('workbench.feedback_task_info_description'),
          taskScoped: true,
        },
        {
          key: 'screenshot',
          label: t('workbench.feedback_screenshot'),
          description: t('workbench.feedback_screenshot_description'),
          taskScoped: true,
        },
      ],
    },
  ]

  const categoryOrder: {
    key: FeedbackCategory
    label: string
    description: string
    section: FeedbackPreviewSection
    icon: typeof FileText
  }[] = [
    {
      key: 'report',
      label: t('workbench.feedback_category_report'),
      description: t('workbench.feedback_category_report_description'),
      section: 'user',
      icon: ListChecks,
    },
    {
      key: 'attachments',
      label: t('workbench.feedback_attachments'),
      description: t('workbench.feedback_attachments_preview_description'),
      section: 'user',
      icon: Paperclip,
    },
    {
      key: 'logs',
      label: t('workbench.feedback_runtime_logs'),
      description: t('workbench.feedback_runtime_logs_description'),
      section: 'standard',
      icon: ScrollText,
    },
    {
      key: 'system',
      label: t('workbench.feedback_system_info'),
      description: t('workbench.feedback_system_info_description'),
      section: 'standard',
      icon: Monitor,
    },
    {
      key: 'task',
      label: t('workbench.feedback_task_info'),
      description: t('workbench.feedback_task_info_preview_description'),
      section: 'full',
      icon: FileText,
    },
    {
      key: 'screenshot',
      label: t('workbench.feedback_screenshot'),
      description: t('workbench.feedback_screenshot_preview_description'),
      section: 'full',
      icon: ImageIcon,
    },
  ]

  const groupedPreview = preview
    ? categoryOrder
        .map(group => ({
          ...group,
          entries: preview.entries.filter(entry => entry.category === group.key),
        }))
        .filter(group => group.entries.length > 0)
    : []

  const skippedLabels = preview
    ? preview.skipped.map(category => {
        const labelKey = {
          runtimeLogs: 'workbench.feedback_runtime_logs',
          taskInfo: 'workbench.feedback_task_info',
          screenshot: 'workbench.feedback_screenshot',
          systemInfo: 'workbench.feedback_system_info',
        }[category]
        if (!labelKey) return category
        // Fall back to the raw category name when the locale entry is absent,
        // so the notice never renders an untranslated i18n key.
        const label = t(labelKey)
        return label === labelKey && labelKey !== i18n.t(labelKey) ? category : label
      })
    : []

  return createPortal(
    <div
      data-testid="task-feedback-dialog-overlay"
      data-feedback-screenshot={
        pendingAction === 'preview' && selection.screenshot ? 'pending' : undefined
      }
      aria-busy={busy}
      className="fixed inset-0 z-modal flex items-center justify-center bg-black/[0.13] px-4 transition-opacity duration-150 ease-in-out motion-reduce:transition-none"
    >
      <DialogSurface
        onClose={busy ? () => undefined : handleClose}
        render={
          <div
            aria-labelledby="task-feedback-dialog-title"
            className={cn(
              'flex max-h-[85dvh] w-full max-w-[min(520px,92vw)] flex-col rounded-[20px] bg-popover p-5 text-text-primary shadow-lg ring-[0.5px] ring-border',
              isManual && 'h-[660px]'
            )}
          />
        }
      >
        <div className="flex shrink-0 items-start justify-between gap-4">
          <div>
            <h2
              ref={titleRef}
              tabIndex={-1}
              id="task-feedback-dialog-title"
              className="heading-sm outline-none"
            >
              {phase === 'preview'
                ? t('workbench.feedback_preview')
                : t('workbench.feedback_title')}
            </h2>
            <p className="mt-1 text-sm text-text-secondary">
              {phase === 'choose'
                ? t('workbench.feedback_choose_description')
                : phase === 'preview'
                  ? t('workbench.feedback_preview_description')
                  : t('workbench.feedback_description')}
            </p>
          </div>
          <ControlButton
            variant="unstyled"
            type="button"
            data-testid="task-feedback-close-button"
            onClick={handleClose}
            disabled={busy || openingRepairChat}
            className="flex h-8 min-w-8 items-center justify-center rounded-md text-text-secondary hover:bg-muted"
            aria-label={t('workbench.close_dialog')}
          >
            <X className="h-4 w-4" />
          </ControlButton>
        </div>

        {phase === 'choose' ? (
          <div className="mt-4 min-h-0 divide-y divide-border overflow-y-auto">
            <ControlButton
              variant="unstyled"
              type="button"
              ref={repairButtonRef}
              data-testid="task-feedback-repair-button"
              onClick={() => void openRepairChat()}
              disabled={openingRepairChat}
              className="flex w-full items-center gap-3 rounded-md px-2 py-3 text-left hover:bg-muted"
            >
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-medium">
                  {t('workbench.feedback_repair_button')}
                </span>
                <span className="mt-0.5 block text-sm text-text-secondary">
                  {t('workbench.feedback_repair_description')}
                </span>
              </span>
              {openingRepairChat ? (
                <Loader2 className="h-4 w-4 shrink-0 animate-spin" aria-hidden />
              ) : (
                <ChevronRight className="h-4 w-4 shrink-0 text-text-secondary" aria-hidden />
              )}
            </ControlButton>
            <ControlButton
              variant="unstyled"
              type="button"
              data-testid="task-feedback-manual-button"
              onClick={() => {
                void checkDestination()
                setPhase('configure')
              }}
              disabled={openingRepairChat}
              className="flex w-full items-center gap-3 rounded-md px-2 py-3 text-left hover:bg-muted"
            >
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-medium">
                  {t('workbench.feedback_manual_button')}
                </span>
                <span className="mt-0.5 block text-sm text-text-secondary">
                  {t('workbench.feedback_description')}
                </span>
              </span>
              <ChevronRight className="h-4 w-4 shrink-0 text-text-secondary" aria-hidden />
            </ControlButton>
          </div>
        ) : phase === 'done' && submitted ? (
          <div data-testid="task-feedback-submitted" className="mt-6 shrink-0">
            <div className="flex items-center gap-2 text-sm font-medium">
              <Check className="h-4 w-4 text-success" />
              {t('workbench.feedback_submitted')}
            </div>
            <p className="mt-2 text-sm text-text-secondary">
              {t('workbench.feedback_board_item')}: {submitted.item_id}
            </p>
            <p className="mt-1 text-xs text-text-secondary">
              {t('workbench.feedback_report_id')}: {submitted.report_id}
            </p>
          </div>
        ) : phase === 'done' && result ? (
          <div className="mt-6 shrink-0">
            <div className="flex items-center gap-2 text-sm font-medium">
              <Check className="h-4 w-4 text-success" />
              {t('workbench.feedback_exported')}
            </div>
            <p className="mt-2 break-all text-xs text-text-secondary">{result.path}</p>
            <p className="mt-1 text-xs text-text-secondary">
              {t('workbench.feedback_report_id')}: {result.reportId}
            </p>
          </div>
        ) : phase === 'preview' && preview ? (
          <FeedbackPreviewList
            preview={preview}
            groupedPreview={groupedPreview}
            skippedLabels={skippedLabels}
            expandedCategory={expandedCategory}
            expandedEntry={expandedEntry}
            onToggleCategory={key => {
              setExpandedCategory(expandedCategory === key ? null : key)
              setExpandedEntry(null)
            }}
            onToggleEntry={path => setExpandedEntry(expandedEntry === path ? null : path)}
          />
        ) : (
          <>
            <div inert={busy} className="mt-5 min-h-0 flex-1 space-y-3 overflow-y-auto">
              <label className="block text-sm font-medium">
                {t('workbench.feedback_note')}
                <ControlTextarea
                  ref={noteRef}
                  data-testid="task-feedback-note"
                  value={note}
                  onChange={event => setNote(event.target.value)}
                  onPaste={handleNotePaste}
                  placeholder={t('workbench.feedback_note_placeholder')}
                  required
                  aria-required="true"
                  rows={5}
                  className="mt-2 w-full resize-none rounded-lg border border-border bg-background px-3 py-2 text-sm outline-none keyboard:focus:border-focus wework:keyboard:focus:border-blue-500"
                />
              </label>
              <div>
                <div className="flex items-center justify-between gap-3">
                  <p className="text-xs text-text-secondary">
                    {t('workbench.feedback_paste_attachments_hint')}
                  </p>
                  <ControlInput
                    ref={attachmentInputRef}
                    data-testid="task-feedback-attachment-input"
                    type="file"
                    multiple
                    className="hidden"
                    onChange={event => {
                      addAttachments(Array.from(event.target.files ?? []))
                      event.target.value = ''
                    }}
                  />
                  <ControlButton
                    variant="unstyled"
                    type="button"
                    data-testid="task-feedback-add-attachment-button"
                    onClick={() => attachmentInputRef.current?.click()}
                    className="inline-flex h-11 shrink-0 items-center gap-1.5 rounded-md px-2 text-sm font-medium hover:bg-muted md:h-8"
                  >
                    <Paperclip className="h-4 w-4" />
                    {t('workbench.feedback_add_attachment')}
                  </ControlButton>
                </div>
                {attachments.length > 0 ? (
                  <ul
                    data-testid="task-feedback-attachment-list"
                    className="mt-2 flex flex-wrap gap-2"
                  >
                    {attachments.map((file, index) => (
                      <li key={`${file.name}:${file.size}:${file.lastModified}`}>
                        <ControlButton
                          variant="unstyled"
                          type="button"
                          data-testid={`task-feedback-remove-attachment-${index}`}
                          onClick={() =>
                            setAttachments(current => current.filter(item => item !== file))
                          }
                          className="flex h-7 max-w-56 items-center gap-1.5 rounded-lg bg-muted px-2 text-xs text-text-secondary hover:text-text-primary"
                          aria-label={t('workbench.feedback_remove_attachment', {
                            name: file.name,
                          })}
                        >
                          <Paperclip className="h-3.5 w-3.5 shrink-0" />
                          <span className="truncate">{file.name}</span>
                          <X className="h-3 w-3 shrink-0" />
                        </ControlButton>
                      </li>
                    ))}
                  </ul>
                ) : null}
              </div>
              <div className="pt-1">
                <p className="text-sm font-medium">{t('workbench.feedback_optional_details')}</p>
                <p className="mt-1 text-xs text-text-secondary">
                  {t('workbench.feedback_optional_details_description')}
                </p>
              </div>
              {optionGroups.map(group => {
                const disabled = group.sensitive && !hasActiveTask
                const checked = !disabled && group.options.every(option => selection[option.key])
                const GroupIcon = group.icon
                return (
                  <div
                    key={group.label}
                    className={cn(
                      'rounded-lg border p-3',
                      group.sensitive
                        ? 'border-destructive/40 wework:border-red-500/40'
                        : 'border-border/60'
                    )}
                  >
                    <label
                      aria-disabled={disabled || undefined}
                      className={cn(
                        'flex items-center gap-3',
                        disabled ? 'cursor-not-allowed opacity-50' : 'cursor-pointer'
                      )}
                    >
                      <Checkbox
                        data-testid={`task-feedback-group-${group.sensitive ? 'full-task' : 'standard'}-checkbox`}
                        checked={checked}
                        disabled={disabled}
                        onCheckedChange={checked =>
                          setSelection(current => ({
                            ...current,
                            ...Object.fromEntries(
                              group.options.map(option => [option.key, checked === true])
                            ),
                          }))
                        }
                        className="h-4 w-4 shrink-0 accent-current"
                      />
                      <GroupIcon
                        className={cn(
                          'h-4 w-4 shrink-0',
                          group.sensitive
                            ? 'text-destructive wework:text-red-500'
                            : 'text-text-secondary'
                        )}
                      />
                      <span className="min-w-0 flex-1">
                        <span className="block text-sm font-medium">{group.label}</span>
                        <span
                          className={cn(
                            'block text-xs',
                            group.sensitive
                              ? 'text-destructive/80 wework:text-red-500/80'
                              : 'text-text-secondary'
                          )}
                        >
                          {disabled ? t('workbench.feedback_requires_task') : group.description}
                        </span>
                      </span>
                    </label>
                    <p className="mt-2 pl-7 text-xs text-text-secondary">
                      {group.options.map(option => option.label).join(' · ')}
                    </p>
                    {!group.sensitive && selection.runtimeLogs && remoteDevices.length > 0 ? (
                      <div className="mt-2.5 pl-7">
                        <SelectField
                          value={selectedRemoteDeviceId}
                          onChange={setSelectedRemoteDeviceId}
                          testId="task-feedback-remote-device-select"
                          accessibleLabel={t('workbench.feedback_remote_device_label')}
                          density="compact"
                          className="w-full"
                          options={[
                            {
                              value: LOCAL_ONLY_REMOTE_DEVICE,
                              label: t('workbench.feedback_remote_device_local_only'),
                              icon: (
                                <Monitor className="h-3.5 w-3.5 shrink-0 text-text-secondary" />
                              ),
                            },
                            ...remoteDevices.map(device => ({
                              value: device.deviceId,
                              label: device.name,
                              icon: <Cloud className="h-3.5 w-3.5 shrink-0 text-text-secondary" />,
                            })),
                          ]}
                        />
                      </div>
                    ) : null}
                  </div>
                )
              })}
            </div>
          </>
        )}

        <div className="max-h-[25dvh] shrink-0 overflow-y-auto [overflow-wrap:anywhere]">
          {isManual && (
            <FeedbackChannelStatus
              destination={destination}
              outcome={outcome}
              recheck={() => void checkDestination()}
              disabled={busy}
            />
          )}
          {error ? (
            <p
              role="alert"
              className="mt-3 text-xs text-destructive [overflow-wrap:anywhere] wework:text-red-500"
            >
              {error}
            </p>
          ) : null}
        </div>
        {isManual ? (
          <div
            className={cn(
              'mt-4 grid shrink-0 items-stretch gap-2',
              i18n.language.startsWith('zh')
                ? 'grid-cols-[minmax(max-content,1fr)_repeat(2,minmax(0,7rem))]'
                : 'grid-cols-[minmax(max-content,1fr)_repeat(2,minmax(0,11rem))]'
            )}
          >
            <ControlButton
              variant="ghost"
              size="sm"
              type="button"
              data-testid="task-feedback-back-button"
              onClick={event => {
                if (event.detail > 1) return
                if (phase === 'preview') {
                  backToConfigure()
                } else {
                  setError(null)
                  setPhase('choose')
                }
              }}
              disabled={busy}
              className="justify-self-start max-[480px]:px-1 md:min-h-9"
            >
              {t('workbench.feedback_back')}
            </ControlButton>
            {phase === 'configure' ? (
              <ControlButton
                variant="primary"
                size="sm"
                type="button"
                data-testid="task-feedback-export-button"
                disabled={!hasProblem || busy}
                onClick={() => void buildPreview()}
                className={cn(actionClassName, 'col-start-3')}
              >
                {busy ? (
                  <Loader2 className="animate-spin" />
                ) : (
                  <Eye className="max-[480px]:hidden" />
                )}
                {t('workbench.feedback_preview')}
              </ControlButton>
            ) : (
              <>
                <ControlButton
                  variant={exportOnly ? 'primary' : 'secondary'}
                  size="sm"
                  type="button"
                  data-testid="task-feedback-confirm-button"
                  disabled={busy}
                  onClick={event => {
                    if (event.detail <= 1) void confirmExport()
                  }}
                  className={cn(actionClassName, exportOnly ? 'col-start-3' : 'col-start-2')}
                >
                  {pendingAction === 'export' ? (
                    <Loader2 className="animate-spin" />
                  ) : (
                    <FileArchive className="max-[480px]:hidden" />
                  )}
                  {t('workbench.feedback_confirm_export')}
                </ControlButton>
                {canSubmit && (
                  <ControlButton
                    variant="primary"
                    size="sm"
                    type="button"
                    data-testid="task-feedback-submit-button"
                    data-outcome={outcome?.state}
                    disabled={busy}
                    onClick={event => {
                      // A double-click on Preview must not also send the report.
                      if (event.detail <= 1) void submitFeedback()
                    }}
                    className={cn(actionClassName, 'col-start-3')}
                  >
                    {pendingAction === 'submit' ? (
                      <Loader2 className="animate-spin" />
                    ) : (
                      <Send className="max-[480px]:hidden" />
                    )}
                    {outcome?.state === 'unknown'
                      ? t('workbench.feedback_lookup')
                      : outcome?.state === 'partial'
                        ? t('workbench.feedback_retry_attachment')
                        : t('workbench.feedback_submit')}
                  </ControlButton>
                )}
              </>
            )}
          </div>
        ) : (
          <div className="mt-4 flex shrink-0 justify-end">
            <ControlButton
              variant="ghost"
              size="sm"
              type="button"
              data-testid="task-feedback-cancel-button"
              onClick={handleClose}
              disabled={busy || openingRepairChat}
              className="md:min-h-9"
            >
              {phase === 'done' ? t('workbench.feedback_close') : t('workbench.cancel')}
            </ControlButton>
          </div>
        )}
      </DialogSurface>
    </div>,
    document.body
  )
}

function serializeAttachment(file: File): Promise<FeedbackAttachment> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read attachment'))
    reader.onload = () => {
      const result = reader.result
      if (typeof result !== 'string') {
        reject(new Error('Failed to read attachment'))
        return
      }
      const separator = result.indexOf(',')
      resolve({
        name: file.name,
        mimeType: file.type,
        dataBase64: separator >= 0 ? result.slice(separator + 1) : result,
      })
    }
    reader.readAsDataURL(file)
  })
}
