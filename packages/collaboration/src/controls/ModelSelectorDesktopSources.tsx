import type { ReactNode } from 'react'
import type { UnifiedModel } from '@wegent/chat-core/models'
import type { CollaborationTranslate } from '../i18n'
import type { groupModelsByFamily } from './model-ui'
import styles from './ModelSelector.module.css'

type ModelGroups = ReturnType<typeof groupModelsByFamily>
type RenderOptions = (models: UnifiedModel[]) => ReactNode

export function ModelSelectorDesktopSources({
  translate: t,
  local,
  cloud,
  native,
  custom,
  isVisible,
  renderOptions,
  renderPresets,
}: {
  translate: CollaborationTranslate
  local: ModelGroups
  cloud: ModelGroups
  native: ModelGroups
  custom: ModelGroups
  isVisible?: (model: UnifiedModel) => boolean
  renderOptions: RenderOptions
  renderPresets?: RenderOptions
}) {
  const sources = [
    {
      id: 'local-chatgpt',
      label: t('workbench.model_source_local_chatgpt', '本机 ChatGPT 账户'),
      groups: local,
    },
    {
      id: 'cloud',
      label: t('workbench.model_source_cloud', '云端模型'),
      groups: cloud,
    },
    {
      id: 'native-harnesses',
      label: t('workbench.model_source_native_harnesses', '本机会话工具'),
      groups: native,
    },
    {
      id: 'custom',
      label: t('workbench.model_source_custom', '自定义模型'),
      groups: custom,
    },
  ]
  return sources.map(({ id, label, groups }) => {
    const visibleGroups = isVisible
      ? groups.flatMap(group => {
          const models = group.models.filter(isVisible)
          return models.length ? [{ ...group, models }] : []
        })
      : groups
    if (!visibleGroups.length) return null
    return (
      <div key={id} data-testid={`model-source-${id}`}>
        <div className={styles.groupLabel}>{label}</div>
        {renderPresets?.(visibleGroups.flatMap(group => group.models))}
        {visibleGroups.map(({ config, models }) => (
          <div key={config.id} data-testid={`model-group-${config.id}`}>
            {id !== 'local-chatgpt' && <div className={styles.subgroupLabel}>{config.label}</div>}
            {renderOptions(models)}
          </div>
        ))}
      </div>
    )
  })
}
