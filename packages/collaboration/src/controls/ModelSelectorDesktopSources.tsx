import { useMemo, type ReactNode } from 'react'
import type { UnifiedModel } from '@wegent/chat-core/models'
import type { CollaborationTranslate } from '../i18n'
import { isCloudModel } from './model-selector-utils'
import { isCodexOfficialModel, type groupModelsByFamily } from './model-ui'
import { isStandaloneHarnessModel } from './useModelSelectorControls'
import styles from './ModelSelector.module.css'

type ModelGroups = ReturnType<typeof groupModelsByFamily>
type RenderOptions = (models: UnifiedModel[]) => ReactNode

function filterGroups(groups: ModelGroups, matches: (model: UnifiedModel) => boolean) {
  return groups.flatMap(group => {
    const models = group.models.filter(matches)
    return models.length ? [{ ...group, models }] : []
  })
}

export function ModelSelectorDesktopSources({
  translate: t,
  familyGroups,
  isVisible,
  renderOptions,
  renderPresets,
}: {
  translate: CollaborationTranslate
  familyGroups: ModelGroups
  isVisible?: (model: UnifiedModel) => boolean
  renderOptions: RenderOptions
  renderPresets?: RenderOptions
}) {
  const { local, cloud, native, custom } = useMemo(
    () => ({
      local: filterGroups(familyGroups, isCodexOfficialModel),
      cloud: filterGroups(
        familyGroups,
        model => isCloudModel(model) && !isCodexOfficialModel(model)
      ),
      native: filterGroups(familyGroups, isStandaloneHarnessModel),
      custom: filterGroups(
        familyGroups,
        model =>
          !isCloudModel(model) && !isCodexOfficialModel(model) && !isStandaloneHarnessModel(model)
      ),
    }),
    [familyGroups]
  )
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
    const visibleGroups = isVisible ? filterGroups(groups, isVisible) : groups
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
