import { useMemo, type ReactNode } from 'react'
import type { UnifiedModel } from '@wegent/chat-core/models'
import type { CollaborationTranslate } from '../i18n'
import { activityClassNames as cn } from '../issue-detail/activityClassNames'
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
  compactLabels = false,
}: {
  translate: CollaborationTranslate
  familyGroups: ModelGroups
  isVisible?: (model: UnifiedModel) => boolean
  renderOptions: RenderOptions
  renderPresets?: RenderOptions
  /** Show headings only when they distinguish more than one visible list. */
  compactLabels?: boolean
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
  ].flatMap(source => {
    const groups = isVisible ? filterGroups(source.groups, isVisible) : source.groups
    return groups.length ? [{ ...source, groups }] : []
  })
  const showSourceLabel = !compactLabels || sources.length > 1
  return sources.map(({ id, label, groups }, index) => {
    const showGroupLabel = id !== 'local-chatgpt' && (!compactLabels || groups.length > 1)
    return (
      <div key={id} data-testid={`model-source-${id}`}>
        {showSourceLabel && (
          <div className={cn(styles.groupLabel, 'text-xs font-medium')} data-first={index === 0}>
            {label}
          </div>
        )}
        {renderPresets?.(groups.flatMap(group => group.models))}
        {groups.map(({ config, models }) => (
          <div key={config.id} data-testid={`model-group-${config.id}`}>
            {showGroupLabel && (
              <div className={cn(styles.subgroupLabel, 'text-xs')}>{config.label}</div>
            )}
            {renderOptions(models)}
          </div>
        ))}
      </div>
    )
  })
}
