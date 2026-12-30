import { ConnectionError, dependencyPlan, dependencyReferences } from './connections.js'

// Dependency identity comes from the registered provider, never from call arguments.
export function connectionTools(identity, dependencies, request, satisfies) {
  const declaredDependencies = new Map(
    structuredClone(identity.dependencies).map(item => [item.alias, item])
  )
  const resolveDependency = async (transport, alias) => {
    identity.signal.throwIfAborted()
    const declared = declaredDependencies.get(alias)
    if (!declared)
      throw new ConnectionError('connection_dependency_denied', 'Undeclared connection dependency')
    const plan = dependencyPlan(
      { dependencies: { [alias]: declared } },
      await dependencies.inventory({
        references: dependencyReferences(identity.providerId, alias, declared, transport),
      }),
      satisfies
    )
    const dependency = plan[0]
    if (dependency.status !== 'ready')
      throw new ConnectionError(
        `dependency_${dependency.status}`,
        'Connection dependency is not ready'
      )
    identity.signal.throwIfAborted()
    return dependency
  }
  const invoke = async (transport, alias, operation, input = {}) => {
    const dependency = await resolveDependency(transport, alias)
    const result = await request(`runtime.connections.${transport}`, {
      providerId: identity.providerId,
      dependencyAlias: alias,
      source: {
        marketplaceId: dependency.resolved.marketplaceId,
        pluginId: dependency.resolved.pluginId,
      },
      expectedVersion: dependency.resolved.version,
      operation,
      ...input,
    })
    identity.signal.throwIfAborted()
    return result
  }
  const mcp = Object.freeze({
    listTools: alias => invoke('mcp', alias, 'listTools'),
    callTool: (alias, input) =>
      invoke('mcp', alias, 'callTool', {
        server: input.server,
        tool: input.tool,
        arguments: input.arguments ?? {},
      }),
  })
  const cli = Object.freeze({
    describe: alias => invoke('cli', alias, 'describe'),
    listAccounts: alias => invoke('cli', alias, 'listAccounts'),
    callTool: (alias, input) =>
      invoke('cli', alias, 'callTool', {
        tool: input.tool,
        ...(input.accountId !== undefined ? { accountId: input.accountId } : {}),
        arguments: input.arguments ?? {},
      }),
    callActionTool: async (alias, input) => {
      if (typeof input?.actionToken !== 'string' || !input.actionToken.length)
        throw new ConnectionError('connection_action_denied', 'Missing connection action token')
      if (typeof input?.tool !== 'string' || !input.tool.length)
        throw new ConnectionError('invalid_connection', 'Missing CLI action tool name')
      const dependency = await resolveDependency('cli', alias)
      const result = await request('runtime.connections.cliAction', {
        providerId: identity.providerId,
        dependencyAlias: alias,
        source: {
          marketplaceId: dependency.resolved.marketplaceId,
          pluginId: dependency.resolved.pluginId,
        },
        expectedVersion: dependency.resolved.version,
        actionToken: input.actionToken,
        tool: input.tool,
        ...(input.accountId !== undefined ? { accountId: input.accountId } : {}),
        arguments: input.arguments ?? {},
        ...(input.inputFiles !== undefined ? { inputFiles: input.inputFiles } : {}),
      })
      identity.signal.throwIfAborted()
      return result
    },
  })
  return Object.freeze({ mcp, cli })
}
