import {
  QuickPhrasesEditor as SharedQuickPhrasesEditor,
  type QuickPhrasesEditorProps,
} from '@wegent/collaboration/composer/QuickPhrasesEditor'
import { useTranslation } from '@/hooks/useTranslation'
import { SettingsPageHeader } from './settings-ui'
export type { QuickPhraseChangeAction } from '@wegent/collaboration/composer/QuickPhrasesEditor'
export function QuickPhrasesEditor(props: Omit<QuickPhrasesEditorProps, 'translate'>) {
  const { t } = useTranslation('common')
  return (
    <SharedQuickPhrasesEditor
      {...props}
      translate={(key, fallback, options) => t(key, fallback ?? key, options)}
    />
  )
}

export function QuickPhrasesSettingsEditor(
  props: Pick<QuickPhrasesEditorProps, 'phrases' | 'onChange'>
) {
  const { t } = useTranslation('common')
  return (
    <QuickPhrasesEditor
      {...props}
      renderHeader={actions => (
        <div className="mb-5">
          <SettingsPageHeader
            className="!mb-1 !flex-row !items-center"
            title={t('workbench.quick_phrases', '快捷短语')}
            actions={actions}
          />
          <p className="text-sm text-text-secondary">
            {t('workbench.quick_phrases_description', '创建和排序输入框中常用的短语。')}
          </p>
        </div>
      )}
    />
  )
}
