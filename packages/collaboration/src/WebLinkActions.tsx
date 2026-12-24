import { Check, ExternalLink, Link, AlertCircle } from 'lucide-react'
import { BrowserWeworkLink } from './web-adapter/BrowserWeworkLink'
import { projectWebPath } from './weworkLinks'
import { useState } from 'react'
import { Button } from './markdown/Button'
import { useMarkdownServices } from './markdown/MarkdownServices'
import type { CollaborationProject } from './types'

type LinkProject = Pick<CollaborationProject, 'id' | 'workspace_id' | 'project_store'>

function WebLinkAction({
  testId,
  label,
  failed,
  copied,
  action,
  open,
}: {
  testId: string
  label: string
  failed: string
  copied?: string
  action: () => Promise<unknown>
  open?: boolean
}) {
  const [state, setState] = useState<'pending' | 'success' | 'failed' | null>(null)
  const feedback = state === 'failed' ? failed : state === 'success' ? copied : undefined
  const Icon = state === 'failed' ? AlertCircle : open ? ExternalLink : feedback ? Check : Link
  const reset = () => setState((current) => (current === 'pending' ? current : null))
  return (
    <Button
      variant="unstyled"
      type="button"
      data-testid={testId}
      aria-label={feedback || label}
      title={feedback || label}
      disabled={state === 'pending'}
      className="electron-titlebar-interactive-region flex size-11 shrink-0 items-center justify-center rounded-md text-text-muted transition hover:bg-muted hover:text-text-primary disabled:opacity-50 md:size-7"
      onMouseLeave={reset}
      onBlur={reset}
      onClick={async () => {
        setState('pending')
        try {
          setState((await action()) === false ? 'failed' : 'success')
        } catch {
          setState('failed')
        }
      }}
    >
      <Icon className="size-4" aria-hidden />
      <span className="sr-only" role="status">
        {feedback}
      </span>
    </Button>
  )
}

export function CopyWebLink({
  url,
  testId,
  translate: t,
  copyText,
}: {
  url: string
  testId: string
  translate: (key: string) => string
  copyText?: (url: string) => Promise<void>
}) {
  const services = useMarkdownServices()
  return (
    <WebLinkAction
      key={url}
      testId={testId}
      label={t('todo.copy_web_link')}
      copied={t('todo.copied')}
      failed={t('todo.copy_failed')}
      action={() =>
        (copyText ?? services.copyText)(
          url.startsWith('/') ? new URL(url, window.location.origin).href : url
        )
      }
    />
  )
}

type ProjectLinkProps = {
  project: LinkProject
  issueId?: string
  translate: (key: string) => string
} & (
  | { openInWework: string }
  | {
      webUrl: string
      openWeb: (url: string) => Promise<boolean>
      copyText: (url: string) => Promise<void>
    }
)

export function ProjectLinkActions(props: ProjectLinkProps) {
  const { project, issueId, translate: t } = props
  if (project.project_store !== 'backend') return null

  const scope = issueId ? 'issue' : 'project'
  const path = projectWebPath(project.id, project.workspace_id, issueId)
  const url = 'webUrl' in props ? props.webUrl.replace(/\/+$/, '') + path : path
  return (
    <>
      <CopyWebLink
        url={url}
        testId={scope + '-copy-web-link'}
        translate={t}
        copyText={'copyText' in props ? props.copyText : undefined}
      />
      {'openWeb' in props ? (
        <WebLinkAction
          key={'open' + url}
          testId={scope + '-open-web-link'}
          open
          label={t('todo.open_web_link')}
          failed={t('todo.open_web_failed')}
          action={() => props.openWeb(url)}
        />
      ) : (
        <BrowserWeworkLink
          key={url}
          project={project}
          issueId={issueId}
          label={props.openInWework}
        />
      )}
    </>
  )
}
