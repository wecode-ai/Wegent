import { verifyAcpCollaboration } from '../modules/local-issue-dispatch.mjs'
import {
  createDesktopScenario as createAcpConversation,
  prepareOpenCodeModel,
  verifyOpenCodeAssistant,
} from './acp-conversation.scenario.mjs'

export async function createDesktopScenario(options) {
  const modelFixture = await createAcpConversation(options)
  return {
    supportsWithoutCodex: true,
    prepareApp: context => prepareOpenCodeModel(context, options.resultDir),
    handleHttp: modelFixture.handleHttp,
    async verify(control) {
      const capture = filename => options.captureScreenshot(control, filename)
      const selection = await verifyOpenCodeAssistant(
        control,
        options.modelResponseTimeoutMs,
        capture
      )
      await verifyAcpCollaboration(control, {
        ...selection,
        timeoutMs: options.modelResponseTimeoutMs,
        capture,
      })
    },
  }
}
