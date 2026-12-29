import { memo, useMemo, useState, type ReactNode } from 'react'
import { Button } from '../markdown/Button'
import { displayJson, textPages, evidencePageSize } from './jsonDisplay'

interface Props {
  text: string
  zh: boolean
  className: string
  render?: (part: string) => ReactNode
}

export function PagedText({ text, zh, className, render }: Props) {
  const pages = useMemo(() => textPages(text, render ? evidencePageSize : 4096), [text, render])
  const [index, setIndex] = useState(0)
  const page = Math.min(index, pages.length - 1)
  return (
    <>
      <div className={className} key={page}>
        {render ? (
          render(pages[page])
        ) : (
          <pre className="whitespace-pre-wrap break-all">{pages[page]}</pre>
        )}
      </div>
      {pages.length > 1 && (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <Button
            size="sm"
            variant="ghost"
            data-testid="integration-page-back"
            disabled={!page}
            onClick={() => setIndex(page - 1)}
          >
            {zh ? '上一页' : 'Previous'}
          </Button>
          <span aria-live="polite">
            {page + 1} / {pages.length}
          </span>
          <Button
            size="sm"
            variant="ghost"
            data-testid="integration-page-next"
            disabled={page === pages.length - 1}
            onClick={() => setIndex(page + 1)}
          >
            {zh ? '下一页' : 'Next'}
          </Button>
        </div>
      )}
    </>
  )
}

export const JsonText = memo(function JsonText({
  value,
  zh,
  className,
}: Omit<Props, 'text' | 'render'> & { value: unknown }) {
  const text = useMemo(() => displayJson(value), [value])
  return <PagedText text={text} zh={zh} className={className} />
})
