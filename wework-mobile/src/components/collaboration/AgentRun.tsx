import { FormGroup, ChoiceRow } from './FormControls'
import { randomUUID } from 'expo-crypto'
import { memo, useMemo, useRef, useState } from 'react'
import { TextInput, View } from 'react-native'
import { Text } from 'react-native-paper'
import type { Issue } from '@/services/collaboration'
import { isPhoneLocalDeviceId } from '@/domain/phoneDeviceId'
import { showErrorAlert } from '@/services/errorAlerts'
import {
  cloudRunnerModels,
  runnerModelKey,
} from '../../../../packages/collaboration/src/agent-form/runnerRouting'
import {
  observeAgentRun,
  terminalAgentRun,
} from '../../../../packages/collaboration/src/platform/agentInstance'
import {
  offeredRunInput,
  selectedIssueOffers,
} from '../../../../packages/collaboration/src/platform/issueResources'
import { createAsyncResource, useCollaboration, useResource } from './context'
import { Action, Hint, ResourceState, styles, usePalette } from './controls'

const runLabels = {
  running: '执行中',
  completed: '已完成',
  cancelled: '已取消',
  failed: '执行失败',
}
export const AgentRun = memo(function AgentRun({
  issue,
  team,
  name,
}: {
  issue: Issue
  team: number
  name: string
}) {
  const { service, runtime } = useCollaboration()
  const api = service.personal!
  const { field, sub } = usePalette()
  const [expanded, setExpanded] = useState(false)
  const [message, setMessage] = useState(() =>
    [issue.title, issue.description].filter(Boolean).join('\n\n')
  )
  const [deviceId, setDeviceId] = useState<string>()
  const [modelKey, setModelKey] = useState<string>()
  const [sending, setSending] = useState(false)
  const lock = useRef(false)
  const receipt = useMemo(
    () => observeAgentRun(api.agentRuns, issue.id, team),
    [api, issue.id, team]
  )
  const result = useResource(receipt)
  const current = result.data
  const [accepted, setAccepted] = useState<string>()
  const request = useRef<{ fingerprint: string; id: string } | null>(null)
  const canRun = issue.status !== 'completed' && (!current || terminalAgentRun(current))

  const binding = useMemo(
    () => createAsyncResource(issue.id, () => api.getAgentBinding(issue.id, team)),
    [issue.id, team, api]
  )
  const routing = useResource(binding, expanded && canRun)
  const address = routing.data?.instance?.instance_id
  const previous = accepted ?? current?.instance_id
  const recipientChanged = !!previous && previous !== address
  const inactive = address === null
  const settings = routing.data?.binding
  const choices = {
    personalDevice: deviceId != null ? !!deviceId : settings?.personalDevice,
    personalModel: modelKey != null ? !!modelKey : settings?.personalModel,
  }
  const offers = selectedIssueOffers(routing.data ?? {}, choices)
  const { offered_device: runner, offered_model: provider } = offers
  const catalog = useMemo(
    () =>
      createAsyncResource('run-models', async () => {
        const data = runtime.cloudModels.length
          ? runtime.cloudModels
          : (await runtime.api.listModels()).data
        // The run endpoint accepts a cloud reference, independent of the local shell.
        return cloudRunnerModels(data).filter(model => model.runtime === 'codex')
      }),
    [runtime.api, runtime.cloudModels]
  )
  const models = useResource(
    catalog,
    expanded && canRun && !inactive && !recipientChanged && routing.status === 'ready' && !provider
  )
  const devices = useMemo(
    () =>
      runtime.devices.filter(
        device => device.status === 'online' && !isPhoneLocalDeviceId(device.device_id)
      ),
    [runtime.devices]
  )
  const device =
    devices.find(d => d.device_id === (deviceId ?? settings?.executionDeviceId)) ?? null
  const selectedKey =
    modelKey ??
    (settings?.model ? runnerModelKey({ ...settings.model, runtime: 'codex' }) : undefined)
  const model = models.data?.find(m => runnerModelKey(m) === selectedKey) ?? null
  const input = offeredRunInput(message.trim(), offers, device, model)

  const disabled =
    !input ||
    !input.message ||
    sending ||
    !canRun ||
    inactive ||
    recipientChanged ||
    !result.settled ||
    result.status === 'error' ||
    routing.status !== 'ready' ||
    (!provider && models.status !== 'ready')
  async function start() {
    if (!input || disabled || lock.current) return
    lock.current = true
    setSending(true)
    try {
      if (runner || provider) {
        const latest = selectedIssueOffers(await service.agentOffers(team), choices)
        if (
          latest.offered_device?.grant_id !== runner?.grant_id ||
          latest.offered_device?.name !== runner?.name ||
          latest.offered_model?.grant_id !== provider?.grant_id ||
          latest.offered_model?.name !== provider?.name
        ) {
          void binding.reload()
          throw new Error('执行资源已变化，请重新确认')
        }
      }
      if (address) {
        const fingerprint = JSON.stringify([address, input])
        if (request.current?.fingerprint !== fingerprint)
          request.current = { fingerprint, id: randomUUID() }
        receipt.follow(
          await api.agentRuns.startIssueAgentRun(issue.id, team, {
            ...input,
            instance_id: address,
            request_id: request.current.id,
          })
        )
        request.current = null
      } else receipt.follow(await api.agentRuns.startIssueAgentRun(issue.id, team, input))
      setExpanded(false)
    } catch (error) {
      void receipt.reload()
      showErrorAlert(error, { title: '未能确认执行结果' })
    } finally {
      lock.current = false
      setSending(false)
    }
  }
  return (
    <View style={{ gap: 10 }}>
      <Text style={styles.heading}>
        {name}
        {current ? ' · ' + runLabels[current.status] : ''}
      </Text>
      <ResourceState id="receipt" state={result} retry={receipt.reload} />
      {!!current?.output && (
        <Text selectable style={{ lineHeight: 22 }}>
          {current.output}
        </Text>
      )}
      {canRun && (
        <Action
          id="run-options"
          expanded={expanded}
          label={expanded ? '收起执行设置' : '确认设备和模型'}
          disabled={sending}
          onPress={() => setExpanded(!expanded)}
        />
      )}
      {expanded && canRun && (
        <>
          <ResourceState id="routing" state={routing} retry={binding.reload} />
          {routing.status === 'ready' && inactive && <Hint text="智能体当前不可用" />}
          {routing.status === 'ready' && recipientChanged && !!address && (
            <Action
              id="confirm-recipient"
              label="智能体实例已变化，确认使用新实例"
              onPress={() => setAccepted(address)}
            />
          )}
          {routing.status === 'ready' && !inactive && !recipientChanged && (
            <View style={{ gap: 10 }} pointerEvents={sending ? 'none' : 'auto'}>
              <Text style={[styles.caption, { color: sub }]}>执行设备</Text>
              <FormGroup>
                {routing.data?.offered_device && (
                  <ChoiceRow
                    id="offered-device"
                    icon="desktop-outline"
                    label={routing.data.offered_device.name + ' · 共享'}
                    selected={!!runner}
                    onPress={() => setDeviceId('')}
                  />
                )}
                {devices.map(d => (
                  <ChoiceRow
                    icon="desktop-outline"
                    key={d.device_id}
                    id={'device-' + d.device_id}
                    label={d.name}
                    selected={!runner && device === d}
                    onPress={() => setDeviceId(d.device_id)}
                  />
                ))}
                {!runner && !devices.length && <Hint text="没有可用的在线设备" />}
              </FormGroup>
              <Text style={[styles.caption, { color: sub }]}>执行模型</Text>
              <FormGroup>
                {routing.data?.offered_model && (
                  <ChoiceRow
                    id="offered-model"
                    icon="sparkles"
                    label={routing.data.offered_model.name + ' · 共享'}
                    selected={!!provider}
                    onPress={() => setModelKey('')}
                  />
                )}
                {provider ? (
                  <ChoiceRow
                    id="personal-model"
                    disclosure
                    label="选择我的模型"
                    onPress={() => setModelKey('personal')}
                  />
                ) : (
                  <>
                    <ResourceState id="models" state={models} retry={catalog.reload} />

                    {models.data?.map(m => (
                      <ChoiceRow
                        id={'model-' + runnerModelKey(m)}
                        key={runnerModelKey(m)}
                        icon="sparkles"
                        label={m.label}
                        selected={m === model}
                        onPress={() => setModelKey(runnerModelKey(m))}
                      />
                    ))}

                    {models.status === 'ready' && !models.data?.length && (
                      <Hint text="暂无可用的云端模型" />
                    )}
                  </>
                )}
              </FormGroup>
              <TextInput
                testID="collab-run-message"
                multiline
                accessibilityLabel="执行说明"
                textAlignVertical="top"
                style={[...field, { minHeight: 88 }]}
                value={message}
                onChangeText={setMessage}
                placeholderTextColor={sub}
                placeholder="给智能体的执行说明"
              />
              <Action
                id="run-start"
                label={sending ? '提交中…' : '开始执行'}
                solid
                onPress={start}
                disabled={disabled}
              />
            </View>
          )}
        </>
      )}
    </View>
  )
})
