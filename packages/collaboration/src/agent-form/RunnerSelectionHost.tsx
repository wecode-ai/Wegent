import { Button } from '../markdown/Button'
import { useRunnerSelection } from './useRunnerSelection'
import { useRunnerUi } from './runnerUi'
import { DialogSurface } from '../controls/DialogSurface'
import { useRef, useState, useSyncExternalStore } from 'react'
import { AgentEnvironmentFields, AgentModelFields } from './AgentRoutingFields'
import type { PendingRunnerSelection as Pending } from './runnerSelectionSource'
import { createRunnerSelectionSource } from './runnerSelectionSource'

function SelectionDialog({ pending, close }: { pending: Pending; close(): void }) {
  const { t } = useRunnerUi()
  const dialogRef = useRef<HTMLElement>(null)
  const { routing, modelAvailable, valid, cancel, confirm } = useRunnerSelection(
    pending,
    close,
    t('workbench.runner_selection_cancelled')
  )
  return (
    <div className="fixed inset-0 z-modal flex items-center justify-center bg-black/35 p-4">
      <DialogSurface
        onClose={cancel}
        initialFocus={'select:not([disabled])'}
        render={
          <section
            ref={dialogRef}
            aria-labelledby="runner-selection-title"
            className="w-full max-w-lg space-y-4 rounded-lg border border-border bg-popover p-5 shadow-lg"
            data-testid="runner-selection-dialog"
          />
        }
      >
        <h2 id="runner-selection-title" className="text-sm font-semibold">
          {t('workbench.runner_selection_title')}
        </h2>
        {pending.request.recovery_from_environment_id && (
          <p className="text-sm text-muted-foreground" data-testid="runner-selection-recovery">
            {t('workbench.runner_selection_recovery')}
          </p>
        )}
        <AgentEnvironmentFields
          selectionOnly
          fixedOnly={pending.request.runtime === 'acp'}
          routing={routing}
          disabled={pending.request.execution_policy.mode !== 'user_select'}
          prefix="runner-selection"
        />
        <AgentModelFields
          selectionOnly
          routing={{
            ...routing,
            modelMode: 'fixed',
            modelAvailable,
            modelPolicy: routing.model ? { mode: 'fixed', model: routing.model } : null,
          }}
          disabled={pending.request.model_policy.mode === 'fixed'}
          prefix="runner-selection"
        />
        <div className="flex justify-end gap-2">
          <Button variant="ghost" data-testid="runner-selection-cancel" onClick={cancel}>
            {t('workbench.cancel')}
          </Button>
          <Button
            variant="primary"
            disabled={!valid}
            data-testid="runner-selection-confirm"
            onClick={confirm}
          >
            {t('workbench.runner_selection_confirm')}
          </Button>
        </div>
      </DialogSurface>
    </div>
  )
}
export function RunnerSelectionHost() {
  const [source] = useState(createRunnerSelectionSource)
  const current = useSyncExternalStore(source.subscribe, source.getSnapshot, source.getSnapshot)
  return current ? (
    <SelectionDialog key={current.id} pending={current} close={() => source.close(current)} />
  ) : null
}
