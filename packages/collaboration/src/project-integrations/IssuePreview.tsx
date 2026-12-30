import { memo, useMemo, useState } from 'react'
import ReactMarkdown from 'react-markdown'
import { PagedText } from './PagedText'
import { canRenderEvidence } from './jsonDisplay'
import { Button } from '../markdown/Button'
import { useMarkdownServices } from '../markdown/MarkdownServices'

// A preview must not make image requests or resolve local files named by an untrusted source.
function EvidenceLink({ href, children }: { href?: string; children?: React.ReactNode }) {
  const services = useMarkdownServices()
  const url = href && URL.canParse(href) ? new URL(href) : null
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password)
    return <>{children}</>
  return (
    <Button
      variant="link"
      size="sm"
      title={url.href}
      className="inline-flex max-w-full whitespace-normal break-all px-0 underline"
      data-testid="integration-evidence-link"
      onClick={() => void services.openExternalUrl(url.href)}
    >
      {children}
    </Button>
  )
}
const components = { a: EvidenceLink }
const allowedElements = [
  'a',
  'p',
  'strong',
  'em',
  'br',
  'code',
  'pre',
  'ul',
  'ol',
  'li',
  'blockquote',
]

function renderLinks(text: string) {
  return (
    <ReactMarkdown allowedElements={allowedElements} unwrapDisallowed components={components}>
      {text}
    </ReactMarkdown>
  )
}

function renderText(text: string) {
  return text
}

export const IssuePreview = memo(function IssuePreview({
  text,
  zh,
}: {
  text: string
  zh: boolean
}) {
  const [raw, setRaw] = useState(false)
  const hasLinks = useMemo(() => canRenderEvidence(text), [text])
  return (
    <div className="min-w-0">
      <PagedText
        zh={zh}
        text={text}
        render={!hasLinks || raw ? renderText : renderLinks}
        className={`max-h-52 space-y-2 overflow-auto break-words [overflow-wrap:anywhere] ${hasLinks && !raw ? 'whitespace-normal [&_p]:whitespace-pre-wrap' : 'whitespace-pre-wrap'}`}
      />
      {hasLinks && (
        <Button
          variant="link"
          size="sm"
          className="px-0"
          data-testid="integration-show-source"
          aria-pressed={raw}
          onClick={() => setRaw(!raw)}
        >
          {raw ? (zh ? '返回预览' : 'Show preview') : zh ? '查看原文' : 'Show source'}
        </Button>
      )}
    </div>
  )
})
