import { memo, useState } from 'react'
import { ActivityIndicator, FlatList, Modal, View } from 'react-native'
import { Text } from 'react-native-paper'
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context'
import { useRunnerSelection } from '../../../../packages/collaboration/src/agent-form/useRunnerSelection'
import type { PendingRunnerSelection } from '../../../../packages/collaboration/src/agent-form/runnerSelectionSource'
import {
  runnerModelIdentity,
  runnerModelKey,
  type RunnerModel,
} from '../../../../packages/collaboration/src/agent-form/runnerRouting'
import { ErrorNotice } from '../errors/ErrorNotice'
import { Action, Hint, scroll, styles, usePalette } from './controls'
import { ChoiceRow, FormGroup } from './FormControls'

const status = { online: '在线', offline: '离线', unknown: '状态未知' }
type Routing = ReturnType<typeof useRunnerSelection>['routing']

const Environments = memo(function Environments({
  environments,
  executionPolicy: policy,
  setExecutionPolicy,
  runtime,
}: Pick<Routing, 'environments' | 'executionPolicy' | 'setExecutionPolicy' | 'runtime'>) {
  const [offline, setOffline] = useState(false)
  const devices = environments.filter(item => item.project_authorized || item.owner_type === 'user')
  const visible = offline ? devices : devices.filter(item => item.status !== 'offline')
  return (
    <FormGroup>
      {runtime !== 'acp' && (
        <ChoiceRow
          id="runner-pool"
          label="自动选择"
          selected={policy?.mode === 'project_pool'}
          onPress={() => setExecutionPolicy({ mode: 'project_pool' })}
        />
      )}
      {visible.map(device => (
        <ChoiceRow
          id={'runner-device-' + device.id}
          key={device.id}
          icon="desktop-outline"
          label={device.name}
          detail={
            (device.project_authorized ? '项目设备' : '个人设备') + ' · ' + status[device.status]
          }
          selected={policy?.environment_id === device.id}
          onPress={() => setExecutionPolicy({ mode: 'fixed', environment_id: device.id })}
        />
      ))}
      {!visible.length && <Hint text="暂无可选设备" />}
      {devices.some(item => item.status === 'offline') && (
        <Action
          id="runner-offline"
          label={offline ? '隐藏离线设备' : '显示离线设备'}
          onPress={() => setOffline(!offline)}
        />
      )}
    </FormGroup>
  )
})

export function CommentRunnerPicker({
  pending,
  close,
}: {
  pending: PendingRunnerSelection
  close: () => void
}) {
  const { colors } = usePalette()
  const { request } = pending
  const { routing, valid, cancel, confirm } = useRunnerSelection(
    pending,
    close,
    '已取消执行配置选择'
  )
  const selected = routing.model && runnerModelKey(routing.model)
  const fixedModel = request.model_policy.model
  const loading = routing.environmentLoading || routing.nativeLoading || routing.cloudRefreshing
  return (
    <Modal visible presentationStyle="pageSheet" animationType="slide" onRequestClose={cancel}>
      <SafeAreaProvider>
        <SafeAreaView style={[styles.page, { backgroundColor: colors.background }]}>
          <View style={[styles.row, { padding: 14 }]}>
            <Text accessibilityRole="header" style={[styles.fill, styles.title]}>
              选择本次执行环境和模型
            </Text>
            <Action id="runner-cancel" label="取消" onPress={cancel} />
          </View>
          <FlatList<RunnerModel>
            {...scroll}
            style={styles.fill}
            contentContainerStyle={styles.body}
            ListHeaderComponent={
              <>
                {!!request.recovery_from_environment_id && (
                  <Text>请重新选择执行环境。历史会话和文件会保留在原设备。</Text>
                )}
                <Text style={styles.heading}>执行环境</Text>
                {request.execution_policy.mode === 'user_select' ? (
                  <Environments
                    environments={routing.environments}
                    executionPolicy={routing.executionPolicy}
                    setExecutionPolicy={routing.setExecutionPolicy}
                    runtime={routing.runtime}
                  />
                ) : (
                  <Text>
                    {request.execution_policy.mode === 'project_pool'
                      ? '自动选择'
                      : (routing.candidates[0]?.name ?? '指定设备不可用')}
                  </Text>
                )}
                <Text style={styles.heading}>执行模型</Text>
                {loading && <ActivityIndicator />}
                {!!routing.cloudError && (
                  <ErrorNotice
                    testID="collab-runner-cloud-error"
                    title="未能加载云端模型"
                    error={routing.cloudError}
                    onRetry={routing.reloadCloudModels}
                  />
                )}
                {fixedModel && <Text>{fixedModel.cloud_model?.name ?? fixedModel.model_id}</Text>}
                {!loading &&
                  !routing.cloudError &&
                  (!routing.executionPolicy ? (
                    <Hint text="请先选择执行环境" />
                  ) : !routing.candidates.length ? (
                    <Hint text="当前环境没有可用设备" />
                  ) : fixedModel && !valid ? (
                    <Hint text="当前环境不支持指定模型" />
                  ) : !fixedModel && !routing.models.length ? (
                    <Hint text="当前环境没有可用模型" />
                  ) : null)}
              </>
            }
            data={fixedModel ? [] : routing.models}
            keyExtractor={runnerModelKey}
            renderItem={({ item }) => {
              const key = runnerModelKey(item)
              return (
                <ChoiceRow
                  id={'runner-model-' + key}
                  label={item.label || item.model_id}
                  detail={
                    item.source === 'cloud' ? '云端模型' : item.account_label || item.provider
                  }
                  selected={selected === key}
                  onPress={() =>
                    routing.setModel(
                      runnerModelIdentity({ ...item, source: item.source ?? 'native' })
                    )
                  }
                />
              )
            }}
          />
          <View style={{ padding: 14 }}>
            <Action
              id="runner-confirm"
              solid
              label="确认执行配置"
              disabled={!valid}
              onPress={confirm}
            />
          </View>
        </SafeAreaView>
      </SafeAreaProvider>
    </Modal>
  )
}
