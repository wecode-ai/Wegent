import { useTranslation } from '@/hooks/useTranslation'
import { ListPagination } from '@wegent/collaboration/controls/ListPagination'

export function CloudWorkPagination({
  page,
  pages,
  testId,
  openPage,
}: {
  page: number
  pages: number
  testId: string
  openPage: (index: number) => void
}) {
  const { t } = useTranslation('common')
  return (
    <ListPagination
      page={page}
      pages={pages}
      testId={testId}
      openPage={openPage}
      navigation={{
        previous: t('workbench.cloud_work_previous'),
        next: t('workbench.cloud_work_next'),
      }}
    />
  )
}
