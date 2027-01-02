import { ElectronEmbeddedBrowserView } from '@/components/layout/workspace-panels/ElectronEmbeddedBrowserView'
import { readRightWorkspacePanelLayoutRect } from '@/components/layout/workspace-panels/rightWorkspacePanelGeometry'
import { useTranslation } from '@/hooks/useTranslation'
import { isDesktopRuntime, isElectronRuntime } from '@/lib/runtime-environment'
import { useElementGeometry } from '@wegent/collaboration/dom-events'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { Loader2 } from 'lucide-react'
import { useCallback, useMemo, useRef, useSyncExternalStore } from 'react'
import { createAppIframeResource } from './appIframeResource'
import { TEMPORARY_WEGENT_PREFIX } from '../../../electron/src/shared/browser-open-target'

interface AppIframeProps {
  active?: boolean
  backdrop?: boolean
  appKey: string
  edgeToEdge?: boolean
  embeddedBrowserLabel?: string
  embeddedBrowserOwner?: string
  src: string
  title: string
  waitForContent?: boolean
  workspaceTabId?: string
}

const APP_IFRAME_SANDBOX = [
  'allow-scripts',
  'allow-same-origin',
  'allow-forms',
  'allow-popups',
  'allow-popups-to-escape-sandbox',
].join(' ')

function nativeLabel(appKey: string, workspaceTabId?: string) {
  return `app-${appKey}-${workspaceTabId ?? 'default'}`
}

function AppIframeLoading({ name }: { name: string }) {
  const { t } = useTranslation('common')
  const message = t('app_iframe.loading', { name })
  return (
    <div
      role="status"
      className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-background px-6 text-center"
    >
      <Loader2
        aria-hidden="true"
        className="h-6 w-6 animate-spin text-text-secondary motion-reduce:animate-none"
      />
      <span className="max-w-full break-words text-sm text-text-secondary">{message}</span>
    </div>
  )
}

export function AppIframe({
  active = true,
  backdrop = false,
  appKey,
  edgeToEdge = false,
  embeddedBrowserLabel,
  embeddedBrowserOwner,
  src,
  title,
  waitForContent = false,
  workspaceTabId,
}: AppIframeProps) {
  const { t } = useTranslation('common')
  const native = isDesktopRuntime()
  const electron = isElectronRuntime()
  const hostRef = useRef<HTMLDivElement>(null)
  const label = embeddedBrowserLabel ?? nativeLabel(appKey, workspaceTabId)
  const source = useMemo(
    () => createAppIframeResource(native, label, embeddedBrowserOwner),
    [label, native, embeddedBrowserOwner]
  )
  const bindViewport = useCallback(
    (element: HTMLDivElement | null) => {
      hostRef.current = element
      return source.bindViewport(element)
    },
    [source]
  )
  const geometry = useElementGeometry(
    [hostRef],
    native && (active || backdrop),
    readRightWorkspacePanelLayoutRect
  )
  const viewport = geometry?.elements[0]
  const bounds = useMemo(
    () =>
      viewport && viewport.width >= 1 && viewport.height >= 1
        ? { x: viewport.left, y: viewport.top, width: viewport.width, height: viewport.height }
        : null,
    [viewport]
  )
  const viewportActive = active && (!native || bounds !== null)
  const subscribe = useCallback(
    (notify: () => void) =>
      source.subscribe(notify, {
        src,
        active: viewportActive,
        waitForContent,
        bounds,
      }),
    [source, src, viewportActive, waitForContent, bounds]
  )
  const snapshot = useSyncExternalStore(subscribe, source.getSnapshot)
  const bindFrame = useCallback(
    (frame: HTMLIFrameElement | null) => source.bindFrame(frame, src, snapshot.retryVersion),
    [source, src, snapshot.retryVersion]
  )
  const loading = snapshot.src !== src || snapshot.loading
  const error = snapshot.src === src && snapshot.error

  return (
    <div
      ref={bindViewport}
      className={
        edgeToEdge
          ? 'relative h-full overflow-hidden bg-background'
          : 'app-view-surface relative h-full overflow-hidden rounded-t-xl border-x-0 border-b-0 border-t border-border/60 bg-background'
      }
      data-testid={`app-iframe-${appKey}`}
      data-embedded-browser-label={label}
      data-workspace-tab-id={workspaceTabId}
      data-src={label.startsWith(TEMPORARY_WEGENT_PREFIX) ? undefined : src}
    >
      {electron && (
        <ElectronEmbeddedBrowserView
          active={viewportActive || (backdrop && Boolean(bounds) && !loading && !error)}
          contentHidden={waitForContent && (loading || error)}
          inputMode={backdrop ? 'inert' : 'interactive'}
          label={label}
          visualRect={null}
        />
      )}
      {loading && !error && <AppIframeLoading name={title} />}
      {error && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-surface">
          <span role="alert" className="text-sm text-text-secondary">
            {t('app_iframe.load_failed', { name: title })}
          </span>
          <ControlButton
            variant="unstyled"
            type="button"
            onClick={source.retry}
            className="text-sm text-primary hover:underline"
            data-testid={`app-webview-retry-${title.toLowerCase()}`}
          >
            {t('app_iframe.retry')}
          </ControlButton>
        </div>
      )}
      {!native && (
        <iframe
          key={`${src}:${snapshot.retryVersion}`}
          ref={bindFrame}
          src={src}
          title={title}
          className="w-full h-full border-none"
          onLoad={event => source.webLoaded(event.currentTarget)}
          onError={event => source.webFailed(event.currentTarget)}
          sandbox={APP_IFRAME_SANDBOX}
        />
      )}
    </div>
  )
}
