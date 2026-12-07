import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'

/** Authorized protocol fixture on the existing desktop server; no search service is started. */
export function createSearchApiFixture(modelServerUrl) {
  const nonce = randomBytes(12).toString('hex')
  const endpoint = new URL(`/__wework_e2e__/builtin-web-search/${nonce}`, modelServerUrl)
  assert.equal(
    endpoint.protocol === 'http:' && endpoint.hostname === '127.0.0.1',
    true,
    'Search API fixture must use the existing loopback desktop server'
  )
  const query = `wework-search-fixture-${nonce}`
  const expectedResult = {
    title: `Synthetic search source ${nonce}`,
    url: `https://example.org/wework-search-fixture/${nonce}`,
    snippet: `SYNTHETIC_SEARCH_CONTEXT_${nonce}`,
  }
  let requestCount = 0
  return {
    query,
    expectedResult,
    provider: { adapter: 'searxng', base_url: endpoint.href, auth: { mode: 'none' } },
    handleHttp(request, response, url) {
      if (url.pathname !== endpoint.pathname) return false
      requestCount += 1
      assert.equal(requestCount, 1, 'Search API fixture received a repeated request')
      assert.equal(request.method, 'GET', 'Search API fixture requires GET')
      assert.equal(url.searchParams.get('q') === query, true, 'Search API fixture query changed')
      assert.equal(url.searchParams.get('format'), 'json', 'Search API fixture requires JSON')
      assert.equal(
        [...url.searchParams.keys()].length,
        2,
        'Search API fixture received unexpected query parameters'
      )
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify({
          results: [
            {
              title: expectedResult.title,
              url: expectedResult.url,
              content: expectedResult.snippet,
            },
          ],
        })
      )
      return true
    },
    diagnostics: () => ({ protocol: 'searxng-json', searchApiMocked: true, requestCount }),
  }
}
