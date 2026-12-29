import { Button } from '@wegent/collaboration/markdown/Button'
import { Search } from 'lucide-react'
import { Tooltip } from '@/components/ui/tooltip'
import { useTranslation } from '@/hooks/useTranslation'
import { SIDEBAR_HEADER_ICON_BUTTON_CLASS } from './paneHeaderStyles'

export function SidebarSearchButton({
  onClick,
  testId = 'runtime-search-button',
  label,
}: {
  onClick: () => void
  testId?: string
  label?: string
}) {
  const { t } = useTranslation('common')
  const title = label ?? t('workbench.search')
  return (
    <Tooltip
      label={title}
      side="bottom"
      align="end"
      testId={testId === 'runtime-search-button' ? 'runtime-search-tooltip' : undefined}
    >
      <Button
        variant="unstyled"
        type="button"
        data-testid={testId}
        onClick={onClick}
        className={SIDEBAR_HEADER_ICON_BUTTON_CLASS}
        aria-label={title}
      >
        <Search className="size-4" aria-hidden="true" />
      </Button>
    </Tooltip>
  )
}
