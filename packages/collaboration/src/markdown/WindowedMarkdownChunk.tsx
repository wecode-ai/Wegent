import {
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { flushSync } from 'react-dom'
import { isOversizedAtomicMarkdownChunk } from './assistantMarkdownWindowing'
import {
  MarkdownWindowingDisabledContext,
  useMarkdownWindowingScope,
  type MarkdownWindowingScope,
} from './MarkdownWindowingScope'
import { getScrollViewportElement } from '../conversation/scrollViewportElement'
import { splitMarkdownCodeBlocks } from './markdownCodeBlocks'
import { diagramPreviewHeight } from './diagramLayout'
import {
  DIAGRAM_PRE_RENDER_DISTANCE,
  isNearMarkdownViewport as isNearViewport,
  observeMarkdownViewport,
  windowViewport,
} from './markdownViewport'
import {
  getConversationDiagnosticContext,
  isConversationDiagnosticsEnabled,
  recordConversationDiagnostic,
} from '../conversation/conversationDiagnostics'
import {
  findLayoutResizingHost,
  getSelfLayoutResizingHost,
  onLayoutResizingSettled,
} from '../layoutResizing'

interface ChunkLayout {
  content: string
  width: number
  height: number
  scope: MarkdownWindowingScope | null
}

interface PlaceholderLayout extends Omit<ChunkLayout, 'height'> {
  height?: number
  measuredRowWidth?: number
}

export function WindowedMarkdownChunk({
  chunkIndex,
  content,
  eager,
  children,
}: {
  chunkIndex: number
  content: string
  eager: boolean
  children: ReactNode
}) {
  const scope = useMarkdownWindowingScope()
  const windowingDisabled = useContext(MarkdownWindowingDisabledContext)
  const chunkRef = useRef<HTMLDivElement>(null)
  // Keep indivisible long chunks mounted across streaming completion and reopening.
  // Search expands chunks in place so existing Markdown and code DOM stay mounted.
  const effectiveEager = eager || windowingDisabled || isOversizedAtomicMarkdownChunk(content)
  const placeholderContent = effectiveEager ? undefined : content
  const blocks = useMemo(
    () => (placeholderContent === undefined ? [] : splitMarkdownCodeBlocks(placeholderContent)),
    [placeholderContent]
  )
  const fixedDistance = blocks.some(block => block.kind === 'code' && block.diagram)
    ? DIAGRAM_PRE_RENDER_DISTANCE
    : undefined
  // Unmeasured prose wraps at the actual column width in the placeholder.
  // Only fenced content needs an estimate for its non-prose layout.
  const estimatedHeight = useMemo(
    () =>
      blocks.some(block => block.kind === 'code')
        ? estimateMarkdownChunkHeight(blocks, scope?.rootFontSize)
        : undefined,
    [blocks, scope?.rootFontSize]
  )
  const [nearViewport, setNearViewport] = useState(
    () => typeof IntersectionObserver === 'undefined' || effectiveEager
  )
  const [retainedLayout, setRetainedLayout] = useState<PlaceholderLayout | null>(null)
  const renderedLayoutRef = useRef<ChunkLayout | null>(null)
  const deferredIntersection = useRef(false)
  const previousEagerRef = useRef(effectiveEager)
  const diagnosticLayoutRef = useRef<{
    height: number
    measuredAtMs: number
  } | null>(null)
  const diagnosticDetailsRef = useRef<Record<string, number | boolean>>({})
  const shouldRender = effectiveEager || nearViewport
  const previouslyRenderedRef = useRef(shouldRender)
  const currentRef = useRef({
    content,
    rendered: shouldRender,
    eager: effectiveEager,
  })
  useLayoutEffect(() => {
    currentRef.current = {
      content,
      rendered: shouldRender,
      eager: effectiveEager,
    }
  }, [content, shouldRender, effectiveEager])
  const diagnosticsEnabled = isConversationDiagnosticsEnabled()
  const reservedHeight =
    shouldRender && !diagnosticsEnabled
      ? undefined
      : retainedLayout?.content === content
        ? retainedLayout.height
        : estimatedHeight

  const saveRenderedLayout = useCallback(
    (rect: DOMRect) => {
      const current = currentRef.current
      if (!current.rendered || rect.width <= 0 || rect.height <= 0) return
      const layout = {
        content: current.content,
        width: rect.width,
        height: rect.height,
        scope,
      }
      renderedLayoutRef.current = layout
      // Eager chunks cannot use placeholders; retaining every streamed version would evict useful heights.
      if (!current.eager) scope?.setHeight(layout.content, layout.width, layout.height)
    },
    [scope]
  )
  const retainPlaceholderLayout = useCallback(
    (
      rect: DOMRect,
      content = currentRef.current.content,
      chunk: HTMLElement | null = chunkRef.current
    ) => {
      const previous = renderedLayoutRef.current
      const cached = scope?.getHeight(content, rect.width)
      const previousHeight =
        previous?.content === content && previous.width === rect.width ? previous.height : undefined
      const measured =
        cached !== undefined || (previousHeight !== undefined && previous?.scope === scope)
      // The placeholder can retain old geometry during a split resize. Stamp
      // the owning row's width only when this height comes from real Markdown
      // in the current typography scope; row cache checks need no geometry read.
      const row = measured ? chunk?.closest<HTMLElement>('[data-message-row]') : null
      const rowWidth = row && Math.round(row.getBoundingClientRect().width)
      const layout: PlaceholderLayout = {
        content,
        width: rect.width,
        height: cached ?? previousHeight ?? estimatedHeight,
        scope,
        measuredRowWidth: rowWidth && rowWidth > 0 ? rowWidth : undefined,
      }
      setRetainedLayout(previous =>
        previous?.content === layout.content &&
        previous.width === layout.width &&
        previous.height === layout.height &&
        previous.scope === layout.scope &&
        previous.measuredRowWidth === layout.measuredRowWidth
          ? previous
          : layout
      )
      return layout
    },
    [estimatedHeight, scope]
  )
  const attachChunk = useCallback((chunk: HTMLDivElement | null) => {
    chunkRef.current = chunk
    if (!chunk) return
    return () => {
      chunkRef.current = null
      if (!isConversationDiagnosticsEnabled()) return
      recordConversationDiagnostic('markdown-unmounted', {
        ...diagnosticDetailsRef.current,
        elapsedMs: diagnosticLayoutRef.current
          ? performance.now() - diagnosticLayoutRef.current.measuredAtMs
          : 0,
      })
    }
  }, [])
  useLayoutEffect(() => {
    const chunk = chunkRef.current
    if (shouldRender || !chunk) return
    // Capture range loss before restoring the width-matched height for the owning row.
    scope?.captureNativeScrollRange()
    const layout = retainPlaceholderLayout(chunk.getBoundingClientRect(), content, chunk)
    chunk.style.height = layout.height === undefined ? '' : layout.height + 'px'
    if (layout.measuredRowWidth === undefined) delete chunk.dataset.markdownPlaceholderRowWidth
    else chunk.dataset.markdownPlaceholderRowWidth = String(layout.measuredRowWidth)
  }, [shouldRender, content, retainPlaceholderLayout, scope])
  const viewportRender = useCallback(
    (viewport: DOMRect): (() => void) | undefined => {
      const chunk = chunkRef.current
      if (
        !chunk ||
        scope?.canReadViewport() === false ||
        !viewportHasSize(viewport)
      )
        return
      const rendered = currentRef.current.rendered
      if (rendered && !deferredIntersection.current) return
      deferredIntersection.current = false
      const rect = chunk.getBoundingClientRect()
      const near = isNearViewport(rect, viewport, fixedDistance)
      if (near === rendered) return
      return () => {
        if (!near) {
          saveRenderedLayout(rect)
          retainPlaceholderLayout(rect)
        }
        setNearViewport(near)
      }
    },
    [fixedDistance, retainPlaceholderLayout, saveRenderedLayout, scope]
  )

  // A virtual row can first mount inside the viewport. Complete that chunk and its
  // owning row measurement in the layout phase, before the browser paints placeholders.
  useLayoutEffect(() => {
    const chunk = chunkRef.current
    if (!chunk) return
    const wasEager = previousEagerRef.current
    previousEagerRef.current = effectiveEager
    const materialized = shouldRender && !previouslyRenderedRef.current
    previouslyRenderedRef.current = shouldRender
    if (effectiveEager && !diagnosticsEnabled) {
      // The row owner measures visible content. An eager chunk has no placeholder to size.
      scope?.onChunkLayout(chunk, materialized)
      return
    }
    const rect = chunk.getBoundingClientRect()
    if (shouldRender) {
      saveRenderedLayout(rect)
      scope?.onChunkLayout(chunk, materialized)
    } else {
      const layout = renderedLayoutRef.current
      // Completion can replace a far eager chunk directly with a placeholder.
      if (
        wasEager &&
        !effectiveEager &&
        layout?.content === content &&
        layout.width === rect.width &&
        layout.scope === scope
      )
        scope?.setHeight(layout.content, layout.width, layout.height)
      retainPlaceholderLayout(rect)
      if (scope?.canReadViewport() !== false) {
        const root = getChunkRoot(scope, chunk)
        const resizingHost = root ? getSelfLayoutResizingHost(root) : findLayoutResizingHost(chunk)
        if (!resizingHost) {
          const viewport = root?.getBoundingClientRect() ?? windowViewport()
          if (viewportHasSize(viewport) && isNearViewport(rect, viewport, fixedDistance))
            setNearViewport(true)
        }
      }
    }

    if (!diagnosticsEnabled) return
    const previous = diagnosticLayoutRef.current
    const now = performance.now()
    diagnosticDetailsRef.current = {
      ...getConversationDiagnosticContext(chunk),
      chunkIndex,
      contentLength: content.length,
      lineCount: content.split('\n').length,
      eager: effectiveEager,
      nearViewport,
      rendered: shouldRender,
      reservedHeight: reservedHeight ?? 0,
      retainedHeight: retainedLayout?.content === content ? (retainedLayout.height ?? 0) : 0,
      height: rect.height,
      previousHeight: previous?.height ?? rect.height,
      heightDelta: rect.height - (previous?.height ?? rect.height),
      width: rect.width,
      elapsedMs: previous ? now - previous.measuredAtMs : 0,
    }
    diagnosticLayoutRef.current = { height: rect.height, measuredAtMs: now }
    recordConversationDiagnostic('markdown-layout', diagnosticDetailsRef.current)
  }, [
    chunkIndex,
    content,
    diagnosticsEnabled,
    fixedDistance,
    effectiveEager,
    saveRenderedLayout,
    retainPlaceholderLayout,
    nearViewport,
    reservedHeight,
    retainedLayout,
    scope,
    shouldRender,
  ])

  useLayoutEffect(() => {
    if (effectiveEager) return
    if (scope) return scope.registerViewportCheck(viewport => viewportRender(viewport))
    const root = getChunkRoot(scope, chunkRef.current)
    const target = root ?? window
    const checkViewport = () => {
      const viewport = root?.getBoundingClientRect() ?? windowViewport()
      const render = viewportRender(viewport)
      if (render) flushSync(render)
    }
    target.addEventListener('scroll', checkViewport)
    return () => target.removeEventListener('scroll', checkViewport)
  }, [effectiveEager, scope, viewportRender])

  useLayoutEffect(() => {
    if (effectiveEager || typeof IntersectionObserver === 'undefined') return
    const chunk = chunkRef.current
    if (!chunk) return
    const root = getChunkRoot(scope, chunkRef.current)
    let cancelSettle: (() => void) | null = null
    const evaluateVisibility = (entry?: IntersectionObserverEntry) => {
      if (scope?.canReadViewport() === false) {
        deferredIntersection.current = true
        return
      }
      deferredIntersection.current = false
      const rect = chunk.getBoundingClientRect()
      const viewport = root?.getBoundingClientRect() ?? windowViewport()
      // Entries describe an earlier layout. Recheck before a late callback demotes a visible chunk.
      const near = viewportHasSize(viewport) && isNearViewport(rect, viewport, fixedDistance)
      if (entry && isConversationDiagnosticsEnabled()) {
        recordConversationDiagnostic('markdown-intersection', {
          ...diagnosticDetailsRef.current,
          ...getConversationDiagnosticContext(chunk),
          chunkIndex,
          contentLength: currentRef.current.content.length,
          eager: currentRef.current.eager,
          rendered: currentRef.current.rendered,
          nearViewport: near,
          lineCount: currentRef.current.content.split('\n').length,
          intersection: entry.intersectionRatio,
          height: rect.height,
          width: rect.width,
          rootHeight: entry.rootBounds?.height ?? 0,
          intersectionHeight: entry.intersectionRect?.height ?? 0,
          targetTop: entry.boundingClientRect?.top ?? rect.top,
          scrollerTop: viewport.top,
          scrollerHeight: viewport.height,
        })
        diagnosticLayoutRef.current = {
          height: rect.height,
          measuredAtMs: performance.now(),
        }
      }
      if (!near && currentRef.current.rendered) {
        saveRenderedLayout(rect)
        retainPlaceholderLayout(rect)
      }
      setNearViewport(near)
    }
    const dispose = observeMarkdownViewport(root, chunk, fixedDistance, entries => {
      const entry = entries[0]
      if (!entry) return
      const resizingHost = root ? getSelfLayoutResizingHost(root) : findLayoutResizingHost(chunk)
      if (resizingHost) {
        if (!cancelSettle) {
          cancelSettle = onLayoutResizingSettled(
            resizingHost,
            () => {
              cancelSettle = null
              evaluateVisibility()
            },
            { staggerFrame: true }
          )
        }
        return
      }
      evaluateVisibility(entry)
    })
    return () => {
      cancelSettle?.()
      cancelSettle = null
      dispose()
    }
  }, [
    chunkIndex,
    effectiveEager,
    fixedDistance,
    scope,
    saveRenderedLayout,
    retainPlaceholderLayout,
  ])

  // A visible eager chunk is measured when it leaves eager mode. An offscreen
  // search result can return directly to a placeholder and still needs its height.
  const observeSize = !effectiveEager || !nearViewport
  useLayoutEffect(() => {
    if (!observeSize || typeof ResizeObserver === 'undefined') return
    const chunk = chunkRef.current
    if (!chunk) return
    const root = getChunkRoot(scope, chunkRef.current)
    let cancelSettle: (() => void) | null = null
    const reconcile = () => {
      const rect = chunk.getBoundingClientRect()
      if (currentRef.current.rendered) {
        saveRenderedLayout(rect)
      } else {
        // Keep offscreen geometry until the chunk enters the viewport. A
        // column resize may have a cached height for another width, but
        // applying it here would move the reader after the row resize commit.
        const viewport = root?.getBoundingClientRect() ?? windowViewport()
        const render = viewportRender(viewport)
        if (render) render()
      }
    }
    const observer = new ResizeObserver(() => {
      const resizingHost = root ? getSelfLayoutResizingHost(root) : findLayoutResizingHost(chunk)
      if (resizingHost) {
        if (!cancelSettle) {
          cancelSettle = onLayoutResizingSettled(
            resizingHost,
            () => {
              cancelSettle = null
              reconcile()
            },
            { staggerFrame: true }
          )
        }
        return
      }
      reconcile()
    })
    observer.observe(chunk)
    if (root) observer.observe(root)
    return () => {
      cancelSettle?.()
      cancelSettle = null
      observer.disconnect()
    }
  }, [observeSize, saveRenderedLayout, scope, viewportRender])

  return (
    <div
      ref={attachChunk}
      data-markdown-window-chunk
      data-markdown-chunk-index={chunkIndex}
      data-markdown-window-placeholder={shouldRender ? undefined : ''}
      data-markdown-placeholder-row-width={
        !shouldRender && retainedLayout?.content === content && retainedLayout.scope === scope
          ? retainedLayout.measuredRowWidth
          : undefined
      }
      className={shouldRender ? 'flow-root' : 'overflow-hidden whitespace-pre-wrap leading-6'}
      style={shouldRender ? undefined : { height: reservedHeight }}
    >
      {shouldRender ? children : content}
    </div>
  )
}

function estimateMarkdownChunkHeight(
  blocks: ReturnType<typeof splitMarkdownCodeBlocks>,
  rootFontSize = 16
): number {
  let diagramHeight = 0
  let textLines = 0
  for (const block of blocks) {
    if (block.kind === 'code' && block.diagram) diagramHeight += diagramPreviewHeight(rootFontSize)
    else textLines += block.kind === 'text' ? block.content.split('\n').length : block.lineCount
  }
  return Math.max(120, diagramHeight + Math.min(1_200, textLines * 24))
}

function viewportHasSize(viewport: DOMRect): boolean {
  return viewport.width > 0 && viewport.height > 0
}

function getChunkRoot(
  scope: MarkdownWindowingScope | null,
  chunk: HTMLElement | null
): HTMLElement | null {
  return scope?.scrollElementRef?.current ?? getScrollViewportElement(chunk)
}
