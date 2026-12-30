import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, test } from 'vitest'
import { CORE_DSH_VERSION } from './core-dsh-runtime.js'
import { managedMcpExecutorEnvironment } from './managed-mcp-environment.js'

async function write(path: string, content: string) {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, content)
}

test('projects the worker from the selected component delivery into the desktop Executor', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wework-mcp-environment-'))
  try {
    const runtime = join(root, 'harness')
    const plugins = join(root, 'plugins')
    const script = join(plugins, 'wework-connection-host', 'managed-mcp-worker.js')
    await Promise.all([
      write(
        join(runtime, 'runtime.json'),
        JSON.stringify({
          dshVersion: CORE_DSH_VERSION,
          role: 'core',
          sourceFingerprint: 'a'.repeat(64),
        })
      ),
      write(
        join(runtime, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'),
        JSON.stringify({ version: CORE_DSH_VERSION })
      ),
      write(join(runtime, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'), ''),
      write(join(runtime, 'node_modules', '@modelcontextprotocol', 'client', 'package.json'), '{}'),
      write(script, ''),
    ])
    const environment = {
      WEWORK_NODE_PATH: '/unrelated/configured-node',
      WEWORK_HARNESS_RUNTIME_ROOT: runtime,
      WEWORK_CORE_PLUGIN_ROOT: plugins,
      WEWORK_MANAGED_MCP_WORKER: '/unrelated/worker.js',
    }
    await expect(
      managedMcpExecutorEnvironment(environment, process.execPath)
    ).resolves.toMatchObject({
      WEWORK_MANAGED_MCP_NODE: process.execPath,
      WEWORK_MANAGED_MCP_WORKER: await realpath(script),
      WEWORK_MANAGED_MCP_RUNTIME: runtime,
      WEWORK_MANAGED_MCP_ELECTRON_NODE: '1',
    })

    await rm(script)
    const externalScript = join(root, 'worker.js')
    await write(externalScript, '')
    if (process.platform !== 'win32') await symlink(externalScript, script)
    const unavailable = await managedMcpExecutorEnvironment(environment, process.execPath)
    expect(unavailable.WEWORK_MANAGED_MCP_WORKER).toBeUndefined()
    expect(unavailable.WEWORK_MANAGED_MCP_NODE).toBeUndefined()
    expect(unavailable.WEWORK_HARNESS_RUNTIME_ROOT).toBe(runtime)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('ignores an inherited worker override when no managed Node is configured', async () => {
  const environment = await managedMcpExecutorEnvironment({
    WEWORK_NODE_PATH: 'node',
    WEWORK_MANAGED_MCP_NODE: '/unrelated/node',
    WEWORK_MANAGED_MCP_RUNTIME: '/unrelated/runtime',
    WEWORK_MANAGED_MCP_WORKER: '/unrelated/worker.js',
    WEWORK_MANAGED_MCP_ELECTRON_NODE: '1',
  })
  expect(environment).toEqual({ WEWORK_NODE_PATH: 'node' })
})
