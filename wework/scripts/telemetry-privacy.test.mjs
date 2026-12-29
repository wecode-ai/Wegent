import assert from 'node:assert/strict'
import test from 'node:test'
import { verifyInitialTelemetryConsent } from '../e2e/desktop/modules/preferences-automation-flows.mjs'

function receiver(properties, exposure) {
  const event = {
    event: 'app_started',
    properties: {
      surface: 'main',
      platform: 'linux',
      os: 'linux',
      event_schema_version: 1,
      telemetry_source: 'wework',
      ...properties,
    },
  }
  const payload = exposure
    ? [event, { event: 'collaboration_funnel', properties: { ...event.properties, ...exposure } }]
    : event
  let accepted = false
  return {
    telemetryRequests: [{ payload, rawBody: JSON.stringify(payload) }],
    telemetryRequestCount: () => (accepted ? 1 : 0),
    command: async () => JSON.stringify({ testIds: [] }),
    awaitTelemetryEvent: async () => {
      accepted = true
    },
  }
}

test('consent verification accepts the defined common metadata', async () => {
  const exposure = { source: 'unknown', step: 'entry_visible' }
  await verifyInitialTelemetryConsent(receiver({}, exposure), [])
  await assert.rejects(verifyInitialTelemetryConsent(receiver(exposure), []), /privacy allowlist/)
  await assert.rejects(
    verifyInitialTelemetryConsent(receiver({}, { ...exposure, step: 'unexpected' }), []),
    /Unexpected collaboration_funnel property: step/
  )
})

test('consent verification still rejects unlisted account attributes', async () => {
  await assert.rejects(
    verifyInitialTelemetryConsent(receiver({ email: 'private@example.invalid' }), []),
    /privacy allowlist/
  )
})

test('consent verification rejects a platform inconsistent with the operating system', async () => {
  await assert.rejects(verifyInitialTelemetryConsent(receiver({ platform: 'mac' }), []))
})

test('consent verification rejects an unsupported event schema version', async () => {
  await assert.rejects(verifyInitialTelemetryConsent(receiver({ event_schema_version: 2 }), []))
})
