import assert from 'node:assert/strict'
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { join, relative } from 'node:path'

import { requestExecutor } from './executor-rpc.mjs'

const PLUGIN = 'native-linked-import-fixture'
const SKILL = 'native-linked-import-skill'
const PLUGIN_CONTENT = '{"name":"native-linked-import-fixture","version":"1.0.0"}\n'
const SKILL_CONTENT =
  '---\nname: native-linked-import-skill\ndescription: Native import fixture.\n---\nImported linked skill.\n'
const INSTRUCTIONS = 'Read-only native instructions must remain retryable.\n'

export function createNativeContentImportScenario({ homePath, uiTimeoutMs }) {
  let fixture

  return {
    async prepare() {
      // Match the native Home selected by createWorkbenchHomeScenario, including
      // platform aliases such as /tmp -> /private/tmp.
      const home = await realpath(homePath)
      const source = join(home, '.codex')
      const plugin = join(source, 'plugins', PLUGIN)
      const skill = join(source, 'skills', SKILL)
      const pluginData = join(home, 'native-import-source', 'plugin')
      const skillData = join(home, 'native-import-source', 'skill')
      fixture = { source, plugin, skill, pluginData, skillData }
      await Promise.all([
        mkdir(join(source, 'plugins'), { recursive: true }),
        mkdir(join(source, 'skills'), { recursive: true }),
        mkdir(join(pluginData, '.codex-plugin'), { recursive: true }),
        mkdir(skillData, { recursive: true }),
      ])
      await writeFile(join(pluginData, '.codex-plugin', 'plugin.json'), PLUGIN_CONTENT)
      await writeFile(join(skillData, 'SKILL.md'), SKILL_CONTENT)
      await writeFile(join(source, 'AGENTS.md'), INSTRUCTIONS)
      await chmod(join(source, 'AGENTS.md'), 0o444)
      await symlink(join(home, 'missing-native-plugin'), plugin, 'junction')
      await symlink(
        process.platform === 'win32' ? skillData : relative(join(source, 'skills'), skillData),
        skill,
        process.platform === 'win32' ? 'junction' : 'dir'
      )
    },

    async verify(control) {
      assert.ok(fixture, 'Native import fixture must be prepared before Electron startup')
      const { source, plugin, skill, pluginData } = fixture
      // Real settings -> Electron/runtime RPC -> filesystem. A broken source
      // must stay retryable instead of reporting a successful partial import.
      await control.command('navigate', 'body', { value: '/settings' })
      await control.command('waitFor', '[data-testid="general-settings-page"]')
      await control.command(
        'clickWhenEnabled',
        '[data-testid="general-external-content-import-button"]'
      )
      await control.command(
        'clickWhenEnabled',
        '[data-testid="external-content-import-confirm-button"]'
      )
      await control.command('waitFor', '[data-testid="external-content-import-error"]', {
        text: plugin,
        timeoutMs: uiTimeoutMs,
      })
      assert.equal(
        Number(
          await control.command(
            'getElementCount',
            '[data-testid="external-content-import-success"]'
          )
        ),
        0,
        'A broken source link must not be reported as an imported plugin'
      )
      await rm(plugin)
      await symlink(pluginData, plugin, 'junction')
      await control.command(
        'clickWhenEnabled',
        '[data-testid="external-content-import-confirm-button"]'
      )
      await control.command('waitFor', '[data-testid="external-content-import-success"]', {
        timeoutMs: uiTimeoutMs,
      })
      await control.command(
        'clickWhenEnabled',
        '[data-testid="external-content-import-close-button"]'
      )

      const configuration = await requestExecutor(
        control,
        'executor.codex_home.config.read',
        {},
        uiTimeoutMs
      )
      const destination = configuration.codexHome
      const importedPlugin = join(destination, 'plugins', PLUGIN)
      const importedSkill = join(destination, 'skills', SKILL)
      for (const path of [importedPlugin, importedSkill])
        assert.ok((await lstat(path)).isDirectory(), `Imported link was not materialized: ${path}`)
      assert.equal(
        await readFile(join(importedPlugin, '.codex-plugin', 'plugin.json'), 'utf8'),
        PLUGIN_CONTENT
      )
      assert.equal(await readFile(join(importedSkill, 'SKILL.md'), 'utf8'), SKILL_CONTENT)
      for (const path of [join(source, 'AGENTS.md'), join(destination, 'AGENTS.md')]) {
        assert.equal(await readFile(path, 'utf8'), INSTRUCTIONS)
        assert.equal(
          (await stat(path)).mode & 0o222,
          0,
          `Import changed read-only permissions: ${path}`
        )
      }
      for (const path of [plugin, skill])
        assert.ok((await lstat(path)).isSymbolicLink(), `Import changed its source link: ${path}`)

      const repeated = await requestExecutor(
        control,
        'executor.codex_home.import_external_content',
        { source: 'codex' },
        uiTimeoutMs
      )
      assert.equal(repeated.source, 'codex')
      assert.equal(repeated.sourcePath, source)
      assert.equal(repeated.destinationPath, destination)
      assert.deepEqual(repeated.importedEntries, ['AGENTS.md', 'plugins', 'skills'])
    },
  }
}
