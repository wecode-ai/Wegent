import assert from 'node:assert/strict'
import {
  FIXTURE_PATH,
  READY_TEXT,
  fixtureHtml,
} from '../scenarios/embedded-browser-agent.scenario.mjs'

export const desktopToolChecks = [
  {
    id: 'control_capability',
    prompt: 'Read the Wework device listing capability definition.',
    completion: 'Device capability checked',
    server: 'wework_control',
    tool: 'describe_capability',
    args: () => ({ name: 'list_devices' }),
    verify: result => {
      assert.ok(
        result.includes('list_devices') && result.includes('inputSchema'),
        'Missing device capability schema'
      )
    },
  },
  {
    id: 'browser_inspect',
    prompt: 'Inspect the local test page with the Wework browser.',
    completion: 'Browser page checked',
    server: 'wework_browser',
    tool: 'browser_open_and_inspect',
    args: base => ({ url: new URL(FIXTURE_PATH, base).href }),
    verify: result => {
      assert.ok(result.includes('Combined: open_and_inspect ok=true'))
      assert.ok(result.includes(READY_TEXT))
    },
  },
]

export function serveBrowserFixture(request, response, url) {
  if (request.method !== 'GET' || url.pathname !== FIXTURE_PATH) return false
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  response.end(fixtureHtml())
  return true
}
