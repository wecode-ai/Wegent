import { execFile } from 'node:child_process'
import { copyFile, mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { resolveDesktopPackageTargets, targetExecutableName } from './desktop-package-target.mjs'
import { resolveExecutorPackageTargetDirectory } from './executor-package-target.mjs'
import { windowsStaticCrtEnvironment } from './windows-native-runtime.mjs'

const execute = promisify(execFile)

export async function stageImageMcpBinary(weworkRoot, bundledPluginsRoot) {
  const executorRoot = resolve(weworkRoot, '../executor')
  const { cargoTarget } = resolveDesktopPackageTargets(process.env)
  const targetDir = resolveExecutorPackageTargetDirectory(process.env, executorRoot)
  const binary = targetExecutableName(cargoTarget, 'wegent-image-mcp')
  await execute(
    'cargo',
    [
      'build',
      '--release',
      '--locked',
      '--manifest-path',
      join(executorRoot, 'Cargo.toml'),
      '--package',
      'wegent-image-mcp',
      '--target',
      cargoTarget,
      '--target-dir',
      targetDir,
    ],
    { cwd: executorRoot, env: windowsStaticCrtEnvironment(process.env, cargoTarget) }
  )
  const destination = join(bundledPluginsRoot, 'bin')
  await mkdir(destination, { recursive: true })
  await copyFile(join(targetDir, cargoTarget, 'release', binary), join(destination, binary))
}
