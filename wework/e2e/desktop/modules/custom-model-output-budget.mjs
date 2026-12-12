import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { waitForSnapshot } from './conversation-layout.mjs'
import { waitForValue } from './workspace-agent-setup.mjs'

/** Verify output-budget validation, persistence, editing and clearing through the real host. */
export async function verifyCustomModelOutputBudget(control, restartDesktopApp) {
  const requests = []
  const server = createServer(async (request, response) => {
    response.setHeader('Access-Control-Allow-Origin', '*')
    response.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type')
    response.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS')
    if (request.method === 'OPTIONS') {
      response.writeHead(204)
      response.end()
      return
    }
    let body = ''
    for await (const chunk of request) body += chunk
    const alternate = request.url === '/v1/alternate-responses'
    const authorized =
      request.headers.authorization ===
      (alternate ? 'Bearer alternate-test-key' : 'Bearer model-test-key')
    requests.push({ path: request.url, model: JSON.parse(body).model, authorized })
    if (!authorized) {
      assert.equal(requests.length, 1, 'Only the deliberately invalid key may be rejected')
      response.writeHead(401, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ error: { message: 'Invalid model test key' } }))
      return
    }
    response.writeHead(200, { 'Content-Type': 'application/json' })
    response.end(
      JSON.stringify({
        output: [
          {
            type: 'custom_tool_call',
            name: 'apply_patch',
            input: '*** Begin Patch\n*** Add File: probe.txt\n+PING\n*** End Patch',
          },
        ],
      })
    )
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    await verifyOutputBudgetAndConnection(
      control,
      `http://127.0.0.1:${server.address().port}/v1`,
      restartDesktopApp
    )
    assert.deepEqual(requests.slice(0, 2), [
      { path: '/v1/responses', model: 'budget-model', authorized: false },
      { path: '/v1/responses', model: 'budget-model', authorized: true },
    ])
    assert.deepEqual(
      requests.slice(2).sort((a, b) => a.path.localeCompare(b.path)),
      [
        { path: '/v1/alternate-responses', model: 'alternate-budget-model', authorized: true },
        { path: '/v1/responses', model: 'budget-model', authorized: true },
      ]
    )
  } finally {
    await new Promise((resolve, reject) =>
      server.close(error => (error ? reject(error) : resolve()))
    )
  }
}

async function verifyOutputBudgetAndConnection(control, baseUrl, restartDesktopApp) {
  const output = '[data-testid="local-model-max-output-tokens-input"]'
  const context = '[data-testid="local-model-context-window-input"]'
  const save = '[data-testid="provider-editor-save"]'
  await control.command('navigate', 'body', { value: '/settings/personal/models' })
  await control.command('waitFor', '[data-testid="provider-add"]')
  const before = JSON.parse(await control.command('snapshot', 'body')).testIds
  await control.command('clickWhenEnabled', '[data-testid="provider-add"]')
  await control.command('select', '[data-testid="provider-preset"]', { value: 'custom' })
  await control.command('fill', '[data-testid="provider-name"]', { value: 'Alternate budget E2E' })
  await control.command('fill', '[data-testid="provider-base-url"]', { value: baseUrl })
  await control.command('fill', '[data-testid="provider-api-key"]', { value: 'alternate-test-key' })
  await control.command('clickWhenEnabled', save)
  const alternate = await waitForSnapshot(
    control,
    snapshot => !snapshot.testIds.includes('provider-editor')
  )
  const alternateRow = alternate.testIds.find(
    id => id.startsWith('provider-row-') && !before.includes(id)
  )
  assert.ok(alternateRow, 'The alternate connection was not saved')
  const alternateId = alternateRow.slice('provider-row-'.length)
  await control.command('clickWhenEnabled', '[data-testid="provider-add"]')
  await control.command('select', '[data-testid="provider-preset"]', { value: 'custom' })
  await control.command('fill', '[data-testid="provider-name"]', { value: 'Output budget E2E' })
  await control.command('fill', '[data-testid="provider-base-url"]', {
    value: baseUrl,
  })
  await control.command('click', '[data-testid="provider-model-add"]')
  await control.command('fill', '[data-testid^="provider-model-id-"]', { value: 'budget-model' })
  await control.command('fill', context, { value: '128000' })
  await control.command('fill', output, { value: '128000' })
  await control.command('clickWhenEnabled', save)
  const rejected = await waitForSnapshot(
    control,
    snapshot => snapshot.testIds.includes('provider-editor-error'),
    'An output limit consuming the entire context window was accepted'
  )
  assert.ok(rejected.text.includes('max_output_tokens'), 'Output-budget validation was not shown')
  await control.command('fill', output, { value: '16000' })
  await control.command('fill', '[data-testid="provider-api-key"]', { value: 'invalid-test-key' })
  await control.command('clickWhenEnabled', '[data-testid="provider-editor-test"]')
  await control.command('waitFor', '[data-testid="provider-editor-test-result"][role="alert"]')
  await control.command('click', '[data-testid="provider-editor-test-error-details"]')
  await control.command(
    'waitFor',
    '[data-testid="provider-editor-test-error-details"][aria-expanded="true"]',
    { visible: true }
  )
  await control.command('waitFor', '[data-testid="provider-editor-test-result"] p', {
    text: '连接失败',
    visible: true,
  })
  await control.command('fill', '[data-testid="provider-api-key"]', { value: 'model-test-key' })
  await control.command('clickWhenEnabled', '[data-testid="provider-editor-test"]')
  await control.command('waitFor', '[data-testid="provider-editor-test-result"][role="status"]')
  await control.command('clickWhenEnabled', save)
  const saved = await waitForSnapshot(
    control,
    snapshot => !snapshot.testIds.includes('provider-editor'),
    'The corrected output budget was not saved'
  )
  const row = saved.testIds.find(
    id => id.startsWith('provider-row-') && !alternate.testIds.includes(id)
  )
  assert.ok(row, 'The new model provider was not persisted')
  const id = row.slice('provider-row-'.length)
  const edit = `[data-testid="provider-edit-${id}"]`
  const expandModel = '[data-testid="provider-editor"] [data-testid^="provider-model-expand-"]'
  const reopenModel = async () => {
    await control.command('clickWhenEnabled', edit)
    await control.command('setExpanded', expandModel, { value: 'true' })
    await control.command('waitFor', output)
    await control.command('scrollIntoView', output, { visible: true })
    await control.command('waitFor', output, { visible: true })
  }
  await control.command('navigate', 'body', { value: '/settings/general' })
  await control.command('navigate', 'body', { value: '/settings/personal/models' })
  await reopenModel()
  assert.equal(await control.command('getValue', output), '16000')
  assert.equal(await control.command('getValue', context), '128000')
  const iface = '[data-testid^="provider-model-interface-"][data-testid$="-openai-responses"]'
  const ifaceField = suffix =>
    `[data-testid^="provider-model-interface-"][data-testid$="-openai-responses-${suffix}"]`
  await control.command('clickWhenEnabled', '[data-testid="provider-model-fields-toggle"]')
  await control.command('clickWhenEnabled', iface)
  await control.command('select', ifaceField('connection'), { value: alternateId })
  await control.command('fill', ifaceField('model-id'), { value: ' alternate-budget-model ' })
  await control.command('fill', ifaceField('path'), { value: '/alternate-responses' })
  await control.command('clickWhenEnabled', save)
  await waitForSnapshot(control, snapshot => !snapshot.testIds.includes('provider-editor'))
  await restartDesktopApp()
  await control.command('navigate', 'body', { value: '/settings/personal/models' })
  await reopenModel()
  await control.command('clickWhenEnabled', '[data-testid="provider-model-fields-toggle"]')
  assert.equal(await control.command('getValue', ifaceField('model-id')), 'alternate-budget-model')
  await control.command('clickWhenEnabled', '[data-testid="provider-editor-test"]')
  await control.command('waitFor', '[data-testid="provider-editor-test-result"][role="status"]')
  await control.command('fill', output, { value: '' })
  await control.command('clickWhenEnabled', save)
  await waitForSnapshot(control, snapshot => !snapshot.testIds.includes('provider-editor'))
  await reopenModel()
  assert.equal(await control.command('getValue', output), '')
  await control.command('click', '[data-testid="provider-editor-cancel"]')
  await control.command('click', `[data-testid="provider-delete-${id}"]`)
  await waitForValue(
    () => control.command('getActiveElementTestId', 'body'),
    id => id === 'provider-action-confirm-cancel-button',
    'Deleting a provider should initially focus Cancel',
    5_000
  )
  await control.command('clickWhenEnabled', '[data-testid="provider-action-confirm"]')
  await waitForSnapshot(control, snapshot => !snapshot.testIds.includes(row))
  await control.command('click', `[data-testid="provider-delete-${alternateId}"]`)
  await control.command('clickWhenEnabled', '[data-testid="provider-action-confirm"]')
  await waitForSnapshot(control, snapshot => !snapshot.testIds.includes(alternateRow))
}
