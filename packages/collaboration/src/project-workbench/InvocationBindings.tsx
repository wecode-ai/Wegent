import { useState } from 'react'
import { Plus, X } from 'lucide-react'
import { Button } from '../markdown/Button'
import { TextField } from '../controls/TextField'
import type { Labels } from './messages'
import type { WorkbenchParams } from './client'

function existingBindings(settings?: WorkbenchParams) {
  const rows: {
    id: number
    connection: string
    operation: string
    tool: string
  }[] = []
  for (const [connection, map] of Object.entries(settings?.connectors ?? {})) {
    if (!map || typeof map !== 'object') continue
    for (const [operation, tool] of Object.entries(map)) {
      if (typeof tool === 'string')
        rows.push({ id: rows.length, connection, operation, tool })
    }
  }
  return rows
}

export function InvocationBindings({
  labels,
  approved,
  initial,
}: {
  labels: Labels
  approved: string[]
  initial?: WorkbenchParams
}) {
  const [rows, setRows] = useState(() => existingBindings(initial))
  const agents = approved.includes('agents.invoke')
  const connectors = approved.includes('connectors.invoke')
  if (!agents && !connectors) return null
  return (
    <div className="grid gap-2">
      <p className="text-text-secondary">{labels.secrets}</p>
      {agents && (
        <label className="grid gap-1">
          {labels.agents}
          <TextField
            name="agentIds"
            data-testid="workbench-agent-ids"
            autoComplete="off"
            defaultValue={
              Array.isArray(initial?.agentIds)
                ? initial.agentIds.join(', ')
                : ''
            }
          />
          <span className="text-xs text-text-secondary">
            {labels.agentHint}
          </span>
        </label>
      )}
      {connectors && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            {labels.connectors}
            <Button
              variant="outline"
              size="sm"
              data-testid="workbench-add-connector"
              type="button"
              onClick={() =>
                setRows((items) => [
                  ...items,
                  {
                    id: (items.at(-1)?.id ?? -1) + 1,
                    connection: '',
                    operation: '',
                    tool: '',
                  },
                ])
              }
            >
              <Plus />
              {labels.addBinding}
            </Button>
          </div>
          {rows.map((row) => (
            <div key={row.id} className="flex flex-wrap items-center gap-2">
              {(['connection', 'operation', 'tool'] as const).map((field) => (
                <TextField
                  key={field}
                  name={field}
                  className="min-w-24 flex-1"
                  aria-label={labels[field]}
                  autoComplete="off"
                  placeholder={labels[field]}
                  defaultValue={row[field]}
                  required
                  data-testid={'workbench-binding-' + field + '-' + row.id}
                />
              ))}
              <Button
                variant="ghost"
                size="icon"
                type="button"
                data-testid={'workbench-remove-binding-' + row.id}
                aria-label={labels.remove}
                onClick={() =>
                  setRows((items) => items.filter((item) => item.id !== row.id))
                }
              >
                <X />
              </Button>
            </div>
          ))}
        </>
      )}
    </div>
  )
}
