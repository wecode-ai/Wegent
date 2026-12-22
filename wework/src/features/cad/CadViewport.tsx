import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import { readElementSizeRect, useElementGeometry } from '@wegent/collaboration/dom-events'
import { RotateCcw, Ruler } from 'lucide-react'
import { useCallback, useRef, useState } from 'react'
import type { ViewMesh } from './geometry'
import { createViewport, createRenderer } from './viewport'

export function CadViewport({ mesh }: { mesh: ViewMesh }) {
  const { t } = useTranslation('common')
  const container = useRef<HTMLDivElement>(null)
  const size = useElementGeometry([container], true, readElementSizeRect)?.elements[0]
  const view = useRef<ReturnType<typeof createViewport> | null>(null)
  const start = useRef<{ x: number; y: number } | null>(null)
  const [measure, setMeasure] = useState(false)
  const [distance, setDistance] = useState<number | null>()
  const [failed, setFailed] = useState(false)
  const renderer = useRef<ReturnType<typeof createRenderer> | null>(null)
  const attach = useCallback((canvas: HTMLCanvasElement | null) => {
    if (!canvas) return
    try {
      const instance = createRenderer(canvas)
      renderer.current = instance
      return () => {
        instance.dispose()
        renderer.current = null
      }
    } catch {
      setFailed(true)
    }
  }, [])
  const bindModel = useCallback(
    (node: HTMLDivElement | null) => {
      if (!node || !renderer.current) return
      const instance = createViewport(renderer.current, mesh)
      view.current = instance
      setMeasure(false)
      setDistance(undefined)
      return () => {
        instance.dispose()
        view.current = null
      }
    },
    [mesh]
  )
  const resize = useCallback(
    (node: HTMLDivElement | null) => {
      container.current = node
      if (node && size && view.current?.mesh === mesh) view.current.resize(size.width, size.height)
    },
    [size, mesh]
  )
  const hint = measure
    ? distance === undefined
      ? t('cad.first')
      : distance === null
        ? t('cad.second')
        : `${distance.toFixed(2)} mm`
    : t('cad.rotate')
  return (
    <>
      <div className="flex flex-wrap items-center gap-1 px-3 py-1">
        <span data-testid="cad-size" className="mr-auto text-sm tabular-nums">
          {mesh.size.map(n => Number(n.toFixed(3))).join(' × ')} mm
        </span>
        {!failed && (
          <>
            <Button
              type="button"
              size="sm"
              variant={measure ? 'secondary' : 'ghost'}
              data-testid="cad-measure"
              aria-pressed={measure}
              onClick={() => {
                view.current?.measure(!measure)
                setMeasure(!measure)
                setDistance(undefined)
              }}
            >
              <Ruler />
              {t('cad.measure')}
            </Button>
            <Button
              type="button"
              size="icon"
              variant="ghost"
              data-testid="cad-reset"
              aria-label={t('cad.reset')}
              onClick={() => view.current?.reset()}
            >
              <RotateCcw />
            </Button>
          </>
        )}
      </div>
      <div ref={resize} className="relative min-h-48 flex-1 overflow-hidden bg-bg-surface">
        {failed ? (
          <p className="p-4 text-sm" role="alert">
            {t('cad.graphics')}
          </p>
        ) : (
          <div ref={bindModel} className="absolute inset-0">
            <canvas
              ref={attach}
              tabIndex={0}
              aria-label={t('cad.canvas')}
              data-testid="cad-canvas"
              className={`block h-full w-full focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus ${measure ? 'cursor-crosshair' : 'cursor-grab active:cursor-grabbing'}`}
              onKeyDown={e => {
                if (view.current?.key(e.key)) e.preventDefault()
              }}
              onPointerDown={e => {
                start.current =
                  e.isPrimary && e.button === 0 ? { x: e.clientX, y: e.clientY } : null
              }}
              onPointerUp={e => {
                const p = start.current
                start.current = null
                if (!measure || !p || Math.hypot(e.clientX - p.x, e.clientY - p.y) > 4) return
                const result = view.current?.pick(e.clientX, e.clientY)
                if (result !== undefined) setDistance(result)
              }}
            />
            <output
              className="pointer-events-none absolute inset-x-2 bottom-2 mx-auto w-fit rounded-md bg-background/90 px-2 py-1 text-center text-xs text-text-secondary"
              data-testid="cad-hint"
            >
              {hint}
            </output>
          </div>
        )}
      </div>
    </>
  )
}
