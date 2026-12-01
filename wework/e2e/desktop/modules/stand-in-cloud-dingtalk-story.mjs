import assert from 'node:assert/strict'
import { copyFile, mkdir, readFile, rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { packageConnectionRuntime } from '../../../scripts/package-connection-runtime.mjs'
import { extractRuntimeArchive } from '../../../scripts/lib/extract-runtime-archive.mjs'
import { createDesktopScenario as createWelcomeStory } from '../scenarios/stand-in-welcome.scenario.mjs'
import { CLOUD_DEVICE_ID } from './shared.mjs'
import {
  assertStandInAccountDevice,
  chooseStandInExecutionDevice,
} from './stand-in-instance-flows.mjs'

export function createCloudDingTalkStory(options, remoteRpc, userId) {
  const { resultDir, uiTimeoutMs } = options
  const support = createWelcomeStory({
    ...options,
    workspacePath: join(resultDir, 'cloud-executor-home'),
    request: (_control, method, params) => remoteRpc(method, params),
    userId,
  })
  return {
    async prepareRemoteExecutor(context) {
      await support.prepareApp(context)
      const resources = join(
        dirname(context.appBinary),
        ...(process.platform === 'darwin' ? ['..', 'Resources'] : ['resources'])
      )
      const archives = join(resources, 'harness-runtime')
      const catalog = JSON.parse(await readFile(join(archives, 'runtimes.json'), 'utf8'))
      const core = catalog.runtimes.find(runtime => runtime.role === 'core')
      const input = join(resultDir, 'cloud-connection-runtime-input')
      const delivery = join(resultDir, 'cloud-device-delivery')
      await mkdir(input)
      await mkdir(delivery)
      try {
        await extractRuntimeArchive(join(archives, core.assetName), input)
        await packageConnectionRuntime({
          runtimeRoot: input,
          dshRoot: fileURLToPath(new URL('../../../dsh/', import.meta.url)),
          nodeExecutable: process.execPath,
          destination: join(delivery, 'connection-runtime'),
        })
      } finally {
        await rm(input, { recursive: true, force: true })
      }
      const binary = join(delivery, basename(context.executorBinary))
      await copyFile(context.executorBinary, binary)
      return binary
    },
    handleHttp: (req, res, url) => support.handlingDingTalk && support.handleHttp(req, res, url),
    async verify(control, firstUseDevice, cloud) {
      const select = device =>
        chooseStandInExecutionDevice(control, device, uiTimeoutMs, () =>
          assertStandInAccountDevice(userId, device, uiTimeoutMs, cloud)
        )
      if (firstUseDevice !== CLOUD_DEVICE_ID) await select(CLOUD_DEVICE_ID)
      await support.installDingTalk(control, { desktop: false })
      const catalog = await remoteRpc('runtime.runner.catalog', {})
      const model = catalog.models.find(row => row.runtime === 'codex' && row.is_default)
      assert.ok(model, 'The cloud executor must provide a default model')
      await support.verifyDingTalk(control, model)
      if (firstUseDevice !== CLOUD_DEVICE_ID) await select(firstUseDevice)
    },
  }
}
