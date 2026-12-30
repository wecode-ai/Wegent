import { View } from 'react-native'
import { Text } from 'react-native-paper'
import type { LocalRuntime, LocalRuntimeStatus } from '@/services/localRuntime'
import { localCodexLogin } from '@/services/localCodexLogin'
import { ErrorNotice } from './errors/ErrorNotice'
import { Action, Group, Hint, styles, useAction, useLocalColors } from './LocalSettingsUI'

const states = {
  stopped: '未启动',
  starting: '启动中',
  running: '运行中',
  stopping: '停止中',
  failed: '启动失败',
}

export function LocalRuntimeSettings({
  runtime,
  status,
  onChanged,
}: {
  runtime: LocalRuntime
  status: LocalRuntimeStatus
  onChanged: () => Promise<void>
}) {
  const c = useLocalColors()
  const { busy, act } = useAction()
  const running = status.state === 'running'
  const transitioning = status.state === 'starting' || status.state === 'stopping'
  function toggle() {
    void act(async () => {
      if (running) {
        await runtime.stop()
        localCodexLogin(runtime).reset()
      } else await runtime.start()
      await onChanged()
    })
  }

  if (!status.supported) return <Hint>此安装包不含手机本地执行环境。</Hint>
  return (
    <>
      <Group>
        <View style={[styles.row, { paddingVertical: 6, paddingRight: 4 }]}>
          <View
            style={{
              width: 9,
              height: 9,
              borderRadius: 5,
              backgroundColor: running ? c.green : status.state === 'failed' ? c.error : c.muted,
            }}
          />
          <Text style={styles.copy} variant="bodyLarge">
            {states[status.state]}
          </Text>
          <Action
            id={running ? 'local-runtime-stop' : 'local-runtime-start'}
            label={running ? '停止' : '启动本机执行'}
            color={running ? c.error : c.link}
            disabled={busy || transitioning}
            onPress={toggle}
          />
        </View>
      </Group>
      {status.error != null && <ErrorNotice error={status.error} testID="local-runtime-error" />}
      {status.background === 'expired' && (
        <ErrorNotice
          title="后台执行已中断"
          error="后台执行额度已耗尽。请保持 App 在前台，并查看会话状态。"
          testID="local-runtime-background-expired"
        />
      )}
      <Group title="运行方式">
        <View style={{ padding: 18, gap: 18 }}>
          <View style={{ gap: 5 }}>
            <Text variant="titleMedium">执行位置</Text>
            <Text testID="local-runtime-usage" style={{ color: c.muted }} variant="bodyMedium">
              新会话默认在这台手机上运行，已有会话会保留原来的执行设备。
            </Text>
          </View>
          <View style={{ gap: 5 }}>
            <Text variant="titleMedium">访问范围</Text>
            <Text style={{ color: c.muted }} variant="bodyMedium">
              本机执行需要选择「完整访问」，范围限于 App 沙盒。暂不支持只读或仅工作区访问。
            </Text>
          </View>
          <View style={{ gap: 5 }}>
            <Text variant="titleMedium">后台运行</Text>
            <Text style={{ color: c.muted }} variant="bodyMedium">
              {status.background === 'unavailable' && running
                ? '当前没有可用的后台执行额度，请保持 App 在前台。'
                : '长任务请保持 App 在前台。后台额度用完或划掉 App 时，任务会中断。'}
            </Text>
          </View>
        </View>
      </Group>
    </>
  )
}
