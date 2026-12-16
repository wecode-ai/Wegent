import assert from 'node:assert/strict'
import { selectCollaborationProjectView } from './collaboration-project-navigation.mjs'
import { DEFAULT_STEP_TIMEOUT_MS } from './shared.mjs'

export async function assertMemberRemovalAction(control, scoped, userId, expected) {
  const trigger = scoped(`[data-testid="cloud-project-member-actions-${userId}"]`)
  const menu = `[data-testid="cloud-project-member-actions-${userId}-menu"]`
  const timeoutMs = DEFAULT_STEP_TIMEOUT_MS
  await control.command('clickWhenEnabled', trigger, { timeoutMs })
  await control.command('waitFor', menu + ` [data-testid="cloud-project-member-edit-${userId}"]`, {
    visible: true,
    timeoutMs,
  })
  assert.equal(
    Number(
      await control.command(
        'getElementCount',
        `[data-testid="cloud-project-member-remove-${userId}"]`
      )
    ),
    expected ? 1 : 0,
    'Only a directly assigned project role can be removed'
  )
  await control.command('click', trigger)
  await control.command('waitFor', menu, { visible: false, timeoutMs })
}

// Called by the existing shared-core checkpoint after creating its own project.
export async function verifyCollaborationMemberSettings(
  control,
  { scoped, owner, request, project }
) {
  await selectCollaborationProjectView(control, scoped('').trim(), 'manage')
  await control.command('click', scoped('[data-testid="collaboration-project-settings-members"]'))
  const row = scoped(`[data-testid="cloud-project-member-${owner.id}"]`)
  await control.command('waitFor', row)
  assert.equal(
    Number(
      await control.command(
        'getElementCount',
        `${row} > [role="cell"], ${row} > [role="rowheader"]`
      )
    ),
    5,
    'Identity, responsibilities, source, role and actions must occupy exactly five columns'
  )
  const roster = await request(`/api/v1/cloud-projects/${project.id}/members`)
  const member = roster.find(candidate => candidate.user_id === owner.id)
  assert.equal(member.inherited_role, 'Maintainer')
  await control.command(
    'waitFor',
    scoped(`[data-testid="cloud-project-member-effective-role-${owner.id}"]`),
    {
      text: '管理员',
    }
  )
  await control.command(
    'waitFor',
    scoped(`[data-testid="cloud-project-member-source-${owner.id}"]`),
    {
      text: '继承自',
    }
  )
  if (!member.direct_role) {
    assert.equal(
      Number(
        await control.command(
          'getElementCount',
          scoped(`[data-testid="cloud-project-member-role-${owner.id}"]`)
        )
      ),
      0
    )
    await assertMemberRemovalAction(control, scoped, owner.id, false)
  }
  await control.command('waitFor', scoped('[data-testid="cloud-project-members-inheritance-note"]'))
  await selectCollaborationProjectView(control, scoped('').trim(), 'board')
}
