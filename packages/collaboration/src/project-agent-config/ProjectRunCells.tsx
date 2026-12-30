// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { Box, ChevronDown, Monitor } from 'lucide-react'
import { runnerModelKey } from '../agent-form/runnerRouting'
import { RunOptions } from '../platform/RunOptions'
import { useMemo, useState } from 'react'
import { Popover, PopoverContent, PopoverTrigger } from '../controls/Popover'
import { Button } from '../markdown/Button'
import { BindingModel } from '../platform/AgentMemberModel'
import type { AgentTeamCopy } from '../platform/agentTeamMessages'
import type { useExecutionEnvironmentList } from '../execution-environment/useExecutionEnvironmentList'
import type { ProjectAgentConfigurationRecord } from './model'
import type { ProjectAgentConfigurationHost } from './types'
import {
  bindingDevices,
  deferredBinding,
  EditProjectBinding,
  type ProjectBinding,
} from './ProjectBindingFields'
import styles from './ProjectAgentConfiguration.module.css'

type Field = 'device' | 'model'
interface Props {
  agent: ProjectAgentConfigurationRecord
  projectId: string
  host: ProjectAgentConfigurationHost
  copy: AgentTeamCopy
  devices: ReturnType<typeof useExecutionEnvironmentList>
  legacyDevice?: string
  device: string
  model: string
  offeredDevice?: boolean
  offeredModel?: boolean
  combined: boolean
  closeCombined(): void
  save(value: ProjectBinding): Promise<void>
}

export function ProjectRunCells(props: Props) {
  const { agent, copy, devices, combined, projectId, host } = props
  const [active, setActive] = useState<Field>()
  const [pending, setPending] = useState<ProjectBinding['executionPolicy']>()
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const unresolvedDevice = !agent.executionPolicy && agent.executionDeviceId && !props.legacyDevice
  const legacyModel = !agent.modelPolicy && !!agent.model
  const executionPolicy: ProjectBinding['executionPolicy'] =
    agent.executionPolicy ??
    (props.legacyDevice
      ? { mode: 'fixed', environment_id: props.legacyDevice }
      : deferredBinding.executionPolicy)
  const modelPolicy = agent.modelPolicy ?? deferredBinding.modelPolicy
  const field = combined ? 'device' : active
  const choices = useMemo(
    () =>
      field === 'device' && !combined && !pending
        ? bindingDevices(devices.items, copy, props.offeredDevice).map(({ value, label }) => ({
            id: value,
            label,
          }))
        : [],
    [field, combined, pending, props.offeredDevice, copy, devices.items]
  )
  const close = () => {
    setPending(undefined)
    setFailed(false)
    setActive(undefined)
    if (combined) props.closeCombined()
  }
  async function submit(value: ProjectBinding) {
    if (
      !legacyModel &&
      value.executionPolicy === executionPolicy &&
      (value.modelPolicy.model ? runnerModelKey(value.modelPolicy.model) : null) ===
        (modelPolicy.model ? runnerModelKey(modelPolicy.model) : null)
    )
      return close()
    setBusy(true)
    setFailed(false)
    try {
      await props.save(value)
      close()
    } catch {
      setFailed(true)
    } finally {
      setBusy(false)
    }
  }
  function choose(policy: ProjectBinding['executionPolicy']) {
    if (
      !unresolvedDevice &&
      policy.mode === executionPolicy.mode &&
      policy.environment_id === executionPolicy.environment_id
    )
      return close()
    if (legacyModel || (modelPolicy.model && modelPolicy.model.source !== 'cloud')) {
      setPending(policy)
      return
    }
    void submit({ executionPolicy: policy, modelPolicy })
  }
  function options() {
    if (unresolvedDevice && !pending && (combined || field === 'model')) {
      return (
        <span role="status">
          {devices.loading ? copy.environment + '…' : copy.chooseDeviceFirst}
        </span>
      )
    }
    if (combined)
      return (
        <EditProjectBinding
          host={host}
          projectId={projectId}
          copy={copy}
          offeredDevice={props.offeredDevice}
          offeredModel={props.offeredModel}
          knownDevices={devices.items}
          currentDevice={props.device}
          initial={{ executionPolicy, modelPolicy }}
          cancel={close}
          save={async value => {
            setBusy(true)
            try {
              await props.save(value)
              close()
            } finally {
              setBusy(false)
            }
          }}
        />
      )
    if (field === 'model' || pending)
      return (
        <>
          {pending && <p className="text-xs text-text-secondary">{copy.replaceModel}</p>}
          <BindingModel
            inline
            context={{ host, projectId, location: 'cloud' }}
            runtime={agent.executorType === 'external' ? null : agent.executorType}
            environmentId={(pending ?? executionPolicy).environment_id}
            value={pending ? undefined : modelPolicy.model}
            label={props.offeredModel ? copy.offeredModel : copy.choose}
            copy={copy}
            disabled={busy}
            onChange={model =>
              void submit({
                executionPolicy: pending ?? executionPolicy,
                modelPolicy: model ? { mode: 'fixed', model } : deferredBinding.modelPolicy,
              })
            }
          />
          {pending && (
            <Button
              type="button"
              variant="ghost"
              disabled={busy}
              data-testid="project-model-cancel"
              onClick={close}
            >
              {copy.cancel}
            </Button>
          )}
        </>
      )
    return (
      <>
        <RunOptions
          options={choices}
          prefix="project-device"
          copy={copy}
          disabled={busy}
          selected={
            unresolvedDevice ? undefined : (executionPolicy.environment_id ?? executionPolicy.mode)
          }
          onSelect={id =>
            choose(
              id === 'user_select' || id === 'project_pool'
                ? { mode: id }
                : { mode: 'fixed', environment_id: id }
            )
          }
        />
        {(devices.loading || (devices.refreshing && !devices.items)) && (
          <span role="status">{copy.environment}…</span>
        )}
        {devices.error != null && (
          <div role="alert">
            {copy.environmentFailed}
            <Button
              type="button"
              variant="ghost"
              data-testid="project-device-retry"
              onClick={() => void devices.refresh()}
            >
              {copy.retry}
            </Button>
          </div>
        )}
      </>
    )
  }
  function cell(key: Field) {
    const Icon = key === 'device' ? Monitor : Box
    const label = key === 'device' ? copy.environment : copy.model
    return (
      <Popover
        open={field === key}
        onOpenChange={open => {
          if (busy) return
          if (!open) {
            if (field === key) close()
            return
          }
          close()
          setActive(key)
          if (key === 'device' && !devices.items && !devices.refreshing) void devices.refresh()
        }}
      >
        <PopoverTrigger
          type="button"
          className={styles.runCell}
          data-testid={'project-agent-' + key + '-' + agent.id}
          aria-label={label + ' · ' + props[key]}
          title={props[key]}
          disabled={busy}
        >
          <Icon aria-hidden="true" size={15} />
          <span>{props[key]}</span>
          <ChevronDown aria-hidden="true" size={13} />
        </PopoverTrigger>
        {field === key && (
          <PopoverContent
            align="start"
            aria-label={label}
            className={combined ? styles.combinedMenu : styles.runMenu}
          >
            {options()}
            {busy && <span role="status">{copy.saving}</span>}
            {failed && (
              <span role="alert" className="text-destructive">
                {copy.failed}
              </span>
            )}
          </PopoverContent>
        )}
      </Popover>
    )
  }
  return (
    <>
      {cell('device')}
      {cell('model')}
    </>
  )
}
