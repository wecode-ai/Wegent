import {
  memo,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import { Maximize2 } from 'lucide-react'
import { IconButton } from '@wegent/collaboration/controls/IconButton'
import { useMarkdownWindowingScope } from '@wegent/collaboration/markdown'
import {
  createAsyncResource,
  getIdleResourceSnapshot,
  subscribeIdleResource,
} from '@wegent/chat-core/async-resource'
import { subscribeFrameMessages } from '@/lib/frameMessages'
import { devicePathBasename } from '@/lib/device-workspace-path'
import { localHtmlBrowserUrl } from './assistantMarkdownLinks'
import {
  VisualizationBrowserButton,
  VisualizationDialog,
} from './CodexInlineVisualizationHostDialog'
import { forwardVisualizationWheel, withVisualizationWheel } from './inlineVisualizationScroll'
import {
  CODEX_VISUALIZATION_HOST_STYLES,
  INITIAL_VISUALIZATION_HEIGHT,
  VISUALIZATION_RESIZE_TYPE,
  escapeHtmlAttribute,
  resolveVisualizationPath,
  visualizationFrameHeight,
  visualizationResizeObserver,
} from '@wegent/chat-core/inline-visualization'
import { readInlineVisualizationHtml } from '@/desktop/inlineVisualization'
import { useOptionalAppearance } from '@/features/appearance'
import { useTranslation } from '@/hooks/useTranslation'
import { Button } from '@/components/ui/button'
import type { TurnFileChangesSummary } from '@/types/api'
import {
  readVisualizationThemeVariables,
  createVisualizationThemeObservation,
  VISUALIZATION_THEME_PROPERTIES,
} from '@/lib/visualization-theme'

const THEME_MESSAGE_TYPE = 'wework-inline-visualization-theme'
const ESCAPE_MESSAGE_TYPE = 'wework-inline-visualization-escape'

// Publish files that finish in separate IPC tasks together. Deferring measurement
// instead would leave the virtualizer one frame behind the visible cards.
const readyDocuments = new Set<() => void>()
let documentFrame: number | undefined

function waitForDocumentFrame(signal: AbortSignal) {
  signal.throwIfAborted()
  return new Promise<void>(resolve => {
    const finish = () => {
      signal.removeEventListener('abort', finish)
      readyDocuments.delete(finish)
      if (readyDocuments.size === 0 && documentFrame !== undefined) {
        cancelAnimationFrame(documentFrame)
        documentFrame = undefined
      }
      resolve()
    }
    signal.addEventListener('abort', finish, { once: true })
    readyDocuments.add(finish)
    documentFrame ??= requestAnimationFrame(() => {
      documentFrame = undefined
      readyDocuments.forEach(ready => ready())
    })
  })
}

export const CodexInlineVisualizationHost = memo(function CodexInlineVisualizationHost({
  file,
  fileChanges,
  mode,
  title,
}: {
  file: string
  fileChanges?: TurnFileChangesSummary
  mode?: 'wide'
  title?: string
}) {
  const { t } = useTranslation('chat')
  const theme = useOptionalAppearance()?.resolvedMode ?? 'light'
  const sourcePath = resolveVisualizationPath(file, fileChanges)
  const sourceUrl = sourcePath ? localHtmlBrowserUrl(sourcePath) : null
  const [frameHeight, setFrameHeight] = useState(INITIAL_VISUALIZATION_HEIGHT)
  const [expandedUrl, setExpandedUrl] = useState<string | null>(null)
  const inlineSlot = useRef<HTMLDivElement>(null)
  const frameRef = useRef<HTMLIFrameElement>(null)
  const [resizeToken] = useState(() => crypto.randomUUID())

  const [themeObservation] = useState(() => createVisualizationThemeObservation(theme))
  const subscribeTheme = useCallback(
    (listener: () => void) => themeObservation.subscribe(listener, theme),
    [themeObservation, theme]
  )
  const palette = useSyncExternalStore(
    subscribeTheme,
    themeObservation.getSnapshot,
    themeObservation.getServerSnapshot
  )
  const resource = useMemo(
    () =>
      createAsyncResource(
        sourceUrl ?? '',
        async signal => {
          if (!sourcePath || !sourceUrl) throw new Error('A visualization source is required')
          const fragment = await readInlineVisualizationHtml(sourcePath)
          await waitForDocumentFrame(signal)
          signal.throwIfAborted()
          return URL.createObjectURL(
            new Blob(
              [
                buildVisualizationDocument(
                  fragment,
                  sourceUrl,
                  resizeToken,
                  themeObservation.getSnapshot().mode
                ),
              ],
              { type: 'text/html;charset=utf-8' }
            )
          )
        },
        {
          release: url => URL.revokeObjectURL(url),
          failure(error) {
            console.error('[Wework] Failed to load inline visualization:', sourcePath, error)
          },
        }
      ),
    [resizeToken, sourcePath, sourceUrl, themeObservation]
  )
  const { status, data: frameUrl } = useSyncExternalStore(
    sourcePath && sourceUrl ? resource.subscribe : subscribeIdleResource,
    resource.getSnapshot,
    getIdleResourceSnapshot
  )
  const updateFrameTheme = useCallback(() => {
    frameRef.current?.contentWindow?.postMessage(
      {
        type: THEME_MESSAGE_TYPE,
        token: resizeToken,
        theme: palette.mode,
        variables: palette.variables,
      },
      '*'
    )
  }, [resizeToken, palette])
  const attachFrame = useCallback(
    (frame: HTMLIFrameElement | null) => {
      frameRef.current = frame
      const source = frame?.contentWindow
      if (!frame || !source) return
      updateFrameTheme()
      let resizeFrame: number | undefined
      let pendingHeight: number
      const unsubscribe = subscribeFrameMessages(source, event => {
        // The expanded viewport owns its scrolling and must not resize the transcript row.
        if (frame.parentElement !== inlineSlot.current) {
          if (event.data?.type === ESCAPE_MESSAGE_TYPE && event.data.token === resizeToken) {
            setExpandedUrl(null)
          }
          return
        }
        if (isResizeMessage(event.data, resizeToken)) {
          // Let React commit sibling card resizes together before measuring their row.
          pendingHeight = visualizationFrameHeight(event.data.height)
          if (resizeFrame !== undefined) return
          resizeFrame = requestAnimationFrame(() => {
            resizeFrame = undefined
            setFrameHeight(pendingHeight)
          })
        } else {
          forwardVisualizationWheel(frame, event.data, resizeToken)
        }
      })
      return () => {
        unsubscribe()
        if (resizeFrame !== undefined) cancelAnimationFrame(resizeFrame)
        frameRef.current = null
      }
    },
    [resizeToken, updateFrameTheme]
  )
  const scope = useMarkdownWindowingScope()
  const containerRef = useRef<HTMLDivElement>(null)
  const failed = status === 'error'
  // Commit the row size before reader compensation can move the frame out of the virtual range.
  useLayoutEffect(() => {
    if (containerRef.current) scope?.onChunkLayout(containerRef.current)
  }, [scope, frameUrl, failed, frameHeight, sourceUrl])
  if (!sourceUrl) return null

  return (
    <div
      ref={containerRef}
      data-scroll-anchor
      data-testid="codex-inline-visualization"
      data-visualization-mode={mode ?? 'inline'}
      className="mb-3"
    >
      {frameUrl ? (
        <div className="flex items-center justify-end gap-1">
          <IconButton
            density="compact"
            aria-label={t('visualization.expand')}
            aria-haspopup="dialog"
            data-testid="codex-inline-visualization-expand"
            onClick={() => setExpandedUrl(frameUrl)}
          >
            <Maximize2 aria-hidden="true" />
          </IconButton>
          <VisualizationBrowserButton sourceUrl={sourceUrl} />
        </div>
      ) : (
        <div
          className="flex min-h-11 items-center justify-between gap-3 px-3 py-2 text-sm text-muted-foreground"
          role={failed ? 'alert' : 'status'}
          data-testid="codex-inline-visualization-status"
        >
          <span>{t(failed ? 'visualization.load_failed' : 'visualization.loading')}</span>
          {failed && (
            <Button
              variant="outline"
              size="sm"
              className="h-11 md:h-7"
              onClick={resource.reload}
              data-testid="codex-inline-visualization-retry"
            >
              {t('visualization.retry')}
            </Button>
          )}
        </div>
      )}
      {frameUrl && (
        <div ref={inlineSlot} style={{ height: frameHeight }}>
          <iframe
            ref={attachFrame}
            title={title ?? file}
            src={frameUrl}
            sandbox="allow-scripts"
            className="block size-full border-0 bg-transparent"
            onLoad={updateFrameTheme}
            data-testid="codex-inline-visualization-frame"
          />
        </div>
      )}
      {expandedUrl === frameUrl && (
        <VisualizationDialog
          frameRef={frameRef}
          title={title || devicePathBasename(file)}
          sourceUrl={sourceUrl}
          onClose={() => setExpandedUrl(null)}
        />
      )}
    </div>
  )
})

function isResizeMessage(
  value: unknown,
  token: string
): value is { type: string; token: string; height: number } {
  if (typeof value !== 'object' || value === null) return false
  const message = value as Record<string, unknown>
  return (
    message.type === VISUALIZATION_RESIZE_TYPE &&
    message.token === token &&
    typeof message.height === 'number' &&
    Number.isFinite(message.height)
  )
}

function buildVisualizationDocument(
  fragment: string,
  sourceUrl: string,
  token: string,
  theme: 'light' | 'dark'
): string {
  const directoryUrl = new URL('.', sourceUrl).href
  const base = `<base href="${escapeHtmlAttribute(directoryUrl)}">`
  const variables = Object.entries(readVisualizationThemeVariables())
    .map(([property, value]) => `${property}:${value.replace(/</g, '\\3c ')};`)
    .join('')
  const themeStyleId = `wework-visualization-theme-${token}`
  const styles = `<style>${CODEX_VISUALIZATION_HOST_STYLES}\n:root { color-scheme: ${theme}; }</style><style id="${escapeHtmlAttribute(themeStyleId)}">:root { ${variables} }</style>`
  const resizeScript = `<script>(()=>{
    const token=${JSON.stringify(token)};
    const properties=${JSON.stringify(VISUALIZATION_THEME_PROPERTIES)};
    const originalProperties=new Map();
    const themeStyle=document.getElementById(${JSON.stringify(themeStyleId)});
    const send=${visualizationResizeObserver(token)};
    addEventListener('keydown',event=>{
      if(event.key==='Escape'&&!event.isComposing&&!event.defaultPrevented) {
        parent.postMessage({type:${JSON.stringify(ESCAPE_MESSAGE_TYPE)},token},'*');
      }
    });
    addEventListener('message',event=>{
      const data=event.data;
      if(event.source!==parent||!data||data.type!==${JSON.stringify(THEME_MESSAGE_TYPE)}||data.token!==token) return;
      if(data.theme!=='light'&&data.theme!=='dark') return;
      document.documentElement.style.colorScheme=data.theme;
      themeStyle.textContent='';
      if(data.variables&&typeof data.variables==='object') {
        const style=document.documentElement.style;
        for(const property of properties) {
          const value=data.variables[property];
          if(typeof value==='string') {
            if(!originalProperties.has(property)) originalProperties.set(property,[style.getPropertyValue(property),style.getPropertyPriority(property)]);
            style.setProperty(property,value);
          } else if(originalProperties.has(property)) {
            const [original,priority]=originalProperties.get(property);
            if(original) style.setProperty(property,original,priority);
            else style.removeProperty(property);
            originalProperties.delete(property);
          }
        }
      }
      send();
    });
  })()</script>`
  return withVisualizationWheel(
    `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${base}${styles}</head><body>${fragment}${resizeScript}</body></html>`,
    token
  )
}
