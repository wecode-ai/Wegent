import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { testId, until } from './plugin-regression-fixture.mjs'

const endpoint = '/api/v1/runtime-profiles'
const dialog = testId('runtime-profile-create-dialog')
const name = testId('runtime-profile-name')
const save = testId('runtime-profile-save')
const ready = { visible: true, timeoutMs: 5000 }

// Delay delivery of real responses, including the list refresh after a committed save.
function observeSaves(proxy) {
  const previous = proxy.rule
  const posts = []
  let refresh
  let expectRefresh = false
  proxy.rule = (entry, request) => {
    if (entry.path === endpoint) {
      if (entry.method === 'POST') {
        posts.push(entry)
        return 'hold-response'
      }
      if (entry.method === 'GET' && expectRefresh && !refresh) {
        refresh = entry
        return 'hold-response'
      }
    }
    return previous(entry, request)
  }

  const held = (read, step) =>
    until(read, entry => entry?.committedResponseHeld, 'Missing Runtime response: ' + step, 5000)

  return {
    async releaseSave(index, status) {
      const entry = await held(() => posts[index], 'save ' + (index + 1))
      assert.equal(entry.status, status)
      expectRefresh = status === 201
      assert.ok(await entry.release(), 'Runtime save response did not reach the renderer')
    },
    async waitForRefresh() {
      const entry = await held(() => refresh, 'list refresh')
      assert.equal(entry.status, 200)
      assert.deepEqual(
        posts.map(post => post.status),
        [422, 201]
      )
    },
    async restore() {
      proxy.rule = previous
      for (const entry of [...posts, refresh]) {
        if (entry?.committedResponseHeld && !entry.released) await entry.release()
      }
    },
  }
}

async function rejectDraft(control, responses) {
  const invalid = 'x'.repeat(101)
  await control.command('fill', name, { value: invalid })
  await control.command('clickWhenEnabled', save, ready)
  await control.command('waitFor', save + ':disabled', ready)
  const progress = await control.command('getText', dialog + ' [role="status"]')
  assert.match(progress, /正在保存 Runtime|Saving Runtime/)
  for (const id of ['runtime-profile-cancel', 'cloud-todo-modal-close']) {
    await control.command('waitFor', testId(id) + ':disabled', ready)
  }
  await control.command('press', dialog, { key: 'Escape' })
  await control.command('waitFor', dialog, ready)
  await responses.releaseSave(0, 422)
  const failure = await control.command('waitFor', dialog + ' [role="alert"]', ready)
  assert.match(failure, /未能保存 Runtime|Couldn’t save the Runtime/)
  assert.equal(await control.command('getValue', name), invalid)
}

export async function verifyRuntimeProfileRecovery(control, proxy, cloud) {
  const title = 'Runtime-' + randomUUID()
  const settings = testId('runtime-settings-page')
  const open = () => control.command('clickWhenEnabled', testId('runtime-profile-create'), ready)
  await control.command('navigate', 'body', { value: '/settings/personal/runtimes' })
  await open()
  await control.command('waitFor', save + ':disabled', ready)
  const hint = await control.command('getText', dialog + ' [role="status"]')
  assert.match(hint, /填写名称|Enter a name/)
  const responses = observeSaves(proxy)
  try {
    await rejectDraft(control, responses)
    await control.command('fill', name, { value: title })
    await control.command('clickWhenEnabled', save, ready)
    await responses.releaseSave(1, 201)
    await responses.waitForRefresh()
    await control.command('waitFor', dialog, { visible: false, timeoutMs: 5000 })
    const confirmation = await control.command('waitFor', settings + ' [role="status"]', ready)
    assert.match(confirmation, /Runtime 已保存|Runtime saved/)
    await open()
    await control.command('waitFor', name + ':enabled', ready)
    assert.equal(await control.command('getValue', name), '')
    await control.command('clickWhenEnabled', testId('runtime-profile-cancel'), ready)
  } finally {
    await responses.restore()
  }
  await control.command('waitFor', settings, { ...ready, text: title })
  await verifyAndRemoveProfile(cloud, title)
}

async function verifyAndRemoveProfile(cloud, title) {
  const headers = { Authorization: 'Bearer ' + cloud.authToken }
  const url = cloud.backendUrl + endpoint
  const result = await fetch(url, { headers, signal: AbortSignal.timeout(5000) })
  assert.equal(result.status, 200)
  const matches = (await result.json()).filter(profile => profile.name === title)
  assert.equal(matches.length, 1, 'Retry must persist exactly one Runtime')
  const removal = await fetch(url + '/' + matches[0].id, {
    method: 'DELETE',
    headers,
    signal: AbortSignal.timeout(5000),
  })
  assert.equal(removal.status, 204)
}
