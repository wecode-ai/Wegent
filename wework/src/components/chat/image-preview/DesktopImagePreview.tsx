import { Button } from '@ui-sdk/react/button'
import { useContext, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  ChevronDown,
  Download,
  ExternalLink,
  FolderOpen,
  ImageIcon,
  Loader2,
  PanelRightOpen,
  PencilLine,
  RefreshCw,
  X,
} from 'lucide-react'
import type { AttachmentImageLightboxProps } from '@wegent/collaboration'
import { DialogSurface } from '@wegent/collaboration/controls/DialogSurface'
import { ZoomableImage } from './ZoomableImage'
import type { Attachment } from '@/types/api'
import { invokeDesktopHost } from '@/api/dsh/desktopHost'
import { ActionMenu } from '@/components/common/ActionMenu'
import { fileManagerRevealLabel } from '@/lib/file-manager'
import { openLocalFile, revealLocalFile } from '@/lib/local-terminal'
import { localWorkspaceOpenerLabel } from '@/lib/local-workspace-openers'
import { useLocalWorkspaceOpeners } from '@/hooks/useLocalWorkspaceOpeners'
import { useTranslation } from '@/hooks/useTranslation'
import { cn } from '@/lib/utils'
import {
  useWorkspaceOpenerDisplayPreferences,
  visibleWorkspaceOpeners,
} from '@/lib/workspace-opener-preferences'
import {
  workspaceOpenerErrorMessage,
  workspaceOpenerShortcutErrorMessage,
} from '@/lib/workspace-opener-errors'
import { AttachmentPreviewContext } from '../AttachmentPreviewContext'
import { ImageNavigationButtons } from './ImageNavigationButtons'
import { ImageEditContext, useScopedImageEditor } from './ImageEditContext'
import { useImagePreviewEditor } from './ImagePreviewEditor'
import { publishSavedImageMarkup } from './savedImageMarkupStore'
import type { ImageEdit } from './imageEdit'
import { Tooltip } from '@/components/ui/tooltip'

const buttonClass =
  'flex min-h-9 shrink-0 items-center gap-2 rounded-full border border-border bg-background px-3 text-sm shadow-sm hover:bg-muted focus-visible:outline focus-visible:outline-2 disabled:opacity-50 max-md:min-h-11 max-md:min-w-11'

type DesktopImagePreviewProps = Omit<AttachmentImageLightboxProps<Attachment>, 'attachment'> & {
  attachment: Pick<Attachment, 'mime_type'> &
    Partial<Pick<Attachment, 'id' | 'image_markup_comments'>>
  loadFile(): Promise<File>
  onEditDrawing?: () => void
}

export function DesktopImagePreview(
  props: AttachmentImageLightboxProps<Attachment> & {
    loadFile(): Promise<File>
    onEditDrawing?: () => void
  }
) {
  return createPortal(<ImagePreviewDialog {...props} />, document.body)
}

interface InlineImageEditorProps {
  editorScope?: string
  /** Stable composer attachment identity that shares saved markup between previews. */
  sourceDraftAttachmentId?: number
  onEditCompleted?: () => void
}

export function InlineDesktopImagePreview(
  props: Omit<DesktopImagePreviewProps, 'onClose'> & InlineImageEditorProps
) {
  return <ImagePreviewDialog {...props} inline />
}

function ImagePreviewDialog({
  inline = false,
  editorScope,
  sourceDraftAttachmentId,
  onEditCompleted,
  attachment,
  fromComposer,
  url,
  filename,
  localPath,
  loading,
  loadFile,
  onEditDrawing,
  onClose,
  onDownload,
  onError,
  onPrevious,
  onNext,
}: Omit<DesktopImagePreviewProps, 'onClose'> &
  InlineImageEditorProps & {
    inline?: boolean
    onClose?: () => void
  }) {
  const { t } = useTranslation('common')
  const openPreview = useContext(AttachmentPreviewContext)
  const openPanel = openPreview?.presentation === 'dialog' ? null : openPreview
  const submissionContext = useContext(ImageEditContext)
  const inlineEditor = useScopedImageEditor(inline ? editorScope : undefined)
  const composerAttachmentId = fromComposer ? attachment.id : undefined
  const availableEditor = inline ? inlineEditor : submissionContext
  const editSubmission =
    availableEditor &&
    (composerAttachmentId === undefined ||
      availableEditor.hasDraftAttachment?.(composerAttachmentId) !== false)
      ? availableEditor
      : null
  const [menuContainer, setMenuContainer] = useState<HTMLDivElement | null>(null)
  const [openWith, setOpenWith] = useState(false)
  const openerSnapshot = useLocalWorkspaceOpeners(Boolean(localPath && openWith))
  const openers = openerSnapshot.data
  const openerDisplayPreferences = useWorkspaceOpenerDisplayPreferences()
  const openerError =
    openerSnapshot.status === 'error'
      ? String(openerSnapshot.error)
      : workspaceOpenerShortcutErrorMessage(
          openers?.find(opener => opener.shortcutError)?.shortcutError,
          t
        )
  const visibleOpeners = openers
    ? visibleWorkspaceOpeners(
        openers.filter(opener => opener.category === 'general' && opener.available),
        openerDisplayPreferences
      )
    : []
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const request = useRef<AbortController | null>(null)
  const [controls, setControls] = useState<HTMLDivElement | null>(null)
  const [imageSize, setImageSize] = useState<{ width: number; height: number } | null>(null)

  async function runEdit(edit: ImageEdit, resetEditor: () => void) {
    if (!editSubmission || request.current) return
    const submission = new AbortController()
    request.current = submission
    setBusy(true)
    setError(null)
    const saving = composerAttachmentId !== undefined && edit.kind === 'markup'
    const errorMessage = t(saving ? 'image_preview.save_failed' : 'image_preview.edit_failed')
    try {
      const result = saving
        ? await editSubmission.saveMarkup?.(composerAttachmentId, loadFile, edit, submission.signal)
        : await editSubmission.submit(
            {
              name: filename,
              mimeType: attachment.mime_type,
              loadFile,
              draftAttachmentId: composerAttachmentId,
            },
            edit
          )
      if (request.current !== submission) return
      if (result) {
        const markupSourceId = sourceDraftAttachmentId ?? composerAttachmentId
        if (typeof result !== 'boolean' && markupSourceId !== undefined)
          publishSavedImageMarkup(markupSourceId, result)
        if (inline) {
          resetEditor()
          onEditCompleted?.()
        } else onClose?.()
      } else setError(errorMessage)
    } catch {
      if (request.current === submission) setError(errorMessage)
    } finally {
      if (request.current === submission) {
        request.current = null
        setBusy(false)
      }
    }
  }

  const editor = useImagePreviewEditor(
    (edit, reset) => void runEdit(edit, reset),
    busy,
    inline ? null : menuContainer,
    imageSize,
    inline,
    composerAttachmentId !== undefined,
    attachment.image_markup_comments ?? []
  )
  function requestClose() {
    if (busy) return
    if (editor.mode) {
      editor.cancel()
      return
    }
    onClose?.()
  }
  function runAction(action: () => Promise<unknown>) {
    setError(null)
    void action().catch(() => setError(t('image_preview.action_failed')))
  }

  function runOpenerAction(openerLabel: string, action: () => Promise<unknown>) {
    setError(null)
    void action().catch(cause => {
      setError(workspaceOpenerErrorMessage(cause, openerLabel, t))
      void openerSnapshot.refresh()
    })
  }

  const surface = (
    <div
      role={inline ? 'region' : undefined}
      aria-label={filename}
      tabIndex={-1}
      data-testid={inline ? 'attachment-image-side-viewer' : 'attachment-image-lightbox'}
      className={cn(
        'flex min-h-0 min-w-0 flex-col overflow-hidden text-foreground',
        inline
          ? 'relative flex-1 bg-background'
          : 'fixed inset-0 z-modal bg-background/85 backdrop-blur-[2px]'
      )}
      // A portal opened by a composer attachment still bubbles to the composer in React.
      onSubmit={event => event.stopPropagation()}
      onKeyDown={event => {
        if (inline && event.key === 'Escape' && editor.mode && !busy) {
          event.stopPropagation()
          requestClose()
          return
        }
        if (
          (event.target as HTMLElement).closest('[role="combobox"], [role="listbox"], textarea') ||
          editor.mode ||
          busy
        )
          return
        if (event.key === 'ArrowLeft') onPrevious?.()
        if (event.key === 'ArrowRight') onNext?.()
      }}
    />
  )

  return (
    <DialogSurface
      active={!inline}
      initialFocus='[data-testid="attachment-image-lightbox-close"]'
      onClose={requestClose}
      render={surface}
    >
      <header
        className={cn(
          'relative z-20 flex h-11 shrink-0 items-center justify-between gap-2 px-2',
          !inline && 'pl-24 [-webkit-app-region:drag] max-md:pl-2'
        )}
      >
        <Tooltip label={filename ?? ''} onlyWhenTruncated="not-full">
          <span className="flex min-w-0 items-center gap-2 rounded-full border border-border bg-background px-3 py-2 text-sm font-medium shadow-sm">
            <ImageIcon className="size-4 shrink-0" />
            <span className="truncate">{inline ? filename : t('image_preview.image')}</span>
          </span>
        </Tooltip>
        <div className="flex shrink-0 items-center gap-1.5 [-webkit-app-region:no-drag]">
          <div ref={setControls} />
          {localPath && (
            <div className="flex items-center rounded-full border border-border bg-background shadow-sm">
              <Button
                type="button"
                className="flex min-h-9 items-center gap-1.5 rounded-s-full px-3 text-sm hover:bg-muted max-md:min-h-11"
                data-testid="attachment-image-open"
                onClick={() => runAction(() => openLocalFile(localPath))}
              >
                <ExternalLink className="size-4" />
                {t('image_preview.open')}
              </Button>
              <ActionMenu
                ariaLabel={t('image_preview.open_with')}
                testId="attachment-image-open-with"
                triggerClassName="grid min-h-9 w-8 place-items-center rounded-e-full border-s border-border hover:bg-muted max-md:min-h-11"
                icon={ChevronDown}
                placement="bottom-end"
                portalContainer={inline ? null : menuContainer}
                onOpenChange={setOpenWith}
                items={[
                  ...(openerError
                    ? [
                        {
                          testId: 'attachment-image-open-with-retry',
                          label: t('workbench.workspace_openers_refresh'),
                          description: openerError,
                          icon: RefreshCw,
                          onSelect: () => openerSnapshot.refresh(),
                        },
                      ]
                    : []),
                  ...visibleOpeners.map(opener => {
                    const label = localWorkspaceOpenerLabel(opener, t)
                    return {
                      testId: `attachment-image-open-with-${opener.id}`,
                      label,
                      onSelect: () =>
                        runOpenerAction(label, () =>
                          invokeDesktopHost('workspace.openFile', {
                            path: localPath,
                            opener: opener.id,
                          })
                        ),
                    }
                  }),
                  {
                    testId: 'attachment-image-reveal',
                    label: fileManagerRevealLabel(t),
                    icon: FolderOpen,
                    onSelect: () => runAction(() => revealLocalFile(localPath)),
                  },
                ]}
              />
            </div>
          )}
          <Button
            type="button"
            className={buttonClass}
            data-testid={
              inline ? 'composer-attachment-preview-download' : 'attachment-image-download'
            }
            aria-label={t('image_preview.download')}
            disabled={!url}
            onClick={() => runAction(onDownload)}
          >
            <Download className="size-4" />
          </Button>
          {onEditDrawing && (
            <Button
              type="button"
              className={buttonClass}
              data-testid="attachment-image-edit-drawing"
              aria-label={t('workbench.drawing.edit')}
              disabled={!url || busy || Boolean(editor.mode)}
              onClick={onEditDrawing}
            >
              <PencilLine className="size-4" aria-hidden="true" />
              <span className="max-md:hidden">{t('workbench.drawing.edit')}</span>
            </Button>
          )}
          {!inline && openPanel && (
            <Button
              type="button"
              className={buttonClass}
              data-testid="attachment-image-open-in-panel"
              aria-label={t('image_preview.open_panel')}
              disabled={!url || busy || Boolean(editor.mode)}
              onClick={() => {
                if (editor.mode || busy) return
                openPanel({
                  filename,
                  contentType: attachment.mime_type,
                  loadFile,
                  image: {
                    localPath,
                    draftAttachmentId: composerAttachmentId,
                    editorScope: editSubmission?.scope,
                    comments: attachment.image_markup_comments ?? [],
                  },
                })
                requestClose()
              }}
            >
              <PanelRightOpen className="size-4" />
              <span className="max-md:hidden">{t('image_preview.open_panel')}</span>
            </Button>
          )}
          {!inline && (
            <Button
              type="button"
              className={buttonClass}
              data-testid="attachment-image-lightbox-close"
              aria-label={t('image_preview.close')}
              onClick={requestClose}
            >
              <X className="size-4" />
            </Button>
          )}
        </div>
      </header>
      {url ? (
        <ZoomableImage
          key={url}
          src={url}
          alt={filename}
          controls={controls}
          imageTestId="attachment-image-lightbox-image"
          localPath={localPath}
          className={cn('pb-10', inline ? 'px-2' : 'px-10')}
          imageClassName="shadow-lg"
          onLoad={setImageSize}
          onError={onError}
          onBackdropClick={inline ? undefined : requestClose}
        >
          {editSubmission && editor.surface}
        </ZoomableImage>
      ) : (
        <div className="m-auto flex items-center gap-2 text-sm text-muted-foreground" role="status">
          {loading ? <Loader2 className="size-4 animate-spin" /> : <ImageIcon className="size-4" />}
          {t(loading ? 'image_preview.loading' : 'image_preview.load_failed')}
        </div>
      )}
      {onPrevious && onNext && !editor.mode && !busy && (
        <ImageNavigationButtons onPrevious={onPrevious} onNext={onNext} />
      )}
      <div ref={setMenuContainer} />
      {url && editSubmission && editor.toolbar}
      {(error || busy) && (
        <div
          className="absolute inset-x-2 bottom-20 z-20 mx-auto w-fit rounded-lg bg-popover px-3 py-2 text-sm shadow-md"
          role={error ? 'alert' : 'status'}
        >
          {error ??
            t(
              composerAttachmentId !== undefined && editor.mode === 'markup'
                ? 'image_preview.saving'
                : 'image_preview.sending'
            )}
        </div>
      )}
    </DialogSurface>
  )
}
