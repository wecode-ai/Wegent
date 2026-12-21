import { useState } from 'react'
import { Plus, X } from 'lucide-react'
import { Button } from '../markdown/Button'
import { TextField } from '../controls/TextField'
import { SelectField } from '../controls/SelectField'
import type { Labels } from './messages'
import type { WorkbenchParams } from './client'
import { matchBindings, type DiscoverConnectors } from './feeds/bindings'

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
      if (typeof tool === 'string') rows.push({ id: rows.length, connection, operation, tool })
    }
  }
  return rows
}

export function InvocationBindings({
  labels,
  approved,
  initial,
  discover,
  readOperations,
}: {
  readOperations?: Record<string, string>
  discover?: DiscoverConnectors
  labels: Labels
  approved: string[]
  initial?: WorkbenchParams
}) {
  const [rows, setRows] = useState(() => existingBindings(initial))
  const [catalog, setCatalog] = useState<Awaited<ReturnType<DiscoverConnectors>>>()
  const [source, setSource] = useState('')
  const [missing, setMissing] = useState(false)
  const [searching, setSearching] = useState(false)
  const [failed, setFailed] = useState(false)
  async function lookup() {
    if (searching || !discover) return
    setSearching(true)
    setFailed(false)
    setMissing(false)
    try {
      const candidate = catalog?.find(item => item.slug === source)
      if (!candidate) {
        const apps = await discover()
        setCatalog(apps)
        setMissing(!apps.length)
        return
      }
      const [match] = matchBindings(
        [
          {
            slug: candidate.slug,
            name: candidate.name,
            enabled: true,
            callable: true,
            tool_summaries: await candidate.tools(),
          },
        ],
        readOperations ?? {}
      )
      if (match) setRows(existingBindings({ connectors: { [match.slug]: match.tools } }))
      else setMissing(true)
    } catch {
      setFailed(true)
    } finally {
      setSearching(false)
    }
  }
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
            defaultValue={Array.isArray(initial?.agentIds) ? initial.agentIds.join(', ') : ''}
          />
          <span className="text-xs text-text-secondary">{labels.agentHint}</span>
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
                setRows(items => [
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
          {discover && !rows.length && (
            <div className="grid gap-2">
              {!!catalog?.length && (
                <SelectField
                  value={source}
                  testId="workbench-feed-connector"
                  accessibleLabel={labels.connection}
                  disabled={searching}
                  placeholder={labels.connection}
                  onChange={value => {
                    setSource(value)
                    setFailed(false)
                    setMissing(false)
                  }}
                  options={catalog.map(app => ({
                    value: app.slug,
                    label: app.name + ' · ' + app.slug,
                    testId: 'workbench-bind-feed-' + app.slug,
                  }))}
                />
              )}
              <Button
                variant="outline"
                size="sm"
                type="button"
                disabled={searching}
                data-testid="workbench-discover-feed"
                onClick={() => void lookup()}
              >
                {searching ? labels.loading : source ? labels.mapTools : labels.findTools}
              </Button>
              {failed && (
                <p role="alert" className="text-destructive">
                  {labels.discoveryFailed}
                </p>
              )}
              {missing && <p role="status">{labels.noMatchingTools}</p>}
            </div>
          )}
          {rows.map(row => (
            <div key={row.id} className="flex flex-wrap items-center gap-2">
              {(['connection', 'operation', 'tool'] as const).map(field => (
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
                onClick={() => setRows(items => items.filter(item => item.id !== row.id))}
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
