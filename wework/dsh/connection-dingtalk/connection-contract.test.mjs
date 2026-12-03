import assert from 'node:assert/strict'
import test from 'node:test'
import { satisfies } from 'semver'
import { ConnectionRegistry, parseConnections } from '../plugin-runtime/connections.js'
import { connectionTools } from '../plugin-runtime/connection-tools.js'

test('DingTalk owns clarification channels and exposes verified self-conversation identity', async () => {
  const { readFile } = await import('node:fs/promises')
  const manifest = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8'))
  const provider = parseConnections(manifest).providers[0]
  const guidance = provider.assistance.prepare.join('\n')
  assert.match(guidance, /isSelfConversation/)
  assert.match(guidance, /do not infer this from a display name/)
  assert.match(guidance, /In a verified self-conversation, ask .*same DingTalk conversation/)
  assert.match(guidance, /only when that person needs to provide missing information/)
  assert.match(guidance, /belongs to the Wework owner, ask the owner in Wework/)
  assert.match(guidance, /without creating a duplicate Wework question card/)
  assert.match(guidance, /answer never represents the owner's decision or grants authority/)
  assert.equal(provider.read.itemSchema.properties.isSelfConversation.type, 'boolean')
})

test('DingTalk declares its bounded read operations against its exact dependency', async () => {
  const { readFile } = await import('node:fs/promises')
  const manifest = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8'))
  const parsed = parseConnections(manifest)
  const declaration = parsed.providers[0].cliReadTools.dingtalk
  assert.deepEqual(Object.keys(declaration.operations).sort(), [
    'authStatus',
    'componentInfo',
    'conversationInfo',
    'downloadImage',
    'getSelf',
    'listConversation',
    'listDirectConversation',
    'listMentions',
    'listMessagesByIds',
    'listProfiles',
    'listTopicReplies',
    'searchGroups',
    'searchMessages',
    'searchUsers',
  ])
  assert.deepEqual(declaration.operations.authStatus.command, ['auth', 'status'])
  assert.equal(declaration.operations.authStatus.parameters.profile, '--profile')
  assert.deepEqual(declaration.operations.componentInfo.command, ['version'])
  assert.equal(declaration.operations.conversationInfo.parameters.peer, '--open-dingtalk-id')
  assert.deepEqual(declaration.operations.listProfiles.command, ['profile', 'list'])
  assert.equal(declaration.operations.listMentions.parameters.group, '--group')
  assert.deepEqual(declaration.outputArgs, ['--format', 'json'])
  assert.deepEqual(declaration.operations.listTopicReplies.command, [
    'chat',
    'message',
    'list-topic-replies',
  ])
  assert.equal(declaration.operations.listTopicReplies.parameters.topicId, '--topic-id')
  assert.equal(declaration.operations.listTopicReplies.parameters.direction, '--direction')
  assert.equal(
    declaration.operations.searchMessages.parameters.conversationIds,
    '--conversation-ids'
  )
  assert.deepEqual(declaration.operations.listConversation.command, [
    'chat',
    '+messages-list',
    '--forward=false',
  ])
  assert.equal(declaration.operations.listDirectConversation.parameters.peer, '--open-dingtalk-id')
  assert.equal(declaration.toolId, 'dws')
  assert.equal(declaration.connectorSlug, undefined)
  manifest.wework.connections.providers[0].mcpReadTools = {
    dingtalk: [{ server: 'dingtalk', tool: 'read' }],
  }
  assert.throws(() => parseConnections(manifest), /Local-only dependencies use CLI tools/)
})

test('DingTalk discovery and CLI reads use the local declared installation', async () => {
  for (const marketplaceId of ['wegent', 'wework']) {
    const source = { marketplaceId, pluginId: `dingtalk@${marketplaceId}` }
    const calls = []
    const inventory = async sources => {
      assert.ok(sources?.some(candidate => candidate.pluginId === source.pluginId))
      return [{ ...source, name: 'dingtalk', installed: true, enabled: true, version: '0.2.2' }]
    }
    const registry = new ConnectionRegistry({
      inventory,
      satisfies,
      context: identity =>
        connectionTools(
          identity,
          { inventory },
          async (method, params) => {
            calls.push({ method, params })
            return { success: true, currentProfile: 'existing-account' }
          },
          satisfies
        ),
    })
    const dispose = await registry.register(
      { effect() {} },
      new URL('./package.json', import.meta.url),
      {
        dingtalk: {
          check: async ctx => {
            const result = await ctx.cli.callTool('dingtalk', { tool: 'listProfiles' })
            return { status: 'ready', profile: result.currentProfile }
          },
          listResources() {},
          validate() {},
          initialize() {},
          collect() {},
          readSource() {},
        },
      }
    )
    try {
      const [metadata] = await registry.catalog({ metadataOnly: true })
      assert.equal(metadata.availability.status, 'unchecked')
      assert.equal(calls.length, 0)
      const [provider] = await registry.catalog({ providerId: metadata.id })
      assert.equal(provider.availability.profile, 'existing-account')
      assert.deepEqual(calls[0].params.source, source)
      assert.equal(calls[0].params.expectedVersion, '0.2.2')
    } finally {
      dispose()
    }
  }
})
