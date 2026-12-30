import { useMemo, useState, useSyncExternalStore } from 'react'
import { createAsyncResource } from '@wegent/chat-core/async-resource'
import { Button } from '../markdown/Button'
import type { SharedWorkspaceMembersApi } from '../ports/SharedWorkspaceApi'
import type { WorkbenchClient } from './client'
import { messages } from './messages'

type Choice = { id: string; name: string } | null
type Request = { scope: object; projectId: string; finish(choice: Choice): void }

export function useWorkbenchActions(client: WorkbenchClient, owner: string | null) {
  const [request, setRequest] = useState<Request>()
  const scope = useMemo(() => {
    let controller: AbortController | undefined
    let current: Request | undefined
    function signal() {
      if (!controller) throw new Error('INACTIVE_PROJECT')
      return controller.signal
    }
    const actions = {
      signal,
      attach(node: HTMLDivElement | null) {
        if (!node || !owner) return
        controller = new AbortController()
        return () => {
          controller?.abort()
          controller = undefined
          current?.finish(null)
        }
      },
      selectMember() {
        signal().throwIfAborted()
        if (current) throw new Error('PICKER_OPEN')
        return new Promise<Choice>(resolve => {
          const next: Request = {
            scope: actions,
            projectId: client.projectId,
            finish(choice) {
              if (current !== next) return
              current = undefined
              setRequest(undefined)
              resolve(choice)
            },
          }
          current = next
          setRequest(next)
        })
      },
    }
    return actions
  }, [client, owner])
  const picker = request?.scope === scope ? request : undefined
  return { ...scope, picker, closePicker: () => picker?.finish(null) }
}

const pageSize = 32

export function WorkbenchMemberPicker({
  members,
  projectId,
  locale,
  prefix,
  onSelect,
}: {
  members: SharedWorkspaceMembersApi
  projectId: string
  locale: string
  prefix: 'web-workbench' | 'project-workbench'
  onSelect(choice: Choice): void
}) {
  const resource = useMemo(
    () => createAsyncResource(projectId, () => members.list(projectId)),
    [members, projectId],
  )
  const { data, status } = useSyncExternalStore(
    resource.subscribe,
    resource.getSnapshot,
    resource.getSnapshot,
  )
  const [start, setStart] = useState(0)
  const labels = messages(locale)
  const zh = locale.startsWith('zh')
  if (status === 'error')
    return (
      <div role="alert">
        {zh ? '无法加载项目成员' : 'Could not load project members'}
        <Button
          variant="ghost"
          size="sm"
          data-testid={prefix + '-members-retry'}
          onClick={() => void resource.reload()}
        >
          {labels.retry}
        </Button>
      </div>
    )
  if (!data) return <div role="status">{labels.processing}</div>
  if (!data.length) return <div role="status">{zh ? '暂无项目成员' : 'No project members'}</div>
  const web = prefix === 'web-workbench'
  return (
    <>
      <div key={start} className="flex min-h-0 max-h-[60vh] flex-col overflow-auto">
        {data.slice(start, start + pageSize).map(member => (
          <Button
            key={member.user_id}
            variant={web ? 'ghost' : 'unstyled'}
            className={
              web
                ? 'min-h-11 justify-start md:min-h-11'
                : 'min-h-11 rounded-md px-3 text-left hover:bg-surface-hover md:min-h-8'
            }
            data-testid={prefix + '-member-' + member.user_id}
            onClick={() => onSelect({ id: String(member.user_id), name: member.user_name })}
          >
            {member.user_name}
          </Button>
        ))}
      </div>
      {data.length > pageSize && (
        <div className="flex shrink-0 justify-end gap-1">
          <Button
            variant="ghost"
            size="sm"
            data-testid={prefix + '-members-previous'}
            disabled={!start}
            onClick={() => setStart(start - pageSize)}
          >
            {labels.previous}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            data-testid={prefix + '-members-next'}
            disabled={start + pageSize >= data.length}
            onClick={() => setStart(start + pageSize)}
          >
            {labels.next}
          </Button>
        </div>
      )}
    </>
  )
}
