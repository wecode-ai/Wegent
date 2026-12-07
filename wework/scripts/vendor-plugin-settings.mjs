import { copyFile, mkdir, readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const resources = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../resources/bundled-plugins'
)
export const settingsSourceFiles = ['session.mjs', 'private-storage.mjs']
export const settingsPluginIds = ['wework-image-generation-builtin', 'wework-web-search-builtin']
const check = process.argv.includes('--check')
let failed = false
for (const plugin of settingsPluginIds) {
  const destination = path.join(resources, 'wework-personal/plugins', plugin, 'scripts/shared')
  if (!check) await mkdir(destination, { recursive: true })
  for (const filename of settingsSourceFiles) {
    const source = path.join(resources, 'shared/plugin-settings', filename)
    const target = path.join(destination, filename)
    if (!check) await copyFile(source, target)
    else {
      try {
        if (!(await readFile(source)).equals(await readFile(target))) throw new Error()
      } catch {
        process.stderr.write(
          `Plugin settings source differs: ${plugin}/scripts/shared/${filename}\n`
        )
        failed = true
      }
    }
  }
}
if (failed) process.exitCode = 1
