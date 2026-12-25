import { useCallback, useMemo, useState, useSyncExternalStore } from 'react'
import { createAsyncResource } from '@wegent/chat-core/async-resource'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import type { WorkspacePreviewSource } from './workspacePreviewSource'
import { isHtmlFile } from './workspaceFileTypes'
import { PAGE_BYTES, readTextPage } from './previewTextPage'
import type { WorkspaceFilePreviewProps } from './WorkspaceFilePreview'

type Props = WorkspaceFilePreviewProps & { source: WorkspacePreviewSource }

function containsLine(content: string, line: number) {
  let start = 0
  for (let i = 1; i < line; i++) {
    start = content.indexOf('\n', start) + 1
    if (!start || start === content.length) return false
  }
  return true
}

export function WorkspaceStreamPreview({
  source,
  render,
  ...props
}: Props & {
  render: (props: WorkspaceFilePreviewProps) => React.ReactNode
}) {
  const { t } = useTranslation('common')
  const [page, setPage] = useState(0)
  const [progress, setProgress] = useState(0)
  const [failed, setFailed] = useState<WorkspacePreviewSource | null>(null)
  const text = props.file
  const document = text && isHtmlFile(text.name) && props.previewMode !== 'source'
  const media = /^(video|audio)\//.test(source.type)
  const prefix = source.prefix
  const target = Math.max(props.targetLineStart ?? 0, props.targetLineEnd ?? 0)
  const outside = useMemo(
    () => page === 0 && target > 0 && prefix != null && !containsLine(prefix, target),
    [page, target, prefix]
  )
  const sourceMode = Boolean(text && !document)
  const streamOnly = Boolean(text || media)
  const resource = useMemo(
    () =>
      createAsyncResource(
        source.path,
        async signal => {
          const stream = await source.open(
            signal,
            sourceMode,
            streamOnly && window.weworkPreview ? undefined : setProgress,
            () => setFailed(source)
          )
          try {
            signal.throwIfAborted()
            if (streamOnly) return { stream }
            // Let Chromium back the Blob with disk instead of keeping an array of chunks
            // and copying it again into a contiguous renderer allocation.
            const response = stream.blob ? undefined : await fetch(stream.url, { signal })
            if (response && (!response.ok || !response.body)) throw new Error('Cannot load preview')
            const blob = stream.blob ?? (await response!.blob())
            if (blob.size !== stream.size) throw new Error('Incomplete preview')
            const file = new File([blob], source.name, { type: source.type })
            stream.close()
            return { stream, file }
          } catch (error) {
            stream.close()
            throw error
          }
        },
        { release: result => result.stream.close() }
      ),
    [source, streamOnly, sourceMode]
  )
  const state = useSyncExternalStore(resource.subscribe, resource.getSnapshot)
  const stream = state.data?.stream
  const paged = Boolean(page > 0 && text && !document && stream)
  const pages = useMemo(
    () =>
      createAsyncResource(String(page), signal =>
        paged && stream ? readTextPage(stream, page, prefix, signal) : Promise.resolve(null)
      ),
    [stream, page, paged, prefix]
  )
  const content = useSyncExternalStore(pages.subscribe, pages.getSnapshot)
  const error = failed === source || state.status === 'error'
  if (error || !stream) {
    return render({
      file: null,
      loading: !error,
      onRetry: props.onRetry,
      loadingProgress: progress ? { loadedBytes: progress, totalBytes: 100 } : null,
      error: error ? t('workbench.workspace_file_preview_failed') : null,
    })
  }
  if (document) return render({ ...props, streamUrl: stream.url })
  if (media)
    return (
      <WorkspaceMediaPreview
        type={source.type}
        source={stream.url}
        onError={() => setFailed(source)}
      />
    )
  if (!text)
    return render({
      ...props,
      binaryFile: { ...source, size: stream.size, file: state.data!.file! },
    })
  const pageText = page ? content.data! : text.content
  const total = Math.ceil(stream.size / PAGE_BYTES)
  return (
    <div className="flex min-w-0 flex-1 flex-col">
      {outside && (
        <div role="status" className="px-3 py-1 text-xs text-muted-foreground">
          {t('workbench.workspace_line_outside_page')}
        </div>
      )}
      <div key={source.traceId + '/' + page} className="flex min-h-0 flex-1">
        {paged && content.data == null
          ? render({
              file: null,
              loading: content.status !== 'error',
              error:
                content.status === 'error' ? t('workbench.workspace_file_preview_failed') : null,
              onRetry: () => void pages.reload(),
            })
          : render({
              ...props,
              file: {
                ...text,
                revision: [text.revision, source.traceId, page].join(':'),
                content: pageText,
                truncated: false,
              },
              editedContent: pageText,
              targetLineStart: page || outside ? undefined : props.targetLineStart,
              targetLineEnd: page || outside ? undefined : props.targetLineEnd,
              onAddCodeComment: page ? undefined : props.onAddCodeComment,
            })}
      </div>
      <div className="flex shrink-0 items-center justify-center gap-2 border-t border-border py-1 text-xs">
        <Button
          variant="ghost"
          size="sm"
          data-testid="workspace-preview-previous"
          disabled={!page}
          onClick={() => setPage(page - 1)}
        >
          {t('workbench.workspace_previous_page')}
        </Button>
        <span aria-live="polite">
          {page + 1} / {total}
        </span>
        <Button
          variant="ghost"
          size="sm"
          data-testid="workspace-preview-next"
          disabled={page + 1 >= total}
          onClick={() => setPage(page + 1)}
        >
          {t('workbench.workspace_next_page')}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          data-testid="workspace-preview-end"
          disabled={page + 1 >= total}
          onClick={() => setPage(total - 1)}
        >
          {t('workbench.workspace_last_page')}
        </Button>
      </div>
    </div>
  )
}

export function WorkspaceMediaPreview({
  source,
  type,
  onError,
}: {
  source: File | string
  type: string
  onError?: () => void
}) {
  const Media = type.startsWith('audio/') ? 'audio' : 'video'
  const bind = useCallback(
    (element: HTMLMediaElement | null) => {
      if (!element) return
      const url = typeof source === 'string' ? source : URL.createObjectURL(source)
      element.src = url
      return () => {
        element.removeAttribute('src')
        element.load()
        if (typeof source !== 'string') URL.revokeObjectURL(url)
      }
    },
    [source]
  )
  return (
    <Media
      data-testid="workspace-video-preview"
      controls
      preload="metadata"
      ref={bind}
      onError={onError}
      className="h-full min-h-0 w-full flex-1 bg-background"
    />
  )
}
