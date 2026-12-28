import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createDesktopScenario as createMobileWorktrees } from './mobile-worktrees.scenario.mjs'
import { loadMobileLocalPayloadBuilders } from '../modules/mobile-local-payload-builders.mjs'
import { requestExecutor } from '../modules/executor-rpc.mjs'

async function verifySkill(builders, runtime, home) {
  const name = 'mobile-settings-sample'
  const directory = join(home, 'skills', name)
  await mkdir(directory, { recursive: true })
  await writeFile(
    join(directory, 'SKILL.md'),
    `---\nname: ${name}\ndescription: Mobile settings sample\n---\n\nSummarize a short note.\n`,
    { flag: 'wx' }
  )
  const inventory = async () => {
    const skills = await builders.listSkills(runtime, true)
    const item = skills.find(skill => skill.name === name)
    assert.ok(item, 'Mobile management lost the installed skill')
    return item
  }
  const installed = await inventory()
  assert.equal(installed.enabled, true)
  await builders.toggleSkill(runtime, installed, false)
  const disabled = await inventory()
  assert.equal(disabled.enabled, false)
  await builders.toggleSkill(runtime, disabled, true)
  assert.equal((await inventory()).enabled, true)
}

async function verifySettings(builders, client) {
  const key = 'WEWORK_MOBILE_SETTINGS_SAMPLE'
  const before = await builders.readShellEnvironment(client)
  assert.equal(before.values.has(key), false)
  await builders.writeShellEnvironment(
    client,
    before.version,
    new Map(before.values).set(key, 'sample')
  )
  const stored = await builders.readShellEnvironment(client)
  assert.equal(stored.values.get(key), 'sample')
  await builders.writeShellEnvironment(client, stored.version, before.values)
  assert.equal((await builders.readShellEnvironment(client)).values.has(key), false)

  const service = builders.createCustomMcp(client)
  const [server] = builders.parseServers(
    JSON.stringify({
      mcpServers: {
        mobile_settings: {
          url: `http://127.0.0.1:${process.env.WEWORK_E2E_MODEL_SERVER_PORT}/mcp`,
        },
      },
    })
  )
  await service.create(server.name, server.config)
  await assert.rejects(
    service.create(server.name, server.config),
    error => service.errorCode(error) === 'duplicate'
  )
  assert.equal((await service.read(server.name)).config.url, server.config.url)
  await service.setEnabled(server.name, false, (await service.list()).version)
  const disabled = await service.list()
  assert.equal(disabled.items.find(item => item.name === server.name)?.enabled, false)
  await service.remove(server.name, disabled.version)
  assert.equal(
    (await service.list()).items.some(item => item.name === server.name),
    false
  )
}

// Reuse the isolated native lifecycle Home and executor. No phone credentials or external login.
export function createDesktopScenario(options) {
  const existing = createMobileWorktrees(options)
  let home
  return {
    ...existing,
    async prepareApp(context) {
      home = context.codexHome
      await existing.prepareApp(context)
    },
    async verify(control) {
      await existing.verify(control)
      const builders = await loadMobileLocalPayloadBuilders()
      const origin = await control.command('getLocationOrigin', 'body')
      const request = (method, params) =>
        requestExecutor(control, method, params, options.uiTimeoutMs, { origin })
      const { accounts, activeAccountId } = await request('runtime.codex.accounts.list', {})
      assert.ok(Array.isArray(accounts))
      assert.ok(activeAccountId == null || accounts.some(account => account.id === activeAccountId))
      await verifySkill(builders, { request }, home)
      const ready = request('runtime.codex.ensure_started', {})
      const client = builders.createConfigClient(request, () => ready)
      await verifySettings(builders, client)
    },
  }
}
