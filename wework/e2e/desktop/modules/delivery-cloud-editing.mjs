import { openIssueDisclosure } from './collaboration-issue-detail-ui.mjs'
import assert from 'node:assert/strict'
import { waitForBoardValue } from './collaboration-board-flows.mjs'
import { telemetryEvents } from './response-protocol.mjs'
import { TELEMETRY_SAFE_PROPERTY_KEYS } from './shared.mjs'

const CONTENT = '[data-workspace-tab-content][aria-hidden="false"]'
const scoped = id => `${CONTENT} [data-testid="${id}"]`

export async function revealIssueDelivery(control, id, timeoutMs) {
  await openIssueDisclosure(control, scoped('issue-work-summary-deliveries'), timeoutMs)
  const entry = scoped(`todo-detail-open-delivery-${id}`)
  await control.command('waitFor', entry, { timeoutMs })
  await control.command('scrollIntoView', entry)
  return entry
}

/** Real gateway, MySQL, MinIO and Electron coverage for delivery updates. */
export function createCloudDeliveryEditingRegression({ uiTimeoutMs }) {
  let cloud
  let workspace
  let project
  let issue
  let delivery
  let editorToken
  let viewerToken
  let hiddenIssue
  let asset
  let foreignAsset

  async function request(path, { method = 'GET', body, token = cloud.authToken, status } = {}) {
    const response = await fetch(`${cloud.backendUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body instanceof FormData ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined
        ? {}
        : { body: body instanceof FormData ? body : JSON.stringify(body) }),
    })
    const text = await response.text()
    if (status)
      assert.equal(response.status, status, `${method} ${path}: ${response.status} ${text}`)
    else assert.ok(response.ok, `${method} ${path}: ${response.status} ${text}`)
    return text ? JSON.parse(text) : null
  }

  async function member(name, role) {
    const password = 'delivery-editing-e2e-password'
    const user = await request('/api/admin/users', {
      method: 'POST',
      body: { user_name: name, password, role: 'user', auth_source: 'password' },
    })
    await request(`/api/v1/workspaces/${workspace.id}/members`, {
      method: 'POST',
      body: { user_id: user.id, role },
    })
    return (
      await request('/api/auth/login', { method: 'POST', body: { user_name: name, password } })
    ).access_token
  }

  async function createDelivery(itemId, title) {
    const draft = await request(`/api/v1/loop-items/${itemId}/deliveries`, {
      method: 'POST',
      body: { title, markdown: '云端原始备注' },
    })
    const form = new FormData()
    form.set('relative_path', 'reports/result.txt')
    form.set('file', new Blob(['original'], { type: 'text/plain' }), 'result.txt')
    const uploaded = await request(`/api/v1/deliveries/${draft.id}/assets`, {
      method: 'POST',
      body: form,
    })
    const finalized = await request(`/api/v1/deliveries/${draft.id}/finalize`, {
      method: 'POST',
      body: { fulfillments: [] },
    })
    return { delivery: finalized, asset: uploaded }
  }

  function updateForm({ version, retained = [], title = '云端修订标题', files = true }) {
    const form = new FormData()
    form.set(
      'metadata',
      JSON.stringify({
        title,
        version,
        markdown: '云端修订备注',
        chat: null,
        retained_asset_ids: retained,
        files: files
          ? [
              {
                relative_path: 'reports/result.txt',
                display_name: 'result.txt',
                content_type: 'text/plain',
              },
            ]
          : [],
      })
    )
    if (files) form.set('file_0', new Blob(['replacement'], { type: 'text/plain' }), 'result.txt')
    return form
  }

  async function setTelemetry(control, enabled) {
    const toggle = '[data-testid="general-telemetry-toggle"]'
    await control.command('click', '[data-testid="settings-button"]')
    await control.command('click', '[data-testid="settings-menu-button"]')
    await control.command('waitFor', toggle, { timeoutMs: uiTimeoutMs })
    const readToggle = () => control.command('getAttribute', toggle, { value: 'aria-checked' })
    const wasEnabled = (await readToggle()) === 'true'
    if (wasEnabled !== enabled) {
      await control.command('click', toggle)
      await waitForBoardValue(
        readToggle,
        String(enabled),
        'Telemetry consent must persist for the delivery recipient check',
        uiTimeoutMs
      )
    }
    await control.command('click', '[data-testid="settings-back-button"]')
    return wasEnabled
  }

  return {
    async prepare(environment) {
      cloud = environment
      await request('/api/admin/setup-complete', { method: 'POST' })
      workspace = await request('/api/v1/workspaces', {
        method: 'POST',
        body: { name: `交付编辑空间-${process.pid}` },
      })
      project = await request(`/api/v1/workspaces/${workspace.id}/projects`, {
        method: 'POST',
        body: {
          projectKey: 'DELIVERYEDIT',
          name: '云端交付编辑',
          taskProvider: 'local',
          providerConfig: {},
          visibility: 'private',
        },
      })
      editorToken = await member('delivery-editor', 'Developer')
      viewerToken = await member('delivery-viewer', 'Viewer')
      issue = await request(`/api/v1/cloud-projects/${project.id}/loop-items`, {
        method: 'POST',
        body: { title: '云端交付编辑回归', security_level: 'open' },
      })
      hiddenIssue = await request(`/api/v1/cloud-projects/${project.id}/loop-items`, {
        method: 'POST',
        body: { title: '不可访问的交付' },
      })
      hiddenIssue = await request(`/api/v1/loop-items/${hiddenIssue.id}`, {
        method: 'PATCH',
        body: { version: hiddenIssue.version, security_level: 'related' },
      })
      await request(`/api/v1/loop-items/${hiddenIssue.id}`, { token: editorToken, status: 404 })
      ;({ delivery, asset } = await createDelivery(issue.id, '云端原始标题'))
      foreignAsset = (await createDelivery(issue.id, '其他交付')).asset
    },

    async verify(control) {
      const path = `/api/v1/deliveries/${delivery.id}`
      await request(path, {
        method: 'PATCH',
        body: updateForm({ version: delivery.version }),
        token: viewerToken,
        status: 403,
      })
      await request(path, {
        method: 'PATCH',
        body: updateForm({ version: delivery.version, retained: [foreignAsset.id], files: false }),
        status: 422,
      })
      const hidden = await createDelivery(hiddenIssue.id, 'Restricted')
      await request(`/api/v1/deliveries/${hidden.delivery.id}`, {
        method: 'PATCH',
        body: updateForm({ version: hidden.delivery.version }),
        token: editorToken,
        status: 404,
      })
      const before = await request(`/api/v1/loop-items/${issue.id}`)
      const saved = await request(path, {
        method: 'PATCH',
        body: updateForm({ version: delivery.version }),
        token: editorToken,
      })
      assert.equal(saved.id, delivery.id)
      assert.equal(saved.delivered_at, delivery.delivered_at)
      assert.equal(saved.version, delivery.version + 1)
      assert.equal(saved.assets.length, 1)
      assert.notEqual(saved.assets[0].id, asset.id)
      const content = await fetch(
        `${cloud.backendUrl}/api/v1/delivery-assets/${saved.assets[0].id}/content`,
        { headers: { Authorization: `Bearer ${editorToken}` } }
      )
      assert.ok(content.ok)
      assert.equal(await content.text(), 'replacement')
      await request(`/api/v1/delivery-assets/${asset.id}/access`, { status: 404 })
      await request(path, {
        method: 'PATCH',
        body: updateForm({ version: delivery.version }),
        token: editorToken,
        status: 409,
      })
      assert.equal((await request(path)).version, saved.version)
      const after = await request(`/api/v1/loop-items/${issue.id}`)
      assert.equal(after.status, before.status)
      assert.equal(after.current_delivery_id, before.current_delivery_id)
      const files = await request(`/api/v1/cloud-projects/${project.id}/delivery-files`)
      assert.ok(files.items.some(file => file.asset_id === saved.assets[0].id))
      assert.ok(files.items.every(file => file.asset_id !== asset.id))

      await control.command('openWeworkScheme', 'body', {
        value: `wework://boards/${project.id}/issues/${issue.id}`,
      })
      const entry = await revealIssueDelivery(control, delivery.id, uiTimeoutMs)
      await control.command('clickWhenEnabled', entry, { visible: true })
      await control.command('waitFor', scoped('todo-detail-delivery-panel'), {
        text: '云端修订标题',
      })
      await control.command('click', scoped('delivery-edit'))
      await control.command('fill', scoped('delivery-edit-notes'), {
        value: '桌面保存到云端的备注',
      })
      await control.command('click', scoped('delivery-edit-save'))
      await control.command('waitFor', scoped('delivery-edit-form'), {
        visible: false,
        timeoutMs: uiTimeoutMs,
      })
      await control.command('waitFor', scoped('todo-detail-delivery-panel'), {
        text: '桌面保存到云端的备注',
      })
      assert.equal((await request(path)).markdown, '桌面保存到云端的备注')
      await control.command('click', scoped('todo-detail-delivery-close'))
    },

    async verifyRecipientTelemetry(control) {
      const title = '协作者交付触达'
      const draft = await request(`/api/v1/loop-items/${issue.id}/deliveries`, {
        method: 'POST',
        token: editorToken,
        body: { title, markdown: '协作者通过真实云端 API 交付' },
      })
      const published = await request(`/api/v1/deliveries/${draft.id}/finalize`, {
        method: 'POST',
        token: editorToken,
        body: { fulfillments: [] },
      })
      assert.notEqual(published.created_by_user_id, delivery.created_by_user_id)
      const correlationId = published.delivery_correlation_id
      assert.match(
        correlationId,
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
      )
      assert.notEqual(correlationId, published.id)

      await control.command('focusMainWindow', 'body')
      const wasEnabled = await setTelemetry(control, true)
      try {
        await control.command('openWeworkScheme', 'body', {
          value: `wework://boards/${project.id}/issues/${issue.id}`,
        })
        const entry = await revealIssueDelivery(control, published.id, uiTimeoutMs)
        await control.command('waitFor', entry, { timeoutMs: uiTimeoutMs, visible: true })
        const eventName = 'delivery_detail_viewed'
        const boundary = control.telemetryRequestCount()
        const [receipt] = await Promise.all([
          control.awaitTelemetryEventAfter(eventName, boundary, uiTimeoutMs),
          control.command('click', entry),
        ])
        await control.command('waitFor', scoped('todo-detail-delivery-panel'), {
          text: title,
          timeoutMs: uiTimeoutMs,
        })
        const event = telemetryEvents(receipt.payload).find(
          candidate => candidate.event === eventName
        )
        assert.equal(event.properties.delivery_correlation_id, correlationId)
        for (const key of Object.keys(event.properties))
          assert.ok(
            key === 'delivery_correlation_id' || TELEMETRY_SAFE_PROPERTY_KEYS.has(key),
            `Unexpected delivery detail telemetry property: ${key}`
          )
        assert.ok(!JSON.stringify(event).includes(published.id), 'Leaked the source delivery ID')
        await control.command('click', scoped('todo-detail-delivery-close'))
      } finally {
        if (!wasEnabled) await setTelemetry(control, false)
      }
    },

    diagnostics() {
      return { projectId: project?.id, issueId: issue?.id, deliveryId: delivery?.id }
    },
  }
}
