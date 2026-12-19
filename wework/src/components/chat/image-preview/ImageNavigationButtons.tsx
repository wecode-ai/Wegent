import { Button } from '@ui-sdk/react/button'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { useTranslation } from '@/hooks/useTranslation'

const buttonClass =
  'absolute top-1/2 flex size-11 -translate-y-1/2 items-center justify-center rounded-full border border-border bg-background shadow-sm hover:bg-muted md:size-9'

export function ImageNavigationButtons({
  onPrevious,
  onNext,
}: {
  onPrevious(): void
  onNext(): void
}) {
  const { t } = useTranslation('common')
  return (
    <>
      <Button
        type="button"
        className={`${buttonClass} left-2`}
        data-testid="attachment-image-previous"
        aria-label={t('image_preview.previous')}
        onClick={onPrevious}
      >
        <ChevronLeft className="size-4" />
      </Button>
      <Button
        type="button"
        className={`${buttonClass} right-2`}
        data-testid="attachment-image-next"
        aria-label={t('image_preview.next')}
        onClick={onNext}
      >
        <ChevronRight className="size-4" />
      </Button>
    </>
  )
}
