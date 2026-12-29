import {
  CLOUD_MODEL_CASES,
  CLOUD_MULTIMODAL_VISION_CASE,
  CLOUD_PUBLIC_MODEL_NAME,
  CLOUD_VISION_SIDECAR_CASE,
  MODEL_API_KEY,
  assert,
  fetchJson,
} from './shared.mjs'

const protocols = {
  responses: { protocol: 'openai-responses', apiFormat: 'responses' },
  chat: { protocol: 'openai', apiFormat: 'chat/completions' },
  anthropic: { protocol: 'anthropic-messages' },
}

function cloudModels(ownerId) {
  const sidecarName = 'desktop-e2e-cloud-vision-sidecar'
  return [
    ...CLOUD_MODEL_CASES.map(model => ({ ...model, name: model.optionIds[0] })),
    { name: CLOUD_PUBLIC_MODEL_NAME, modelId: 'desktop-e2e-public-upstream-model' },
    {
      name: sidecarName,
      userId: ownerId,
      displayName: 'Desktop E2E Cloud Vision Sidecar',
      modelId: CLOUD_VISION_SIDECAR_CASE.sidecarModelId,
      protocol: 'chat',
      supportsImage: true,
    },
    {
      name: CLOUD_VISION_SIDECAR_CASE.mainOptionId,
      userId: ownerId,
      displayName: CLOUD_VISION_SIDECAR_CASE.mainLabel,
      modelId: CLOUD_VISION_SIDECAR_CASE.mainModelId,
      visionSidecarModel: {
        modelName: sidecarName,
        modelType: 'user',
        namespace: 'default',
        resourceUserId: ownerId,
        apiFormat: 'openai-chat-completions',
      },
    },
    {
      name: CLOUD_MULTIMODAL_VISION_CASE.mainOptionId,
      userId: ownerId,
      displayName: CLOUD_MULTIMODAL_VISION_CASE.mainLabel,
      modelId: CLOUD_MULTIMODAL_VISION_CASE.mainModelId,
      supportsImage: true,
    },
  ]
}

function modelResource(model, modelServerUrl) {
  const {
    name,
    displayName,
    protocol = 'responses',
    reasoning,
    requestMode,
    visionSidecarModel,
  } = model
  assert.ok(protocols[protocol], `Unknown cloud model protocol: ${protocol}`)
  return {
    apiVersion: 'agent.wecode.io/v1',
    kind: 'Model',
    metadata: { name, namespace: 'default', displayName },
    spec: {
      ...protocols[protocol],
      modelType: 'llm',
      isWeworkAvailable: true,
      ...(model.supportsImage ? { modelCapabilities: { supportsImage: true } } : {}),
      modelConfig: {
        env: {
          model: protocol === 'anthropic' ? 'claude' : 'openai',
          model_id: model.modelId,
          base_url: `${modelServerUrl}/v1`,
          api_key: MODEL_API_KEY,
          ...(reasoning ? { thinking_config: { reasoning } } : {}),
        },
        ...(requestMode ? { codex_request_mode: requestMode, max_output_tokens: 4321 } : {}),
        visionSidecarModel,
      },
    },
  }
}

export async function seedCloudModelFixtures(cloud) {
  const headers = { Authorization: `Bearer ${cloud.authToken}` }
  const owner = await fetchJson(`${cloud.backendUrl}/api/users/me`, { headers })
  const ownerId = Number(owner.id)
  assert.ok(Number.isSafeInteger(ownerId) && ownerId > 0, 'Expected a cloud model owner')
  const models = cloudModels(ownerId)

  // Populate the isolated database without requiring the legacy model administration service.
  const row = "(%s, 'Model', 'default', %s, %s, 1, NOW(), NOW())"
  const result = await cloud.executeDatabase(
    `INSERT INTO kinds (user_id, kind, namespace, name, json, is_active, created_at, updated_at)
     VALUES ${models.map(() => row).join(', ')}`,
    models.flatMap(model => [
      model.userId ?? 0,
      model.name,
      JSON.stringify(modelResource(model, cloud.modelServerUrl)),
    ])
  )
  assert.equal(result.affected, models.length)

  const unified = await fetchJson(
    `${cloud.backendUrl}/api/models/unified?include_config=true&scope=all&model_category_type=llm&client_origin=wework`,
    { headers }
  )
  const byName = new Map(unified.data.map(model => [model.name, model]))
  for (const { name, userId = 0 } of models) {
    const saved = byName.get(name)
    assert.ok(saved?.id, `Model aggregation did not return ${name}`)
    assert.equal(saved.type, userId ? 'user' : 'public', name)
    assert.equal(saved.resourceUserId, userId, name)
  }
}
