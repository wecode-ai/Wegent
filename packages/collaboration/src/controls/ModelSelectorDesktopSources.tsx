import { Cloud, SlidersHorizontal, Terminal } from 'lucide-react'
import { useRef, type ReactNode } from 'react'
import { useMediaQuery } from '../media-query'
import { useElementGeometry } from '../dom-events'
import type { UnifiedModel } from '@wegent/chat-core/models'
import type { CollaborationTranslate } from '../i18n'
import { desktopSources, MODEL_WINDOW_THRESHOLD, type SourceRows } from './modelSourceCatalog'
import type { groupModelsByFamily } from './model-ui'
import styles from './ModelSelector.module.css'

type ModelGroups = ReturnType<typeof groupModelsByFamily>
type RenderOptions = (models: UnifiedModel[]) => ReactNode

// Keep Home, End and the checked radio available even outside the visible range.
// The rows share the directory's scroll container and retain the normal controls.
function WindowedModelOptions({
  anchors,
  showFamily,
  selected,
  renderOptions,
}: {
  anchors: SourceRows
  showFamily: boolean
  selected?: UnifiedModel
  renderOptions: RenderOptions
}) {
  const list = useRef<HTMLDivElement>(null)
  const viewport = useRef<HTMLElement>(null)
  const bounds = useElementGeometry([list, viewport])
  const [group, scroller] = bounds?.elements ?? []
  const offset = showFamily ? 0 : 1
  const height = useMediaQuery('(max-width: 767px), (pointer: coarse)') ? 44 : 36
  const top = group && scroller ? scroller.top - group.top : 0
  const first = Math.max(offset, Math.floor(top / height) - 4 + offset)
  const end = Math.min(
    anchors.items.length,
    Math.ceil((top + (scroller?.height || 342)) / height) + 4 + offset
  )
  const rows = new Set([
    anchors.first,
    anchors.last,
    (selected && anchors.positions.get(selected)) ?? -1,
  ])
  rows.delete(-1)
  for (let index = first; index < end; index++) rows.add(index)
  return (
    <div
      ref={node => {
        list.current = node
        viewport.current =
          node?.closest<HTMLElement>('[data-model-picker-panel="advanced"]') ?? null
      }}
      style={{
        position: 'relative',
        height: (anchors.items.length - offset) * height,
      }}
    >
      {Array.from(rows)
        .sort((a, b) => a - b)
        .map(index => {
          const row = anchors.items[index]
          return (
            <div
              key={index}
              className={styles.windowedRow}
              style={{
                position: 'absolute',
                insetInline: 0,
                top: (index - offset) * height,
                height,
              }}
            >
              {'model' in row ? (
                renderOptions([row.model])
              ) : (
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
  windowed,
  executionToolLabel,
  selected,
  renderOptions,
  renderPresets,
}: {
  translate: CollaborationTranslate
  familyGroups: ModelGroups
  windowed?: boolean
  executionToolLabel?: string
  selected?: UnifiedModel
  renderOptions: RenderOptions
  renderPresets?: RenderOptions
}) {
  const { account, cloud, executor, custom } = desktopSources(familyGroups)
  const executorLabel = t('workbench.model_source_native_harnesses', '执行器提供的模型')
  const sources: Array<
    typeof account & { id: string; icon: typeof Terminal; label: string; detail?: string }
  > = [
    {
      id: 'local-chatgpt',
      icon: Terminal,
      label: executorLabel,
      detail: t('workbench.model_source_local_chatgpt', '本机 ChatGPT 账户'),
      ...account,
    },
    {
      id: 'cloud',
      icon: Cloud,
      label: t('workbench.model_source_cloud', '云端模型'),
      ...cloud,
    },
    {
      id: 'native-harnesses',
      icon: Terminal,
      label: executorLabel,
      ...executor,
    },
    {
      id: 'custom',
      icon: SlidersHorizontal,
      label: t('workbench.model_source_custom', '自定义模型'),
      ...custom,
    },
  ]
  return sources.map(({ id, label, detail, icon: Icon, groups, models, rows }) => {
    if (!groups.length) return null
    const showFamily =
      groups.length > 1 || (!detail && groups[0].config.label !== executionToolLabel)
    return (
      <div key={id} className={styles.sourceGroup} data-testid={`model-source-${id}`}>
        <div className={styles.groupLabel}>
          <Icon aria-hidden className="size-4 shrink-0" />
          {label}
          {detail && (
            <span className="ms-auto truncate text-xs font-normal text-text-secondary">
              {detail}
            </span>
          )}
        </div>
        {renderPresets?.(models)}
        {windowed && models.length > MODEL_WINDOW_THRESHOLD ? (
          <WindowedModelOptions
            anchors={rows}
            showFamily={showFamily}
            selected={selected}
            renderOptions={renderOptions}
          />
        ) : (
          groups.map(({ config, models }) => (
            <div key={config.id} data-testid={`model-group-${config.id}`}>
              {showFamily && <div className={styles.subgroupLabel}>{config.label}</div>}
              {renderOptions(models)}
            </div>
          ))
        )}
      </div>
    )
  })
}
