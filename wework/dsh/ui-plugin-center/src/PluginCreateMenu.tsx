import { ActionMenu } from '@/components/common/ActionMenu'
import { useTranslation } from '@/hooks/useTranslation'
import { isElectronRuntime } from '@/lib/runtime-environment'
import { Circle, Plug, Plus, Server, Upload } from 'lucide-react'
import { navigateTo } from '@/lib/navigation'

export function PluginCreateMenu({
  isOpen,
  onOpenChange,
  onCreatePlugin,
  onImportPlugin,
  onAddMarket,
  onRecordSkill,
  showLocalScope = false,
  buttonTestId = 'plugins-create-button',
  compact = false,
}: {
  isOpen: boolean
  onOpenChange(open: boolean): void
  onCreatePlugin?(): void
  onImportPlugin?(): void
  onAddMarket?(): void
  onRecordSkill?(): void
  showLocalScope?: boolean
  buttonTestId?: string
  compact?: boolean
}) {
  const { t } = useTranslation('common')
  const options = [
    [
      onCreatePlugin,
      Plug,
      'plugins-create-plugin-option',
      t('workbench.plugins_create_plugin', '创建插件'),
    ],
    [
      onImportPlugin,
      Upload,
      'plugins-import-plugin-option',
      t('workbench.plugins_import_plugin', '导入插件'),
    ],
    [
      isElectronRuntime() ? () => navigateTo('/plugins/manage?tab=mcp&action=add') : undefined,
      Server,
      'plugins-add-mcp-option',
      t('workbench.custom_mcp.add'),
    ],
    [
      onAddMarket,
      Plus,
      'plugins-add-market-option',
      t('workbench.plugins_add_market', '添加插件市场'),
    ],
    [
      onRecordSkill,
      Circle,
      'plugins-record-skill-option',
      t('workbench.plugins_record_skill', '录制技能'),
    ],
  ] as const
  return (
    <ActionMenu
      open={isOpen}
      onOpenChange={onOpenChange}
      testId={buttonTestId}
      menuTestId="plugins-create-menu"
      placement="bottom-end"
      triggerClassName="electron-titlebar-interactive-region"
      itemClassName="electron-titlebar-interactive-region"
      ariaLabel={t('workbench.plugins_create', '创建')}
      triggerLabel={compact ? undefined : t('workbench.plugins_create', '创建')}
      icon={Plus}
      items={[
        ...options.flatMap(([action, icon, testId, label]) =>
          action
            ? [
                {
                  icon,
                  testId,
                  label,
                  onSelect: action,
                },
              ]
            : []
        ),
        ...(showLocalScope
          ? [
              {
                id: 'local-scope',
                label: '',
                custom: (
                  <p className="mx-2 mt-1 max-w-56 border-t border-border px-1 py-2 text-xs text-text-secondary">
                    {t('workbench.plugin_view_scope')}
                  </p>
                ),
              },
            ]
          : []),
      ]}
    />
  )
}
