import { useState } from 'react'
import type { ExternalApproval, ExternalProjectDirectory } from './standInExternalApproval'
import { ApprovalDialog } from './StandInExternalDelivery'
import { composerIconActionDensity } from '@wegent/collaboration/controls/recipes'
import { Send, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Tooltip } from '@/components/ui/tooltip'
import type { ProjectSpaceDetailServices } from '@/features/workbench/workbenchServices'
import { useTranslation } from '@/hooks/useTranslation'
type Cloud = Pick<ProjectSpaceDetailServices, 'projectChatAgentApi'>

export function useStandInExternalDelivery(
  cloud: Cloud | undefined,
  directory: ExternalProjectDirectory | undefined,
  scope: string | null
) {
  const { t } = useTranslation('common')
  const [state, setState] = useState<{
    cloud: Cloud
    scope: string
    approval?: ExternalApproval
    take?(): ExternalApproval | undefined
  }>()
  if (state && (state.cloud !== cloud || state.scope !== scope)) setState(undefined)
  if (!directory || !cloud?.projectChatAgentApi?.listExternalA2AServices || !scope) return {}
  const approval = state?.approval
  const close = () => setState(undefined)
  const confirm = (value: ExternalApproval) => {
    let consumed = false
    setState({
      cloud,
      scope,
      approval: value,
      take() {
        if (consumed) return
        consumed = true
        close()
        return value
      },
    })
  }
  const title = t('standIn.external.title')
  return {
    take: state?.take,
    trigger: !approval && (
      <>
        <Tooltip label={title}>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className={composerIconActionDensity}
            data-testid="stand-in-external-open"
            aria-label={title}
            aria-haspopup="dialog"
            aria-expanded={Boolean(state)}
            onClick={() => setState({ cloud, scope })}
          >
            <Send className="size-4" aria-hidden="true" />
          </Button>
        </Tooltip>
        {state && (
          <ApprovalDialog
            api={cloud.projectChatAgentApi}
            directory={directory}
            close={close}
            confirm={confirm}
          />
        )}
      </>
    ),
    summary: approval && (
      <div
        role="status"
        data-testid="stand-in-external-summary"
        className="flex min-w-0 items-start gap-2 rounded-lg bg-muted px-3 py-2 text-sm"
      >
        <div className="min-w-0 flex-1 break-words">
          <p className="font-medium">
            {t('standIn.external.summary')} · {approval.project.name} / {approval.service.name}
          </p>
          <p className="mt-1 max-h-28 overflow-y-auto whitespace-pre-wrap">{approval.text}</p>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className={composerIconActionDensity}
          data-testid="stand-in-external-remove"
          aria-label={t('standIn.external.remove')}
          onClick={close}
        >
          <X className="size-4" aria-hidden="true" />
        </Button>
      </div>
    ),
  }
}
