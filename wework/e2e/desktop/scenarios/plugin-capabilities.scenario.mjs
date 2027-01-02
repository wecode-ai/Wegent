import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile, access } from 'node:fs/promises'
import { join } from 'node:path'

export async function createDesktopScenario({ resultDir, executorHome, captureScreenshot }) {
  const source = join(resultDir, 'skill-source', 'capability-e2e')
  await mkdir(join(source, 'scripts'), { recursive: true })
  await writeFile(
    join(source, 'SKILL.md'),
    '---\nname: capability-e2e\ndescription: Verify standalone skill installation\n---\nUse scripts/check.txt\n'
  )
  await writeFile(join(source, 'scripts/check.txt'), 'complete package')
  const installed = join(executorHome, 'codex/skills/capability-e2e')
  return {
    async verify(control) {
      const click = id =>
        control.command('clickWhenEnabled', `[data-testid="${id}"]`, { timeoutMs: 5000 })
      const fill = (id, value) => control.command('fill', `[data-testid="${id}"]`, { value })
      const wait = (id, text) =>
        control.command('waitFor', `[data-testid="${id}"]`, {
          text,
          timeoutMs: 8000,
          visible: true,
        })
      await control.command('navigate', 'body', { value: '/plugins' })
      await wait('capability-tab-skills')
      await click('capability-tab-skills')
      await wait('skills-panel')
      const archive = await control.command('previewLargeSkillArchive', 'body', {
        timeoutMs: 10000,
      })
      assert.deepEqual(JSON.parse(archive), { name: 'docs-e2e', scripts: true })
      await click('skills-create-menu')
      await click('skills-import')
      await fill('skill-source', source)
      await click('skill-install-submit')
      await wait('skill-candidate-0')
      await click('skill-candidate-0')
      await click('skill-install-submit')
      await control.command('waitFor', '[data-testid="skill-install-dialog"]', {
        visible: false,
        timeoutMs: 8000,
      })
      await wait('skills-panel', 'capability-e2e')
      assert.equal(await readFile(join(installed, 'scripts/check.txt'), 'utf8'), 'complete package')
      await fill('skills-search', 'capability-e2e')
      await click('skills-manage')
      await wait('skills-management-page-content')
      await wait('skills-device-header')
      await wait('skills-manage-search')
      await fill('skills-manage-search', 'capability-e2e')
      await wait('skill-toggle-0')
      await click('skill-toggle-0')
      await control.command(
        'waitFor',
        '[data-testid="skill-toggle-0"][aria-checked="false"]:not(:disabled)',
        { timeoutMs: 5000 }
      )
      await click('skill-toggle-0')
      await control.command(
        'waitFor',
        '[data-testid="skill-toggle-0"][aria-checked="true"]:not(:disabled)',
        { timeoutMs: 5000 }
      )
      await click('skills-management-state-filter')
      await click('skills-management-state-filter-option-disabled')
      await wait('skills-management-page-content', '没有匹配')
      await click('skills-management-state-filter')
      await click('skills-management-state-filter-option-enabled')
      await wait('skill-toggle-0')
      await click('skills-management-back-button')
      await wait('skills-panel', 'capability-e2e')
      await captureScreenshot(
        control,
        'standalone-skills.png',
        '[data-testid="capability-workspace"]'
      )
      await click('skills-create-menu')
      await click('skills-import')
      await fill('skill-source', source)
      await click('skill-install-submit')
      await wait('skill-candidate-0')
      await click('skill-candidate-0')
      await click('skill-install-submit')
      await control.command('waitFor', '[data-testid="skill-install-dialog"] [role="alert"]', {
        text: '同名',
        timeoutMs: 5000,
      })
      await click('skill-install-cancel')
      await click('skill-more-0')
      await click('skill-remove-0')
      await click('skill-remove-confirm')
      await wait('skills-panel', '没有匹配')
      await assert.rejects(access(installed))

      await click('skills-create-menu')
      await click('skills-create')
      await fill('skill-draft-name', 'created-locally')
      await fill('skill-draft-description', 'Verify local authoring')
      await fill('skill-draft-body', 'Write a brief report.')
      await click('skill-install-submit')
      await wait('skill-candidate-0')
      await click('skill-install-submit')
      await control.command('waitFor', '[data-testid="skill-install-dialog"]', {
        visible: false,
        timeoutMs: 8000,
      })
      await fill('skills-search', 'created-locally')
      await wait('skill-row-0', 'created-locally')
      const draft = join(executorHome, 'codex/skills/created-locally/SKILL.md')
      assert.match(await readFile(draft, 'utf8'), /Write a brief report\./)
      await click('skill-more-0')
      await click('skill-edit-0')
      await fill('skill-edit-body', 'Write an edited report.')
      await click('skill-edit-save')
      await wait('skills-panel', '已保存到本机')
      assert.match(await readFile(draft, 'utf8'), /Write an edited report/)
      await click('skill-more-0')
      await click('skill-use-0')
      const chip =
        '[data-testid="chat-message-input"] [data-testid="local-skill-chip-created-locally"]'
      await control.command('waitFor', chip, { visible: true, timeoutMs: 8000 })
      assert.equal(
        await control.command('getAttribute', chip, { value: 'data-composer-skill-name' }),
        'created-locally'
      )
      assert.equal(
        await control.command('getAttribute', chip, { value: 'data-composer-skill-path' }),
        draft
      )
      await control.command('navigate', 'body', { value: '/plugins' })
      await click('capability-tab-skills')
      await fill('skills-search', 'created-locally')
      await wait('skill-row-0', 'created-locally')
      await click('skill-more-0')
      await click('skill-remove-0')
      await click('skill-remove-confirm')
      await wait('skills-panel', '没有匹配')
      await assert.rejects(access(draft))
    },
    diagnostics() {
      return { standaloneCapabilities: true }
    },
  }
}
