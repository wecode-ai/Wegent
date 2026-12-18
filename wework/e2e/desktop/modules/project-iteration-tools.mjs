// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict'

// Exercise the managed executor and both real stores in the existing discovery
// checkpoint. No credentials, external sources or live timers are needed.
export function projectIterationSteps(space) {
  let agents
  let assignment
  let analysis
  let ruleId
  return [
    {
      name: 'preview_project_iteration',
      args: () => ({ space: space(), locale: 'en' }),
      verify(value) {
        assert.equal(value.status, 'preview')
        assert.deepEqual(value.conflicts, [])
        assert.equal(value.new_agents.length, 4)
      },
    },
    {
      name: 'create_project_iteration',
      args: () => ({
        space: space(),
        operation_key: 'iteration-setup',
        locale: 'en',
      }),
      verify(value) {
        assert.equal(value.status, 'configured', JSON.stringify(value))
        assert.equal(new Set(Object.values(value.agent_ids)).size, 4)
        agents = value.agent_ids
        assignment = value.assignment_id
        assert.ok(assignment)
        analysis = value.rule_drafts.find(rule => rule.cron_expression === '0 9,21 * * *')
        assert.equal(analysis.enabled, false)
        assert.equal(analysis.target_id, agents.product)
      },
    },
    {
      name: 'list_project_agents',
      args: () => ({ space: space(), agent_id: agents.product }),
      verify({ items }) {
        const lead = items.find(item => item.id === agents.product)
        const roles = lead.assignments.find(item => item.assignment_id === assignment)
        assert.deepEqual(
          new Set(roles.roles.map(role => role.agent_id)),
          new Set([agents.engineering, agents.testing, agents.analytics])
        )
        assert.equal(roles.stages.find(s => s.stage_id === 'verify').agent_id, agents.testing)
        assert.equal(roles.stages.find(s => s.stage_id === 'handoff').agent_id, null)
      },
    },
    {
      name: 'create_project_automation',
      args: () => ({ space: space(), operation_key: 'analysis-draft', rule: analysis }),
      verify(value) {
        assert.equal(value.enabled, false)
        assert.ok(value.id)
        ruleId = value.id
      },
    },
    {
      name: 'list_project_automations',
      args: () => ({ space: space() }),
      verify({ items }) {
        const saved = items.find(item => item.id === ruleId)
        assert.equal(saved.enabled, false)
        assert.equal(saved.target_kind, 'agent')
        assert.equal(saved.target_id, agents.product)
        assert.equal(saved.assignment_id, assignment)
        assert.equal(saved.event_config.execution_target, 'create_issue')
      },
    },
  ]
}
