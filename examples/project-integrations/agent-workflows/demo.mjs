import { spawn } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const [, , directory, task, ...args] = process.argv
const examples = ['diligence', 'incident', 'refund']
if (!directory || !['build', 'serve', ...examples].includes(task)) {
  throw new Error(
    'Usage: node demo.mjs <run-dir> build | serve | <diligence|incident|refund> <command>'
  )
}

const root = fileURLToPath(new URL('.', import.meta.url))
const output = resolve(directory)

async function build() {
  const { bundleIntegration } =
    await import('../../../packages/smart-app-sdk/build-integration.mjs')
  const folder = join(output, 'programs')
  await mkdir(folder, { recursive: true })
  for (const name of examples) {
    const result = await bundleIntegration(join(root, name))
    const path = join(folder, name + '.json')
    await writeFile(path, JSON.stringify(result, null, 2) + '\n')
    console.log(path)
  }
}

function start(name, commands) {
  return spawn(
    process.execPath,
    [join(root, name, 'service.mjs'), join(output, name), ...commands],
    { stdio: 'inherit' }
  )
}

function serve() {
  const children = examples.map(name => start(name, ['serve']))
  let closing = false
  function stop(code) {
    if (closing) return
    closing = true
    process.exitCode = code
    for (const child of children) if (child.exitCode === null) child.kill()
  }
  process.on('SIGINT', () => stop(0))
  process.on('SIGTERM', () => stop(0))
  for (const child of children) child.on('exit', () => stop(1))
}

if (task === 'build') await build()
else if (task === 'serve') serve()
else
  start(task, args).on('exit', code => {
    process.exitCode = code ?? 1
  })
