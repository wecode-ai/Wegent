import { useMarkdownServices } from './MarkdownServices'
import { Link2 } from 'lucide-react'
import { useMemo } from 'react'
import { getRecognizedLink } from './link-preview'
import { COMPOSER_LINK_LABEL_CLASS } from './linkPresentation'
import { Tooltip } from '../controls/Tooltip'

export interface ComposerLinkChipPayload {
  url: string
  label: string
}

interface ComposerLinkChipProps {
  payload: ComposerLinkChipPayload
}

function safeHostname(url: string): string | undefined {
  try {
    return new URL(url).hostname
  } catch {
    return undefined
  }
}

export function ComposerLinkChip({ payload }: ComposerLinkChipProps) {
  const { openExternalUrl } = useMarkdownServices()
  const recognized = useMemo(() => getRecognizedLink(payload.url), [payload.url])
  const hostname = safeHostname(payload.url)
  const iconUrl = recognized?.iconUrl ?? (hostname ? `https://${hostname}/favicon.ico` : undefined)

  return (
    <Tooltip label={payload.url ?? ''} onlyWhenTruncated="not-full">
      <a
        data-testid="composer-link-chip"
        data-composer-link-url={payload.url}
        data-composer-link-provider={recognized?.provider ?? 'external'}
        href={payload.url}
        target="_blank"
        rel="noopener noreferrer"
        className="composer-link-node composer-mention-link"
        onClick={event => {
          event.preventDefault()
          event.stopPropagation()
          void Promise.resolve(openExternalUrl(payload.url)).catch(error => {
            console.error('[Wework] Failed to open composer link', {
              error: error instanceof Error ? error.name : typeof error,
            })
          })
        }}
      >
        <span className="composer-mention-icon-slot" aria-hidden="true">
          {iconUrl ? (
            <img className="composer-mention-icon" src={iconUrl} alt="" loading="lazy" />
          ) : (
            <Link2 className="composer-mention-icon h-4 w-4" />
          )}
        </span>
        <span className={COMPOSER_LINK_LABEL_CLASS}>{payload.label}</span>
      </a>
    </Tooltip>
  )
}
