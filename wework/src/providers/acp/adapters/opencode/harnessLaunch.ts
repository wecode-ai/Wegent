import type { RuntimeProviderHarnessLaunchPolicy } from '../../../contracts'

const HARNESS_MODEL_ALIAS = 'wework-selected'
const OPENCODE_MESSAGES_PROVIDER_ID = 'wework-messages'

export const openCodeHarnessLaunchPolicy: RuntimeProviderHarnessLaunchPolicy = {
  genericTitles: ['OpenCode', 'OpenCode TUI'],
  supportsContextRegistration: true,
  supportsArchiveSessionButton: true,

  normalizePermissionMode(): string {
    return 'default'
  },

  buildLaunchArgs(args: string[]): string[] {
    return args
  },

  buildProxyLaunchConfig(option, registration) {
    return {
      modelId: `${OPENCODE_MESSAGES_PROVIDER_ID}/${HARNESS_MODEL_ALIAS}`,
      proxyToken: registration.token,
      baseUrl: registration.baseUrl,
      env: {
        OPENCODE_CONFIG_CONTENT: JSON.stringify({
          provider: {
            [OPENCODE_MESSAGES_PROVIDER_ID]: {
              npm: '@ai-sdk/anthropic',
              name: 'Wework model router',
              options: {
                baseURL: `${registration.baseUrl.replace(/\/+$/, '')}/v1`,
                apiKey: 'wework-local-router',
              },
              models: {
                [HARNESS_MODEL_ALIAS]: {
                  name: option.label,
                  ...(option.model.contextWindow || option.model.maxOutputTokens
                    ? {
                        limit: {
                          ...(option.model.contextWindow
                            ? { context: option.model.contextWindow }
                            : {}),
                          ...(option.model.maxOutputTokens
                            ? { output: option.model.maxOutputTokens }
                            : {}),
                        },
                      }
                    : {}),
                },
              },
            },
          },
        }),
      },
    }
  },

  mapRuntimePermissionMode() {
    return 'default'
  },
}
