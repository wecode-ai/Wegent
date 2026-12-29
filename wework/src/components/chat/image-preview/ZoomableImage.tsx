import {
  useCallback,
  useMemo,
  useRef,
  useState,
  type PointerEvent,
  type SyntheticEvent,
  type ReactNode,
  type ComponentProps,
} from 'react'
import { cn } from '@/lib/utils'
import { createPortal, flushSync } from 'react-dom'
import { useDOMEvent, useElementGeometry } from '@wegent/collaboration/dom-events'
import { ChevronDown } from 'lucide-react'
import { useTranslation } from '@/hooks/useTranslation'
import { SelectContent, SelectItem, SelectRoot } from '@wegent/collaboration/controls/SelectParts'
import { SelectTrigger } from '@ui-sdk/react/select'

const zoomLevels = [10, 25, 50, 100, 150, 200, 300, 400]

interface ZoomableImageProps {
  src: string
  alt: string
  controls: HTMLElement | null
  className?: string
  imageClassName?: string
  imageTestId: string
  localPath?: string | null
  onLoad?: (size: { width: number; height: number }) => void
  onError?: ComponentProps<'img'>['onError']
  onBackdropClick?: () => void
  children?: ReactNode
}

export function ZoomableImage({
  src,
  alt,
  controls,
  className,
  imageClassName,
  imageTestId,
  localPath,
  onLoad,
  onError,
  onBackdropClick,
  children,
}: ZoomableImageProps) {
  const { t } = useTranslation('common')
  const [zoom, setZoom] = useState<number | null>(null)
  const [imageSize, setImageSize] = useState<{ width: number; height: number } | null>(null)
  const viewport = useRef<HTMLDivElement>(null)
  const [viewportElement, setViewportElement] = useState<HTMLDivElement | null>(null)
  const pending = useRef<{ frame: number; zoom: number; x: number; y: number } | null>(null)
  const setViewport = useCallback((element: HTMLDivElement | null) => {
    if (pending.current) {
      cancelAnimationFrame(pending.current.frame)
      pending.current = null
    }
    viewport.current = element
    setViewportElement(element)
  }, [])
  const imageElement = useRef<HTMLImageElement>(null)
  const viewportGeometry = useElementGeometry([viewport], Boolean(imageSize))?.elements[0]
  const viewportSize = useMemo(() => {
    const element = viewport.current
    if (!element || !viewportGeometry) return null
    const style = getComputedStyle(element)
    const padding = (name: 'paddingLeft' | 'paddingRight' | 'paddingTop' | 'paddingBottom') =>
      Number.parseFloat(style[name]) || 0
    return {
      width: Math.max(0, viewportGeometry.width - padding('paddingLeft') - padding('paddingRight')),
      height: Math.max(
        0,
        viewportGeometry.height - padding('paddingTop') - padding('paddingBottom')
      ),
    }
  }, [viewportGeometry])
  const fitZoom =
    imageSize && viewportSize && viewportSize.width > 0 && viewportSize.height > 0
      ? Math.min(
          100,
          (100 * viewportSize.width) / imageSize.width,
          (100 * viewportSize.height) / imageSize.height
        )
      : 100

  const scale = (zoom ?? fitZoom) / 100
  useDOMEvent<WheelEvent>(
    viewportElement,
    'wheel',
    event => {
      if (!event.deltaY || event.shiftKey) return
      // Leave scrolling in editors and comment fields alone.
      if (
        !event.ctrlKey &&
        event.target !== viewportElement &&
        event.target !== imageElement.current
      )
        return
      event.preventDefault()
      event.stopPropagation()
      const image = imageElement.current
      if (!image) return
      const zoomPercent = pending.current?.zoom ?? zoom ?? fitZoom
      const delta = event.deltaMode === 0 ? event.deltaY : event.deltaY * 16
      const factor = Math.exp(
        -Math.max(-0.25, Math.min(0.25, delta * (event.ctrlKey ? 0.01 : 0.002)))
      )
      const next = Math.min(400, Math.max(Math.min(10, fitZoom), zoomPercent * factor))
      if (next === zoomPercent) return

      if (pending.current) {
        pending.current.zoom = next
        pending.current.x = event.clientX
        pending.current.y = event.clientY
        return
      }
      pending.current = {
        frame: requestAnimationFrame(applyZoom),
        zoom: next,
        x: event.clientX,
        y: event.clientY,
      }
    },
    { enabled: Boolean(imageSize && viewportElement), passive: false }
  )

  function applyZoom() {
    const change = pending.current
    pending.current = null
    const image = imageElement.current
    if (!change || !image) return
    const { zoom: next, x: clientX, y: clientY } = change
    const before = image.getBoundingClientRect()
    if (!before.width || !before.height) return
    const x = Math.min(1, Math.max(0, (clientX - before.left) / before.width))
    const y = Math.min(1, Math.max(0, (clientY - before.top) / before.height))
    flushSync(() => setZoom(next))
    const after = image.getBoundingClientRect()
    const element = viewport.current
    if (!element) return
    element.scrollLeft += after.left + x * after.width - clientX
    element.scrollTop += after.top + y * after.height - clientY
  }

  const backdropPress = useRef(false)
  const drag = useRef<{ id: number; x: number; y: number } | null>(null)
  const canPan = (zoom ?? fitZoom) > fitZoom
  const imageProps = {
    ref: imageElement,
    draggable: false,
    style: imageSize
      ? { width: imageSize.width * scale, height: imageSize.height * scale }
      : undefined,
    className: canPan ? 'cursor-grab active:cursor-grabbing' : '',
    onLoad(event: SyntheticEvent<HTMLImageElement>) {
      const { naturalWidth, naturalHeight } = event.currentTarget
      if (naturalWidth > 0 && naturalHeight > 0) {
        const size = { width: naturalWidth, height: naturalHeight }
        setImageSize(size)
        onLoad?.(size)
      }
    },
    onPointerDown(event: PointerEvent<HTMLImageElement>) {
      const element = viewport.current
      if (!canPan || !element || event.button !== 0 || !event.isPrimary) return
      event.currentTarget.setPointerCapture(event.pointerId)
      drag.current = {
        id: event.pointerId,
        x: event.clientX + element.scrollLeft,
        y: event.clientY + element.scrollTop,
      }
    },
    onPointerMove(event: PointerEvent<HTMLImageElement>) {
      const element = viewport.current
      if (!element || drag.current?.id !== event.pointerId) return
      element.scrollLeft = drag.current.x - event.clientX
      element.scrollTop = drag.current.y - event.clientY
    },
    onLostPointerCapture() {
      drag.current = null
    },
  }

  const percentage = zoom === null ? null : Math.round(zoom * 10) / 10
  const control = (
    <SelectRoot
      value={percentage === null ? 'fit' : String(percentage)}
      onValueChange={value => setZoom(value && value !== 'fit' ? Number(value) : null)}
    >
      <SelectTrigger
        data-testid="attachment-image-zoom-value"
        aria-label={t('image_preview.zoom')}
        className="flex min-h-9 shrink-0 items-center gap-2 rounded-full border border-border bg-background px-3 text-sm shadow-sm hover:bg-muted focus-visible:outline focus-visible:outline-2 max-md:min-h-11 max-md:min-w-11"
      >
        {percentage === null
          ? `${Math.round(fitZoom)}% · ${t('image_preview.fit')}`
          : `${percentage}%`}
        <ChevronDown className="size-3.5" />
      </SelectTrigger>
      <SelectContent container={controls}>
        <SelectItem value="fit">
          {Math.round(fitZoom)}% · {t('image_preview.fit')}
        </SelectItem>
        {(percentage === null || zoomLevels.includes(percentage)
          ? zoomLevels
          : [...zoomLevels, percentage].sort((a, b) => a - b)
        ).map(level => (
          <SelectItem key={level} value={String(level)}>
            {level}%
          </SelectItem>
        ))}
      </SelectContent>
    </SelectRoot>
  )
  return (
    <div
      ref={setViewport}
      className={cn('flex min-h-0 min-w-0 flex-1 overflow-auto', className)}
      data-testid="attachment-image-viewport"
      onPointerDownCapture={event => {
        backdropPress.current = event.target === event.currentTarget
      }}
      onPointerCancelCapture={() => {
        backdropPress.current = false
      }}
      onClick={event => {
        const dismiss = backdropPress.current && event.target === event.currentTarget
        backdropPress.current = false
        if (dismiss) onBackdropClick?.()
      }}
    >
      {controls && createPortal(control, controls)}
      <div className="relative m-auto w-fit shrink-0">
        <img
          {...imageProps}
          src={src}
          alt={alt}
          data-testid={imageTestId}
          data-context-image-filename={alt}
          data-context-image-local-path={localPath ?? undefined}
          className={cn(
            'block max-w-none select-none object-contain',
            imageClassName,
            imageProps.className
          )}
          onError={onError}
        />
        {children}
      </div>
    </div>
  )
}
