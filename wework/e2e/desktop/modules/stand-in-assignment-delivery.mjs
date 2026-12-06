import assert from 'node:assert/strict'

export async function verifyStandInAssignmentDelivery(
  { rpc, deviceId, workspace, label },
  { request, params, marker, uiTimeoutMs, modelResponseTimeoutMs, until, afterDelivery }
) {
  const catalog = await rpc('runtime.runner.catalog', {})
  const model = catalog.models.find(row => row.runtime === 'codex' && row.is_default)
  assert.ok(model, `${label} Executor must expose its real default Codex model`)
  const previous = await rpc('runtime.stand_in.get', params)
  const tag = `assignment-delivery-${label}`
  await rpc('runtime.stand_in.save', {
    ...params,
    settings: {
      ...previous,
      enabled: true,
      tags: [tag],
      model,
      workspace,
    },
  })
  try {
    const issue = await request(`/v1/cloud-projects/${params.projectId}/loop-items`, {
      title: `${marker}_${label}_RECEIPT`,
      assignee_user_id: params.userId,
      tags: [tag],
    })
    const binding = await until(
      () => request(`/v1/loop-items/${issue.id}/tasks`),
      rows => rows.length === 1 && rows[0].stand_in_pending === false && rows[0],
      modelResponseTimeoutMs,
      `${label} Executor did not finalize its cloud assignment binding`
    )
    assert.equal(binding.device_id, deviceId)
    const assignment = await until(
      () => request(`/v1/loop-items/${issue.id}/assignments`),
      result => result.items.find(row => row.stand_in_received_at),
      uiTimeoutMs,
      'A started task must persist its cloud reception receipt'
    )
    assert.equal(String(assignment.target_id), String(params.userId))
    assert.equal(assignment.human_read_at, null, 'Background execution is not a human detail read')
    const pending = await until(
      () => request(`/v1/loop-items/${issue.id}/assignments`),
      // Runtime completion can report this reason before the public reply is persisted.
      result =>
        result.items.find(
          row =>
            row.id === assignment.id &&
            row.dispatch_receipt?.reasonCode === 'awaiting_publication' &&
            typeof row.dispatch_receipt.publicMessageId === 'string' &&
            row.dispatch_receipt.publicMessageId.length > 0
        ),
      modelResponseTimeoutMs,
      'Unconfirmed output must wait for the owning human to publish it'
    )
    // The binding reserves ownership before task creation. The result receipt signals that the task exists.
    await until(
      () => rpc('runtime.tasks.get', { taskId: binding.task_id }),
      result => {
        assert.notEqual(result.task?.status, 'failed', JSON.stringify(result))
        return result.task?.status === 'done'
      },
      uiTimeoutMs,
      `${label} Executor did not complete its assigned work`
    )
    assert.equal(pending.dispatch_receipt.state, 'waiting_user')
    assert.equal(pending.dispatch_receipt.confirmedMessageId, null)
    assert.equal(pending.dispatch_receipt.deliveryId, null)
    const commentPath = `/v1/cloud-projects/${params.projectId}/loop-items/${issue.id}/activity-comments`
    const comments = await request(commentPath)
    const result = comments.find(comment => comment.id === pending.dispatch_receipt.publicMessageId)
    assert.ok(
      result?.body.trim(),
      `The receipt must reference the real execution result: ${JSON.stringify({
        publicMessageId: pending.dispatch_receipt.publicMessageId,
        commentIds: comments.map(comment => comment.id),
      })}`
    )
    assert.equal(result.generation_source, 'ai')
    assert.equal(result.confirmation_state, 'pending')
    const before = await request(`/v1/loop-items/${issue.id}`)
    const publication = await request(commentPath, {
      body: result.body,
      assistant_source: { device_id: binding.device_id, task_id: binding.task_id },
    })
    assert.equal(publication.generation_source, 'ai')
    assert.equal(publication.publication_source, 'human')
    assert.equal(publication.confirmation_state, 'authorized')
    const confirmed = await until(
      () => request(`/v1/loop-items/${issue.id}/assignments`),
      result =>
        result.items.find(
          row => row.id === pending.id && row.dispatch_receipt?.reasonCode === 'awaiting_delivery'
        ),
      uiTimeoutMs,
      'A confirmed publication must still wait for a real Delivery'
    )
    assert.equal(confirmed.dispatch_receipt.state, 'waiting_user')
    assert.equal(confirmed.dispatch_receipt.confirmedMessageId, publication.id)
    assert.equal(confirmed.dispatch_receipt.deliveryId, null)
    const draft = await request(`/v1/loop-items/${issue.id}/deliveries`, {
      title: `${marker}_${label}_DELIVERY`,
      markdown: result.body,
      source_task: { device_id: binding.device_id, task_id: binding.task_id },
    })
    assert.equal(draft.status, 'draft')
    const delivery = await request(`/v1/deliveries/${draft.id}/finalize`, { fulfillments: [] })
    assert.equal(delivery.status, 'delivered')
    assert.equal(delivery.source_task_snapshot.taskId, binding.task_id)
    assert.equal(delivery.source_task_snapshot.deviceId, binding.device_id)
    const completed = await until(
      () => request(`/v1/loop-items/${issue.id}/assignments`),
      result =>
        result.items.find(
          row => row.id === pending.id && row.dispatch_receipt?.state === 'completed'
        ),
      uiTimeoutMs,
      'Published work must persist its assignment completion receipt'
    )
    const receipt = completed.dispatch_receipt
    assert.equal(receipt.issueId, issue.id)
    assert.equal(String(receipt.ownerUserId), String(params.userId))
    assert.equal(receipt.runtimeTaskId, binding.task_id)
    assert.ok(receipt.humanAssignmentId)
    assert.equal(receipt.publicMessageId, result.id)
    assert.equal(receipt.confirmedMessageId, publication.id)
    assert.equal(receipt.deliveryId, delivery.id)
    assert.ok(
      comments.some(comment => comment.id === receipt.publicMessageId && comment.body.trim()),
      'Completion must reference an actual public result from the owning execution'
    )
    assert.equal((await request(`/v1/loop-items/${issue.id}`)).status, before.status)
    const refreshed = await request(`/v1/loop-items/${issue.id}/assignments`)
    assert.deepEqual(
      refreshed.items.find(row => row.id === completed.id).dispatch_receipt,
      receipt,
      'Refreshing must preserve the completed receipt without restarting execution'
    )
    const address = {
      issueId: issue.id,
      deviceId,
      taskId: binding.task_id,
      deliveryId: delivery.id,
    }
    await afterDelivery?.(address)
    return address
  } finally {
    const latest = await rpc('runtime.stand_in.get', params)
    await rpc('runtime.stand_in.save', {
      ...params,
      settings: { ...latest, enabled: false },
    })
  }
}
