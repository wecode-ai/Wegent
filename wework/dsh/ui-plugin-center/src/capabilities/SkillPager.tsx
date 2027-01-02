import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'

export const PAGE_SIZE = 30

export function SkillPager({
  page,
  count,
  setPage,
  id,
}: {
  page: number
  count: number
  setPage: (page: number) => void
  id: string
}) {
  const { t } = useTranslation('capabilities')
  if (count <= PAGE_SIZE) return null
  return (
    <div className="flex items-center justify-end gap-2 py-1">
      <Button
        size="sm"
        type="button"
        variant="ghost"
        data-testid={`${id}-previous`}
        disabled={!page}
        onClick={() => setPage(page - 1)}
      >
        {t('previous')}
      </Button>
      <span className="text-sm text-text-secondary">
        {page + 1} / {Math.ceil(count / PAGE_SIZE)}
      </span>
      <Button
        size="sm"
        type="button"
        variant="ghost"
        data-testid={`${id}-next`}
        disabled={(page + 1) * PAGE_SIZE >= count}
        onClick={() => setPage(page + 1)}
      >
        {t('next')}
      </Button>
    </div>
  )
}
