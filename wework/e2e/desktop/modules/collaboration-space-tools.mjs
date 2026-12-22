// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'

/**
 * Exercise the migrated WeWork Space MCP tools that the batch suites do not
 * cover: project spaces, Issue creation and listing, notifications, space
 * files, Issue attachments, ordering, assignment candidates and membership.
 *
 * Every call uses the real MCP transport, domain services, MySQL and object
 * storage. Only the caller tokens differ between success, Viewer, outsider and
 * external-provider cases.
 */
export async function verifyCollaborationSpaceTools({
  cloud,
  project,
  issue,
  recipient,
  recipientToken,
}) {
  const backendUrl = cloud.backendUrl
  const ownerToken = cloud.authToken
  const marker = `SPACE_TOOLS_${process.pid}`
  const space = { project_store: 'backend', space_id: String(project.id) }
  const target = { space_id: String(project.id), item_id: issue.id }
  let requestId = 0

  async function rest(token, path, body, method = body ? 'POST' : 'GET') {
    const response = await fetch(`${backendUrl}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    })
    const text = await response.text()
    assert.ok(response.ok, `${method} ${path}: HTTP ${response.status}: ${text}`)
    return text ? JSON.parse(text) : null
  }

  async function invoke(token, name, args = {}) {
    const response = await fetch(`${backendUrl}/mcp/wework-space/sse`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: `space-tools-${++requestId}`,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
    })
    const text = await response.text()
    assert.equal(response.status, 200, `${name}: HTTP ${response.status}: ${text}`)
    const body = JSON.parse(text)
    if (body.error) return { rpcError: body.error }
    const content = body.result?.content?.find(block => block.type === 'text')?.text
    assert.notEqual(content, undefined, `${name}: missing text content: ${text}`)
    return { value: JSON.parse(content), isError: body.result?.isError === true }
  }

  async function call(name, args = {}, token = ownerToken) {
    const result = await invoke(token, name, args)
    assert.equal(result.rpcError, undefined, `${name}: ${JSON.stringify(result.rpcError)}`)
    assert.equal(
      result.value?.error,
      undefined,
      `${name}: ${JSON.stringify(result.value?.error)}`
    )
    return result.value
  }

  async function denied(name, args, token, expected = {}) {
    const result = await invoke(token, name, args)
    assert.ok(
      result.rpcError || result.value?.error,
      `${name} must reject: ${JSON.stringify(result)}`
    )
    if (expected.code || expected.message) {
      const error = result.value?.error ?? result.rpcError ?? {}
      if (expected.code) assert.equal(error.code, expected.code, `${name}: ${JSON.stringify(error)}`)
      if (expected.message) {
        const message = typeof error === 'object' ? error.message : String(error)
        assert.match(message, expected.message, `${name}: ${JSON.stringify(error)}`)
      }
    }
    return result
  }

  const outsiderName = `space-tools-outsider-${process.pid}`
  await rest(ownerToken, '/api/admin/users', {
    user_name: outsiderName,
    password: `space-tools-outsider-${process.pid}`,
    role: 'user',
    auth_source: 'password',
  })
  const outsiderToken = (
    await rest(ownerToken, '/api/auth/login', {
      user_name: outsiderName,
      password: `space-tools-outsider-${process.pid}`,
    })
  ).access_token
  assert.ok(outsiderToken)

  // create_space / update_space: owner success, Viewer/outsider denial, invalid field.
  const createdSpace = await call('create_space', {
    name: `${marker} space`,
    project_key: `MCP${process.pid}`.slice(0, 16),
    description: 'migrated space tool',
  })
  assert.ok(createdSpace.id, JSON.stringify(createdSpace))
  assert.equal(createdSpace.name, `${marker} space`)
  const updatedSpace = await call('update_space', {
    space_id: String(createdSpace.id),
    project: {
      version: createdSpace.version,
      name: `${marker} updated`,
      description: 'updated description',
      tags: ['mcp', 'space'],
    },
  })
  assert.equal(updatedSpace.name, `${marker} updated`)
  assert.deepEqual(updatedSpace.tags, ['mcp', 'space'])
  await denied(
    'update_space',
    { space_id: String(project.id), project: { version: 1, name: 'must not apply' } },
    recipientToken
  )
  await denied('update_space', { space_id: String(project.id), project: { bogus: true } })
  await denied('create_space', { description: 'missing name' })

  // create_board_item / list_board_items / describe_space_board.
  const createdItem = await call('create_board_item', {
    ...target,
    item: { title: `${marker} item` },
  })
  assert.ok(createdItem.id, JSON.stringify(createdItem))
  const listed = await call('list_board_items', { space_id: String(project.id) })
  assert.ok(Array.isArray(listed), JSON.stringify(listed))
  assert.ok(listed.some(item => item.id === createdItem.id))
  const board = await call('describe_space_board', { space })
  assert.equal(board.task_provider, 'local')
  assert.equal(board.capabilities.history, true)
  assert.equal(board.capabilities.idempotent_write, true)
  assert.equal(board.limits.items_page, 200)
  await denied('list_board_items', { space_id: String(project.id) }, outsiderToken)
  await denied('describe_space_board', {
    space: { project_store: 'local', space_id: '1', device_id: 'untrusted' },
  })
  await denied('create_board_item', { ...target, item: { title: `${marker} viewer` } }, recipientToken)

  // reorder_board_items: create a second item, reorder, then reject invalid/Viewer.
  const secondItem = await call('create_board_item', {
    ...target,
    item: { title: `${marker} second` },
  })
  const reordered = await call('reorder_board_items', {
    space_id: String(project.id),
    reorder: { item_ids: [secondItem.id, createdItem.id] },
  })
  assert.ok(Array.isArray(reordered))
  assert.equal(reordered[0].id, secondItem.id)
  await denied('reorder_board_items', { space_id: String(project.id), reorder: { item_ids: [] } })
  await denied(
    'reorder_board_items',
    { space_id: String(project.id), reorder: { item_ids: [createdItem.id] } },
    recipientToken
  )

  // send_notification: self success, invalid input, and Viewer denial.
  const notification = await call('send_notification', {
    ...target,
    title: `${marker} notification`,
    body: 'space tools e2e',
  })
  assert.ok(notification.id, JSON.stringify(notification))
  await denied('send_notification', { title: `${marker} invalid` })
  await denied(
    'send_notification',
    { ...target, title: `${marker} viewer`, body: 'denied' },
    recipientToken
  )

  // Issue attachments: upload, read and delete through the real MCP and storage.
  const uploaded = await call('upload_item_attachment', {
    ...target,
    display_name: `${marker}.txt`,
    content_text: `${marker} attachment`,
    content_type: 'text/plain',
  })
  assert.ok(uploaded.id, JSON.stringify(uploaded))
  assert.equal(uploaded.display_name, `${marker}.txt`)
  const attachmentContent = await call('read_item_attachment', {
    ...target,
    attachment_id: uploaded.id,
  })
  assert.equal(attachmentContent.content_text, `${marker} attachment`)
  await denied('upload_item_attachment', {
    ...target,
    display_name: 'empty.txt',
  })
  await denied(
    'upload_item_attachment',
    { ...target, display_name: 'viewer.txt', content_text: 'denied' },
    recipientToken
  )
  await denied('read_item_attachment', { ...target, attachment_id: 'missing-attachment' })

  // Space files: seed a real file row for the uploaded object, list and read it.
  const objectKeyRows = await cloud.queryDatabase(
    'SELECT object_key, size_bytes FROM loop_items WHERE id = %s AND resource_type = %s',
    [uploaded.id, 'attachment']
  )
  assert.equal(objectKeyRows.length, 1, 'uploaded attachment row is missing')
  const fileId = `${Date.now()}${process.pid}`
  const filePath = `shared/${marker}.txt`
  const fileContent = `${marker} attachment`
  await cloud.executeDatabase(
    `INSERT INTO loop_items
      (id, resource_type, project_space, cloud_project_id, name, description, status,
       assignee_agent_id, sort_order, next_item_number, kind, path, object_key,
       content_type, size_bytes, sha256, created_by_user_id, updated_by_user_id,
       version, created_at, updated_at)
     VALUES (%s, 'file', 'default', %s, %s, '', 'active', '', 0, 1, 'file', %s, %s,
             'text/plain', %s, %s, 1, 1, 1, UTC_TIMESTAMP(), UTC_TIMESTAMP())`,
    [
      fileId,
      String(project.id),
      `${marker}.txt`,
      filePath,
      objectKeyRows[0].object_key,
      Buffer.byteLength(fileContent),
      '0'.repeat(64),
    ]
  )
  const files = await call('list_space_files', { space_id: String(project.id), prefix: 'shared/' })
  assert.ok(Array.isArray(files))
  assert.ok(files.some(file => String(file.id) === fileId))
  const readFile = await call('read_space_file', {
    space_id: String(project.id),
    file_id: fileId,
  })
  assert.equal(readFile.content_text, fileContent)
  await denied('read_space_file', { space_id: String(project.id), file_id: 'not-a-number' })
  await denied('list_space_files', { space_id: String(project.id) }, outsiderToken)
  const removable = await call('upload_item_attachment', {
    ...target,
    display_name: `${marker}-delete.txt`,
    content_text: `${marker} removable`,
    content_type: 'text/plain',
  })
  const deleted = await call('delete_item_attachment', {
    ...target,
    attachment_id: removable.id,
  })
  assert.deepEqual(deleted, { deleted: true })
  const remaining = await call('list_item_attachments', target)
  assert.ok(
    !remaining.some(item => item.id === removable.id),
    'Deleted attachment remained on the Issue'
  )
  await denied(
    'delete_item_attachment',
    { ...target, attachment_id: removable.id },
    recipientToken
  )

  // update_space_member / remove_space_member: promote the Viewer, notify them,
  // then remove the direct grant and confirm the inherited Viewer role remains.
  const promoted = await call('update_space_member', {
    space,
    user_id: recipient.id,
    role: 'Developer',
    capability_description: 'space tools e2e',
  })
  assert.equal(promoted.role, 'Developer')
  assert.equal(promoted.direct_role, 'Developer')
  assert.equal(promoted.capability_description, 'space tools e2e')
  await denied(
    'update_space_member',
    { space, user_id: recipient.id },
    ownerToken,
    { code: 'invalid_request' }
  )
  await denied(
    'update_space_member',
    { space, user_id: recipient.id, role: 'Maintainer' },
    recipientToken,
    { code: 'permission_denied' }
  )
  const directNotification = await call('send_notification', {
    ...target,
    recipient_user_id: recipient.id,
    title: `${marker} direct notification`,
    body: 'recipient is now a Developer',
  })
  assert.ok(directNotification.id)
  const recipientInbox = await rest(recipientToken, '/api/v1/wework-notifications')
  assert.ok(
    recipientInbox.items.some(item => item.id === directNotification.id),
    'Recipient inbox did not receive the MCP notification'
  )

  // Project-bound collaboration group: candidates must include the project
  // grant rather than workspace-level groups.
  const group = await rest(
    ownerToken,
    `/api/v1/cloud-projects/${project.id}/collaboration-groups`,
    {
      name: `${marker} group`,
      description: 'project bound group',
      leader: { kind: 'human', id: String(recipient.id), name: recipient.user_name },
      members: [
        { kind: 'human', id: String(recipient.id), name: recipient.user_name, responsibility: 'check' },
      ],
    }
  )
  assert.ok(group.id, JSON.stringify(group))
  const candidates = await call('batch_get_assignment_candidates', {
    spaces: [space],
    types: ['user', 'group'],
  })
  assert.equal(candidates.counts.succeeded, 1)
  const candidate = candidates.results[0].result
  assert.ok(candidate.members.some(member => member.id === recipient.id))
  assert.ok(
    candidate.groups.some(entry => entry.id === group.id && entry.name === `${marker} group`),
    `Project-bound group missing from candidates: ${JSON.stringify(candidate.groups)}`
  )
  await denied('batch_get_assignment_candidates', { spaces: [] })

  const removed = await call('remove_space_member', { space, user_id: recipient.id })
  assert.equal(removed.user_id, recipient.id)
  assert.equal(removed.direct_role, null)
  assert.equal(removed.role, 'Viewer')
  await denied(
    'remove_space_member',
    { space, user_id: recipient.id },
    recipientToken,
    { code: 'permission_denied' }
  )
  await denied('remove_space_member', { space, user_id: 999999 }, ownerToken, {
    code: 'not_found',
  })

  // Deliveries: list and invalid detail requests without a board task.
  const deliveries = await call('list_deliveries', target)
  assert.ok(Array.isArray(deliveries))
  await denied('read_delivery', { ...target, delivery_id: `missing-${marker}` })
  await denied('download_delivery_asset', {
    ...target,
    delivery_id: `missing-${marker}`,
    asset_id: 'missing-asset',
  })

  // External provider: describe and local metadata stay available, while
  // Issue attachments are rejected by the provider gate.
  const projectView = await rest(ownerToken, `/api/v1/cloud-projects/${project.id}`)
  assert.ok(projectView.workspace_id, 'Project view did not expose its workspace')
  const github = await rest(
    ownerToken,
    `/api/v1/workspaces/${projectView.workspace_id}/projects`,
    {
      name: `${marker} github provider`,
      task_provider: 'github',
      provider_config: { repository: 'wecode-ai/Wegent' },
      visibility: 'private',
    }
  )
  const githubSpace = { project_store: 'backend', space_id: String(github.id) }
  const githubBoard = await call('describe_space_board', { space: githubSpace })
  assert.equal(githubBoard.task_provider, 'github')
  assert.equal(githubBoard.capabilities.history, false)
  assert.equal(githubBoard.capabilities.conditional_write, false)
  const updatedGithub = await call('update_space', {
    space_id: String(github.id),
    project: { version: github.version, description: 'external provider metadata' },
  })
  assert.equal(updatedGithub.description, 'external provider metadata')
  const githubFiles = await call('list_space_files', { space_id: String(github.id) })
  assert.deepEqual(githubFiles, [])
  await denied('upload_item_attachment', {
    space_id: String(github.id),
    item_id: String(issue.id),
    display_name: 'github.txt',
    content_text: 'must not upload',
  })
  console.log('[e2e] Migrated WeWork Space MCP tools verified')
}

function signTaskToken(key, claims) {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url')
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url')
  const signature = createHmac('sha256', key)
    .update(`${header}.${payload}`)
    .digest('base64url')
  return `${header}.${payload}.${signature}`
}

async function invokeTool(backendUrl, token, name, args, id) {
  const response = await fetch(`${backendUrl}/mcp/wework-space/sse`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  })
  const text = await response.text()
  assert.equal(response.status, 200, `${name}: HTTP ${response.status}: ${text}`)
  const body = JSON.parse(text)
  if (body.error) return { rpcError: body.error }
  const content = body.result?.content?.find(block => block.type === 'text')?.text
  assert.notEqual(content, undefined, `${name}: missing text content: ${text}`)
  return { value: JSON.parse(content), isError: body.result?.isError === true }
}

/**
 * Exercise a real board executor dispatch (signed task token) against the
 * migrated MCP surface: `list_board_items` must reject executors, while
 * delegated Issue tools work and cross-Issue targets are denied.
 */
export async function verifyCollaborationExecutorTools({ cloud, project, issue }) {
  const signingKey = cloud.backendEnv?.SECRET_KEY
  assert.ok(signingKey, 'The isolated Backend signing key is unavailable')
  const ownerResponse = await fetch(`${cloud.backendUrl}/api/users/me`, {
    headers: { Authorization: `Bearer ${cloud.authToken}` },
  })
  assert.ok(ownerResponse.ok, `/api/users/me: HTTP ${ownerResponse.status}`)
  const owner = await ownerResponse.json()
  const taskId = 990000000 + (process.pid % 100000)
  const labels = {
    source: 'project_automation',
    weworkSpaceProjectId: String(project.id),
    weworkSpaceTaskId: issue.id,
    dispatchRole: 'executor',
  }
  await cloud.executeDatabase(
    `INSERT INTO tasks
      (id, user_id, kind, name, namespace, json, is_active, created_at, updated_at,
       project_id, client_origin, is_group_chat)
     VALUES (%s, %s, 'Task', %s, 'default', %s, 1, NOW(), NOW(), 0, 'wework', 0)`,
    [
      taskId,
      owner.id,
      `space-tools-executor-${process.pid}`,
      JSON.stringify({
        apiVersion: 'agent.wecode.io/v1',
        kind: 'Task',
        metadata: { name: `space-tools-executor-${process.pid}`, namespace: 'default', labels },
        spec: {},
        status: { status: 'PENDING' },
      }),
    ]
  )
  try {
    const token = signTaskToken(signingKey, {
      type: 'task_token',
      task_id: taskId,
      subtask_id: 0,
      user_id: owner.id,
      user_name: owner.user_name,
      dispatch_role: 'executor',
      exp: Math.floor(Date.now() / 1000) + 600,
    })
    const space = { project_store: 'backend', space_id: String(project.id) }
    for (const participating of [false, true]) {
      const result = await invokeTool(
        cloud.backendUrl,
        token,
        'list_board_items',
        { space_id: String(project.id), participating },
        `executor-list-${participating}`
      )
      assert.equal(
        result.value?.error?.code,
        'scope_violation',
        `Executor list_board_items must be rejected: ${JSON.stringify(result)}`
      )
    }
    const upload = await invokeTool(
      cloud.backendUrl,
      token,
      'upload_item_attachment',
      {
        space_id: String(project.id),
        item_id: issue.id,
        display_name: `executor-${process.pid}.txt`,
        content_text: 'executor attachment',
        content_type: 'text/plain',
      },
      'executor-upload'
    )
    assert.ok(
      upload.value?.id,
      `Executor must upload on its delegated Issue: ${JSON.stringify(upload)}`
    )
    const other = await cloud.queryDatabase(
      "SELECT id FROM loop_items WHERE cloud_project_id = %s AND resource_type = 'task' AND id <> %s LIMIT 1",
      [String(project.id), issue.id]
    )
    assert.equal(other.length, 1, 'A second Issue is required for the executor scope denial')
    const cross = await invokeTool(
      cloud.backendUrl,
      token,
      'upload_item_attachment',
      {
        space_id: String(project.id),
        item_id: other[0].id,
        display_name: 'executor-cross.txt',
        content_text: 'must not upload',
      },
      'executor-cross'
    )
    assert.equal(
      cross.value?.error?.code,
      'scope_violation',
      `Executor must not write another Issue: ${JSON.stringify(cross)}`
    )
    for (const [name, args] of [
      ['create_space', { name: `executor-space-${process.pid}` }],
      ['update_space_member', { space, user_id: owner.id, role: 'Viewer' }],
    ]) {
      const result = await invokeTool(
        cloud.backendUrl,
        token,
        name,
        args,
        `executor-${name}`
      )
      assert.ok(
        result.rpcError || result.value?.error,
        `Executor must not call ${name}: ${JSON.stringify(result)}`
      )
    }
    console.log('[e2e] Board executor MCP scope verified')
  } finally {
    await cloud.executeDatabase('DELETE FROM tasks WHERE id = %s', [taskId])
  }
}
