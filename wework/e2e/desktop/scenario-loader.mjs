import { instrumentDesktopCpuBenchmark } from './desktop-cpu-benchmark.mjs'

export async function loadDesktopScenario(moduleUrl, options) {
  if (!moduleUrl) return null

  const scenarioModule = await import(moduleUrl)
  if (typeof scenarioModule.createDesktopScenario !== 'function') {
    throw new Error(`Desktop scenario module must export createDesktopScenario: ${moduleUrl}`)
  }

  const scenario = await scenarioModule.createDesktopScenario(options)
  instrumentDesktopCpuBenchmark(scenario, options.checkpoint)
  if (typeof scenario.prepareVerification === 'function') {
    const verify = scenario.verify
    // Observable prerequisites must finish before the instrumented workload starts.
    scenario.verify = async function (control) {
      await scenario.prepareVerification.call(this, control)
      return verify.call(this, control)
    }
  }
  return scenario
}
