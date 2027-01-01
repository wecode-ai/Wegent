import { createServer } from 'node:http'
import { once } from 'node:events'
import assert from 'node:assert/strict'
import { selectedToolCall } from '../modules/model-tool-calls.mjs'
import {
  assistantMessage,
  requestContainsToolOutput,
  selectShellToolCommand,
} from '../modules/response-protocol.mjs'
import { waitForValue, withTimeout } from '../modules/wait.mjs'

// Change only the isolated fixture's authority rows. Keep the turn alive so
// a closed shell or a cancelled HTTP call cannot stand in for a renewal denial.
export function revocations({ cloud, actor, project, device, asPeer, agent, script, origin }) {
  const cases = {
    member: [
      'resource_members',
      'status',
      'approved',
      'rejected',
      "resource_type='CloudProject' AND resource_id=%s AND entity_type='user' AND entity_id=%s",
      [project, String(actor.id)],
    ],
    device: [
      'resource_members',
      'status',
      'approved',
      'rejected',
      "resource_type='Device' AND resource_id=%s AND entity_type='project' AND entity_id=%s",
      [device, String(project)],
    ],
    disabled: ['users', 'is_active', 1, 0, 'id=%s', [actor.id]],
    cancelled: [
      'loop_item_executions',
      'status',
      'running',
      'cancelled',
      'cloud_project_id=%s AND assigner_user_id=%s AND loop_item_id=%s',
      [project, actor.id],
    ],
  }
  let current
  async function change(test, restore) {
    const [table, column, before, after, filter, args] = cases[test.kind]
    const values = restore ? [before, after] : [after, before]
    const result = await cloud.executeDatabase(
      'UPDATE ' + table + ' SET ' + column + '=%s WHERE ' + column + '=%s AND ' + filter,
      [...values, ...args, ...(test.kind === 'cancelled' ? [test.id] : [])]
    )
    assert.equal(result.affected, 1, 'Expected one isolated ' + test.kind + ' authority row')
  }
  return {
    async run(kind) {
      const tag = 'REVOKE_' + kind + '_' + process.pid
      const test = { kind, tag }
      const completion = new Promise(resolve => {
        test.complete = resolve
      })
      const nonce = crypto.randomUUID()
      const gate = createServer(async (req, res) => {
        try {
          if (req.url === '/' + nonce + '/verified' && !test.changed) {
            await change(test, false)
            test.changed = true
            console.log('Revoked after knowledge access', kind)
          } else if (req.url === '/' + nonce + '/denied' && test.changed) {
            test.done = true
            test.complete()
          } else {
            res.writeHead(400)
            return res.end()
          }
          res.end('ok')
        } catch (error) {
          test.complete(error)
          res.writeHead(500)
          res.end()
        }
      })
      const listening = once(gate, 'listening')
      gate.listen(0, '127.0.0.1')
      await listening
      test.url = 'http://127.0.0.1:' + gate.address().port + '/' + nonce
      current = test
      try {
        const item = await asPeer('/api/v1/cloud-projects/' + project + '/loop-items', {
          method: 'POST',
          body: JSON.stringify({ title: tag, description: tag, assignee_agent_id: agent }),
        })
        test.id = item.id
        const error = await withTimeout(completion, 40000, 'credential denial after ' + kind)
        if (error) throw error
        console.log('Verified renewal denial', kind)
      } finally {
        gate.close()
        current = null
        if (test.changed && kind !== 'cancelled') await change(test, true)
      }
    },
    async events(body) {
      const test = current
      if (!test || !JSON.stringify(body).includes('cloud://projects/' + project + '/todos/'))
        return null
      await waitForValue(async () => test.id, Boolean, 'created revocation issue', 5000)
      if (!JSON.stringify(body).includes('cloud://projects/' + project + '/todos/' + test.id))
        return null
      const call = 'access-' + test.kind
      const tool = (id, mode) =>
        selectedToolCall(
          id,
          selectShellToolCommand(
            body,
            [
              '"$WEGENT_EXECUTOR_BINARY"',
              'plugin-python',
              ...[script, origin, actor.id, actor.user_name ?? actor.username, mode].map(
                x => "'" + String(x).replaceAll("'", "'\\''") + "'"
              ),
            ].join(' '),
            undefined,
            { yieldTimeMs: 20000 }
          )
        )
      if (!requestContainsToolOutput(body, call)) return tool(call, test.url)
      if (!test.done)
        test.complete(new Error('Plugin did not confirm renewal denial: ' + test.kind))
      return [assistantMessage('Revocation checked')]
    },
  }
}
