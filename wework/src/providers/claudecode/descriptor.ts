import type { RuntimeProviderDescriptor } from '../contracts'
import { claudeCodeCapabilities } from './capabilities'
import { claudeCodeHarnessLaunchPolicy } from './harnessLaunch'

export const claudeCodeDescriptor: RuntimeProviderDescriptor = {
  id: 'claude_code',
  aliases: ['claude', 'claudecode', 'claude-code'],
  shellType: 'ClaudeCode',
  label: 'Claude Code',
  accentColor: '#9B6BE8',
  capabilities: claudeCodeCapabilities,
  harnessLaunch: claudeCodeHarnessLaunchPolicy,
}
