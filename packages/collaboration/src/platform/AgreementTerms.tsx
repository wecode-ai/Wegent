// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0
import { useCallback, useRef, useState } from 'react'
import { Checkbox } from '../controls/Checkbox'
import { SelectField } from '../controls/SelectField'
import { Button } from '../markdown/Button'
import type { AgreementPolicy, AgentAgreements } from '../ports/AgentAgreements'
import type { AgentResourceOptions } from '../ports/SharedWorkspaceApi'
import { usePanelData } from './usePanelData'

type Props = { api: AgentAgreements; team: number; zh: boolean }
type Review = Props & {
  project: string
  agentName: string
  projectName: string
  onBack(): void
  onDone(accepted: boolean): void
}

function Retry({ zh, retry }: { zh: boolean; retry(): void }) {
  return (
    <p role="alert">
      {zh ? '条款或权限可能已变更，请重新核对。' : 'Review the current terms and permissions.'}
      <Button type="button" variant="ghost" data-testid="agreement-retry" onClick={retry}>
        {zh ? '重新加载' : 'Reload'}
      </Button>
    </p>
  )
}
export function AgreementReview(props: Review) {
  const { api, team, project, zh, onBack } = props
  const state = usePanelData(useCallback(() => api.policy(team, project), [api, team, project]))
  if (!state.data || state.error)
    return (
      <div className="space-y-3 p-5">
        {state.error ? (
          <Retry zh={zh} retry={state.refresh} />
        ) : (
          <p>{zh ? '正在核对项目权限…' : 'Checking permissions…'}</p>
        )}
        <Button type="button" variant="ghost" data-testid="agreement-back" onClick={onBack}>
          {zh ? '返回' : 'Back'}
        </Button>
      </div>
    )
  return <Terms {...props} key={state.data.version} terms={state.data} retry={state.refresh} />
}
function Terms({
  api,
  team,
  zh,
  project,
  agentName,
  projectName,
  onBack,
  onDone,
  terms,
  retry,
}: Review & { terms: AgreementPolicy; retry(): void }) {
  const [device, setDevice] = useState(false)
  const [model, setModel] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)
  const panel = useRef<HTMLElement>(null)
  const [sent, setSent] = useState(false)
  async function invite() {
    setBusy(true)
    try {
      const result = await api.change({
        action: 'invite',
        team,
        project,
        version: terms.version,
        model,
        device,
      })
      if (!panel.current) return
      if (result.status === 'pending') setSent(true)
      else if (result.status === 'accepted') onDone(true)
      else setError(true)
    } catch {
      setError(true)
    } finally {
      setBusy(false)
    }
  }
  const self = zh ? '项目自备' : 'Provided by project'
  return (
    <section
      className="mx-auto w-full max-w-xl space-y-5 overflow-y-auto p-5"
      ref={panel}
      data-testid="agreement-review"
    >
      <h3 className="font-medium">
        {agentName} → {projectName} · #{project}
      </h3>
      <p data-testid={sent ? 'agreement-sent' : undefined} className="text-sm text-text-secondary">
        {sent
          ? zh
            ? '已发出邀请。对方同意后才可指派事项。'
            : 'Invitation sent. Assignment requires approval.'
          : terms.automatic
            ? zh
              ? '符合自动加入条件，确认后立即生效。'
              : 'The agreement takes effect immediately.'
            : zh
              ? '需要所有者确认。对方只能整单接受或拒绝。'
              : 'The owner must accept or decline the entire agreement.'}
      </p>
      <div className="divide-y divide-border">
        <p className="flex justify-between gap-4 py-3">
          <span>{zh ? '智能体' : 'Agent'}</span>
          <span>
            {agentName} · {zh ? '仅本项目可用' : 'This project only'}
          </span>
        </p>
        {(['model', 'device'] as const).map(key => {
          const selected = key === 'model' ? model : device
          const offer = key === 'model' ? terms.model_name : terms.device_name
          return (
            <div key={key} className="flex flex-wrap items-center justify-between gap-2 py-3">
              <span>
                {key === 'model' ? (zh ? '模型' : 'Model') : zh ? '运行环境' : 'Environment'}
              </span>
              {offer && !sent ? (
                <label className="flex items-center gap-2">
                  <Checkbox
                    data-testid={'agreement-request-' + key}
                    checked={selected}
                    disabled={busy}
                    onCheckedChange={v => (key === 'model' ? setModel : setDevice)(v === true)}
                  />
                  {zh ? '使用对方提供的 ' : 'Use offered '}
                  {offer}
                </label>
              ) : null}
              <span className="text-sm text-text-secondary">{selected ? offer : self}</span>
            </div>
          )
        })}
      </div>
      <p className="text-sm text-text-secondary">
        {zh
          ? '资源仅通过该智能体使用，消耗提供方额度。项目自备的资源需另行配置。'
          : 'Offered resources consume the provider’s quota and only work through this agent. Configure project resources separately.'}
      </p>
      {error && (
        <Retry
          zh={zh}
          retry={() => {
            setError(false)
            retry()
          }}
        />
      )}
      <div className="flex justify-end gap-2">
        {!sent && (
          <Button
            variant="ghost"
            type="button"
            disabled={busy}
            data-testid="agreement-edit"
            onClick={onBack}
          >
            {zh ? '返回修改' : 'Back'}
          </Button>
        )}
        <Button
          type="button"
          variant="primary"
          disabled={busy || error}
          data-testid="agreement-submit"
          onClick={() => (sent ? onDone(false) : void invite())}
        >
          {sent
            ? zh
              ? '完成'
              : 'Done'
            : busy
              ? zh
                ? '提交中…'
                : 'Submitting…'
              : terms.automatic
                ? zh
                  ? '确认加入项目'
                  : 'Join project'
                : zh
                  ? '发送邀请'
                  : 'Send invitation'}
        </Button>
      </div>
    </section>
  )
}

type PolicyHandlers = { onDirty: (dirty: boolean) => void; onSaving: (saving: boolean) => void }
export function InvitationPolicy(
  props: Props & PolicyHandlers & { choices?: AgentResourceOptions }
) {
  const { api, team, zh } = props
  const state = usePanelData(useCallback(() => api.policy(team), [api, team]))
  if (state.error) return <Retry zh={zh} retry={state.refresh} />
  if (!state.data) return null
  return (
    <PolicyEditor {...props} key={state.data.version} policy={state.data} reload={state.refresh} />
  )
}
function PolicyEditor({
  api,
  team,
  zh,
  policy,
  choices,
  reload,
  onDirty,
  onSaving,
}: Props &
  PolicyHandlers & {
    policy: AgreementPolicy
    choices?: AgentResourceOptions
    reload(): Promise<void>
  }) {
  const original = { automatic: !!policy.automatic, device: policy.device, model: policy.model }
  const [draft, setDraft] = useState(original)
  const { automatic, device, model } = draft
  const [status, setStatus] = useState('idle')
  const busy = status === 'saving'
  const changed = (value: typeof draft) =>
    value.device !== original.device ||
    value.model !== original.model ||
    value.automatic !== original.automatic
  const dirty = changed(draft)
  function update(patch: Partial<typeof draft>) {
    const next = { ...draft, ...patch }
    setDraft(next)
    onDirty(changed(next))
  }
  async function save() {
    onSaving(true)
    setStatus('saving')
    try {
      await api.change({
        action: 'policy',
        team,
        version: policy.version,
        automatic,
        device,
        model,
      })
      onDirty(false)
      await reload()
      setStatus('saved')
    } catch {
      setStatus('error')
    } finally {
      onSaving(false)
    }
  }
  return (
    <section
      className="space-y-3 border-b border-border py-4"
      data-testid="agent-invitation-policy"
    >
      <h3 className="font-medium">{zh ? '项目邀请' : 'Project invitations'}</h3>
      <label className="flex items-center gap-2">
        <Checkbox
          checked={!automatic}
          disabled={busy}
          onCheckedChange={v => update({ automatic: v !== true })}
          data-testid="agreement-review-required"
        />
        {zh ? '每次邀请都需要我确认' : 'Require my approval for each invitation'}
      </label>
      <p className="text-sm text-text-secondary">
        {zh
          ? '所有获分享且能管理目标项目的人都可发起邀请。下面选定的资源仅在项目方勾选后随智能体提供。更换资源后，使用原资源的待确认邀请需重新申请。'
          : 'Anyone with shared access who manages a project may invite this agent. Selected resources are offered only when requested. Pending invitations for replaced resources must be resubmitted.'}
      </p>
      {automatic && (
        <p role="status" className="text-sm font-medium">
          {zh
            ? '无需再次确认，使用所选资源会消耗你的额度。主动退出过的项目仍须确认。'
            : 'Selected resources may consume your quota without further approval. Projects you left still require approval.'}
        </p>
      )}
      <div className="grid gap-3 md:grid-cols-2">
        {!choices && (
          <p>
            {zh
              ? '资源列表暂不可用，保留已选资源。'
              : 'Resource list unavailable. Existing choices are preserved.'}
          </p>
        )}
        {choices &&
          (['model', 'device'] as const).map(k => {
            const label = k === 'device' ? (zh ? '运行环境' : 'Environment') : zh ? '模型' : 'Model'
            return (
              <div key={k} className="grid gap-1">
                <span>{label}</span>
                <SelectField
                  accessibleLabel={label}
                  testId={'agreement-offer-' + k}
                  disabled={busy}
                  value={(k === 'device' ? device : model) ?? 'none'}
                  options={[
                    { value: 'none', label: zh ? '不提供' : 'Not offered' },
                    ...(k === 'device' ? choices.devices : choices.models).map(c => ({
                      value: c.id,
                      label:
                        c.name +
                        (c.namespace && c.namespace !== 'default' ? ' · ' + c.namespace : ''),
                    })),
                  ]}
                  onChange={v => update({ [k]: v === 'none' ? null : v })}
                />
              </div>
            )
          })}
      </div>
      {status === 'error' && (
        <Retry
          zh={zh}
          retry={() => {
            onDirty(false)
            void reload()
          }}
        />
      )}
      <Button
        type="button"
        variant="outline"
        disabled={!dirty || busy}
        data-testid="agreement-save"
        onClick={() => void save()}
      >
        {busy ? (zh ? '保存中…' : 'Saving…') : zh ? '保存邀请规则' : 'Save invitation rules'}
      </Button>
    </section>
  )
}
