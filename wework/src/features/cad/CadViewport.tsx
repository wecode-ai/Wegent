import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import { readElementSizeRect, useElementGeometry } from '@wegent/collaboration/dom-events'
import { TextField } from '@wegent/collaboration/controls/TextField'
import { RotateCcw, Ruler, MousePointer2, ScanLine, Printer } from 'lucide-react'
import { useCallback, useRef, useState } from 'react'
import type { ViewMesh } from './geometry'
import { createViewport, createRenderer } from './viewport'

const presets = [
  [180, 180, 180],
  [220, 220, 250],
  [256, 256, 256],
  [300, 300, 300],
]
type Mode = 'design' | 'measure' | 'change' | 'section' | 'print'
const tools = { change: MousePointer2, measure: Ruler, section: ScanLine, print: Printer }
interface Props {
  explode?: () => void
  exploded: boolean
  mesh: ViewMesh
  part: number
  append?: (request: string) => void
}

export function CadViewport({ mesh, part, append, explode, exploded }: Props) {
  const { t } = useTranslation('common')
  const container = useRef<HTMLDivElement>(null)
  const size = useElementGeometry([container], true, readElementSizeRect)?.elements[0]
  const view = useRef<ReturnType<typeof createViewport> | null>(null)
  const start = useRef<{ x: number; y: number } | null>(null)
  const [mode, setMode] = useState<Mode>('design')
  const [section, setSection] = useState(0)
  const [bed, setBed] = useState(presets[2])
  const [distance, setDistance] = useState<number | null>()
  const [failed, setFailed] = useState(false)
  const circle = useRef<SVGCircleElement>(null)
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
      setMode('design')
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
  const tool = mode === 'change' && !append ? 'design' : mode
  const configure = useCallback(
    (node: HTMLElement | null) => {
      if (!node || view.current?.mesh !== mesh) return
      view.current.configure(tool, section, bed, part)
      circle.current?.setAttribute('r', '0')
      setDistance(undefined)
    },
    [mesh, tool, section, bed, part]
  )
  const hint =
    tool === 'measure'
      ? distance === undefined
        ? t('cad.first')
        : distance === null
          ? t('cad.second')
          : distance.toFixed(2) + ' mm'
      : tool === 'change'
        ? t('cad.annotate')
        : t('cad.rotate')
  return (
    <>
      <div className="flex flex-wrap items-center gap-1 px-3 py-1">
        <span data-testid="cad-size" className="mr-auto text-sm tabular-nums">
          {mesh.size.map(n => Number(n.toFixed(3))).join(' × ')} mm
        </span>
        {!failed && (
          <>
            {(Object.keys(tools) as (keyof typeof tools)[]).map(key => {
              if (exploded || (key === 'change' && !append)) return null
              const Icon = tools[key]
              return (
                <Button
                  key={key}
                  type="button"
                  size="sm"
                  variant={tool === key ? 'secondary' : 'ghost'}
                  data-testid={'cad-' + key}
                  aria-pressed={tool === key}
                  onClick={() => setMode(tool === key ? 'design' : key)}
                >
                  <Icon />
                  {t('cad.' + key)}
                </Button>
              )
            })}
            {(explode || exploded) && (
              <Button
                data-testid="cad-explode"
                aria-pressed={exploded}
                size="sm"
                variant={exploded ? 'secondary' : 'ghost'}
                disabled={!explode}
                onClick={explode}
              >
                {t(exploded ? 'cad.assemble' : 'cad.explode')}
              </Button>
            )}
            <Button
              type="button"
              size="icon"
              variant="ghost"
              data-testid="cad-reset"
              aria-label={t('cad.reset')}
              onClick={() => {
                view.current?.reset()
                circle.current?.setAttribute('r', '0')
              }}
            >
              <RotateCcw />
            </Button>
          </>
        )}
      </div>
      {tool === 'section' && (
        <input
          className="mx-3"
          data-testid="cad-section-position"
          type="range"
          min={-50}
          max={50}
          value={section}
          aria-label={t('cad.section')}
          onChange={e => setSection(Number(e.target.value))}
        />
      )}
      {tool === 'print' && <PrintBed bed={bed} setBed={setBed} size={mesh.size} />}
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
              className={
                'block h-full w-full focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus ' +
                (tool === 'change' || tool === 'measure'
                  ? 'cursor-crosshair'
                  : 'cursor-grab active:cursor-grabbing')
              }
              onKeyDown={e => {
                if (view.current?.key(e.key)) {
                  circle.current?.setAttribute('r', '0')
                  e.preventDefault()
                }
              }}
              onPointerDown={e => {
                start.current =
                  e.isPrimary && e.button === 0 ? { x: e.clientX, y: e.clientY } : null
                if (tool === 'change' && start.current) {
                  e.currentTarget.setPointerCapture(e.pointerId)
                  const rect = e.currentTarget.getBoundingClientRect()
                  circle.current?.setAttribute('cx', String(e.clientX - rect.left))
                  circle.current?.setAttribute('cy', String(e.clientY - rect.top))
                  circle.current?.setAttribute('r', '0')
                }
              }}
              onPointerCancel={() => {
                start.current = null
                circle.current?.setAttribute('r', '0')
              }}
              onPointerMove={e => {
                const p = start.current
                if (p && tool === 'change')
                  circle.current?.setAttribute(
                    'r',
                    String(Math.hypot(e.clientX - p.x, e.clientY - p.y))
                  )
              }}
              onPointerUp={e => {
                const p = start.current
                start.current = null
                if (!p) return
                const pixels = Math.hypot(e.clientX - p.x, e.clientY - p.y)
                if (tool === 'change') {
                  const selection = view.current?.annotate(p.x, p.y, pixels > 4 ? pixels : 0)
                  if (!selection) {
                    circle.current?.setAttribute('r', '0')
                    return
                  }
                  const format = (values: number[]) =>
                    values.map(n => Number(n.toFixed(3))).join(', ')
                  append?.(
                    t('cad.position', {
                      point: format(selection.point),
                      radius: selection.radius.toFixed(2),
                      normal: format(selection.normal),
                    })
                  )
                } else if (tool === 'measure' && pixels <= 4) {
                  const result = view.current?.pick(e.clientX, e.clientY)
                  if (result !== undefined) setDistance(result)
                }
              }}
            />
            <svg className="pointer-events-none absolute inset-0 h-full w-full" aria-hidden>
              <circle
                ref={circle}
                stroke="currentColor"
                fill="currentColor"
                fillOpacity=".08"
                strokeDasharray="4 3"
              />
            </svg>
          </div>
        )}
        {!failed && (
          <output
            ref={configure}
            className="pointer-events-none absolute inset-x-2 bottom-2 mx-auto w-fit rounded-md bg-background/90 px-2 py-1 text-center text-xs text-text-secondary"
            data-testid="cad-hint"
          >
            {hint}
          </output>
        )}
      </div>
    </>
  )
}

function PrintBed({
  bed,
  setBed,
  size,
}: {
  bed: number[]
  setBed: (v: number[]) => void
  size: number[]
}) {
  const { t } = useTranslation('common')
  const fits = size.every((n, i) => n <= bed[i] + 1e-5)
  return (
    <div className="flex flex-wrap items-center gap-2 px-3 py-1 text-xs">
      <select
        data-testid="cad-bed"
        className="rounded-md bg-muted px-2 py-1"
        value={presets.indexOf(bed)}
        aria-label={t('cad.bed')}
        onChange={e => setBed(presets[Number(e.target.value)] ?? [...bed])}
      >
        {presets.map((dims, i) => (
          <option key={i} value={i}>
            {dims.join(' × ')} mm
          </option>
        ))}
        <option value="-1">{t('cad.custom')}</option>
      </select>
      {!presets.includes(bed) &&
        bed.map((n, i) => (
          <label key={i}>
            {'XYZ'[i]} mm
            <TextField
              data-testid={'cad-bed-' + i}
              density="compact"
              className="w-20"
              type="number"
              min={1}
              max={100000}
              value={n || ''}
              onChange={e =>
                setBed(
                  bed.map((v, j) =>
                    i === j ? Math.max(0, Math.min(100000, Number(e.target.value))) : v
                  )
                )
              }
            />
          </label>
        ))}
      <output data-testid="cad-fit" className={fits ? 'text-text-secondary' : 'text-destructive'}>
        {t(fits ? 'cad.fits' : 'cad.tooLarge')}
      </output>
    </div>
  )
}
