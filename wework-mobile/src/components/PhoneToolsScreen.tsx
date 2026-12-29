import { ActivityIndicator } from 'react-native'
import type { LocalRuntime, LocalRuntimeStatus } from '@/services/localRuntime'
import { SettingsAction, SettingsPage } from './SettingsScreen'
import { Hint } from './LocalSettingsUI'
import { PhoneSkillsScreen } from './PhoneSkillsScreen'
import { PhoneMcpScreen } from './PhoneMcpScreen'
import { PhoneEnvironmentScreen } from './PhoneEnvironmentScreen'

const screens = {
  skills: PhoneSkillsScreen,
  mcp: PhoneMcpScreen,
  environment: PhoneEnvironmentScreen,
}

export function PhoneToolsScreen({
  runtime,
  status,
  onBack,
  onExecution,
  section,
}: {
  runtime: LocalRuntime | null
  status: LocalRuntimeStatus
  onBack: () => void
  onExecution: () => void
  section: keyof typeof screens
}) {
  if (!runtime || status.state !== 'running' || status.accountScope !== runtime.accountScope) {
    return (
      <SettingsPage title="本机工具" onBack={onBack}>
        {status.state === 'starting' ? (
          <ActivityIndicator />
        ) : (
          <>
            <Hint>请先在本机执行中选择并启动手机环境。</Hint>
            <SettingsAction testID="tools-execution" onPress={onExecution}>
              本机执行
            </SettingsAction>
          </>
        )}
      </SettingsPage>
    )
  }
  const Screen = screens[section]
  return (
    <Screen
      key={runtime.accountScope + ':' + status.generation}
      runtime={runtime}
      onBack={onBack}
    />
  )
}
