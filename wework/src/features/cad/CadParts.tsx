import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import { TextField } from '@wegent/collaboration/controls/TextField'
import { useState } from 'react'
import type { Design } from './model'

type Feature = Design['features'][number]
export function CadParts({
  parts,
  selected,
  select,
  append,
  disabled,
  add,
}: {
  parts: Feature[]
  selected: number
  select: (index: number) => void
  append?: (request: string) => void
  disabled: boolean
  add?: (feature: Feature) => void
}) {
  const { t } = useTranslation('common')
  const [drawing, setDrawing] = useState(false)
  const label = (part: Feature, index: number) =>
    [index + 1, t('cad.' + part.op), t('cad.' + part.shape)].join(' · ')
  return (
    <>
      <div className="flex flex-wrap items-center gap-1 border-t border-border px-3 pt-2">
        <select
          className="max-w-full rounded-md bg-muted px-2 py-1 text-sm"
          data-testid="cad-parts"
          aria-label={t('cad.parts')}
          value={selected}
          onChange={e => select(Number(e.target.value))}
          disabled={disabled}
        >
          <option value={-1}>{t('cad.parts')}</option>
          {parts.map((part, i) => (
            <option key={i} value={i}>
              {label(part, i)}
            </option>
          ))}
        </select>
        {append && selected >= 0 && (
          <Button
            size="sm"
            variant="ghost"
            disabled={disabled}
            data-testid="cad-change-part"
            onClick={() => append(t('cad.partPrompt', { part: label(parts[selected], selected) }))}
          >
            {t('cad.change')}
          </Button>
        )}
        {add && (
          <Button
            size="sm"
            variant={drawing ? 'secondary' : 'ghost'}
            data-testid="cad-edit-hand"
            disabled={disabled}
            aria-pressed={drawing}
            onClick={() => setDrawing(!drawing)}
          >
            {t('cad.hand')}
          </Button>
        )}
      </div>
      {drawing && add && <Sketch disabled={disabled} add={add} />}
    </>
  )
}

function Sketch({ add, disabled }: { add: (f: Feature) => void; disabled: boolean }) {
  const { t } = useTranslation('common')
  const [points, setPoints] = useState<[number, number][]>([])
  const [cut, setCut] = useState(false)
  return (
    <form
      className="flex flex-wrap items-center gap-2 p-3"
      onSubmit={e => {
        e.preventDefault()
        if (disabled || points.length < 3) return
        const data = new FormData(e.currentTarget)
        const height = Number(data.get('height'))
        add({
          shape: 'prism',
          op: cut ? 'cut' : 'add',
          points,
          height,
          center: [0, 0, Number(data.get('z')) + height / 2],
        })
      }}
    >
      <svg
        data-testid="cad-sketch"
        className="h-36 w-full cursor-crosshair bg-muted"
        viewBox="-100 -50 200 100"
        aria-label={t('cad.sketch')}
        onClick={e => {
          const matrix = e.currentTarget.getScreenCTM()
          if (!matrix || disabled || points.length >= 128) return
          const p = new DOMPoint(e.clientX, e.clientY).matrixTransform(matrix.inverse())
          setPoints([...points, [Math.round(p.x), -Math.round(p.y)]])
        }}
      >
        <path
          d="M -100 0 H 100 M 0 -50 V 50"
          stroke="currentColor"
          strokeOpacity=".25"
          strokeWidth=".5"
        />
        <polygon
          points={points.map(([x, y]) => [x, -y].join(',')).join(' ')}
          fill="currentColor"
          fillOpacity=".15"
          stroke="currentColor"
          strokeWidth=".6"
        />
        {points.map(([x, y], i) => (
          <circle key={i} cx={x} cy={-y} r={1.5} fill="currentColor" />
        ))}
      </svg>
      <span className="w-full text-xs text-text-secondary">
        {t('cad.sketch')} {points.at(-1)?.join(', ')}
      </span>
      {['x', 'y'].map(axis => (
        <TextField
          key={axis}
          className="w-20"
          density="compact"
          type="number"
          name={axis}
          step="any"
          aria-label={axis}
          placeholder={axis.toUpperCase()}
          data-testid={'cad-sketch-' + axis}
        />
      ))}
      <Button
        data-testid="cad-sketch-point"
        type="button"
        size="sm"
        variant="outline"
        disabled={disabled || points.length >= 128}
        onClick={e => {
          const form = new FormData(e.currentTarget.form!)
          if (form.get('x') && form.get('y'))
            setPoints([...points, [Number(form.get('x')), Number(form.get('y'))]])
        }}
      >
        {t('cad.point')}
      </Button>
      <Button
        data-testid="cad-sketch-undo"
        type="button"
        size="sm"
        variant="ghost"
        disabled={!points.length}
        onClick={() => setPoints(points.slice(0, -1))}
      >
        {t('cad.undo')}
      </Button>
      {['z', 'height'].map(field => (
        <label key={field} className="text-xs">
          {t('cad.' + field)} (mm)
          <TextField
            className="w-24"
            density="compact"
            name={field}
            type="number"
            step="any"
            min={field === 'height' ? 0.001 : undefined}
            required
            defaultValue={field === 'height' ? 5 : 0}
            data-testid={'cad-sketch-' + field}
          />
        </label>
      ))}
      <select
        data-testid="cad-operation"
        className="rounded-md bg-muted px-2 py-1"
        aria-label={t('cad.operation')}
        value={cut ? 'cut' : 'add'}
        onChange={e => setCut(e.target.value === 'cut')}
      >
        <option value="add">{t('cad.add')}</option>
        <option value="cut">{t('cad.cut')}</option>
      </select>
      <Button
        size="sm"
        type="submit"
        data-testid="cad-extrude"
        disabled={disabled || points.length < 3}
      >
        {t('cad.extrude')}
      </Button>
    </form>
  )
}
