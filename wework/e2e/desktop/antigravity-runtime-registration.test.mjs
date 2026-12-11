import assert from 'node:assert/strict'
import test from 'node:test'
import { loadDesktopCheckpointCatalog } from './checkpoint-catalog.mjs'
import { antigravityPrerequisites } from './scenarios/antigravity-runtime.scenario.mjs'

test('Antigravity uses the ordinary desktop runner in a separate Codex-free checkpoint', () => {
  const catalog = loadDesktopCheckpointCatalog()
  const id = 'antigravity-runtime'
  assert.ok(catalog.CODEX_FREE_ONLY_CHECKPOINTS.has(id))
  assert.ok(catalog.SCENARIO_ONLY_CHECKPOINTS.has(id))
  assert.equal(catalog.DESKTOP_CHECKPOINT_CI_HOSTS.get(id), 'acp-conversation')
  assert.ok(!catalog.ci.core_segments.includes(id))
})

test('the authenticated Antigravity checkpoint requires an installed executable and an explicit profile', () => {
  assert.throws(() => antigravityPrerequisites({}), /Codex-free package/)
  const env = {
    WEWORK_E2E_WITHOUT_CODEX: '1',
    WEWORK_E2E_ANTIGRAVITY_BINARY: '/opt/antigravity/agy',
    WEWORK_E2E_ANTIGRAVITY_PROFILE: '/opt/antigravity/profile',
  }
  assert.throws(
    () => antigravityPrerequisites({ ...env, WEWORK_E2E_ANTIGRAVITY_PROFILE: 'relative' }),
    /authorized CLI profile/
  )
  assert.deepEqual(antigravityPrerequisites(env), {
    executable: '/opt/antigravity/agy',
    profile: '/opt/antigravity/profile',
  })
})
