// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict'

// Exercise the managed executor and both real stores in the existing discovery
// checkpoint. No credentials, external sources or live timers are needed.
export function projectIterationSteps(space) {
  const agents = {}
  let assignment
  let ruleId
  function createAgent(key, name, prompt) {
    return {
      name: 'create_project_agent',
      args: () => ({
        space: space(),
        operation_key: `create-${key}`,
        agent: { name, system_prompt: prompt },
      }),
      verify(value) {
        assert.ok(value.id)
        assert.equal(value.execution_policy.mode, 'user_select')
        assert.equal(value.model_policy.mode, 'user_select')
        agents[key] = value.id
      },
    }
  }
  const research = () => ({
    space: space(),
    template_id: 'system/research-analysis',
    locale: 'en',
    agent_ids: {
      'main-role-0': agents.analytics,
      'main-role-1': agents.engineering,
      'main-role-2': agents.testing,
    },
  })
  return [
    {
      name: 'list_project_templates',
      args: () => ({ space: space(), locale: 'en' }),
      verify({ items }) {
        const ids = new Set(items.map(item => item.template_id))
        assert.deepEqual(
          ids,
          new Set([
            'system/product-lifecycle',
            'system/research-analysis',
            'system/content-creation',
            'system/review-handoff',
            'system/feedback-decision',
          ])
        )
      },
    },
    createAgent('product', 'Product', 'Review evidence and prioritize'),
    createAgent('engineering', 'Engineering', 'Implement the approved change'),
    createAgent('testing', 'Testing', 'Verify the exact revision'),
    createAgent('analytics', 'Analytics', 'Measure the outcome'),
    {
      name: 'list_project_agents',
      args: () => ({ space: space(), agent_id: agents.product }),
      verify({ items }) {
        assert.equal(new Set(Object.values(agents)).size, 4)
        assert.deepEqual(items.find(item => item.id === agents.product).assignments, [])
      },
    },
    {
      name: 'configure_project_agent_roles',
      args: () => ({
        space: space(),
        operation_key: 'delivery-roles',
        agent_id: agents.product,
        expected_version: 0,
        name: 'Delivery',
        leader_responsibility: 'Assess change requests',
        roles: [
          { name: 'Development', agent_id: agents.engineering, responsibility: 'Implement' },
          { name: 'QA', agent_id: agents.testing, responsibility: 'Test independently' },
          { name: 'Data', agent_id: agents.analytics, responsibility: 'Analyze' },
        ],
        stages: [
          {
            stage_id: 'verify',
            name: 'Verify',
            description: 'Collect evidence',
            agent_id: agents.testing,
          },
          {
            stage_id: 'handoff',
            name: 'Human decision',
            description: 'Review before merging',
            agent_id: null,
          },
        ],
      }),
      verify(value) {
        assignment = value.assignment_id
        assert.ok(assignment)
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
      args: () => ({
        space: space(),
        operation_key: 'analysis-draft',
        rule: {
          name: 'Analyze evidence',
          prompt: 'Compare the two most recent reporting periods',
          trigger_type: 'schedule',
          cron_expression: '0 9,21 * * *',
          timezone: 'Asia/Shanghai',
          target_kind: 'agent',
          target_id: agents.product,
          assignment_id: assignment,
          enabled: false,
        },
      }),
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
        assert.equal(saved.cron_expression, '0 9,21 * * *')
        assert.equal(saved.target_kind, 'agent')
        assert.equal(saved.target_id, agents.product)
        assert.equal(saved.assignment_id, assignment)
        assert.equal(saved.event_config.execution_target, 'create_issue')
      },
    },
    {
      name: 'preview_project_template',
      args: research,
      verify(value) {
        assert.equal(value.status, 'preview')
        assert.deepEqual(value.new_agents, [])
        assert.equal(value.stages.length, 4)
        assert.equal(value.rule_drafts.length, 1)
        assert.equal(value.rule_drafts[0].event_type, 'task.created')
      },
    },
    {
      name: 'apply_project_template',
      args: () => ({ ...research(), operation_key: 'research-setup' }),
      verify(value) {
        assert.equal(value.status, 'configured', JSON.stringify(value))
        assert.deepEqual(value.agent_ids, research().agent_ids)
        assert.ok(value.assignment_id)
        assert.notEqual(value.assignment_id, assignment)
        assert.equal(value.rule_drafts[0].target_id, agents.analytics)
        assert.equal(value.rule_drafts[0].assignment_id, value.assignment_id)
        assert.equal(value.rule_drafts[0].enabled, false)
      },
    },
  ]
}
