import { useMemo, useState } from 'react'
import { X } from 'lucide-react'
import { Button } from '../markdown/Button'
import { CollapsibleRoot, CollapsibleTrigger, CollapsiblePanel } from '../controls/Collapsible'
import { leaveWorkbench } from './leave'
import { AppFrame } from './AppFrame'
import { useIssueHost } from './IssueWorkbenchLinks'
import { PageControls } from './PageControls'
import { messages } from './messages'
import { useRegistry } from './registry'
import { forIssue, panelTitle } from './issuePanel'

type PanelProps = NonNullable<ReturnType<typeof useIssueHost>> & { issueId: string }
const nestedActions = ['ui.openIssue', 'ui.selectMember', 'ui.openAssistant']

export function IssueWorkbenchPanel({
  issueId,
  projectId,
}: {
  issueId: string
  projectId: string
}) {
  const context = useIssueHost(projectId)
  if (!issueId || !context) return null
  return <Disclosure key={context.id + ':' + issueId} issueId={issueId} {...context} />
}

function Disclosure(props: PanelProps) {
  const [expanded, setExpanded] = useState(false)
  const toggle = (next: boolean) => {
    if (next) setExpanded(true)
    else leaveWorkbench(props.scope.client.projectId, () => setExpanded(false), props.issueId)
  }
  return (
    <CollapsibleRoot className="min-w-0" open={expanded} onOpenChange={(next) => void toggle(next)}>
      <CollapsibleTrigger
        data-testid="issue-workbench-panels"
        className="max-md:min-h-11 text-text-secondary hover:text-text-primary"
      >
        {props.scope.locale.startsWith('zh') ? '应用面板' : 'App panels'}
      </CollapsibleTrigger>
      <CollapsiblePanel>{expanded && <PanelBrowser {...props} />}</CollapsiblePanel>
    </CollapsibleRoot>
  )
}

function PanelBrowser({ scope, host, issueId }: PanelProps) {
  const { client, locale, theme, active, activity } = scope
  const registry = useRegistry(client, 'panel', issueId)
  const scoped = useMemo(() => forIssue(client, issueId), [client, issueId])
  const [selected, setSelected] = useState<string>()
  const [attempt, setAttempt] = useState(0)
  const [loc, setLoc] = useState<string>()
  const labels = messages(locale)
  const unsupported = host ? host.unsupportedCapabilities : nestedActions
  const options =
    registry.state?.installations.flatMap((installation) => {
      const title = panelTitle(installation, unsupported)
      return title ? [{ installation, title }] : []
    }) ?? []
  const current = options.find((item) => item.installation.id === selected)
  const close = () =>
    leaveWorkbench(
      client.projectId,
      () => {
        setSelected(undefined)
        setLoc(undefined)
      },
      issueId,
    )
  if (registry.state?.disabled) return null
  if (registry.failed)
    return (
      <Button
        variant="ghost"
        data-testid="issue-workbench-retry"
        onClick={() => void registry.refresh()}
      >
        {labels.readFailed} · {labels.retry}
      </Button>
    )
  if (!registry.state)
    return (
      <p role="status" className="text-sm text-text-secondary">
        {labels.loading}
      </p>
    )
  if (current) {
    const { installation, title } = current
    return (
      <section
        className="flex h-[min(60dvh,36rem)] min-h-64 flex-col overflow-hidden rounded-lg border border-border"
        aria-label={title}
      >
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-2">
          <span className="truncate text-sm font-medium">
            {title} · {installation.name}
          </span>
          <Button
            size="icon"
            variant="ghost"
            aria-label={labels.close}
            data-testid="issue-workbench-close"
            onClick={() => void close()}
          >
            <X />
          </Button>
        </div>
        <AppFrame
          key={[installation.id, installation.revision, attempt].join(':')}
          client={scoped}
          locale={locale}
          frameTestId="issue-workbench-frame"
          theme={theme}
          installation={installation}
          active={active}
          activity={activity}
          location={{ installationId: installation.id, loc }}
          onNavigate={(next) => setLoc(next.loc)}
          unsupportedCapabilities={unsupported}
          onHostAction={
            host?.onHostAction ??
            (async () => {
              throw new Error('UNSUPPORTED')
            })
          }
          retry={() => setAttempt((value) => value + 1)}
          issueId={issueId}
        />
      </section>
    )
  }
  return (
    <div className="grid gap-1">
      {!options.length && (
        <p className="p-2 text-sm text-text-secondary">
          {locale.startsWith('zh')
            ? '本页没有可用的应用面板'
            : 'No available app panels on this page'}
        </p>
      )}
      {options.map(({ installation, title }) => (
        <Button
          key={installation.id}
          variant="ghost"
          className="min-w-0 justify-start"
          data-testid={'issue-workbench-panel-' + installation.id}
          onClick={() => setSelected(installation.id)}
        >
          <span className="truncate">
            {title} · {installation.name}
          </span>
        </Button>
      ))}
      <PageControls registry={registry} list="installations" labels={labels} />
    </div>
  )
}
