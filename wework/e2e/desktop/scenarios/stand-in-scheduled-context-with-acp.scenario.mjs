import { createDesktopScenario as createExistingScenario } from './stand-in-scheduled-context.scenario.mjs'
import { createDesktopScenario as createAcpScenario } from './stand-in-acp-provider.scenario.mjs'

export async function createDesktopScenario(options) {
  const existing = createExistingScenario(options)
  const acp = await createAcpScenario(options)
  return {
    ...existing,
    async prepareApp(context) {
      await existing.prepareApp?.(context)
      await acp.prepareApp(context)
    },
    async handleHttp(request, response, url) {
      return (
        (await acp.handleHttp(request, response, url)) ||
        (await existing.handleHttp(request, response, url))
      )
    },
    async verify(control) {
      await existing.verify(control)
      await options.measureCheckpoint('stand-in-acp-provider', () => acp.verify(control))
    },
  }
}
