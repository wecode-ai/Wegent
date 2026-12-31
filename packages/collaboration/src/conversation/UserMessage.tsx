import { parseCloudIssueLink, type CloudIssueAddress } from '../weworkLinks'
import { isIMSource } from '@wegent/chat-core/im-source'
import {
  parsePluginUri,
  pluginNameInitial,
  type PluginReference,
} from '@wegent/chat-core/plugin-reference'
import type { Attachment } from '@wegent/chat-core/runtime'
import type { WorkbenchMessage } from '@wegent/chat-core/runtime-conversation'
import type { AsyncRequestUserInputReply } from '@wegent/chat-core/runtime-user-input'
import { CODEX_IMPLEMENT_PLAN_RESPONSE_LABEL } from '@wegent/chat-core/runtime-user-input'
import {
  projectRuntimeUserText,
  splitRuntimeUserMessage,
} from '@wegent/chat-core/runtime-user-message'
import {
  Braces,
  CircleCheck,
  ChevronDown,
  ChevronUp,
  File as FileIcon,
  FileText,
  Folder,
  Hash,
  Laptop,
  LibraryBig,
  ListTodo,
  MessageCircle,
  MessageSquare,
  Package,
  PackageOpen,
  Radio,
  Target,
} from 'lucide-react'
import { subscribeIdleResource } from '@wegent/chat-core/async-resource'
import { useMemo, useState, useSyncExternalStore } from 'react'
import {
  classifyComposerReference,
  composerPathReference,
  composerSkillName,
} from '../composer/composerMentions'
import { parseComposerReferences } from '../composer/composerReference'
import { FileReferenceIcon } from '../composer/FileReferenceIcon'
import {
  RUNTIME_RETRY_CONTINUATION_PREFIX,
  RUNTIME_RETRY_CONTINUATION_PROMPT,
} from '../execution/retryRuntimeConversation'
import {
  AttachmentImageView,
  type AttachmentImageServices,
} from '../issue-detail/AttachmentImageView'
import {
  getAttachmentTextPreview,
  getAttachmentTypeLabel,
  isImageAttachment,
  isTextAttachment,
} from '../issue-detail/attachmentPresentation'
import { AssistantMarkdown } from '../markdown/AssistantMarkdown'
import { Button as ControlButton } from '../markdown/Button'
import type { MarkdownFileOpenOptions as WorkspaceFileOpenOptions } from '../markdown/MarkdownServices'
import { CodeCommentPreview } from './CodeCommentPreview'
import { useConversationTranslation } from './ConversationTranslation'
import { ImSourceBadge } from './ImSourceBadge'
import { MessageQuote } from './MessageQuote'
import { readMessageQuote } from './messageQuoteFormat'
import { MessageHoverActions } from './MessageHoverActions'
import { isStandInActivityMessage } from './standInActivity'
import { isConnectorAuthContinuation } from './connectorAuth'
import { UserMessageEditForm } from './UserMessageEditForm'

import type { ComposerEditorServices } from '../composer/ComposerEditorServices'
import type { ComposerTransferServices } from '../composer/useComposerTransfers'
import { Tooltip } from '../controls/Tooltip'

export interface UserMessageServices {
  skillCatalog?: {
    subscribe: (notify: () => void) => () => void
    getSkill: (path: string) => MessageSkill | undefined
  }
  images: AttachmentImageServices<Attachment>
  editor?: ComposerEditorServices
  transfers?: ComposerTransferServices
  resolveMentionIconUrl?: (href: string) => string | null
  onOpenPlugin?: (reference: PluginReference) => void
  onOpenConversation?: (href: string) => void
  onOpenCloudIssue?: (issue: CloudIssueAddress) => void
  onOpenIssue?: (href: string, label: string) => void
  openAttachment?: (attachment: Attachment) => void
  getCommentPreviewRightBoundary?: () => number
}

const USER_MESSAGE_COLLAPSE_LINES = 10
const USER_MESSAGE_COLLAPSE_CHARACTERS = 600
const CODEX_FILE_MENTIONS_HEADER_PATTERN = /^\s*# Files mentioned by the user:\s*/i
const CODEX_FILE_MENTION_LINE_PATTERN = /^##\s+(.+?):\s+(.+)$/gm
const CODEX_IMPLEMENT_PLAN_USER_MESSAGE_PREFIX = 'PLEASE IMPLEMENT THIS PLAN:'
const LOCAL_IMAGE_EXTENSION_PATTERN = /\.(?:apng|avif|gif|jpe?g|png|webp|bmp|svg)$/i
const CODEX_TRANSIENT_CLIPBOARD_IMAGE_PATTERN =
  /\/(?:var\/folders|private\/var\/folders)\/.*\/codex-clipboard-[^/]+\.(?:apng|avif|gif|jpe?g|png|webp|bmp|svg)$/i
const LOCAL_IMAGE_MIME_TYPES: Record<string, string> = {
  '.apng': 'image/apng',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.gif': 'image/gif',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
}

export function UserMessage({
  services,
  message,
  replyQuestions,
  onBeforeToggle,
  onOpenWorkspaceFile,
  onOpenLocalSkillFile,
  editable = false,
  editing = false,
  forceExpanded = false,
  editSubmitting = false,
  onStartEdit,
  onCancelEdit,
  onSubmitEdit,
}: {
  services: UserMessageServices
  message: WorkbenchMessage
  /** Questions this message answered, for non-blocking questions answered by the next user message. */
  replyQuestions?: AsyncRequestUserInputReply[]
  onBeforeToggle?: () => void
  onOpenWorkspaceFile?: (path: string, options?: WorkspaceFileOpenOptions) => void
  onOpenLocalSkillFile?: (path: string) => void
  editable?: boolean
  editing?: boolean
  forceExpanded?: boolean
  editSubmitting?: boolean
  onStartEdit?: () => void
  onCancelEdit?: () => void
  onSubmitEdit?: (content: string) => Promise<boolean | void> | boolean | void
}) {
  const { t, translate } = useConversationTranslation()
  const [isExpanded, setIsExpanded] = useState(false)
  const [areHoverActionsVisible, setAreHoverActionsVisible] = useState(false)
  const codexLocalFileMentions = useMemo(
    () => parseCodexLocalFileMentions(message.content),
    [message.content]
  )
  const displayContent = getUserMessageTextProjection(message, translate, editing).content
  const quote = useMemo(() => readMessageQuote(displayContent), [displayContent])
  const reply = quote?.reply ?? displayContent
  const imageAttachments = useMemo(
    () => (message.attachments ?? []).filter(isImageAttachment),
    [message.attachments]
  )
  const documentAttachments = useMemo(
    () => (message.attachments ?? []).filter(attachment => !isImageAttachment(attachment)),
    [message.attachments]
  )
  const localImageMentions = useMemo(
    () => (imageAttachments.length > 0 ? [] : (codexLocalFileMentions?.images ?? [])),
    [codexLocalFileMentions?.images, imageAttachments.length]
  )
  const localFileMentions = codexLocalFileMentions?.files ?? []
  const localImageAttachments = useMemo(
    () =>
      localImageMentions.map((image, index) =>
        createLocalImageMentionAttachment(image, index, message.createdAt)
      ),
    [localImageMentions, message.createdAt]
  )
  const imagePreviewAttachments = useMemo(
    () => (imageAttachments.length > 0 ? imageAttachments : localImageAttachments),
    [imageAttachments, localImageAttachments]
  )
  const hasImagePreviews = imagePreviewAttachments.length > 0
  const hasMultipleImagePreviews = imagePreviewAttachments.length > 1
  const collapseText = parseComposerReferences(reply).reduceRight(
    (text, link) =>
      classifyComposerReference(link.label, link.href)
        ? text.slice(0, link.start) + link.label.replace(/^[@$]/, '') + text.slice(link.end)
        : text,
    reply
  )
  const shouldCollapse =
    message.runtimeGuidance !== true &&
    (collapseText.length > USER_MESSAGE_COLLAPSE_CHARACTERS ||
      collapseText.split('\n').length > USER_MESSAGE_COLLAPSE_LINES)
  const isCollapsed = shouldCollapse && !isExpanded && !forceExpanded
  const showSourceBadge = isIMSource(message.source)
  const showGoalRequestBadge = message.runtimeGoalRequest === true
  const codeCommentCount = message.codeComments?.length ?? 0
  const canEditEmptyGuidance =
    message.runtimeGuidance === true && documentAttachments.length + imageAttachments.length > 0

  if (isStandInActivityMessage(message)) return null
  if (isConnectorAuthContinuation(message)) {
    return (
      <div
        data-testid="connector-auth-completed"
        className="flex w-full min-w-0 items-center gap-2 text-sm text-text-secondary"
      >
        <CircleCheck className="size-4 shrink-0" aria-hidden="true" />
        {t('connector_auth_completed')}
      </div>
    )
  }
  if (message.source?.source === 'connection_event') {
    return (
      <div
        data-testid="connection-event-message"
        className="flex w-full min-w-0 items-start gap-2 text-sm text-text-secondary"
      >
        <Radio aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0" />
        <Tooltip
          label={
            (typeof message.source.sourceName === 'string'
              ? message.source.sourceName
              : undefined) ?? ''
          }
          onlyWhenTruncated="not-full"
        >
          <span className="min-w-0 truncate">
            {t('connection_event_received')}
            {typeof message.source.sourceName === 'string' && message.source.sourceName
              ? ` · ${message.source.sourceName}`
              : ''}
          </span>
        </Tooltip>
      </div>
    )
  }

  return (
    <div
      className={[
        'flex flex-col items-end gap-1.5',
        hasImagePreviews ? 'w-full max-w-full' : 'max-w-[var(--user-message-bubble-max-width,80%)]',
      ].join(' ')}
      data-testid="message-hover-region"
      onPointerEnter={() => setAreHoverActionsVisible(true)}
      onPointerLeave={() => setAreHoverActionsVisible(false)}
    >
      <div
        className={[
          'flex max-w-full flex-col items-end gap-1.5',
          hasImagePreviews ? 'w-full' : 'w-fit',
        ].join(' ')}
      >
        {(imagePreviewAttachments.length > 0 ||
          localFileMentions.length > 0 ||
          documentAttachments.length > 0) && (
          <div
            className={[
              'flex max-w-full flex-col items-end gap-2',
              hasImagePreviews ? 'w-full' : '',
            ].join(' ')}
          >
            {hasImagePreviews && (
              <div
                data-testid="message-image-attachments"
                className={[
                  'flex w-full max-w-full flex-row flex-nowrap gap-2',
                  hasMultipleImagePreviews
                    ? 'scrollbar-none overflow-x-auto overscroll-x-contain'
                    : 'justify-end overflow-visible',
                ].join(' ')}
              >
                <div
                  data-testid="message-image-attachment-strip"
                  className="ml-auto flex w-max max-w-none flex-row flex-nowrap justify-end gap-2"
                >
                  {imagePreviewAttachments.map((attachment, index) => (
                    <MessageImageAttachmentPreview
                      imageServices={services.images}
                      key={`${attachment.id}:${attachment.local_preview_url ?? attachment.filename}`}
                      attachment={attachment}
                      galleryAttachments={imagePreviewAttachments}
                      galleryIndex={index}
                      imageTestId={
                        imageAttachments.length > 0
                          ? 'message-image-preview'
                          : 'message-local-image-preview'
                      }
                      buttonTestId={
                        imageAttachments.length > 0
                          ? 'message-image-preview-button'
                          : 'message-local-image-preview-button'
                      }
                      loadingTestId={
                        imageAttachments.length > 0
                          ? 'message-image-preview-loading'
                          : 'message-local-image-preview-loading'
                      }
                      errorTestId={
                        imageAttachments.length > 0
                          ? 'message-image-preview-error'
                          : 'message-local-image-preview-error'
                      }
                      hideOnError={imageAttachments.length === 0}
                    />
                  ))}
                </div>
              </div>
            )}
            {localFileMentions.map(file => (
              <MessageCodexFileMention
                key={`${file.filename}:${file.path}`}
                file={file}
                onOpenFile={onOpenWorkspaceFile}
              />
            ))}
            {documentAttachments.map(attachment => (
              <MessageDocumentAttachment
                openAttachment={services.openAttachment}
                key={attachment.id}
                attachment={attachment}
                onOpenFile={onOpenWorkspaceFile}
              />
            ))}
          </div>
        )}
        {editing && (displayContent || canEditEmptyGuidance) ? (
          <UserMessageEditForm
            editorServices={services.editor}
            transferServices={services.transfers}
            onOpenMentionPlugin={services.onOpenPlugin}
            initialContent={displayContent}
            correction={message.runtimeGuidance === true}
            allowEmpty={canEditEmptyGuidance}
            submitting={editSubmitting}
            onCancel={onCancelEdit}
            onSubmit={onSubmitEdit}
          />
        ) : displayContent ? (
          <div
            data-user-message-bubble=""
            className={[
              'relative overflow-hidden rounded-2xl bg-muted text-base leading-5 text-text-primary',
              hasImagePreviews ? 'max-w-[var(--user-message-bubble-max-width,80%)]' : 'max-w-full',
            ].join(' ')}
          >
            <div
              data-testid="user-message-content"
              data-search-region-id={message.runtimeItemId ?? message.id}
              data-message-selectable-text
              className={[
                'overflow-hidden break-words px-4 py-1.5',
                isCollapsed && !quote ? 'max-h-44 pb-8' : '',
              ].join(' ')}
            >
              {quote && (
                <div className="my-1">
                  <MessageQuote quote={quote} forceExpanded={forceExpanded} />
                </div>
              )}
              {replyQuestions && replyQuestions.length > 0 ? (
                <div data-testid="user-message-question-reply" className="flex flex-col gap-2">
                  {replyQuestions.map((row, index) => (
                    <div key={index} className="flex flex-col gap-0.5">
                      <span className="text-xs text-text-muted">{row.question}</span>
                      <span className="whitespace-pre-wrap text-sm">{row.answer}</span>
                    </div>
                  ))}
                </div>
              ) : (
                <div className={isCollapsed && quote ? 'max-h-44 overflow-hidden pb-8' : undefined}>
                  {renderUserContent(reply, services, onOpenLocalSkillFile, onOpenWorkspaceFile)}
                </div>
              )}
              {showGoalRequestBadge && (
                <div className="mt-1.5 flex">
                  <span
                    data-testid="user-message-goal-badge"
                    className="inline-flex h-6 w-fit items-center gap-1 rounded-md border border-border/70 bg-background/70 px-2 text-xs font-medium leading-none text-text-secondary"
                  >
                    <Target className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{t('workbench.goal_chip')}</span>
                  </span>
                </div>
              )}
              {codeCommentCount > 0 && (
                <div className="mt-1.5 flex">
                  <CodeCommentPreview
                    getRightBoundary={services.getCommentPreviewRightBoundary}
                    comments={message.codeComments ?? []}
                    testId="message-code-comment-context-preview"
                  >
                    <span
                      data-testid="message-code-comment-context-badge"
                      tabIndex={0}
                      className="inline-flex h-6 w-fit items-center gap-1.5 rounded-md border border-border/70 bg-background/70 px-2 text-xs font-medium leading-none text-text-secondary focus-visible:outline-none keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-primary keyboard:focus-visible:ring-offset-2"
                    >
                      <MessageSquare className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>
                        {t('workbench.code_comment_count', {
                          count: codeCommentCount,
                        })}
                      </span>
                    </span>
                  </CodeCommentPreview>
                </div>
              )}
            </div>
            {shouldCollapse && !forceExpanded && (
              <div
                className={
                  isCollapsed
                    ? 'pointer-events-none absolute inset-x-0 bottom-0 flex items-end justify-center bg-gradient-to-t from-muted from-45% via-muted/70 via-65% to-transparent pb-1.5 pt-8'
                    : 'flex justify-center pb-1.5 pt-0.5'
                }
              >
                <ControlButton
                  variant="unstyled"
                  type="button"
                  data-testid="toggle-user-message-button"
                  aria-expanded={isExpanded}
                  onClick={() => {
                    onBeforeToggle?.()
                    setIsExpanded(value => !value)
                  }}
                  className="pointer-events-auto inline-flex h-6 items-center justify-center gap-1 whitespace-nowrap rounded-full px-3 text-xs font-medium text-text-secondary transition-colors hover:bg-text-primary/[0.06] hover:text-text-primary"
                >
                  {isExpanded ? (
                    <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
                  ) : (
                    <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                  )}
                  <span>{t(isExpanded ? 'user_message.collapse' : 'user_message.expand')}</span>
                </ControlButton>
              </div>
            )}
          </div>
        ) : null}
        {showSourceBadge && (
          <div
            data-testid="message-source-row"
            className="flex min-h-5 items-center justify-end gap-1"
          >
            <ImSourceBadge source={message.source} testId="message-source-badge" />
          </div>
        )}
      </div>
      {!editing && (
        <MessageHoverActions
          message={message}
          copyContent={displayContent}
          forwardContent={reply}
          align="right"
          visible={areHoverActionsVisible}
          onEdit={editable ? onStartEdit : undefined}
        />
      )}
    </div>
  )
}

export function getUserMessageTextProjection(
  message: WorkbenchMessage,
  translate: (key: string) => string,
  preserveWhitespace = false
) {
  const request = projectRuntimeUserText(
    message.content,
    preserveWhitespace ? { preserveWhitespace } : undefined
  )
  const text = preserveWhitespace ? request.content.trim() : request.content
  if (!text) return { ...request, content: '' }
  // Native history retains the execution prompt. Guidance corrections share the retry prefix.
  if (
    message.id.startsWith(RUNTIME_RETRY_CONTINUATION_PREFIX) &&
    !isConnectorAuthContinuation(message) &&
    !message.runtimeGuidance &&
    text === RUNTIME_RETRY_CONTINUATION_PROMPT
  ) {
    return { ...request, content: translate('workbench.retry_continue_message') }
  }
  const mentions = parseCodexLocalFileMentions(message.content)
  if (mentions && !mentions.requestText) return { content: '', sourceStart: 0, sourceEnd: 0 }
  return {
    ...request,
    content: normalizeCodexUserMessageContent(request.content),
  }
}

function normalizeCodexUserMessageContent(content: string): string {
  return content.trimStart().startsWith(CODEX_IMPLEMENT_PLAN_USER_MESSAGE_PREFIX)
    ? CODEX_IMPLEMENT_PLAN_RESPONSE_LABEL
    : content
}

function parseCodexLocalFileMentions(content: string): {
  requestText: string
  images: Array<{ filename: string; path: string }>
  files: Array<{ filename: string; path: string }>
} | null {
  if (!CODEX_FILE_MENTIONS_HEADER_PATTERN.test(content)) return null

  const messageParts = splitRuntimeUserMessage(content)
  const requestText = messageParts?.request ?? ''
  const filesText = messageParts?.prefix ?? content
  const images: Array<{ filename: string; path: string }> = []
  const files: Array<{ filename: string; path: string }> = []
  for (const match of filesText.matchAll(CODEX_FILE_MENTION_LINE_PATTERN)) {
    const filename = match[1]?.trim()
    const path = match[2]?.trim()
    if (!filename || !path) continue
    if (isTransientCodexClipboardImage(path)) continue
    const target = { filename, path }
    if (isLocalImageMention(filename, path)) {
      if (!images.some(image => image.path === path || image.filename === filename)) {
        images.push(target)
      }
      continue
    }
    if (!files.some(file => file.path === path || file.filename === filename)) {
      files.push(target)
    }
  }

  if (!requestText && images.length === 0 && files.length === 0) return null

  return { requestText, images, files }
}

function isLocalImageMention(filename: string, path: string): boolean {
  return LOCAL_IMAGE_EXTENSION_PATTERN.test(filename) || LOCAL_IMAGE_EXTENSION_PATTERN.test(path)
}

function isTransientCodexClipboardImage(path: string): boolean {
  return CODEX_TRANSIENT_CLIPBOARD_IMAGE_PATTERN.test(path)
}

function getLocalImageExtension(filename: string, path: string): string {
  const source = LOCAL_IMAGE_EXTENSION_PATTERN.test(filename) ? filename : path
  const match = source.match(/(\.[a-z0-9]+)(?:[?#].*)?$/i)
  return match?.[1]?.toLowerCase() ?? ''
}

function createLocalImageMentionAttachment(
  image: { filename: string; path: string },
  index: number,
  createdAt: string
): Attachment {
  const fileExtension = getLocalImageExtension(image.filename, image.path)

  return {
    id: -100000 - index,
    filename: image.filename,
    file_size: 0,
    mime_type: LOCAL_IMAGE_MIME_TYPES[fileExtension] ?? 'image/png',
    status: 'ready',
    file_extension: fileExtension,
    created_at: createdAt,
    local_preview_url: image.path,
  }
}

function MessageCodexFileMention({
  file,
  onOpenFile,
}: {
  file: { filename: string; path: string }
  onOpenFile?: (path: string) => void
}) {
  const useBracesIcon = shouldUseBracesFileIcon(file.filename)
  const Icon = useBracesIcon ? Braces : FileIcon
  const iconTestId = useBracesIcon
    ? 'message-codex-file-braces-icon'
    : 'message-codex-file-document-icon'

  return (
    <ControlButton
      variant="outline"
      size="sm"
      type="button"
      data-testid="message-codex-file-mention"
      className="inline-flex h-10 max-w-[260px] items-center gap-2 rounded-2xl border border-border bg-base px-3 text-left text-sm font-semibold leading-none text-text-primary shadow-sm hover:bg-muted"
      tooltip={file.path}
      aria-label={file.filename}
      disabled={!onOpenFile}
      onClick={() => onOpenFile?.(file.path)}
    >
      <Icon
        data-testid={iconTestId}
        className="h-3.5 w-3.5 shrink-0 text-text-muted"
        strokeWidth={1.8}
      />
      <span className="min-w-0 truncate">{file.filename}</span>
    </ControlButton>
  )
}

function shouldUseBracesFileIcon(filename: string): boolean {
  return /\.(?:json|jsonc)$/i.test(filename)
}

function openableAttachmentPath(attachment: Attachment): string | null {
  return attachment.local_path?.trim() || attachment.local_preview_url?.trim() || null
}

function MessageDocumentAttachment({
  openAttachment,
  attachment,
  onOpenFile,
}: {
  openAttachment?: UserMessageServices['openAttachment']
  attachment: Attachment
  onOpenFile?: (path: string) => void
}) {
  if (isTextAttachment(attachment)) {
    return (
      <MessageTextAttachment
        openAttachment={openAttachment}
        attachment={attachment}
        onOpenFile={onOpenFile}
      />
    )
  }

  const typeLabel = getAttachmentTypeLabel(attachment)

  return (
    <div
      data-testid="message-document-attachment"
      className="flex h-14 w-[220px] max-w-full items-center gap-3 rounded-2xl border border-border bg-base px-3 text-left text-xs text-text-secondary shadow-sm"
      aria-label={attachment.filename}
    >
      <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-red-50 text-xs font-semibold leading-none text-red-600">
        {typeLabel}
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate font-medium text-text-primary">{attachment.filename}</span>
        <span className="truncate text-text-muted">{typeLabel}</span>
      </span>
    </div>
  )
}

function MessageTextAttachment({
  openAttachment,
  attachment,
  onOpenFile,
}: {
  openAttachment?: UserMessageServices['openAttachment']
  attachment: Attachment
  onOpenFile?: (path: string) => void
}) {
  const preview = getAttachmentTextPreview(attachment) ?? attachment.filename
  const attachmentPath = openableAttachmentPath(attachment)
  const clickable = Boolean(openAttachment || (attachmentPath && onOpenFile))
  const className =
    'inline-flex h-9 max-w-[min(360px,100%)] items-center gap-2 rounded-full border border-border bg-muted px-3 text-left text-sm font-semibold leading-none text-text-primary shadow-sm'
  const content = (
    <>
      <FileText
        data-testid="message-text-attachment-icon"
        className="h-3.5 w-3.5 shrink-0 text-text-muted"
        strokeWidth={1.8}
      />
      <span data-testid="message-text-attachment-preview" className="min-w-0 truncate">
        {preview}
      </span>
    </>
  )

  if (clickable) {
    return (
      <ControlButton
        variant="unstyled"
        type="button"
        data-testid="message-text-attachment"
        className={`${className} cursor-pointer hover:bg-surface focus-visible:outline-none keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-primary keyboard:focus-visible:ring-offset-2`}
        aria-label={preview}
        onClick={() => {
          if (openAttachment) openAttachment(attachment)
          else if (attachmentPath) onOpenFile?.(attachmentPath)
        }}
      >
        {content}
      </ControlButton>
    )
  }

  return (
    <Tooltip label={preview ?? ''} onlyWhenTruncated="not-full">
      <div data-testid="message-text-attachment" className={className} aria-label={preview}>
        {content}
      </div>
    </Tooltip>
  )
}

function MessageImageAttachmentPreview({
  imageServices,
  attachment,
  galleryAttachments,
  galleryIndex,
  buttonTestId = 'message-image-preview-button',
  imageTestId = 'message-image-preview',
  loadingTestId = 'message-image-preview-loading',
  errorTestId = 'message-image-preview-error',
  hideOnError = false,
}: {
  imageServices: AttachmentImageServices<Attachment>
  attachment: Attachment
  galleryAttachments: Attachment[]
  galleryIndex: number
  buttonTestId?: string
  imageTestId?: string
  loadingTestId?: string
  errorTestId?: string
  hideOnError?: boolean
}) {
  return (
    <AttachmentImageView
      services={imageServices}
      attachment={attachment}
      buttonTestId={buttonTestId}
      imageTestId={imageTestId}
      loadingTestId={loadingTestId}
      errorTestId={errorTestId}
      imageClassName="block h-20 w-20 shrink-0 rounded-xl border border-border bg-base object-cover"
      placeholderClassName="flex h-20 w-20 shrink-0 items-center justify-center rounded-xl border border-border bg-surface text-text-muted"
      buttonClassName="block h-20 w-20 shrink-0 cursor-zoom-in p-0 text-left"
      galleryAttachments={galleryAttachments}
      galleryIndex={galleryIndex}
      hideOnError={hideOnError}
    />
  )
}

function codexMentionTokenTestId(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, '-')
}

function displayCodexMentionName(name: string): string {
  return name
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map(part => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ')
}

function cloudReferenceKind(href: string): 'project' | 'todo' | 'file' | 'delivery' {
  if (/\/todos\/[^/]+$/.test(href)) return 'todo'
  if (/\/files\/[^/]+$/.test(href)) return 'file'
  if (/\/deliveries\/[^/]+$/.test(href)) return 'delivery'
  return 'project'
}

function normalizeRegisteredSkillPath(path: string, homeDirectory?: string): string {
  const normalized = path.replace(/\\/g, '/')
  if (homeDirectory && normalized.startsWith('~/')) {
    return `${homeDirectory.replace(/\\/g, '/').replace(/\/+$/, '')}/${normalized.slice(2)}`
  }
  return normalized
}

type MessageSkill = { name: string; path: string }

// Catalog snapshots are immutable. Share one index across all mounted mentions.
export function createMessageSkillIndex() {
  let previous: readonly MessageSkill[] | undefined
  let home: string | undefined
  const paths = new Map<string, MessageSkill | undefined>()
  return (path: string, skills?: readonly MessageSkill[], directory?: string) => {
    if (skills !== previous || home !== directory) {
      paths.clear()
      previous = skills
      home = directory
      for (const skill of skills ?? []) {
        const key = normalizeRegisteredSkillPath(skill.path, home)
        paths.set(key, paths.has(key) ? undefined : skill)
      }
    }
    return paths.get(normalizeRegisteredSkillPath(path, home))
  }
}

function SkillMention({ href, label, catalog, onOpen }: {
  href: string
  label: string
  catalog: UserMessageServices['skillCatalog']
  onOpen?: (path: string) => void
}) {
  const path = href.replace(/^skill:\/\//, '')
  const read = () => path ? catalog?.getSkill(path) : undefined
  const known = useSyncExternalStore(catalog?.subscribe ?? subscribeIdleResource, read, read)
  const skill = composerSkillName(label)
  const id = codexMentionTokenTestId(skill.name)
  const enabled = Boolean(known && onOpen)
  return (
    <a
      href={href}
      aria-disabled={!enabled}
      tabIndex={enabled ? 0 : -1}
      data-testid={`sent-local-skill-token-${id}`}
      className="composer-mention-node gap-1 no-underline [&>:first-child]:self-center rounded-xl bg-muted text-blue-600"
      onClick={event => {
        event.preventDefault()
        if (known) onOpen?.(known.path)
      }}
    >
      <Package data-testid={`sent-local-skill-icon-${id}`} className="h-3.5 w-3.5 shrink-0 text-blue-600" />
      <span className="min-w-0 truncate">
        {skill.displayLabel ?? (known ? displayCodexMentionName(known.name) : '$' + skill.name)}
      </span>
    </a>
  )
}

/** Renders user message Markdown with navigable composer reference chips. */
function renderUserContent(
  content: string,
  services: UserMessageServices,
  onOpenLocalSkillFile?: (path: string) => void,
  onOpenWorkspaceFile?: (path: string, options?: WorkspaceFileOpenOptions) => void
) {
  return (
    <AssistantMarkdown
      content={content}
      variant="user"
      onOpenFile={onOpenWorkspaceFile}
      renderLink={(linkHref, text) => {
        const reference = '[' + text + '](' + linkHref + ')'
        const mentionKind = classifyComposerReference(text, linkHref)
        if (!mentionKind) return undefined
        if (mentionKind === 'skill') {
          return <SkillMention href={linkHref} label={text} catalog={services.skillCatalog} onOpen={onOpenLocalSkillFile} />
        }
        const mentionName = text.replace(/^[@$]/, '')
        if (mentionKind === 'device' || mentionKind === 'project') {
          const Icon = mentionKind === 'device' ? Laptop : Folder
          return (
            <span
              className="composer-mention-node composer-mention-link"
              data-testid={`sent-${mentionKind}-token-${codexMentionTokenTestId(mentionName)}`}
              data-composer-reference-kind={mentionKind}
            >
              <span className="composer-mention-icon-slot" aria-hidden="true">
                <Icon className="composer-mention-icon" />
              </span>
              <span className="composer-mention-label">{mentionName}</span>
            </span>
          )
        }
        const href = linkHref
        const pathReference = composerPathReference(reference)
        const canOpenConversation =
          mentionKind === 'conversation' && Boolean(services.onOpenConversation)
        const canOpenIssue = mentionKind === 'issue' && Boolean(services.onOpenIssue)
        const cloudIssue =
          mentionKind === 'cloud' && services.onOpenCloudIssue ? parseCloudIssueLink(href) : null
        const cloudKind = mentionKind === 'cloud' ? cloudReferenceKind(href) : undefined
        const brandIconUrl =
          mentionKind === 'plugin' || mentionKind === 'app'
            ? (services.resolveMentionIconUrl?.(href) ?? null)
            : null
        const tokenTestId = codexMentionTokenTestId(mentionName)
        const testId = `sent-${mentionKind}-token-${tokenTestId}`
        const iconTestId = `sent-${mentionKind}-icon-${tokenTestId}`
        const isIssueReference = mentionKind === 'issue'
        const canOpen = Boolean(
          (pathReference && onOpenWorkspaceFile) ||
          (parsePluginUri(href) && services.onOpenPlugin) ||
          canOpenConversation ||
          canOpenIssue ||
          cloudIssue
        )
        return (
          <a
            href={href}
            aria-disabled={!canOpen}
            tabIndex={canOpen ? 0 : -1}
            data-testid={testId}
            data-cloud-resource-kind={cloudKind}
            className={[
              'composer-mention-node gap-1 no-underline [&>:first-child]:self-center',
              isIssueReference ? 'composer-mention-link' : 'rounded-xl bg-muted text-blue-600',
            ].join(' ')}
            onClick={event => {
              event.preventDefault()
              if (pathReference) {
                onOpenWorkspaceFile?.(
                  pathReference.path,
                  pathReference.directory ? { isDirectory: true } : undefined
                )
              }
              const pluginReference = parsePluginUri(href)
              if (pluginReference) services.onOpenPlugin?.(pluginReference)
              if (canOpenConversation) services.onOpenConversation?.(href)
              if (canOpenIssue) services.onOpenIssue?.(href, mentionName)
              if (cloudIssue) services.onOpenCloudIssue?.(cloudIssue)
            }}
          >
            {isIssueReference ? (
              <Hash data-testid={iconTestId} className="h-3.5 w-3.5 shrink-0" />
            ) : mentionKind === 'folder' ? (
              <Folder data-testid={iconTestId} className="h-3.5 w-3.5 shrink-0 text-blue-600" />
            ) : mentionKind === 'file' ? (
              <FileReferenceIcon
                path={pathReference?.path ?? href}
                data-testid={iconTestId}
                className="h-3.5 w-3.5 shrink-0 text-blue-600"
              />
            ) : mentionKind === 'cloud' ? (
              cloudKind === 'todo' ? (
                <ListTodo data-testid={iconTestId} className="h-3.5 w-3.5 shrink-0 text-blue-600" />
              ) : cloudKind === 'file' ? (
                <FileIcon data-testid={iconTestId} className="h-3.5 w-3.5 shrink-0 text-blue-600" />
              ) : cloudKind === 'delivery' ? (
                <PackageOpen
                  data-testid={iconTestId}
                  className="h-3.5 w-3.5 shrink-0 text-blue-600"
                />
              ) : (
                <LibraryBig
                  data-testid={iconTestId}
                  className="h-3.5 w-3.5 shrink-0 text-blue-600"
                />
              )
            ) : mentionKind === 'conversation' ? (
              <MessageCircle
                data-testid={iconTestId}
                className="h-3.5 w-3.5 shrink-0 text-blue-600"
              />
            ) : brandIconUrl ? (
              <img
                data-testid={iconTestId}
                src={brandIconUrl}
                alt=""
                className="h-3.5 w-3.5 shrink-0 rounded-sm object-cover"
              />
            ) : mentionKind === 'plugin' || mentionKind === 'app' ? (
              <span
                data-testid={iconTestId}
                className="flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-sm bg-blue-600/10 text-xs font-medium leading-none text-blue-600"
              >
                <span className="scale-75">{pluginNameInitial(mentionName)}</span>
              </span>
            ) : (
              <Package data-testid={iconTestId} className="h-3.5 w-3.5 shrink-0 text-blue-600" />
            )}
            <span className="min-w-0 truncate">
              {mentionKind === 'file' ||
                    mentionKind === 'folder' ||
                    mentionKind === 'cloud' ||
                    mentionKind === 'conversation' ||
                    mentionKind === 'issue'
                  ? mentionName
                  : displayCodexMentionName(mentionName)}
            </span>
          </a>
        )
      }}
    />
  )
}
