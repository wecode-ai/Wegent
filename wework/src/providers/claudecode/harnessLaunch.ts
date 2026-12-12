import type {
  HarnessTerminalLaunchInput,
  HarnessTerminalLaunchSpec,
  RuntimeProviderHarnessLaunchPolicy,
} from '../contracts'

const HARNESS_MODEL_ALIAS = 'wework-selected'

export const claudeCodeHarnessLaunchPolicy: RuntimeProviderHarnessLaunchPolicy = {
  genericTitles: ['Claude', 'Claude Code'],
  supportsContextRegistration: false,
  permissionModeTestId: 'harness-permission-mode-claude_code',
  permissionModes: [
    { value: 'default', labelKey: 'workbench.harness_permission_default', defaultLabel: '默认' },
    {
      value: 'acceptEdits',
      labelKey: 'workbench.harness_permission_accept_edits',
      defaultLabel: '自动接受编辑',
    },
    { value: 'plan', labelKey: 'workbench.harness_permission_plan', defaultLabel: '计划模式' },
    { value: 'auto', labelKey: 'workbench.harness_permission_auto', defaultLabel: '自动模式' },
    {
      value: 'bypass',
      labelKey: 'workbench.harness_permission_bypass',
      defaultLabel: '跳过权限确认（危险）',
    },
  ],

  normalizePermissionMode(value: unknown): string {
    return value === 'acceptEdits' || value === 'plan' || value === 'auto' || value === 'bypass'
      ? value
      : 'default'
  },

  buildLaunchArgs(args: string[], permissionMode: string): string[] {
    if (permissionMode === 'default') return args
    if (permissionMode === 'bypass') return ['--dangerously-skip-permissions', ...args]
    return ['--permission-mode', permissionMode, ...args]
  },

  buildTerminalSessionLaunch(input: HarnessTerminalLaunchInput): HarnessTerminalLaunchSpec {
    const nativeSessionId = input.persistedNativeSessionId || crypto.randomUUID()
    const launchArgs = [...input.args]
    if (input.persisted) {
      launchArgs.push('--resume', nativeSessionId)
    } else {
      launchArgs.push('--session-id', nativeSessionId)
    }
    const prompt = input.prompt.trim()
    if (!input.persisted && prompt) {
      launchArgs.push(prompt)
    }
    const acceptBypassPermissions =
      launchArgs.includes('--dangerously-skip-permissions') ||
      launchArgs.some(
        (argument, index) =>
          argument === '--permission-mode' && launchArgs[index + 1] === 'bypassPermissions'
      )
    return {
      args: launchArgs,
      nativeSessionId,
      acceptBypassPermissions,
    }
  },

  buildProxyLaunchConfig(_option, registration) {
    return {
      modelId: HARNESS_MODEL_ALIAS,
      proxyToken: registration.token,
      baseUrl: registration.baseUrl,
      env: {
        ANTHROPIC_BASE_URL: registration.baseUrl,
        ANTHROPIC_API_KEY: 'wework-local-router',
      },
    }
  },

  mapRuntimePermissionMode(permissionMode) {
    if (permissionMode === 'bypass') return 'bypassPermissions'
    if (
      permissionMode === 'acceptEdits' ||
      permissionMode === 'plan' ||
      permissionMode === 'auto' ||
      permissionMode === 'bypassPermissions'
    ) {
      return permissionMode
    }
    return 'default'
  },
}
