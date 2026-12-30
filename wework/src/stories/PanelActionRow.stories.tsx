import { useId, useState } from 'react'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { PanelActionRow } from '@wegent/collaboration/controls/PanelActionRow'
import { CircleDot } from 'lucide-react'
import { expect, within } from 'storybook/test'
import { useTranslation } from '@/hooks/useTranslation'

const meta = {
  title: 'Controls/PanelActionRow',
  component: PanelActionRow,
  parameters: {
    docs: {
      description: {
        component:
          'Use inside a panel with at least 12px of horizontal padding. The action extends 8px beyond each end of the divider. / 面板左右内边距至少 12px。高亮与点击区域比分隔线左右各宽 8px，内容与分隔线对齐。',
      },
    },
  },
} satisfies Meta<typeof PanelActionRow>
export default meta

type Story = StoryObj<typeof meta>

function Example({ disabled, longLabel = false }: { disabled?: boolean; longLabel?: boolean }) {
  const { t } = useTranslation('common')
  const { t: catalog } = useTranslation('componentCatalog')
  const [open, setOpen] = useState(false)
  const detailsId = useId()
  return (
    <section className="w-[300px] max-w-full rounded-xl border border-border bg-popover p-3">
      <h2 className="mb-2 border-b border-border pb-2 text-sm font-medium">
        {t('workbench.environment_summary_title')}
      </h2>
      <PanelActionRow
        data-testid="catalog-panel-action-row"
        disabled={disabled}
        aria-expanded={open}
        aria-controls={detailsId}
        onClick={() => setOpen(value => !value)}
        className="aria-expanded:bg-hover"
      >
        <CircleDot aria-hidden="true" className="size-4 shrink-0 text-text-secondary" />
        <span className="min-w-0 flex-1 truncate">
          {longLabel ? catalog('long') : t('workbench.environment_changes')}
        </span>
        <span className="shrink-0 tabular-nums text-text-secondary">24</span>
      </PanelActionRow>
      <p id={detailsId} hidden={!open} className="pt-2 text-sm text-text-secondary">
        {catalog('description')}
      </p>
    </section>
  )
}

export const Default: Story = { render: args => <Example disabled={args.disabled} /> }
export const LongLabel: Story = {
  render: () => <Example longLabel />,
  play: async ({ canvasElement, userEvent }) => {
    const canvas = within(canvasElement)
    const row = canvas.getByTestId('catalog-panel-action-row')
    const divider = canvas.getByRole('heading').getBoundingClientRect()
    const count = canvas.getByText('24')
    const checkAlignment = async () => {
      const bounds = row.getBoundingClientRect()
      await expect(divider.left - bounds.left).toBeCloseTo(8)
      await expect(bounds.right - divider.right).toBeCloseTo(8)
      await expect(count.getBoundingClientRect().right).toBeCloseTo(divider.right)
    }
    await checkAlignment()
    await userEvent.click(row)
    await expect(row).toHaveAttribute('aria-expanded', 'true')
    await checkAlignment()
    await userEvent.keyboard('{Enter}')
    await expect(row).toHaveAttribute('aria-expanded', 'false')
  },
}
export const Disabled: Story = { render: () => <Example disabled /> }
