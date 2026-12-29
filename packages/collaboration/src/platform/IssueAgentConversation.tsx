// SPDX-License-Identifier: Apache-2.0

import { useCallback, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { Textarea } from '../controls/Textarea'
import { Button } from '../markdown/Button'
import type { CollaborationLocale } from '../i18n'
import { agentMarketMessages } from './agentMarketModel'
import { observeAgentRun, terminalAgentRun, type AgentRun } from './agentInstance'
import { instanceFailureMessage, instanceScope } from './AgentInstancePanel'
import { defaultIssueBinding, IssueBindingChoices, type IssueRunHost } from './IssueBindingFields'
import { offeredRunInput, selectedIssueOffers, type IssueAgentBinding } from './issueResources'
import type { IndependentIssue, PersonalIssuesApi } from './personalIssuesApi'
import type { InitialIssueAssignee } from './types'
import { participantNameIndex } from './issueParticipants'
import { usePanelData } from './usePanelData'

interface Props {
  api: PersonalIssuesApi
  locale: CollaborationLocale
  host: IssueRunHost
  issue: IndependentIssue
  initial?: InitialIssueAssignee
}

export function IssueAgentConversation(props: Props) {
  const { issue, initial, locale } = props
  const addressed = initial?.kind === 'agent' && initial.instanceId ? initial : undefined
  const [open, setOpen] = useState(addressed?.id)
  const participants = issue.metadata.resource_participants
  const agents = useMemo(
    () => participants?.filter(p => p.kind === 'agent' && p.team_id != null) ?? [],
    [participants]
  )
  const index = useMemo(
    () => ({
      names: participantNameIndex(agents),
      byTeam: new Map(agents.map(agent => [agent.team_id, agent])),
    }),
    [agents]
  )
  const current = open && index.byTeam.get(open)
  if (!agents.length) return null
  const copy = agentMarketMessages[locale].instance
  return (
    <section className="my-3 grid min-w-0 gap-2 text-sm" aria-label={copy.inbox}>
      <div className="flex flex-wrap gap-2">
        {agents.map(agent => (
          <Button
            key={agent.id}
            type="button"
            size="sm"
            variant="outline"
            data-testid={'issue-contact-agent-' + agent.id}
            aria-expanded={agent.team_id === open}
            onClick={() => setOpen(open === agent.team_id ? undefined : agent.team_id!)}
          >
            {copy.contact} · {agent.name}
            {index.names.duplicate(agent) && ' · #' + agent.id}
          </Button>
        ))}
      </div>
      {current && open && (
        <Exchange
          key={open}
          {...props}
          team={open}
          address={open === addressed?.id ? addressed.instanceId : undefined}
        />
      )}
    </section>
  )
}

function Result({
  api,
  issue,
  team,
  run,
  locale,
}: Pick<Props, 'api' | 'locale'> & { issue: string; team: number; run: AgentRun }) {
  const copy = agentMarketMessages[locale].instance
  const [cursor, setCursor] = useState<string>()
  const load = useCallback(
    (signal: AbortSignal) => api.agentRuns.getIssueAgentRun(issue, team, cursor!, signal),
    [api, issue, team, cursor]
  )
  const previous = usePanelData(load, Boolean(cursor))
  const current = cursor ? previous.data : run
  const earlier = current?.previous_receipt_id ?? current?.previous_run_id
  return (
    <div
      data-testid="issue-agent-result"
      data-run-id={current?.run_id}
      data-status={current?.status}
      className="grid gap-1"
    >
      {current && (
        <span role="status">
          {current.instance_id ? copy.inbox : copy.once} · {copy[current.status]}
        </span>
      )}
      {current?.output && <p className="whitespace-pre-wrap break-words">{current.output}</p>}
      {previous.loading && <span role="status">{copy.loading}</span>}
      {previous.error !== undefined && (
        <span role="alert">{instanceFailureMessage(previous.error, copy)}</span>
      )}
      <div className="flex flex-wrap gap-2">
        {earlier && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={previous.loading}
            data-testid="issue-agent-previous"
            onClick={() => setCursor(earlier)}
          >
            {copy.previous}
          </Button>
        )}
        {cursor && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="issue-agent-latest"
            onClick={() => setCursor(undefined)}
          >
            {copy.latest}
          </Button>
        )}
      </div>
    </div>
  )
}

type Offers = Awaited<ReturnType<PersonalIssuesApi['getAgentBinding']>>

function Exchange({
  api,
  locale,
  team,
  issue,
  host,
  address,
}: Props & { team: number; address?: string }) {
  const copy = agentMarketMessages[locale].instance
  const id = issue.id
  const load = useCallback(() => api.getAgentBinding(id, team), [api, id, team])
  const binding = usePanelData(load)
  const receipt = useMemo(() => observeAgentRun(api.agentRuns, id, team), [api, id, team])
  const status = useSyncExternalStore(receipt.subscribe, receipt.getSnapshot)
  const run = status.data
  const instance = binding.data?.instance
  const target = instance?.instance_id
  const [accepted, setAccepted] = useState<string>()
  const original = accepted ?? address ?? run?.instance_id
  const changed = original && target !== original
  // Legacy bindings omit the instance. A supported, disabled instance has a null address.
  const unsupported = binding.data !== undefined && !instance
  const failed = binding.error !== undefined || status.status === 'error'
  const blocked = unsupported || failed
  const loading = binding.loading || status.status === 'loading'
  const refresh = () => {
    void binding.refresh()
    void receipt.reload()
  }
  return (
    <div
      className="grid min-w-0 gap-2 rounded-xl border border-border p-3"
      data-testid="issue-agent-conversation"
    >
      {run && (
        <Result key={run.run_id} api={api} issue={id} team={team} run={run} locale={locale} />
      )}
      {blocked ? (
        <div role="alert">
          {failed ? instanceFailureMessage(binding.error ?? status.error, copy) : copy.unsupported}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="issue-agent-reload"
            disabled={loading}
            onClick={refresh}
          >
            {unsupported ? copy.refresh : copy.retry}
          </Button>
        </div>
      ) : null}
      {!binding.data || !instance || !status.settled ? (
        !blocked && <span role="status">{copy.loading}</span>
      ) : !target ? (
        <span role="status">{copy.inactiveContact}</span>
      ) : (
        <>
          <span className="text-text-secondary">{instanceScope(instance, copy)}</span>
          {changed ? (
            <div role="alert">
              {copy.changed}
              <Button
                type="button"
                size="sm"
                variant="outline"
                data-testid="issue-agent-confirm-recipient"
                onClick={() => setAccepted(target)}
              >
                {copy.choose}
              </Button>
            </div>
          ) : (
            issue.status !== 'completed' &&
            !issue.metadata.archived && (
              <SendRequest
                key={target}
                api={api}
                issue={id}
                team={team}
                address={target}
                offers={binding.data}
                host={host}
                locale={locale}
                receipt={receipt}
                running={blocked || loading || Boolean(run && !terminalAgentRun(run))}
                refresh={refresh}
              />
            )
          )}
        </>
      )}
    </div>
  )
}

function SendRequest({
  api,
  issue,
  team,
  address,
  offers,
  host,
  locale,
  receipt,
  running,
  refresh,
}: Pick<Props, 'api' | 'host' | 'locale'> & {
  issue: string
  team: number
  address: string
  offers: Offers
  receipt: ReturnType<typeof observeAgentRun>
  running: boolean
  refresh(): void
}) {
  const copy = agentMarketMessages[locale].instance
  const devices = usePanelData(host.devices)
  const [choice, setChoice] = useState<IssueAgentBinding>()
  const draft = useMemo(
    () => choice ?? offers.binding ?? defaultIssueBinding(offers),
    [choice, offers]
  )
  const [message, setMessage] = useState('')
  const [sending, setSending] = useState(false)
  const [failure, setFailure] = useState<string>()
  const request = useRef<{ id: string; input: string } | undefined>(undefined)
  const selected = selectedIssueOffers(offers, draft)
  const online = useMemo(
    () => devices.data?.filter(device => device.status === 'online') ?? [],
    [devices.data]
  )
  const deviceIndex = useMemo(() => new Map(online.map(item => [item.device_id, item])), [online])
  const device = draft.personalDevice ? deviceIndex.get(draft.executionDeviceId) : undefined
  const input = offeredRunInput(
    message,
    selected,
    device ? { device_id: device.device_id, status: 'online' } : null,
    draft.personalModel ? draft.model : undefined
  )
  const submit = async () => {
    if (!input || !input.message.trim() || sending || running) return
    setSending(true)
    setFailure(undefined)
    const fingerprint = JSON.stringify(input)
    if (request.current?.input !== fingerprint)
      request.current = { id: crypto.randomUUID(), input: fingerprint }
    try {
      const next = await api.agentRuns.startIssueAgentRun(issue, team, {
        ...input,
        instance_id: address,
        request_id: request.current.id,
      })
      receipt.follow(next)
      setMessage('')
      request.current = undefined
    } catch (reason) {
      setFailure(instanceFailureMessage(reason, copy, copy.sendFailed))
      await receipt.reload()
    } finally {
      setSending(false)
    }
  }
  return (
    <>
      <span className="text-text-secondary">{copy.route}</span>
      <IssueBindingChoices
        host={host}
        locale={locale}
        devices={online}
        offers={offers}
        draft={draft}
        busy={sending || running}
        onChange={setChoice}
      />
      {devices.error !== undefined && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={devices.refresh}
          data-testid="issue-agent-retry-devices"
        >
          {copy.retry}
        </Button>
      )}
      {!input && <span role="status">{copy.resources}</span>}
      <Textarea
        data-testid="issue-agent-message"
        aria-label={copy.message}
        placeholder={copy.message}
        value={message}
        disabled={sending}
        onChange={event => setMessage(event.target.value)}
      />
      {failure && (
        <div role="alert">
          {failure}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={refresh}
            data-testid="issue-agent-refresh"
          >
            {copy.refresh}
          </Button>
        </div>
      )}
      <Button
        type="button"
        size="sm"
        variant="primary"
        className="justify-self-end"
        disabled={sending || running || !input?.message.trim()}
        data-testid="issue-agent-send"
        onClick={() => void submit()}
      >
        {sending ? copy.sending : copy.send}
      </Button>
    </>
  )
}
