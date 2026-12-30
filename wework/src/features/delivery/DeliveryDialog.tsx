import { invokeDesktopHost } from '@/api/dsh/desktopHost'
import type { PaneTranscript } from '@/components/layout/workbenchPaneConversationPresentation'
import { readSelectedDeliveryFiles, type SelectedDeliveryFile } from '@/desktop/droppedFiles'
import type { LocalWorkItem } from '@/features/todo/todoModel'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import { useTranslation } from '@/hooks/useTranslation'
import { trackBusinessEvent } from '@/telemetry/businessEvents'
import type { DeliveryFailureStage } from '@/telemetry/events'
import type { Attachment, RuntimeTaskAddress } from '@/types/api'
import type { WorkbenchMessage } from '@/types/workbench'
import { Checkbox } from '@wegent/collaboration/controls/Checkbox'
import { DialogSurface } from '@wegent/collaboration/controls/DialogSurface'
import { TextField as ControlInput } from '@wegent/collaboration/controls/TextField'
import { Textarea as ControlTextarea } from '@wegent/collaboration/controls/Textarea'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { FileText, Folder, GitBranch, MessageSquare, Paperclip, Plus, X } from 'lucide-react'
import { useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { Tooltip } from '@/components/ui/tooltip'

interface DeliveryDialogProps {
  item: Omit<LocalWorkItem, 'projectId'>
  runtimeTask: RuntimeTaskAddress
  runtimeTaskTitle?: string | null
  transcript: PaneTranscript
  deliveryApi: NonNullable<WorkbenchServices['deliveryApi']>
  onCancel: () => void
  onDelivered: () => void
}

type ChatScope = 'conversation' | 'selected' | 'none'

function messagePreview(message: WorkbenchMessage): string {
  const value = 'content' in message ? message.content : ''
  if (typeof value === 'string' && value.trim()) return value.trim().slice(0, 120)
  return message.role === 'user' ? 'User message' : 'Assistant message'
}

function attachmentDeliveryKey(attachment: Attachment): string {
  const localPath = attachment.local_path?.trim()
  if (localPath) return `local:${localPath}`
  if (attachment.id > 0) return `remote:${attachment.id}`
  return `name:${attachment.filename}:${attachment.file_size}`
}

function uniqueDeliveryRelativePath(base: string, usedPaths: Set<string>): string {
  let candidate = base
  let suffix = 1
  const dot = base.lastIndexOf('.')
  const stem = dot > 0 ? base.slice(0, dot) : base
  const extension = dot > 0 ? base.slice(dot) : ''
  while (usedPaths.has(candidate)) {
    candidate = `${stem}-${suffix}${extension}`
    suffix += 1
  }
  return candidate
}

export function DeliveryDialog({
  item,
  runtimeTask,
  runtimeTaskTitle,
  transcript,
  deliveryApi,
  onCancel,
  onDelivered,
}: DeliveryDialogProps) {
  const { messages } = useSyncExternalStore(
    transcript.subscribe,
    transcript.getSnapshot,
    transcript.getSnapshot
  )
  const { t } = useTranslation('common')
  const [title, setTitle] = useState(item.title)
  const [markdown, setMarkdown] = useState('')
  const [chatScope, setChatScope] = useState<ChatScope>('selected')
  const [selectedMessages, setSelectedMessages] = useState<number[]>([])
  const [selectedAttachmentKeys, setSelectedAttachmentKeys] = useState<string[]>([])
  const [files, setFiles] = useState<SelectedDeliveryFile[]>([])
  const [submission, setSubmission] = useState<
    'preparing' | { done: number; total: number } | null
  >(null)
  const submitting = submission !== null
  const [error, setError] = useState<string | null>(null)
  const activeDialogRef = useRef<HTMLDivElement>(null)
  const selectedCount = chatScope === 'conversation' ? messages.length : selectedMessages.length
  const chatMessages = useMemo(
    () =>
      chatScope === 'conversation'
        ? messages
        : messages.filter((_, index) => selectedMessages.includes(index)),
    [chatScope, messages, selectedMessages]
  )
  const availableAttachments = useMemo(() => {
    const seen = new Set<string>()
    const options: Array<{ key: string; attachment: Attachment }> = []
    for (const message of messages) {
      for (const attachment of message.attachments ?? []) {
        const key = attachmentDeliveryKey(attachment)
        if (seen.has(key)) continue
        seen.add(key)
        options.push({ key, attachment })
      }
    }
    return options
  }, [messages])
  const selectedAttachments = availableAttachments.filter(option =>
    selectedAttachmentKeys.includes(option.key)
  )
  const localSelectedAttachments = selectedAttachments.filter(option =>
    Boolean(option.attachment.local_path?.trim())
  )
  const hasChatSelection =
    chatScope !== 'selected' || selectedMessages.length > 0 || messages.length === 0

  async function choosePaths(directory: boolean) {
    const selected = await invokeDesktopHost<{ canceled: boolean; filePaths: string[] }>(
      'dialog.open',
      {
        properties: [
          directory ? 'openDirectory' : 'openFile',
          ...(!directory ? ['multiSelections'] : []),
        ],
      }
    )
    const paths = selected.canceled ? [] : selected.filePaths
    if (paths.length === 0) return
    const nextFiles = await readSelectedDeliveryFiles(paths)
    setFiles(current => {
      const byPath = new Map(current.map(entry => [entry.relativePath, entry]))
      nextFiles.forEach(entry => byPath.set(entry.relativePath, entry))
      return [...byPath.values()]
    })
  }

  async function submit() {
    if (submitting) return
    setSubmission('preparing')
    setError(null)
    const totalAssets = files.length + localSelectedAttachments.length
    const chat =
      chatScope !== 'none' && chatMessages.length > 0
        ? { scope: chatScope, messages: chatMessages }
        : undefined
    const deliveryProperties = {
      delivery_attempt_id: crypto.randomUUID(),
      asset_count:
        totalAssets === 0 ? '0' : totalAssets === 1 ? '1' : totalAssets <= 5 ? '2-5' : '6+',
      includes_chat: chat !== undefined,
    } as const
    trackBusinessEvent('delivery_submit_requested', deliveryProperties)
    let stage: DeliveryFailureStage = 'bind'
    let draftId: string | null = null
    try {
      await (runtimeTaskTitle
        ? deliveryApi.bindTask(item.id, runtimeTask, runtimeTaskTitle)
        : deliveryApi.bindTask(item.id, runtimeTask))
      stage = 'draft'
      const delivery = await deliveryApi.createDelivery(item.id, {
        title: title.trim(),
        markdown,
        ...(chat && { chat }),
        source_task: runtimeTask,
      })
      draftId = delivery.id
      stage = 'assets'
      setSubmission({ done: 0, total: totalAssets })
      const usedPaths = new Set(files.map(entry => entry.relativePath))
      for (const [index, entry] of files.entries()) {
        await deliveryApi.addAsset(delivery.id, entry.file, entry.relativePath)
        usedPaths.add(entry.relativePath)
        setSubmission({ done: index + 1, total: totalAssets })
      }
      for (const [index, option] of localSelectedAttachments.entries()) {
        const localPath = option.attachment.local_path!
        const [attachmentEntry] = await readSelectedDeliveryFiles([localPath])
        if (!attachmentEntry) {
          throw new Error(
            t('delivery.attachment_unavailable', { name: option.attachment.filename })
          )
        }
        const relativePath = uniqueDeliveryRelativePath(
          `attachments/${attachmentEntry.relativePath}`,
          usedPaths
        )
        usedPaths.add(relativePath)
        await deliveryApi.addAsset(delivery.id, attachmentEntry.file, relativePath)
        setSubmission({ done: files.length + index + 1, total: totalAssets })
      }
      stage = 'finalize'
      const finalized = await deliveryApi.finalizeDelivery(delivery.id)
      trackBusinessEvent('delivery_completed', {
        ...deliveryProperties,
        ...(finalized.delivery_correlation_id && {
          delivery_correlation_id: finalized.delivery_correlation_id,
        }),
      })
    } catch (submitError) {
      trackBusinessEvent('operation_failed', {
        operation: 'delivery',
        failure_stage: stage,
        delivery_attempt_id: deliveryProperties.delivery_attempt_id,
      })
      if (draftId) {
        try {
          await deliveryApi.discardDraft(draftId)
        } catch {
          // Preserve the original delivery error. Stale drafts can be cleaned up server-side.
        }
      }
      setError(
        submitError instanceof Error
          ? submitError.message
          : t('delivery.failed', '交付失败，请重试')
      )
      return
    } finally {
      setSubmission(null)
    }
    onDelivered()
  }

  return createPortal(
    <div className="fixed inset-0 z-system flex items-center justify-center bg-black/30 p-6">
      <DialogSurface
        onClose={() => {
          if (!submitting) onCancel()
        }}
        render={
          <div
            ref={activeDialogRef}
            aria-labelledby="delivery-dialog-title"
            data-testid="delivery-dialog"
            className="flex h-[min(720px,calc(100vh-48px))] w-[min(880px,calc(100vw-48px))] flex-col overflow-hidden rounded-xl border border-border bg-background shadow-lg"
          />
        }
      >
        <header className="flex h-12 shrink-0 items-center gap-3 border-b border-border px-5">
          <GitBranch className="h-4 w-4 text-text-secondary" />
          <div className="min-w-0 flex-1">
            <h2 id="delivery-dialog-title" className="truncate text-base font-medium">
              {t('delivery.title', '交付')}
            </h2>
            <p className="truncate text-xs text-text-muted">{item.title}</p>
          </div>
          <ControlButton
            variant="unstyled"
            type="button"
            data-testid="delivery-dialog-close"
            onClick={onCancel}
            className="flex h-8 w-8 items-center justify-center rounded-md text-text-secondary hover:bg-hover"
            aria-label={t('common.close', '关闭')}
          >
            <X className="h-4 w-4" />
          </ControlButton>
        </header>

        <div className="flex min-h-0 flex-1 flex-col px-5 py-4">
          <label className="mb-3 flex flex-col gap-1 text-sm">
            {t('delivery.title_label')}
            <ControlInput
              density="compact"
              data-testid="delivery-title"
              value={title}
              maxLength={255}
              onChange={event => setTitle(event.target.value)}
              disabled={submitting}
            />
          </label>
          <label htmlFor="delivery-notes" className="mb-1 text-sm">
            {t('delivery.notes_label')}
          </label>
          <ControlTextarea
            id="delivery-notes"
            data-testid="delivery-markdown"
            value={markdown}
            disabled={submitting}
            onChange={event => setMarkdown(event.target.value)}
            placeholder={t('delivery.markdown_placeholder', '写下交付说明、关键结论和后续建议…')}
            className="min-h-0 flex-1 resize-none bg-transparent text-base leading-6 text-text-primary outline-none placeholder:text-text-muted"
          />

          <div className="mt-3 border-t border-border pt-3">
            <div className="flex flex-wrap items-center gap-2">
              <MessageSquare className="h-4 w-4 text-text-muted" />
              {(['conversation', 'selected', 'none'] as const).map(scope => (
                <ControlButton
                  variant="unstyled"
                  key={scope}
                  type="button"
                  data-testid={`delivery-chat-${scope}`}
                  onClick={() => setChatScope(scope)}
                  className={`h-7 rounded-md px-2 text-xs ${
                    chatScope === scope
                      ? 'bg-muted font-medium text-text-primary'
                      : 'text-text-secondary hover:bg-hover'
                  }`}
                >
                  {scope === 'conversation'
                    ? t('delivery.entire_chat', '整个会话')
                    : scope === 'selected'
                      ? t('delivery.selected_chat', '选择消息')
                      : t('delivery.no_chat', '不含聊天')}
                </ControlButton>
              ))}
              {chatScope !== 'none' && (
                <span className="text-xs text-text-muted">
                  {t('delivery.message_count', '{{count}} 条消息', { count: selectedCount })}
                </span>
              )}
              <span className="mx-1 h-4 w-px bg-border" />
              <ControlButton
                variant="unstyled"
                type="button"
                data-testid="delivery-select-files"
                onClick={() => void choosePaths(false)}
                className="flex h-7 items-center gap-1 rounded-md px-2 text-xs text-text-secondary hover:bg-hover"
              >
                <FileText className="h-3.5 w-3.5" />
                {t('delivery.select_files', '文件')}
              </ControlButton>
              <ControlButton
                variant="unstyled"
                type="button"
                data-testid="delivery-select-folder"
                onClick={() => void choosePaths(true)}
                className="flex h-7 items-center gap-1 rounded-md px-2 text-xs text-text-secondary hover:bg-hover"
              >
                <Folder className="h-3.5 w-3.5" />
                {t('delivery.select_folder', '文件夹')}
              </ControlButton>
              {files.length > 0 && (
                <span className="text-xs text-text-muted">
                  {t('delivery.file_count', '{{count}} 个文件', { count: files.length })}
                </span>
              )}
            </div>

            {chatScope === 'selected' && (
              <div
                data-testid="delivery-message-picker"
                className="mt-2 max-h-32 overflow-y-auto rounded-lg border border-border p-1"
              >
                {messages.map((message, index) => (
                  <label
                    key={`${message.id ?? index}`}
                    className="flex min-h-8 cursor-pointer items-center gap-2 rounded px-2 text-xs hover:bg-hover"
                  >
                    <Checkbox
                      checked={selectedMessages.includes(index)}
                      onCheckedChange={() =>
                        setSelectedMessages(current =>
                          current.includes(index)
                            ? current.filter(value => value !== index)
                            : [...current, index]
                        )
                      }
                    />
                    <span className="w-14 shrink-0 text-text-muted">{message.role}</span>
                    <span className="truncate text-text-secondary">{messagePreview(message)}</span>
                  </label>
                ))}
              </div>
            )}

            {files.length > 0 && (
              <div className="mt-2 flex max-h-20 flex-wrap gap-1 overflow-y-auto">
                {files.map(entry => (
                  <span
                    key={entry.relativePath}
                    className="flex h-7 max-w-56 items-center gap-1 rounded-md bg-muted px-2 text-xs text-text-secondary"
                  >
                    <span className="truncate">{entry.relativePath}</span>
                    <ControlButton
                      variant="unstyled"
                      type="button"
                      onClick={() =>
                        setFiles(current =>
                          current.filter(file => file.relativePath !== entry.relativePath)
                        )
                      }
                      aria-label={t('delivery.remove_file', '移除文件')}
                    >
                      <X className="h-3 w-3" />
                    </ControlButton>
                  </span>
                ))}
              </div>
            )}

            {availableAttachments.length > 0 && (
              <div className="mt-2 rounded-lg border border-border p-2">
                <div className="flex items-center gap-2 text-xs text-text-muted">
                  <Paperclip className="h-3.5 w-3.5" />
                  <span>{t('delivery.conversation_attachments', '会话附件')}</span>
                  <span>
                    {selectedAttachments.length}/{availableAttachments.length}
                  </span>
                </div>
                <div
                  data-testid="delivery-attachment-picker"
                  className="mt-1 flex max-h-32 flex-wrap gap-1 overflow-y-auto"
                >
                  {availableAttachments.map(option => {
                    const local = Boolean(option.attachment.local_path?.trim())
                    const checked = selectedAttachmentKeys.includes(option.key)
                    return (
                      <Tooltip
                        key={option.key}
                        label={
                          (local
                            ? option.attachment.filename
                            : t('delivery.attachment_unavailable', {
                                name: option.attachment.filename,
                              })) ?? ''
                        }
                        onlyWhenTruncated="not-full"
                      >
                        <label
                          data-testid={`delivery-attachment-${option.key.replace(/[^a-zA-Z0-9_-]/g, '-')}`}
                          className={`flex h-7 max-w-56 cursor-pointer items-center gap-1 rounded-md px-2 text-xs ${
                            local ? 'hover:bg-hover' : 'cursor-not-allowed opacity-60'
                          } ${checked ? 'bg-muted' : ''}`}
                        >
                          <Checkbox
                            checked={checked}
                            disabled={!local}
                            onCheckedChange={() =>
                              setSelectedAttachmentKeys(current =>
                                current.includes(option.key)
                                  ? current.filter(value => value !== option.key)
                                  : [...current, option.key]
                              )
                            }
                          />
                          <FileText className="h-3 w-3 shrink-0 text-text-muted" />
                          <span className="truncate">{option.attachment.filename}</span>
                        </label>
                      </Tooltip>
                    )
                  })}
                </div>
              </div>
            )}
          </div>
        </div>

        <footer className="flex h-14 shrink-0 items-center border-t border-border px-5">
          {error && (
            <p className="min-w-0 flex-1 truncate text-xs text-destructive wework:text-red-600">
              {error}
            </p>
          )}
          {!error && (
            <p className="min-w-0 flex-1 text-xs text-text-muted">{t('delivery.immutable_hint')}</p>
          )}
          <ControlButton
            variant="unstyled"
            type="button"
            onClick={onCancel}
            className="h-8 rounded-md px-3 text-sm text-text-secondary hover:bg-hover"
          >
            {t('common.cancel', '取消')}
          </ControlButton>
          <ControlButton
            variant="primary"
            size="sm"
            type="button"
            data-testid="delivery-confirm"
            disabled={submitting || !hasChatSelection || !title.trim()}
            onClick={() => void submit()}
            className="ml-2 flex h-8 items-center gap-1.5 rounded-md bg-text-primary px-3 text-sm font-medium text-background disabled:opacity-50"
          >
            {submitting ? (
              submission !== 'preparing' && submission.total > 0 ? (
                `正在上传 ${submission.done}/${submission.total}…`
              ) : (
                t('delivery.uploading', '正在交付…')
              )
            ) : (
              <>
                <Plus className="h-3.5 w-3.5" />
                {t('delivery.confirm', '确认交付')}
              </>
            )}
          </ControlButton>
        </footer>
      </DialogSurface>
    </div>,
    document.body
  )
}
