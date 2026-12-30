import { readFile } from 'node:fs/promises'
import { validRange } from 'semver'
import { boundedJson, compileSchema, validateSchema } from './connection-schema.js'

const ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/
const METHODS = ['check', 'listResources', 'validate', 'initialize', 'collect']
const OPTIONAL_METHODS = ['readSource', 'executeAction']

const reviewQuerySchema = {
  type: 'object',
  properties: {
    since: { type: 'string', format: 'date-time' },
    trainingUntil: { type: 'string', format: 'date-time' },
    limit: { type: 'integer', minimum: 1, maximum: 20 },
  },
  required: ['since', 'trainingUntil'],
  additionalProperties: false,
}

const reviewItemSchema = {
  type: 'object',
  properties: {
    id: { type: 'string', minLength: 1 },
    at: { type: 'string', format: 'date-time' },
    text: { type: 'string' },
    author: {
      enum: [
        'owner',
        'participant',
        'accountAutomation',
        'authenticatedAccount',
        'accountCandidate',
        'unknown',
      ],
    },
    conversationId: { type: 'string', minLength: 1 },
    topicId: { type: ['string', 'null'] },
    quotedMessageId: { type: ['string', 'null'] },
    participantId: { type: ['string', 'null'] },
    isSelfConversation: { type: 'boolean' },
    truncated: { type: 'boolean' },
  },
  required: ['id', 'at', 'text', 'author', 'conversationId'],
}

function isReviewQuery(provider, input) {
  return (
    input.query?.trainingUntil !== undefined &&
    provider.reviewHistory?.resourceKinds.includes(input.source?.kind)
  )
}

export class ConnectionError extends Error {
  constructor(code, message, options = {}) {
    super(message)
    this.code = code
    if (
      Number.isSafeInteger(options.retryAfterMs) &&
      options.retryAfterMs >= 1 &&
      options.retryAfterMs <= 3600000
    )
      this.retryAfterMs = options.retryAfterMs
  }
}

export function parseConnections(manifest) {
  requireValue(record(manifest), 'Plugin manifest must be an object')
  const value = manifest.wework?.connections
  if (value === undefined) return null
  requireValue(value?.apiVersion === 1, 'Unsupported connection protocol version')
  requireValue(
    typeof manifest.name === 'string' && manifest.name.length > 0,
    'Missing package name'
  )
  const dependencies = value.dependencies ?? {}
  requireValue(record(dependencies), 'Connection dependencies must be an object')
  for (const [alias, dependency] of Object.entries(dependencies)) {
    requireValue(ID.test(alias), 'Invalid dependency alias')
    requireValue(dependency?.kind === 'codexPlugin', 'Unsupported connection dependency')
    requireValue(
      dependency.alternateSources === undefined || Array.isArray(dependency.alternateSources),
      'Invalid alternate dependency sources'
    )
    const sources = dependencySources(dependency)
    const identities = new Set()
    for (const source of sources) {
      requireValue(record(source), 'Missing dependency source')
      for (const key of ['marketplaceId', 'pluginId']) {
        requireValue(typeof source[key] === 'string' && source[key].trim(), `Missing ${key}`)
      }
      const identity = JSON.stringify([source.marketplaceId, source.pluginId])
      requireValue(!identities.has(identity), 'Duplicate dependency source')
      identities.add(identity)
    }
    requireValue(
      typeof dependency.version === 'string' && validRange(dependency.version),
      'Invalid dependency version'
    )
  }
  requireValue(
    Array.isArray(value.providers) && value.providers.length > 0,
    'Missing connection providers'
  )
  const ids = new Set()
  for (const provider of value.providers) {
    requireValue(record(provider), 'Invalid provider declaration')
    requireValue(
      typeof provider.id === 'string' && ID.test(provider.id) && !ids.has(provider.id),
      'Invalid or duplicate provider id'
    )
    ids.add(provider.id)
    requireValue(
      typeof provider.displayName === 'string' && provider.displayName.trim(),
      'Missing provider name'
    )
    requireValue(
      Array.isArray(provider.uses) &&
        provider.uses.every(alias => Object.hasOwn(dependencies, alias)),
      'Unknown provider dependency'
    )
    requireValue(
      Array.isArray(provider.resourceKinds) &&
        provider.resourceKinds.length > 0 &&
        provider.resourceKinds.every(kind => typeof kind === 'string' && ID.test(kind)),
      'Invalid resource kinds'
    )
    requireValue(
      record(provider.resourceLabels) &&
        provider.resourceKinds.every(
          kind =>
            typeof provider.resourceLabels[kind] === 'string' &&
            provider.resourceLabels[kind].trim()
        ),
      'Missing resource labels'
    )
    if (provider.resourceQuerySchema !== undefined) {
      const schema = provider.resourceQuerySchema
      requireValue(
        record(schema) &&
          schema.type === 'object' &&
          record(schema.properties) &&
          Object.entries(schema.properties).every(
            ([key, value]) => ID.test(key) && record(value)
          ) &&
          (schema.required === undefined ||
            (Array.isArray(schema.required) &&
              schema.required.every(
                key => typeof key === 'string' && Object.hasOwn(schema.properties, key)
              ) &&
              new Set(schema.required).size === schema.required.length)),
        'Invalid resource query schema'
      )
    }
    requireValue(
      provider.allResourceKinds === undefined ||
        (Array.isArray(provider.allResourceKinds) &&
          provider.allResourceKinds.every(kind => provider.resourceKinds.includes(kind))),
      'Invalid all-resource kinds'
    )
    requireValue(
      Array.isArray(provider.eventTypes) &&
        provider.eventTypes.length > 0 &&
        provider.eventTypes.every(kind => typeof kind === 'string' && ID.test(kind)),
      'Invalid event types'
    )
    requireValue(
      Array.isArray(provider.versionedEventTypes) &&
        new Set(provider.versionedEventTypes).size === provider.versionedEventTypes.length &&
        provider.versionedEventTypes.every(type => provider.eventTypes.includes(type)),
      'Invalid versioned event types'
    )
    requireValue(
      JSON.stringify(provider.collectionModes) === '["poll"]',
      'Only poll collection is supported'
    )
    requireValue(
      provider.collectionPagination === undefined ||
        ['durable', 'staged'].includes(provider.collectionPagination),
      'Invalid collection pagination contract'
    )
    requireValue(
      provider.channel === undefined || ['email', 'message', 'git'].includes(provider.channel),
      'Invalid connection channel'
    )
    requireValue(
      provider.activationMode === undefined ||
        ['ordered', 'time'].includes(provider.activationMode),
      'Invalid connection activation mode'
    )
    requireValue(
      provider.resourceSelection === undefined ||
        ['search', 'list'].includes(provider.resourceSelection),
      'Invalid connection resource selection mode'
    )
    requireValue(provider.readPagination === undefined, 'Use the read capability declaration')
    if (provider.read !== undefined) {
      requireValue(
        record(provider.read) && ['cursor', 'none'].includes(provider.read.pagination),
        'Invalid source read capability'
      )
      compileSchema(provider.read.inputSchema, true)
      compileSchema(provider.read.itemSchema, true)
    }
    if (provider.reviewHistory !== undefined) {
      const kinds = provider.reviewHistory?.resourceKinds
      requireValue(
        provider.read &&
          record(provider.reviewHistory) &&
          Array.isArray(kinds) &&
          kinds.length > 0 &&
          new Set(kinds).size === kinds.length &&
          kinds.every(kind => provider.resourceKinds.includes(kind)),
        'Review history requires a source reader and declared resource kinds'
      )
    }
    if (provider.assistance !== undefined) {
      const fields = ['observe', 'prepare', 'notifyWhen', 'confirmBefore']
      requireValue(
        record(provider.assistance) &&
          Object.keys(provider.assistance).every(key => fields.includes(key)) &&
          fields.every(
            key =>
              Array.isArray(provider.assistance[key]) &&
              provider.assistance[key].length >= 1 &&
              provider.assistance[key].length <= 8 &&
              provider.assistance[key].every(
                text => typeof text === 'string' && text.trim() && text.length <= 1000
              )
          ),
        'Invalid connection assistance guidance'
      )
    }
    if (provider.actions !== undefined) {
      requireValue(Array.isArray(provider.actions), 'Invalid connection actions')
      const actions = new Set()
      for (const action of provider.actions) {
        requireValue(
          record(action) &&
            typeof action.id === 'string' &&
            ID.test(action.id) &&
            !actions.has(action.id) &&
            Array.isArray(action.resourceKinds) &&
            action.resourceKinds.length > 0 &&
            action.resourceKinds.every(kind => provider.resourceKinds.includes(kind)),
          'Invalid or duplicate connection action'
        )
        compileSchema(action.inputSchema, true)
        compileSchema(action.resultSchema)
        actions.add(action.id)
      }
    }
    if (provider.mcpReadTools !== undefined) {
      requireValue(record(provider.mcpReadTools), 'Invalid MCP read tool declarations')
      for (const [alias, tools] of Object.entries(provider.mcpReadTools)) {
        requireValue(provider.uses.includes(alias), 'MCP tools must use a declared dependency')
        requireValue(
          Array.isArray(tools) &&
            tools.every(
              tool =>
                record(tool) &&
                ['server', 'tool'].every(
                  key =>
                    typeof tool[key] === 'string' && tool[key].length > 0 && tool[key].length <= 512
                )
            ),
          'Invalid MCP read tool identity'
        )
      }
    }
    if (provider.cliReadTools !== undefined) {
      requireValue(record(provider.cliReadTools), 'Invalid CLI read declarations')
      for (const [alias, declaration] of Object.entries(provider.cliReadTools)) {
        requireValue(provider.uses.includes(alias), 'CLI tools must use a declared dependency')
        requireValue(
          record(declaration) &&
            ((typeof declaration.connectorSlug === 'string' &&
              ID.test(declaration.connectorSlug) &&
              declaration.toolId === undefined) ||
              (typeof declaration.toolId === 'string' &&
                ID.test(declaration.toolId) &&
                declaration.connectorSlug === undefined)),
          'Missing CLI connector'
        )
        requireValue(
          Array.isArray(declaration.outputArgs) &&
            declaration.outputArgs.length <= 16 &&
            declaration.outputArgs.every(
              arg =>
                typeof arg === 'string' &&
                arg.length > 0 &&
                arg.length <= 256 &&
                !arg.includes('\0')
            ),
          'Invalid CLI output arguments'
        )
        requireValue(
          record(declaration.operations) && Object.keys(declaration.operations).length > 0,
          'Missing CLI read operations'
        )
        for (const [operation, spec] of Object.entries(declaration.operations)) {
          requireValue(
            ID.test(operation) &&
              record(spec) &&
              Array.isArray(spec.command) &&
              spec.command.length > 0 &&
              spec.command.length <= 8 &&
              spec.command.every(
                part =>
                  typeof part === 'string' &&
                  part.length > 0 &&
                  part.length <= 4096 &&
                  !part.includes('\0')
              ),
            'Invalid CLI read command'
          )
          requireValue(
            record(spec.parameters) &&
              Object.entries(spec.parameters).every(
                ([key, flag]) =>
                  ID.test(key) && typeof flag === 'string' && /^--[a-z][a-z0-9-]*$/.test(flag)
              ) &&
              new Set(Object.values(spec.parameters)).size === Object.keys(spec.parameters).length,
            'Invalid CLI parameters'
          )
          if (spec.outputFile !== undefined)
            requireValue(
              record(spec.outputFile) &&
                /^--[a-z][a-z0-9-]*$/.test(spec.outputFile.flag) &&
                !Object.values(spec.parameters).includes(spec.outputFile.flag) &&
                !spec.command.some(part => part.split('=')[0] === spec.outputFile.flag) &&
                !declaration.outputArgs.some(part => part.split('=')[0] === spec.outputFile.flag),
              'Invalid host-owned CLI output file'
            )
        }
      }
    }
    if (provider.cliActionTools !== undefined) {
      const declaredActionIds = new Set((provider.actions ?? []).map(action => action.id))
      requireValue(record(provider.cliActionTools), 'Invalid CLI action declarations')
      for (const [alias, declaration] of Object.entries(provider.cliActionTools)) {
        requireValue(
          provider.uses.includes(alias),
          'CLI action tools must use a declared dependency'
        )
        requireValue(
          record(declaration) &&
            ((typeof declaration.connectorSlug === 'string' &&
              ID.test(declaration.connectorSlug) &&
              declaration.toolId === undefined) ||
              (typeof declaration.toolId === 'string' &&
                ID.test(declaration.toolId) &&
                declaration.connectorSlug === undefined)),
          'Missing CLI connector'
        )
        requireValue(
          Array.isArray(declaration.outputArgs) &&
            declaration.outputArgs.length <= 16 &&
            declaration.outputArgs.every(
              arg =>
                typeof arg === 'string' &&
                arg.length > 0 &&
                arg.length <= 256 &&
                !arg.includes('\0')
            ),
          'Invalid CLI output arguments'
        )
        requireValue(
          record(declaration.actions) && Object.keys(declaration.actions).length > 0,
          'Missing CLI action operations'
        )
        for (const [actionId, operations] of Object.entries(declaration.actions)) {
          requireValue(
            ID.test(actionId) && declaredActionIds.has(actionId),
            'CLI action tool must reference a declared action'
          )
          requireValue(
            record(operations) && Object.keys(operations).length > 0,
            'Missing CLI action operations'
          )
          for (const [operation, spec] of Object.entries(operations)) {
            requireValue(
              ID.test(operation) &&
                record(spec) &&
                Array.isArray(spec.command) &&
                spec.command.length > 0 &&
                spec.command.length <= 8 &&
                spec.command.every(
                  part =>
                    typeof part === 'string' &&
                    part.length > 0 &&
                    part.length <= 4096 &&
                    !part.includes('\0')
                ),
              'Invalid CLI action command'
            )
            requireValue(
              record(spec.parameters) &&
                Object.entries(spec.parameters).every(
                  ([key, flag]) =>
                    ID.test(key) && typeof flag === 'string' && /^--[a-z][a-z0-9-]*$/.test(flag)
                ) &&
                new Set(Object.values(spec.parameters)).size ===
                  Object.keys(spec.parameters).length,
              'Invalid CLI parameters'
            )
            if (spec.inputFiles !== undefined) {
              const usedFlags = new Set(Object.values(spec.parameters))
              requireValue(
                record(spec.inputFiles) && Object.keys(spec.inputFiles).length <= 16,
                'Invalid CLI input files'
              )
              for (const [fileKey, fileSpec] of Object.entries(spec.inputFiles)) {
                requireValue(
                  ID.test(fileKey) &&
                    !Object.hasOwn(spec.parameters, fileKey) &&
                    record(fileSpec) &&
                    typeof fileSpec.flag === 'string' &&
                    /^--[a-z][a-z0-9-]*$/.test(fileSpec.flag) &&
                    !usedFlags.has(fileSpec.flag) &&
                    !spec.command.some(part => part.split('=')[0] === fileSpec.flag) &&
                    !declaration.outputArgs.some(part => part.split('=')[0] === fileSpec.flag),
                  'Invalid host-owned CLI input file'
                )
                usedFlags.add(fileSpec.flag)
              }
            }
            if (spec.allowDashValues !== undefined) {
              requireValue(
                Array.isArray(spec.allowDashValues) &&
                  new Set(spec.allowDashValues).size === spec.allowDashValues.length &&
                  spec.allowDashValues.every(
                    key => typeof key === 'string' && Object.hasOwn(spec.parameters, key)
                  ),
                'Invalid CLI dash value parameters'
              )
            }
          }
        }
      }
    }
  }
  return structuredClone({
    apiVersion: 1,
    packageName: manifest.name,
    dependencies,
    providers: value.providers,
  })
}

export function dependencySources(dependency) {
  return [dependency.source, ...(dependency.alternateSources ?? [])]
}

export function dependencyReferences(providerId, alias, dependency, transport) {
  return dependencySources(dependency).map(({ marketplaceId, pluginId }) => ({
    providerId,
    alias,
    marketplaceId,
    pluginId,
    transport,
  }))
}

export function resolveProviderDependencies(entry, inventory, satisfies) {
  return Promise.all(
    entry.provider.uses.map(async alias => {
      const declared = entry.definition.dependencies[alias]
      const cli = !!entry.provider.cliReadTools?.[alias] || !!entry.provider.cliActionTools?.[alias]
      const mcp = !!entry.provider.mcpReadTools?.[alias]
      const transports = cli && mcp ? ['cli', 'mcp'] : [cli ? 'cli' : 'mcp']
      const resolutions = await Promise.all(
        transports.map(
          async transport =>
            dependencyPlan(
              { dependencies: { [alias]: declared } },
              await inventory({
                references: dependencyReferences(entry.id, alias, declared, transport),
              }),
              satisfies
            )[0]
        )
      )
      const blocked = resolutions.find(item => item.status !== 'ready')
      const [first, second] = resolutions
      if (blocked) return blocked
      if (
        second &&
        (first.resolved.marketplaceId !== second.resolved.marketplaceId ||
          first.resolved.pluginId !== second.resolved.pluginId ||
          first.resolved.version !== second.resolved.version)
      ) {
        return { ...first, status: 'incompatible', resolved: null }
      }
      return first
    })
  )
}

// The caller supplies its existing version implementation; no second resolver is maintained.
export function dependencyPlan(definition, inventory, satisfies) {
  return Object.entries(definition.dependencies).map(([alias, dependency]) => {
    const candidates = dependencySources(dependency).flatMap(source => {
      const matches = inventory.filter(
        item => item.marketplaceId === source.marketplaceId && item.pluginId === source.pluginId
      )
      requireValue(matches.length <= 1, `Ambiguous dependency: ${alias}`)
      return matches
    })
    // Reuse an installed declared source before considering a fresh installation.
    const installed = candidates.find(item => item.installed) ?? candidates[0]
    const status = installed?.unavailable
      ? 'unavailable'
      : !installed?.installed
        ? 'missing'
        : !installed.enabled
          ? 'disabled'
          : dependency.version !== '*' &&
              (!installed.version || !satisfies(installed.version, dependency.version))
            ? 'incompatible'
            : 'ready'
    return { alias, ...dependency, status, resolved: installed ?? null }
  })
}

export class ConnectionRegistry {
  constructor({ inventory, satisfies, context }) {
    this.inventory = inventory
    this.satisfies = satisfies
    this.context = context
    this.entries = new Map()
    this.accountChecks = new WeakMap()
    this.revision = 0
  }

  async register(owner, manifestUrl, implementations) {
    requireValue(owner && typeof owner.effect === 'function', 'Missing connection owner')
    const definition = parseConnections(JSON.parse(await readFile(manifestUrl, 'utf8')))
    requireValue(definition, 'Package has no connection declaration')
    const entries = definition.providers.map(provider => {
      const id = `${definition.packageName}/${provider.id}`
      requireValue(!this.entries.has(id), `Connection already registered: ${id}`)
      const implementation = implementations[provider.id]
      requireValue(
        METHODS.every(method => typeof implementation?.[method] === 'function'),
        `Incomplete connection implementation: ${id}`
      )
      requireValue(
        !provider.actions?.length || typeof implementation.executeAction === 'function',
        `Missing connection action implementation: ${id}`
      )
      requireValue(
        Boolean(provider.read) === (typeof implementation.readSource === 'function'),
        `Source read declaration and implementation must match: ${id}`
      )
      return { id, definition, provider, implementation, controller: new AbortController() }
    })
    for (const entry of entries) this.entries.set(entry.id, entry)
    this.revision++
    const dispose = () => {
      let changed = false
      for (const entry of entries) {
        if (this.entries.get(entry.id) === entry) {
          this.entries.delete(entry.id)
          changed = true
        }
      }
      if (changed) this.revision++
      for (const entry of entries) entry.controller.abort()
    }
    try {
      owner.effect(() => dispose, `wework connections: ${definition.packageName}`)
    } catch (error) {
      dispose()
      throw error
    }
    return dispose
  }

  revokeEntry(id, expectedEntry) {
    const current = this.entries.get(id)
    if (!current || current !== expectedEntry) return false
    this.entries.delete(id)
    this.revision++
    current.controller.abort()
    return true
  }

  checkAccount(entry, dependencies) {
    const pending = this.accountChecks.get(entry)
    if (pending) return pending
    const check = Promise.resolve()
      .then(() => entry.implementation.check(this.contextFor(entry, dependencies)))
      .finally(() => this.accountChecks.delete(entry))
    this.accountChecks.set(entry, check)
    return check
  }

  async catalog({ checkAccounts = true, providerId } = {}) {
    const entries = providerId
      ? [this.entries.get(providerId)].filter(Boolean)
      : [...this.entries.values()]
    return Promise.all(
      entries.map(async entry => {
        let dependencies
        try {
          dependencies = await resolveProviderDependencies(entry, this.inventory, this.satisfies)
        } catch {
          return {
            ...entry.provider,
            id: entry.id,
            packageName: entry.definition.packageName,
            dependencies: Object.entries(entry.definition.dependencies)
              .filter(([alias]) => entry.provider.uses.includes(alias))
              .map(([alias, dependency]) => ({
                alias,
                ...dependency,
                status: 'unavailable',
                resolved: null,
              })),
            availability: { status: 'dependency_unavailable' },
          }
        }
        const blocked = dependencies.find(item => item.status !== 'ready')
        let availability = { status: blocked ? `dependency_${blocked.status}` : 'unchecked' }
        if (!blocked && checkAccounts) {
          try {
            availability = await this.checkAccount(entry, dependencies)
          } catch (error) {
            availability = { status: 'error', code: error.code ?? 'connection_failed' }
          }
        }
        return {
          ...entry.provider,
          id: entry.id,
          packageName: entry.definition.packageName,
          dependencies,
          authTarget: availability.authTarget ?? entry.provider.authTarget,
          availability: {
            status: availability.status,
            ...(availability.code ? { code: availability.code } : {}),
            ...(availability.status === 'ready' &&
              Object.fromEntries(
                ['profile', 'accountId', 'accountName', 'organizationName']
                  .map(key => [key, availability[key]])
                  .filter(([, value]) => typeof value === 'string' && value.length <= 512)
              )),
          },
        }
      })
    )
  }

  async call(id, method, input, { signal, initializationMode } = {}) {
    signal?.throwIfAborted()
    const entry = this.entries.get(id)
    if (!entry)
      throw new ConnectionError('connection_unavailable', 'Connection plugin is not active')
    requireValue(
      METHODS.includes(method) || OPTIONAL_METHODS.includes(method),
      'Unknown connection method'
    )
    if (typeof entry.implementation[method] !== 'function')
      throw new ConnectionError(
        method === 'executeAction' ? 'connection_action_unsupported' : 'source_read_unsupported',
        method === 'executeAction'
          ? 'This provider does not support connection actions'
          : 'This provider does not support source reads'
      )
    const dependencies = await resolveProviderDependencies(entry, this.inventory, this.satisfies)
    const blocked = dependencies.find(item => item.status !== 'ready')
    if (blocked)
      throw new ConnectionError(
        `dependency_${blocked.status}`,
        `Dependency ${blocked.alias} is ${blocked.status}`
      )
    if (this.entries.get(id) !== entry)
      throw new ConnectionError('connection_unavailable', 'Connection plugin was stopped')
    const context = this.contextFor(
      entry,
      dependencies,
      signal ? AbortSignal.any([entry.controller.signal, signal]) : entry.controller.signal,
      method === 'initialize' && initializationMode === 'fresh' ? 'fresh' : undefined
    )
    context.signal.throwIfAborted()
    boundedJson(input, 1024 * 1024, 'Connection input exceeds the JSON budget')
    const params = structuredClone(input)
    if (method === 'readSource' && params.cursor !== undefined) {
      if (entry.provider.read?.pagination !== 'cursor')
        throw new ConnectionError(
          'source_read_cursor_unsupported',
          'This provider does not support read cursors'
        )
      requireValue(validReadCursor(params.cursor), 'Invalid source read cursor')
    }
    if (method === 'readSource') {
      requireValue(entry.provider.read, 'Source reads are not declared')
      requireValue(
        Object.keys(params).every(key => ['source', 'query', 'cursor'].includes(key)),
        'Unknown source read parameter'
      )
      requireValue(
        params.query === undefined || record(params.query),
        'Source read query must be an object'
      )
      if (params.cursor === undefined || params.query !== undefined)
        validateSchema(
          isReviewQuery(entry.provider, params)
            ? reviewQuerySchema
            : entry.provider.read.inputSchema,
          params.query ?? {},
          'Invalid source read query'
        )
    }
    if (method === 'listResources' && params.scope === 'all') {
      requireValue(
        entry.provider.allResourceKinds?.includes(params.kind),
        'Unsupported all-resource scope'
      )
    }
    const source = ['collect', 'readSource', 'executeAction'].includes(method)
      ? params.source
      : method === 'validate'
        ? params
        : null
    validateCollectionConfiguration(source)
    if (method === 'initialize') validateCollectionConfiguration(params)
    if (source?.scope === 'all') {
      requireValue(
        source.id === '*' && entry.provider.allResourceKinds?.includes(source.kind),
        'Unsupported all-resource scope'
      )
    } else if (source) {
      requireValue(source.scope === undefined && source.id !== '*', 'Invalid resource scope')
    }
    if (['collect', 'readSource', 'executeAction'].includes(method)) {
      requireValue(params.source?.providerId === id, 'Source belongs to another provider')
      if (method === 'executeAction') {
        requireValue(
          source.scope === undefined &&
            source.id !== '*' &&
            entry.provider.actions?.some(
              action =>
                action.id === params.action && action.resourceKinds.includes(params.source.kind)
            ),
          'Connection action is not declared for this resource'
        )
      }
      if (method === 'executeAction') {
        const declaration = entry.provider.actions.find(action => action.id === params.action)
        if (params.actionToken !== undefined) {
          requireValue(
            typeof params.actionToken === 'string' && params.actionToken.length > 0,
            'Invalid connection action token'
          )
        }
        const { source: _source, action: _action, actionToken: _actionToken, ...values } = params
        validateSchema(declaration.inputSchema, values, 'Invalid connection action input')
      }
      await entry.implementation.validate(context, params.source)
      if (method === 'collect' && (params.checkpoint === null || params.checkpoint === undefined)) {
        params.checkpoint = await entry.implementation.initialize(context, params.source)
      }
      if (method === 'collect')
        requireValue(record(params.checkpoint), 'Invalid connection checkpoint')
    }
    context.signal.throwIfAborted()
    const result = await entry.implementation[method](context, params)
    context.signal.throwIfAborted()
    validateProviderResult(entry.provider, method, result, params)
    if (method === 'validate') validateCollectionConfiguration(result)
    if (method === 'collect' && source.scope === 'all') {
      requireValue(
        result.events.every(
          event =>
            record(event.resource) &&
            event.resource.kind === source.kind &&
            ['id', 'name'].every(
              key =>
                typeof event.resource[key] === 'string' &&
                event.resource[key].trim() &&
                event.resource[key].length <= 512
            ) &&
            event.resource.id !== '*'
        ),
        'Missing concrete event resource'
      )
    }
    if (method === 'listResources') {
      requireValue(
        result.items.every(item =>
          params.scope === 'all'
            ? item.scope === 'all' && item.id === '*'
            : item.scope === undefined && item.id !== '*'
        ),
        'Invalid resource selection scope'
      )
      return { ...result, items: result.items.map(item => ({ ...item, providerId: id })) }
    }
    return result
  }

  contextFor(entry, dependencies, signal = entry.controller.signal, initializationMode) {
    return Object.freeze({
      ...this.context({
        packageName: entry.definition.packageName,
        providerId: entry.id,
        dependencies: structuredClone(dependencies),
        signal,
        ...(initializationMode ? { initializationMode } : {}),
      }),
      signal,
    })
  }

  dispose() {
    if (this.entries.size) this.revision++
    for (const entry of this.entries.values()) entry.controller.abort()
    this.entries.clear()
  }
}

function validateProviderResult(provider, method, result, input) {
  boundedJson(result, 8 * 1024 * 1024, 'Connection result exceeds the JSON budget')
  if (method === 'executeAction')
    validateSchema(
      provider.actions.find(action => action.id === input.action).resultSchema,
      result,
      'Invalid connection action result'
    )
  if (method === 'initialize') requireValue(record(result), 'Invalid connection checkpoint')
  if (method === 'readSource') {
    requireValue(
      record(result) &&
        Array.isArray(result.items) &&
        result.items.length <= 1000 &&
        result.items.every(
          item =>
            record(item) &&
            typeof item.id === 'string' &&
            item.id.trim().length > 0 &&
            item.id.length <= 2048
        ) &&
        typeof result.hasMore === 'boolean',
      'Invalid source read result'
    )
    const review =
      isReviewQuery(provider, input) ||
      (input.cursor !== undefined &&
        input.query === undefined &&
        result.reviewCoverage !== undefined &&
        provider.reviewHistory?.resourceKinds.includes(input.source?.kind))
    if (review) {
      if (result.reviewUseCollectedEvents !== undefined) {
        requireValue(
          result.reviewUseCollectedEvents === true &&
            result.reviewCoverage === 'partial' &&
            result.items.length === 0 &&
            !result.hasMore &&
            result.nextCursor === undefined,
          'Collected events require an empty terminal partial review page'
        )
      }
      requireValue(
        result.items.length <= (input.query?.limit ?? 20),
        'Review page exceeds the requested limit'
      )
      requireValue(
        ['partial', 'complete'].includes(result.reviewCoverage),
        'A review page must declare its observation coverage'
      )
    }
    for (const item of result.items)
      validateSchema(
        review ? reviewItemSchema : provider.read.itemSchema,
        item,
        'Invalid source read item'
      )
    requireValue(
      result.nextCursor === undefined ||
        (provider.read.pagination === 'cursor' &&
          result.hasMore &&
          validReadCursor(result.nextCursor)),
      'Invalid source read continuation'
    )
    requireValue(
      provider.read.pagination !== 'cursor' ||
        !result.hasMore ||
        validReadCursor(result.nextCursor),
      'Missing source read continuation'
    )
    requireValue(
      !result.hasMore ||
        (provider.read.pagination === 'cursor' &&
          validReadCursor(result.nextCursor) &&
          result.nextCursor !== input.cursor),
      'Source read continuation did not advance'
    )
  }
  if (method === 'collect') {
    if (result?.resourceStates !== undefined)
      requireValue(
        Array.isArray(result.resourceStates) &&
          result.resourceStates.length <= 1000 &&
          result.resourceStates.every(
            state =>
              record(state) &&
              record(state.data) &&
              ['kind', 'provider', 'topicId', 'observedAt'].every(
                key =>
                  typeof state[key] === 'string' &&
                  state[key].length > 0 &&
                  state[key].length <= 4096
              ) &&
              Number.isFinite(Date.parse(state.observedAt)) &&
              (state.errorCode === undefined ||
                (typeof state.errorCode === 'string' &&
                  state.errorCode.length > 0 &&
                  state.errorCode.length <= 256))
          ),
        'Invalid resource state projection'
      )
    if (result?.coverageGap !== undefined)
      requireValue(record(result.coverageGap), 'Invalid collection coverage gap')
    requireValue(
      record(result) &&
        record(result.nextCheckpoint) &&
        typeof result.hasMore === 'boolean' &&
        Array.isArray(result.events),
      'Invalid collection result'
    )
    requireValue(
      result.events.length <= 1000 &&
        result.events.every(
          event =>
            record(event) &&
            ['id', 'text', 'at'].every(
              key => typeof event[key] === 'string' && event[key].length > 0
            ) &&
            validEventVersion(provider, event) &&
            provider.eventTypes.includes(event.eventType)
        ),
      'Invalid connection event'
    )
  }
  if (method === 'listResources') {
    requireValue(
      record(result) && Array.isArray(result.items) && result.items.length <= 1000,
      'Invalid resource page'
    )
    if (result.availability !== undefined) {
      const availability = result.availability
      requireValue(
        record(availability) && ['ready', 'auth_required', 'error'].includes(availability.status),
        'Invalid resource availability'
      )
      if (availability.authTarget !== undefined) {
        const target = availability.authTarget
        requireValue(
          record(target) &&
            ['pluginKey', 'connectorSlug'].every(
              key =>
                typeof target[key] === 'string' && target[key].trim() && target[key].length <= 256
            ) &&
            (target.instance === undefined ||
              (typeof target.instance === 'string' && target.instance.trim())),
          'Invalid resource authorization target'
        )
      }
    }
    for (const item of result.items) validateCollectionConfiguration(item)
    requireValue(
      result.items.every(
        item =>
          record(item) &&
          ['id', 'profile', 'name'].every(
            key => typeof item[key] === 'string' && item[key].trim()
          ) &&
          provider.resourceKinds.includes(item.kind)
      ),
      'Invalid connection resource'
    )
    requireValue(
      result.hasMore !== true ||
        (typeof result.nextCursor === 'string' && result.nextCursor.length > 0),
      'Missing resource pagination cursor'
    )
  }
}

function validateCollectionConfiguration(source) {
  if (!record(source)) return
  for (const [field, limit] of [
    ['collectionKey', 256],
    ['configurationSummary', 4096],
  ]) {
    if (source[field] === undefined) continue
    requireValue(
      typeof source[field] === 'string' &&
        source[field].trim().length > 0 &&
        Buffer.byteLength(source[field], 'utf8') <= limit,
      `Invalid collection configuration ${field}`
    )
  }
}

function validReadCursor(value) {
  return (
    typeof value === 'string' && value.trim().length > 0 && Buffer.byteLength(value, 'utf8') <= 8192
  )
}

function validEventVersion(provider, event) {
  const versioned = provider.versionedEventTypes.includes(event.eventType)
  if (!versioned && event.objectId === undefined && event.version === undefined) return true
  return ['objectId', 'version'].every(
    key =>
      typeof event[key] === 'string' &&
      event[key].trim().length > 0 &&
      event[key].length <= 2048 &&
      !event[key].includes('\0')
  )
}

function requireValue(condition, message) {
  if (!condition) throw new ConnectionError('invalid_connection', message)
}

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
