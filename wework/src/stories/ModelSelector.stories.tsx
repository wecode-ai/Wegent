import { useState } from 'react'
import type { Meta, StoryObj } from '@storybook/react-vite'
import type { ModelOptions, UnifiedModel } from '@wegent/chat-core/models'
import { ModelSelector } from '@wegent/collaboration/controls/ModelSelector'
import { useDeadlineExpired } from '@wegent/collaboration/clock'
import { withoutPersistentMode } from '@wegent/collaboration/controls/model-ui'
import { createCollaborationTranslator } from '@wegent/collaboration'
import { PersistentWorkingTimer } from '@/components/chat/composer/PersistentWorkingTimer'
import { astra } from './fixtures/models'
import { PersistentModeSetting } from './fixtures/persistentMode'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'

const meta = {
  title: 'Business/ModelSelector',
  component: ModelSelector,
  parameters: {
    docs: {
      description: {
        component:
          'Uses the production model catalog adapter and UI SDK popover, radio group and slider. The recovery entry remains visible for empty catalogs. / 生产模型选择器；空目录保留恢复入口。',
      },
    },
  },
} satisfies Meta<typeof ModelSelector>
export default meta
type Story = StoryObj<Record<string, never>>
const models: UnifiedModel[] = ['Standard', 'Advanced'].map(name => ({
  name,
  modelId: name,
  displayName: `Example ${name}`,
  type: 'runtime',
  provider: 'local',
  config: {
    weworkModelKind: 'codex-official',
    ui: {
      family: 'codex-official',
      reasoningEfforts: ['low', 'medium', 'high', 'ultra'],
      defaultReasoningEffort: 'medium',
    },
  },
}))
const catalog = [...models, astra]

function Example({
  empty = false,
  mobile = false,
  initial = models[0],
}: {
  empty?: boolean
  mobile?: boolean
  initial?: UnifiedModel
}) {
  const { i18n } = useTranslation('common')
  const t = createCollaborationTranslator(i18n.language === 'en' ? 'en' : 'zh-CN')
  const [model, setModel] = useState<UnifiedModel | null>(empty ? null : initial)
  const [options, setOptions] = useState<ModelOptions>({
    reasoning: initial === astra && !mobile ? 'ultra' : 'medium',
  })
  const [status, setStatus] = useState('')
  const [startedAt, setStartedAt] = useState<number>()
  const [wakeAt, setWakeAt] = useState<number>()
  const expired = useDeadlineExpired(wakeAt)
  const sleeping = wakeAt !== undefined && !expired
  const [persistentModeEnabled, setPersistentModeEnabled] = useState(false)
  const picker = (
    <ModelSelector
      translate={t}
      isMobile={mobile}
      persistentModeEnabled={persistentModeEnabled}
      models={empty ? [] : catalog}
      selectedModel={model}
      selectedModelOptions={options}
      disabled={false}
      onSelectModel={setModel}
      onSelectModelAndOptions={(next, selection) => {
        setModel(next)
        setOptions(selection)
      }}
      onSelectModelOption={(key, value) => setOptions(current => ({ ...current, [key]: value }))}
      onOpenModelSettings={() => setStatus('Settings entry selected')}
    />
  )
  if (initial === astra && !mobile) {
    const running = startedAt !== undefined
    const zh = i18n.language.startsWith('zh')
    return (
      <div className="flex min-h-96 w-full max-w-lg flex-col">
        <PersistentModeSetting
          enabled={persistentModeEnabled}
          onChange={checked => {
            setPersistentModeEnabled(checked)
            if (!checked) setOptions(withoutPersistentMode)
          }}
        />
        <div className="min-h-52 flex-1" />
        {running && (
          <PersistentWorkingTimer
            timing={sleeping ? { state: 'sleeping', wakeAt } : { state: 'working', startedAt }}
          />
        )}
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-border bg-background p-3">
          {picker}
          {running && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="persistent-mode-demo-sleep"
              onClick={() => setWakeAt(sleeping ? undefined : Date.now() + 10000)}
            >
              {sleeping ? (zh ? '唤醒' : 'Wake') : zh ? '休眠 10 秒' : 'Sleep 10s'}
            </Button>
          )}
          <Button
            type="button"
            size="sm"
            data-testid="persistent-mode-demo-run"
            disabled={!running && options.reasoning !== 'persistent'}
            onClick={() => {
              setWakeAt(undefined)
              setStartedAt(running ? undefined : Date.now())
            }}
          >
            {running ? (zh ? '停止演示' : 'Stop demo') : zh ? '开始演示' : 'Start demo'}
          </Button>
        </div>
        <p className="mt-2 text-sm text-text-secondary">
          {zh
            ? '打开上方开关，再点模型名。点击 ∞，或从 Ultra 向右拖过 ∞，等它填满再松手。向左拖动 ∞ 可回到普通档位。开关仅用于本次演示。'
            : 'Turn on the switch and open the picker. Click ∞ or drag right from Ultra, hold until ∞ fills, then release. Drag ∞ left to return to the slider. The switch only affects this demo.'}
        </p>
        <output aria-live="polite">{status}</output>
      </div>
    )
  }
  return (
    <div className="flex min-h-80 items-end gap-4">
      {picker}
      <output aria-live="polite">{status}</output>
    </div>
  )
}
export const Default: Story = { render: () => <Example /> }
export const PersistentMode: Story = { render: () => <Example initial={astra} /> }
export const Empty: Story = { render: () => <Example empty /> }
export const Mobile: Story = { render: () => <Example mobile initial={astra} /> }

function SettingsFieldExample() {
  const { t, i18n } = useTranslation('common')
  const [selected, setSelected] = useState<UnifiedModel | null>(null)
  return (
    <ModelSelector
      translate={createCollaborationTranslator(i18n.language === 'en' ? 'en' : 'zh-CN')}
      isMobile={false}
      models={catalog}
      disabled={false}
      selectedModel={selected}
      selectedModelOptions={{}}
      onSelectModel={setSelected}
      buttonAriaLabel={t('workbench.friendly_task_titles_model')}
      buttonTestId="settings-field-model"
      menuPlacement="below"
      emptyState={t('workbench.no_models')}
      field={{
        value: selected?.name ?? '',
        getValue: model => model.name,
        defaultOption: { value: '', label: t('workbench.friendly_task_titles_model_task') },
      }}
    />
  )
}
export const SettingsField: Story = { render: () => <SettingsFieldExample /> }
