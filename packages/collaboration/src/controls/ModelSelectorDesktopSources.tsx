import { useRef, type ReactNode } from 'react'
import { useElementGeometry } from '../dom-events'
import type { UnifiedModel } from '@wegent/chat-core/models'
import type { CollaborationTranslate } from '../i18n'
import { isCloudModel } from './model-selector-utils'
import { isCodexOfficialModel, type groupModelsByFamily } from './model-ui'
import { isStandaloneHarnessModel } from './useModelSelectorControls'
import styles from './ModelSelector.module.css'

type ModelGroups = ReturnType<typeof groupModelsByFamily>
type RenderOptions = (models: UnifiedModel[]) => ReactNode

function sourceOf(model: UnifiedModel) {
  if (isCodexOfficialModel(model)) return 'local'
  if (isCloudModel(model)) return 'cloud'
  return isStandaloneHarnessModel(model) ? 'native' : 'custom'
}

type Source = { groups: ModelGroups; models: UnifiedModel[] }
type Sources = Record<ReturnType<typeof sourceOf>, Source>
const catalogs = new WeakMap<ModelGroups, Sources>()
type Row = { model: UnifiedModel } | { header: ModelGroups[number]['config'] }
const rowsBySource = new WeakMap<ModelGroups, {
  items: Row[]
  first: number
  last: number
  positions: Map<UnifiedModel, number>
}>()

function desktopSources(families: ModelGroups) {
  const cached = catalogs.get(families)
  if (cached) return cached
  const source = (): Source => ({ groups: [], models: [] })
  const sources: Sources = { local: source(), cloud: source(), native: source(), custom: source() }
  for (const family of families) {
    const groups = new Map<Source, UnifiedModel[]>()
    for (const model of family.models) {
      const bucket = sources[sourceOf(model)]
      let models = groups.get(bucket)
      if (!models) {
        models = []
        groups.set(bucket, models)
        bucket.groups.push({ config: family.config, models })
      }
      bucket.models.push(model)
      models.push(model)
    }
  }
  catalogs.set(families, sources)
  return sources
}

function sourceRows(groups: ModelGroups, showFamily: boolean) {
  const cached = rowsBySource.get(groups)
  if (cached) return cached
  const positions = new Map<UnifiedModel, number>()
  let first = -1
  let last = -1
  const items: Row[] = []
  for (const { config, models } of groups) {
    if (showFamily) items.push({ header: config })
    for (const model of models) {
      const index = items.length
      items.push({ model })
      positions.set(model, index)
      if (model.compatibilityDisabled) continue
      if (first < 0) first = index
      last = index
    }
  }
  const anchors = { first, last, positions, items }
  rowsBySource.set(groups, anchors)
  return anchors
}

// Keep Home, End and the checked radio available even outside the visible range.
// The rows share the directory's scroll container and retain the normal controls.
function WindowedModelOptions({
  groups,
  showFamily,
  selected,
  renderOptions,
}: {
  groups: ModelGroups
  showFamily: boolean
  selected?: UnifiedModel
  renderOptions: RenderOptions
}) {
  const list = useRef<HTMLDivElement>(null)
  const viewport = useRef<HTMLElement>(null)
  const bounds = useElementGeometry([list, viewport])
  const [group, scroller] = bounds?.elements ?? []
  const anchors = sourceRows(groups, showFamily)
  const height = 36
  const top = group && scroller ? scroller.top - group.top : 0
  const first = Math.max(0, Math.floor(top / height) - 4)
  const end = Math.min(anchors.items.length, Math.ceil((top + (scroller?.height || 342)) / height) + 4)
  const rows = new Set([anchors.first, anchors.last, (selected && anchors.positions.get(selected)) ?? -1])
  rows.delete(-1)
  for (let index = first; index < end; index++) rows.add(index)
  return (
    <div
      ref={node => {
        list.current = node
        viewport.current = node?.closest<HTMLElement>('[data-model-directory], [data-model-picker-panel="advanced"]') ?? null
      }}
      style={{ position: 'relative', height: anchors.items.length * height }}
    >
      {Array.from(rows).sort((a, b) => a - b).map(index => {
        const row = anchors.items[index]
        return (
          <div key={index} style={{ position: 'absolute', insetInline: 0, top: index * height, height }}>
            {'model' in row ? renderOptions([row.model]) : (
              <div className={styles.subgroupLabel} data-testid={`model-group-${row.header.id}`}>
                {row.header.label}
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}

export function ModelSelectorDesktopSources({
  translate: t,
  familyGroups,
  summarizedSource,
  windowed,
  selected,
  renderOptions,
  renderPresets,
}: {
  translate: CollaborationTranslate
  familyGroups: ModelGroups
  summarizedSource?: string
  windowed?: boolean
  selected?: UnifiedModel
  renderOptions: RenderOptions
  renderPresets?: RenderOptions
}) {
  const { local, cloud, native, custom } = desktopSources(familyGroups)
  const sources = [
    {
      id: 'local-chatgpt',
      label: t('workbench.model_source_local_chatgpt', '本机 ChatGPT 账户'),
      ...local,
    },
    {
      id: 'cloud',
      label: t('workbench.model_source_cloud', '云端模型'),
      ...cloud,
    },
    {
      id: 'native-harnesses',
      label: t('workbench.model_source_native_harnesses', '本机会话工具'),
      ...native,
    },
    {
      id: 'custom',
      label: t('workbench.model_source_custom', '自定义模型'),
      ...custom,
    },
  ]
  const onlySource = sources.filter(source => source.groups.length > 0).length === 1
  return sources.map(({ id, label, groups, models }) => {
    if (!groups.length) return null
    return (
      <div key={id} data-testid={`model-source-${id}`}>
        {(!onlySource || summarizedSource !== label) && (
          <div className={styles.groupLabel}>{label}</div>
        )}
        {renderPresets?.(models)}
        {windowed && models.length > 64 ? (
          <WindowedModelOptions
            groups={groups}
            showFamily={id !== 'local-chatgpt'}
            selected={selected}
            renderOptions={renderOptions}
          />
        ) : groups.map(({ config, models }) => (
          <div key={config.id} data-testid={`model-group-${config.id}`}>
            {id !== 'local-chatgpt' && <div className={styles.subgroupLabel}>{config.label}</div>}
            {renderOptions(models)}
          </div>
        ))}
      </div>
    )
  })
}
