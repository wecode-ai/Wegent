import { realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { CORE_DSH_VERSION, selectBundledDshRuntime } from './core-dsh-runtime.js'

/** Project the desktop's prepared component paths onto the owned Executor child. */
export async function managedMcpExecutorEnvironment(
  environment: NodeJS.ProcessEnv,
  node?: string
): Promise<NodeJS.ProcessEnv> {
  const result = { ...environment }
  delete result.WEWORK_MANAGED_MCP_NODE
  delete result.WEWORK_MANAGED_MCP_WORKER
  delete result.WEWORK_MANAGED_MCP_RUNTIME
  delete result.WEWORK_MANAGED_MCP_ELECTRON_NODE

  const runtimeRoot = environment.WEWORK_HARNESS_RUNTIME_ROOT?.trim()
  const pluginsRoot = environment.WEWORK_CORE_PLUGIN_ROOT?.trim()
  if (!node || !runtimeRoot || !pluginsRoot || !isAbsolute(node)) return result
  try {
    const [runtime, plugins] = await Promise.all([
      selectBundledDshRuntime(runtimeRoot, 'core', CORE_DSH_VERSION),
      realpath(pluginsRoot),
    ])
    const worker = await realpath(join(plugins, 'wework-connection-host', 'managed-mcp-worker.js'))
    const workerPath = relative(plugins, worker)
    if (
      !workerPath ||
      workerPath === '..' ||
      isAbsolute(workerPath) ||
      workerPath.startsWith(`..${sep}`)
    )
      return result
    const [nodeFile, workerFile, clientManifest] = await Promise.all([
      stat(node),
      stat(worker),
      stat(join(runtime.root, 'node_modules', '@modelcontextprotocol', 'client', 'package.json')),
    ])
    if (!nodeFile.isFile() || !workerFile.isFile() || !clientManifest.isFile()) return result
    result.WEWORK_MANAGED_MCP_NODE = node
    result.WEWORK_MANAGED_MCP_WORKER = worker
    result.WEWORK_MANAGED_MCP_RUNTIME = runtime.root
    result.WEWORK_MANAGED_MCP_ELECTRON_NODE = '1'
  } catch {
    // The optional MCP capability can report its own missing delivery.
  }
  return result
}
