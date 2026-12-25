import { useMemo, useState, useSyncExternalStore } from 'react'
import { createAsyncResource, subscribeIdleResource } from '@wegent/chat-core/async-resource'
import { SelectField } from '@wegent/collaboration/controls/SelectField'
import { Textarea } from '@wegent/collaboration/controls/Textarea'
import { Button } from '@/components/ui/button'
import type { ProjectSpaceDetailServices } from '@/features/workbench/workbenchServices'
import { useTranslation } from '@/hooks/useTranslation'
import { StandInReviewDialog } from './StandInReviewDialog'
import {
  validateExternalText,
  type ExternalApproval,
  type ExternalProjectDirectory,
} from './standInExternalApproval'

type DirectoryApi = Pick<
  NonNullable<ProjectSpaceDetailServices['projectChatAgentApi']>,
  'listExternalA2AServices'
>
type Choice = { id: string; name: string }
interface Page {
  after?: string
  previous?: Page
}

function choices(items: Choice[]) {
  return {
    index: new Map(items.map(item => [item.id, item])),
    options: items.map(({ id, name }) => ({ value: id, label: name })),
  }
}

export function ApprovalDialog({
  api,
  directory,
  close,
  confirm,
}: {
  api: DirectoryApi
  directory: ExternalProjectDirectory
  close(): void
  confirm(value: ExternalApproval): void
}) {
  const { t } = useTranslation('common')
  const [projectId, setProjectId] = useState('')
  const [serviceId, setServiceId] = useState('')
  const [page, setPage] = useState<Page>({})
  function navigate(destination: Page) {
    setPage(destination)
    setServiceId('')
  }
  const projects = useMemo(
    () =>
      choices(
        directory.projects.filter(
          item =>
            item.project_store === 'backend' &&
            typeof item.id === 'string' &&
            /^[1-9]\d*$/.test(item.id)
        )
      ),
    [directory.projects]
  )
  const project = !directory.loading && !directory.error ? projects.index.get(projectId) : undefined
  const agents = useMemo(
    () =>
      createAsyncResource(projectId, async signal => {
        const result = await api.listExternalA2AServices(projectId, page.after, signal)
        return { ...choices(result.items), next: result.nextCursor }
      }),
    [api, projectId, page.after]
  )
  const services = useSyncExternalStore(
    project ? agents.subscribe : subscribeIdleResource,
    agents.getSnapshot
  )
  const service = services.data?.index.get(serviceId)
  const next = services.data?.next
  const paginated = Boolean(page.previous || next)
  const problem = directory.error || services.status === 'error'
  const recipient =
    project && service && services.status === 'ready' ? { project, service } : undefined
  return (
    <StandInReviewDialog
      open
      compact
      title={t('standIn.external.title')}
      testId="stand-in-external-dialog"
      onClose={close}
    >
      <div className="grid gap-4 text-base">
        <p className="text-sm text-text-secondary">{t('standIn.external.help')}</p>
        <div className="grid min-w-0 gap-1">
          <div className="flex items-center justify-between">
            <span>{t('standIn.external.project')}</span>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid="stand-in-external-refresh"
              disabled={directory.loading}
              onClick={() => {
                setProjectId('')
                navigate({})
                directory.refresh()
              }}
            >
              {t('standIn.reload')}
            </Button>
          </div>
          <SelectField
            testId="stand-in-external-project"
            accessibleLabel={t('standIn.external.project')}
            value={projectId}
            options={projects.options}
            disabled={directory.loading || directory.error || !projects.options.length}
            placeholder={t(
              directory.loading
                ? 'standIn.loading'
                : projects.options.length === 0
                  ? 'standIn.external.no_projects'
                  : 'standIn.external.choose_project'
            )}
            onChange={id => {
              setProjectId(id)
              navigate({})
            }}
          />
        </div>
        <div className="grid min-w-0 gap-1">
          <span>{t('standIn.external.service')}</span>
          <SelectField
            testId="stand-in-external-service"
            accessibleLabel={t('standIn.external.service')}
            value={serviceId}
            options={services.data?.options ?? []}
            disabled={!services.data?.options.length}
            placeholder={t(
              services.status === 'loading'
                ? 'standIn.loading'
                : services.data?.options.length === 0
                  ? paginated
                    ? 'standIn.external.empty_page'
                    : 'standIn.external.no_services'
                  : 'standIn.external.choose_service'
            )}
            onChange={setServiceId}
          />
          {paginated && (
            <div className="flex justify-end gap-2">
              <Button
                type="button"
                size="sm"
                variant="ghost"
                data-testid="stand-in-external-previous"
                disabled={!page.previous}
                onClick={() => {
                  if (page.previous) navigate(page.previous)
                }}
              >
                {t('standIn.external.previous')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                data-testid="stand-in-external-next"
                disabled={!next}
                onClick={() => {
                  if (next) navigate({ after: next, previous: page })
                }}
              >
                {t('standIn.external.next')}
              </Button>
            </div>
          )}
        </div>
        {problem && (
          <div role="alert" className="flex items-center justify-between gap-2 text-sm text-error">
            {t(
              directory.error
                ? 'standIn.external.projects_error'
                : 'standIn.external.services_error'
            )}
            <Button
              type="button"
              variant="ghost"
              data-testid="stand-in-external-retry"
              onClick={() => (directory.error ? directory.refresh() : void agents.reload())}
            >
              {t('standIn.reload')}
            </Button>
          </div>
        )}
        <ApprovalText recipient={recipient} close={close} confirm={confirm} />
      </div>
    </StandInReviewDialog>
  )
}

function ApprovalText({
  recipient,
  close,
  confirm,
}: {
  recipient?: Omit<ExternalApproval, 'text'>
  close(): void
  confirm(value: ExternalApproval): void
}) {
  const { t } = useTranslation('common')
  const [text, setText] = useState('')
  const validation = useMemo(() => validateExternalText(text), [text])
  const allowed = Boolean(recipient) && validation === 'valid'
  return (
    <>
      {' '}
      <label className="grid gap-1">
        {t('standIn.external.text')}
        <Textarea
          data-testid="stand-in-external-text"
          rows={4}
          value={text}
          onChange={event => setText(event.target.value)}
        />
      </label>
      {validation === 'too_long' && (
        <p role="alert" className="text-sm text-error">
          {t('standIn.external.too_long')}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <Button
          type="button"
          variant="ghost"
          data-testid="stand-in-external-cancel"
          onClick={close}
        >
          {t('standIn.cancel')}
        </Button>
        <Button
          type="button"
          data-testid="stand-in-external-confirm"
          disabled={!allowed}
          onClick={() => {
            if (recipient && allowed) confirm({ ...recipient, text })
          }}
        >
          {t('standIn.external.confirm')}
        </Button>
      </div>
    </>
  )
}
