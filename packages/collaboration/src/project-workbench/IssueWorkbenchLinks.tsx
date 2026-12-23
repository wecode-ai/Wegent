import { leaveWorkbench } from './leave'
import { createContext, useCallback, useContext, useRef, useState } from 'react'
import { Link2 } from 'lucide-react'
import { Button } from '../markdown/Button'
import { Popover, PopoverContent, PopoverTrigger } from '../controls/Popover'
import type { WorkbenchClient } from './client'
import type { FrameBindings } from './bridge'

export interface Scope {
  api?: Pick<
    import('../ports/SharedWorkspaceApi').SharedWorkspaceApi,
    'agents' | 'dataSources' | 'lessonLibrary'
  >
  activity?: FrameBindings['activity']
  active?: boolean
  theme: string
  client: WorkbenchClient
  locale: string
  open(target: { installationId: string; loc: string }): void
}

export interface LinkPage {
  items: { name: string; installationId: string; linkId: string }[]
  nextCursor?: string | null
}

const Context = createContext<Scope | null>(null)
export const IssueWorkbenchScope = Context.Provider
export const NativeIssueHost = createContext<
  Pick<FrameBindings, 'onHostAction' | 'unsupportedCapabilities'> | false | null
>(null)
const clients = new WeakMap<WorkbenchClient, number>()
let nextId = 0

export function useIssueHost(projectId: string) {
  const scope = useContext(Context)
  const host = useContext(NativeIssueHost)
  if (!scope || scope.client.projectId !== projectId || host === false) return null
  let id = clients.get(scope.client)
  if (!id) {
    id = ++nextId
    clients.set(scope.client, id)
  }
  return { scope, host, id }
}

export function IssueWorkbenchLinks({
  issueId,
  projectId,
}: {
  issueId: string
  projectId: string
}) {
  const context = useIssueHost(projectId)
  if (!issueId || !context) return null
  return <LinkedObjects key={context.id + ':' + issueId} scope={context.scope} issueId={issueId} />
}

function LinkedObjects({ scope, issueId }: { scope: Scope; issueId: string }) {
  const [open, setOpen] = useState(false)
  const [page, setPage] = useState<LinkPage>()
  const [failed, setFailed] = useState(false)
  const [loading, setLoading] = useState(false)
  const current = useRef<AbortController | null>(null)
  const attach = useCallback((node: SVGSVGElement | null) => {
    if (node) return () => current.current?.abort()
  }, [])
  const zh = scope.locale.startsWith('zh')
  const label = zh ? '关联业务对象' : 'Linked business objects'

  async function read(cursor?: string) {
    current.current?.abort()
    const request = new AbortController()
    current.current = request
    setFailed(false)
    setLoading(true)
    try {
      const response = await scope.client.issueLinks(issueId, cursor, request.signal)
      if (!request.signal.aborted) setPage(response)
    } catch {
      if (!request.signal.aborted) setFailed(true)
    } finally {
      if (!request.signal.aborted) setLoading(false)
    }
  }
  return (
    <Popover
      open={open}
      onOpenChange={(value) => {
        setOpen(value)
        if (value) void read()
        else {
          current.current?.abort()
          setPage(undefined)
        }
      }}
    >
      <PopoverTrigger
        render={
          <Button
            variant="ghost"
            size="icon"
            className="shrink-0 max-md:min-h-11 max-md:min-w-11"
            data-testid="issue-workbench-links"
            aria-label={label}
          >
            <Link2 ref={attach} className="size-4" />
          </Button>
        }
      />
      <PopoverContent className="max-h-80 w-64 overflow-auto p-2 text-sm">
        <div className="p-2 font-medium">{label}</div>
        {loading && (
          <div role="status" className="p-2">
            {zh ? '加载中…' : 'Loading…'}
          </div>
        )}
        {failed && (
          <Button
            variant="ghost"
            className="min-h-11 md:min-h-8"
            data-testid="issue-workbench-links-retry"
            onClick={() => void read(page?.nextCursor ?? undefined)}
          >
            {zh ? '加载失败，重试' : 'Loading failed. Retry'}
          </Button>
        )}
        {!loading && !failed && !page?.items.length && (
          <div className="p-2">{zh ? '暂无可打开的关联对象' : 'No available links'}</div>
        )}
        {page?.items.map(({ name, linkId, installationId }) => (
          <Button
            key={linkId}
            className="flex min-h-11 w-full justify-start md:min-h-8"
            variant="ghost"
            data-testid={'issue-workbench-link-' + linkId}
            onClick={() => {
              current.current?.abort()
              setPage(undefined)
              setOpen(false)
              leaveWorkbench(scope.client.projectId, () =>
                scope.open({
                  installationId,
                  loc: 'wegent-resource:' + issueId + ':' + linkId,
                }),
              )
            }}
          >
            <span className="truncate">
              {zh ? '打开' : 'Open'} {name}
            </span>
            <span className="text-xs text-text-secondary">#{linkId.slice(0, 6)}</span>
          </Button>
        ))}
        {page?.nextCursor && !failed && (
          <Button
            disabled={loading}
            variant="ghost"
            data-testid="issue-workbench-links-next"
            className="min-h-11 md:min-h-8"
            onClick={() => void read(page.nextCursor ?? undefined)}
          >
            {zh ? '下一页' : 'Next page'}
          </Button>
        )}
      </PopoverContent>
    </Popover>
  )
}
